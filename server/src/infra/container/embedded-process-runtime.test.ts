import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { buildGameProcessEnv, EmbeddedProcessRuntime } from './embedded-process-runtime'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-embedded-rt-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('EmbeddedProcessRuntime', () => {
  it('keeps proxy variables out of the game process environment', () => {
    const env = buildGameProcessEnv(
      {
        PATH: 'C:\\Windows',
        HTTP_PROXY: 'http://127.0.0.1:7890',
        https_proxy: 'http://127.0.0.1:7890',
        ALL_PROXY: 'socks5://127.0.0.1:7891',
        BSP_STEAM_HTTPS_PROXY: 'http://127.0.0.1:7890',
      },
      {
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        all_proxy: 'socks5://127.0.0.1:7891',
        BSP_STEAMCMD_HTTPS_PROXY: 'http://127.0.0.1:7890',
        CUSTOM: 'keep',
      },
    )

    assert.equal(env.PATH, 'C:\\Windows')
    assert.equal(env.CUSTOM, 'keep')
    assert.equal(env.BSP_STEAM_HTTPS_PROXY, 'http://127.0.0.1:7890')
    assert.equal(env.BSP_STEAMCMD_HTTPS_PROXY, 'http://127.0.0.1:7890')
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
      assert.equal(env[key], undefined, `${key} must not reach DST`)
    }
  })

  it('starts child process, streams logs, writes stdin and shuts down gracefully on c_shutdown(true)', async () => {
    const root = makeTempDir()
    const script = path.join(root, 'mock-dst.mjs')
    fs.writeFileSync(script, [
      'process.stdin.setEncoding("utf8");',
      'console.log("Shard server started on port 10999");',
      'let buf = "";',
      'process.stdin.on("data", (chunk) => {',
      '  buf += chunk;',
      '  const lines = buf.split(/\\r?\\n/);',
      '  buf = lines.pop() ?? "";',
      '  for (const raw of lines) {',
      '    const line = raw.trim();',
      '    if (!line) continue;',
      '    if (line.includes("c_shutdown(true)")) {',
      '      console.log("Graceful save complete");',
      '      process.exit(0);',
      '    }',
      '    console.log("CMD:" + line);',
      '  }',
      '});',
      'setInterval(() => {}, 1000);',
    ].join('\n'))

    const runtime = new EmbeddedProcessRuntime({ runtimeDir: root })
    const ref = await runtime.createShardContainer({
      instanceId: 'inst-1',
      shard: 'master',
      image: '',
      name: 'bsp-inst-1-master',
      hostInstallPath: root,
      cmd: [process.execPath, script],
      workingDir: root,
    })

    await runtime.start(ref)
    const inspected = await runtime.inspect(ref)
    assert.equal(inspected.running, true)
    assert.ok(inspected.pid && inspected.pid > 0)

    const controller = new AbortController()
    const collected: string[] = []
    let resolveStarted!: () => void
    let resolveAnnounced!: () => void
    const startedPromise = new Promise<void>((resolve) => { resolveStarted = resolve })
    const announcedPromise = new Promise<void>((resolve) => { resolveAnnounced = resolve })
    const waitWithTimeout = async (promise: Promise<void>, label: string, ms = 5000) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          promise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms)
          }),
        ])
      }
      finally {
        clearTimeout(timer)
      }
    }

    const followTask = (async () => {
      for await (const line of runtime.logs(ref, { follow: true, tail: 50, signal: controller.signal })) {
        collected.push(line.text)
        if (line.text.includes('Shard server started on port 10999')) {
          resolveStarted()
        }
        if (line.text.includes('CMD:c_announce("hello")')) {
          resolveAnnounced()
        }
        if (line.text.includes('Graceful save complete')) {
          controller.abort()
        }
      }
    })()

    // 等首行与命令输出落盘后再发送后续命令，避免两条 stdin 在高负载下合包先触发 c_shutdown(true)
    await waitWithTimeout(startedPromise, 'shard startup log')
    const stdinRes = await runtime.execStdin(ref, 'c_announce("hello")')
    assert.equal(stdinRes.exitCode, 0)
    await waitWithTimeout(announcedPromise, 'CMD:c_announce("hello")')

    await runtime.stop(ref, 15)
    await followTask

    const afterStop = await runtime.inspect(ref)
    assert.equal(afterStop.running, false)
    assert.equal(afterStop.exitCode, 0)
    assert.ok(collected.some(line => line.includes('CMD:c_announce("hello")')))
    assert.ok(collected.some(line => line.includes('Graceful save complete')))
  })

  it('escalates to SIGKILL on process group when process ignores c_shutdown and SIGTERM', async () => {
    const root = makeTempDir()
    const script = path.join(root, 'stubborn.mjs')
    fs.writeFileSync(script, [
      'process.on("SIGTERM", () => {});',
      'console.log("stubborn ready");',
      'setInterval(() => {}, 1000);',
    ].join('\n'))

    const runtime = new EmbeddedProcessRuntime({ runtimeDir: root })
    const ref = await runtime.createShardContainer({
      instanceId: 'inst-2',
      shard: 'master',
      image: '',
      name: 'bsp-inst-2-master',
      hostInstallPath: root,
      cmd: [process.execPath, script],
      workingDir: root,
    })

    await runtime.start(ref)
    await new Promise(resolve => setTimeout(resolve, 120))
    await runtime.emergencyRemove(ref)
    assert.equal(await runtime.findByName('bsp-inst-2-master'), undefined)
  })

  it('shutdownAll concurrently sends c_shutdown(true) to all active shards', async () => {
    const root = makeTempDir()
    const script = path.join(root, 'graceful.mjs')
    fs.writeFileSync(script, [
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (d) => { if (d.includes("c_shutdown(true)")) process.exit(0); });',
      'setInterval(() => {}, 1000);',
    ].join('\n'))

    const runtime = new EmbeddedProcessRuntime({ runtimeDir: root })
    const master = await runtime.createShardContainer({
      instanceId: 'inst-3',
      shard: 'master',
      image: '',
      name: 'bsp-inst-3-master',
      hostInstallPath: root,
      cmd: [process.execPath, script],
      workingDir: root,
    })
    const caves = await runtime.createShardContainer({
      instanceId: 'inst-3',
      shard: 'caves',
      image: '',
      name: 'bsp-inst-3-caves',
      hostInstallPath: root,
      cmd: [process.execPath, script],
      workingDir: root,
    })

    await runtime.start(master)
    await runtime.start(caves)
    await runtime.shutdownAll(10_000)

    assert.equal((await runtime.inspect(master)).running, false)
    assert.equal((await runtime.inspect(caves)).running, false)
  })

  it('emits running state changes and reports desktop host resources', async () => {
    const root = makeTempDir()
    const script = path.join(root, 'notify.mjs')
    fs.writeFileSync(script, [
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (d) => { if (d.includes("c_shutdown(true)")) process.exit(0); });',
      'setInterval(() => {}, 1000);',
    ].join('\n'))

    const events: number[] = []
    const runtime = new EmbeddedProcessRuntime({
      runtimeDir: root,
      deploymentKind: 'desktop',
      onRunningStateChanged: list => events.push(list.length),
    })

    const ref = await runtime.createShardContainer({
      instanceId: 'inst-desktop',
      shard: 'master',
      image: '',
      name: 'bsp-inst-desktop-master',
      hostInstallPath: root,
      cmd: [process.execPath, script],
      workingDir: root,
    })
    await runtime.start(ref)
    assert.deepEqual(runtime.listRunningInstances(), [{
      instanceId: 'inst-desktop',
      shards: ['master'],
      runningShardCount: 1,
    }])

    const host = await runtime.hostResources()
    assert.equal(host.source, 'desktop-host')
    assert.ok((host.totalMb ?? 0) > 0)
    assert.ok((host.availableMb ?? 0) > 0)

    await runtime.stop(ref, 10)
    assert.deepEqual(runtime.listRunningInstances(), [])
    assert.deepEqual(events, [1, 0])
  })
})
