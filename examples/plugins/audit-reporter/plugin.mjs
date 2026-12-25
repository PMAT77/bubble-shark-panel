#!/usr/bin/env node
/**
 * 示例插件（API v2）：调用宿主能力并把结果写到插件独立数据目录。
 *
 * 零外部 npm 依赖，直接打包为 .zip 即可导入面板运行。演示约定：
 * 1. 从环境变量读取身份、数据目录、能力服务地址与一次性令牌（不要硬编码端口）；
 * 2. 用 `POST /capabilities/<能力>` 调用宿主，请求头带 `x-bsp-plugin-token`；
 * 3. 通过 `POST /capabilities/config/get` 读取面板表单保存的配置（内置 config:self，无需额外声明能力）；
 * 4. 所有运行期产物写入 `BSP_PLUGIN_DATA_DIR`，不污染插件代码目录；
 * 5. 处理完使用 `process.exitCode = 0` 优雅退出，宿主会记为「已正常退出」且不自动重启。
 */
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const pluginId = process.env.BSP_PLUGIN_ID ?? process.env.GSH_PLUGIN_ID ?? ''
const baseUrl = process.env.BSP_CAPABILITY_URL ?? process.env.GSH_CAPABILITY_URL ?? ''
const token = process.env.BSP_PLUGIN_TOKEN ?? process.env.GSH_PLUGIN_TOKEN ?? ''
const dataDir = process.env.BSP_PLUGIN_DATA_DIR
  ?? process.env.GSH_PLUGIN_DATA_DIR
  ?? process.env.BSP_PLUGIN_DIR
  ?? process.env.GSH_PLUGIN_DIR
  ?? process.cwd()

function log(message) {
  // 插件的 stdout / stderr 会被宿主流转写到 plugin-logs/<pluginId>.log
  console.log(`[${new Date().toISOString()}] ${message}`)
}

async function callCapability(pathname, body = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-bsp-plugin-token': token,
    },
    body: JSON.stringify({ pluginId, ...body }),
  })
  let payload = null
  try {
    payload = await response.json()
  }
  catch {
    payload = null
  }
  return { status: response.status, payload }
}

async function loadPluginConfig() {
  const fallback = { auditLimit: 20, includeStopped: true }
  try {
    const res = await callCapability('/capabilities/config/get')
    if (res.status !== 200 || !res.payload?.data || typeof res.payload.data !== 'object') {
      return fallback
    }
    const raw = res.payload.data
    const limit = Number(raw.auditLimit)
    return {
      auditLimit: Number.isFinite(limit) ? Math.min(Math.max(Math.floor(limit), 1), 100) : 20,
      includeStopped: typeof raw.includeStopped === 'boolean' ? raw.includeStopped : true,
    }
  }
  catch {
    return fallback
  }
}

async function main() {
  if (!pluginId || !baseUrl || !token) {
    log('缺少宿主注入的环境变量：插件必须由面板启动，不能手工运行')
    process.exitCode = 1
    return
  }

  const config = await loadPluginConfig()

  const instances = await callCapability('/capabilities/instances')
  if (instances.status !== 200) {
    log(`读取实例失败：HTTP ${instances.status} ${instances.payload?.error ?? ''}`)
    process.exitCode = 1
    return
  }
  const allInstances = Array.isArray(instances.payload?.data) ? instances.payload.data : []
  const running = allInstances.filter(item => item.status === 'running')
  const list = config.includeStopped ? allInstances : running
  log(`读到 ${allInstances.length} 个实例（运行中 ${running.length} 个，本次统计 ${list.length} 个）`)

  for (const instance of running) {
    log(`实例 ${instance.name}（${instance.id}）正在运行，游戏端口 ${instance.gamePort ?? '未知'}`)
  }

  // 读取自己的调用记录：宿主侧的审计，插件只能读、改不了
  const audit = await callCapability('/capabilities/audit', { limit: config.auditLimit })

  const summary = {
    generatedAt: new Date().toISOString(),
    hostApiVersion: process.env.BSP_PLUGIN_API_VERSION ?? process.env.GSH_PLUGIN_API_VERSION ?? null,
    instanceCount: list.length,
    runningInstances: running.map(item => ({ id: item.id, name: item.name, gamePort: item.gamePort ?? null })),
    auditStatus: audit.status,
    configUsed: config,
    recentCalls: Array.isArray(audit.payload?.data?.records)
      ? audit.payload.data.records.map(record => ({
          at: record.at,
          action: record.action,
          outcome: record.outcome,
          durationMs: record.durationMs,
        }))
      : [],
  }

  fs.mkdirSync(dataDir, { recursive: true })
  const target = path.join(dataDir, 'summary.json')
  fs.writeFileSync(target, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
  log(`结果已写入 ${target}`)
  process.exitCode = 0
}

process.on('SIGTERM', () => {
  log('收到停止信号，示例插件退出')
  process.exitCode = 0
})

main().catch((error) => {
  log(`插件执行失败：${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
