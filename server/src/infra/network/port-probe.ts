import dgram from 'node:dgram'
import net from 'node:net'
import type { InstanceEndpointPort, InstanceEndpointProbeResult } from '../../../../shared/contracts/tunnel'
import { getContainerRuntime } from '../container'
import { buildShardContainerName } from '../container/naming'
import { loadServerConfig } from '../../shared/config'

/** 探测本机 UDP 端口是否正在被进程监听（bind 0.0.0.0 触发 EADDRINUSE 视为监听中） */
export function probeLocalUdpListening(port: number): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.resolve(false)
  }
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4')
    let settled = false
    const finish = (value: boolean) => {
      if (settled) return
      settled = true
      try {
        socket.close()
      }
      catch {
        // 已关闭
      }
      resolve(value)
    }
    socket.once('error', (err: NodeJS.ErrnoException) => {
      finish(err.code === 'EADDRINUSE' || err.code === 'EACCES')
    })
    socket.once('listening', () => {
      finish(false)
    })
    try {
      socket.bind(port, '0.0.0.0')
    }
    catch {
      finish(true)
    }
  })
}

/** 探测本机 TCP 端口是否正在被进程监听（listen 0.0.0.0 触发 EADDRINUSE 视为监听中） */
export function probeLocalTcpListening(port: number): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.resolve(false)
  }
  return new Promise((resolve) => {
    const server = net.createServer()
    let settled = false
    const finish = (value: boolean) => {
      if (settled) return
      settled = true
      try {
        server.close()
      }
      catch {
        // 已关闭
      }
      resolve(value)
    }
    server.once('error', (err: NodeJS.ErrnoException) => {
      finish(err.code === 'EADDRINUSE' || err.code === 'EACCES')
    })
    server.once('listening', () => {
      finish(false)
    })
    try {
      server.listen({ port, host: '0.0.0.0', exclusive: true })
    }
    catch {
      finish(true)
    }
  })
}

export async function probeLocalPortListening(protocol: 'udp' | 'tcp', port: number): Promise<boolean> {
  return protocol === 'tcp' ? probeLocalTcpListening(port) : probeLocalUdpListening(port)
}

/**
 * 探测实例端口组的实际监听状态：
 * - Docker 模式：面板与游戏分片分属不同容器，按对应分片容器的运行状态判断，避免面板容器内无效 bind 误判；
 * - Desktop / Embedded / Native 模式：直接在当前网络命名空间做 UDP/TCP 端口探测。
 */
export async function probeInstanceEndpoints(
  instance: { id: string, status: string },
  endpoints: readonly InstanceEndpointPort[],
  options: { runtimeMode?: string } = {},
): Promise<InstanceEndpointProbeResult[]> {
  const runtimeMode = options.runtimeMode ?? loadServerConfig().runtimeMode

  if (runtimeMode === 'docker') {
    const runtime = getContainerRuntime()
    const scopeRunningCache = new Map<string, boolean>()

    const checkScopeRunning = async (scopeId?: string): Promise<boolean> => {
      const shard = scopeId?.trim() || 'master'
      const cached = scopeRunningCache.get(shard)
      if (cached !== undefined) return cached
      let running = false
      try {
        const ref = await runtime.findByName(buildShardContainerName(instance.id, shard))
        if (ref) {
          const info = await runtime.inspect(ref)
          running = Boolean(info.running)
        }
      }
      catch {
        running = instance.status === 'running'
      }
      scopeRunningCache.set(shard, running)
      return running
    }

    const results: InstanceEndpointProbeResult[] = []
    for (const endpoint of endpoints) {
      if (endpoint.exposure === 'internal') {
        results.push({ ...endpoint, listening: instance.status === 'running', source: 'docker' })
        continue
      }
      const running = instance.status === 'running' ? await checkScopeRunning(endpoint.scopeId) : false
      results.push({ ...endpoint, listening: running, source: 'docker' })
    }
    return results
  }

  return await Promise.all(
    endpoints.map(async (endpoint) => {
      const listening = await probeLocalPortListening(endpoint.protocol, endpoint.port)
      return {
        ...endpoint,
        listening,
        source: 'socket' as const,
      }
    }),
  )
}
