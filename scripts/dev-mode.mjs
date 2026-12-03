#!/usr/bin/env node
// 双模式（docker / native）本地开发启动入口，自动隔离 SQLite、日志与实例目录。
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

const mode = process.argv[2]?.trim()
const isCliEntry = Boolean(process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename)
if (isCliEntry && mode !== 'docker' && mode !== 'native') {
  console.error('用法：node scripts/dev-mode.mjs <docker|native>')
  process.exit(2)
}

const repoRoot = path.resolve(import.meta.dirname, '..')
const modeRoot = path.join(repoRoot, 'data', `dev-${mode}`)
const env = { ...process.env }

function setDefaultEnv(key, value) {
  if (!env[key] || !env[key].trim()) {
    env[key] = value
  }
}

function hasAnyEnv(keys) {
  return keys.some(key => Boolean(env[key]?.trim()))
}

export function resolveContainerReachableProxy(raw) {
  const trimmed = raw.trim()
  if (!trimmed) {
    return ''
  }
  try {
    const parsed = new URL(trimmed)
    if (['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname.toLowerCase())) {
      parsed.hostname = 'host.docker.internal'
      return parsed.toString().replace(/\/$/, parsed.pathname === '/' && !trimmed.endsWith('/') ? '' : '/')
    }
    return trimmed
  }
  catch {
    return trimmed
  }
}

export function redactProxyForLog(raw) {
  const trimmed = raw.trim()
  if (!trimmed) {
    return ''
  }
  try {
    const parsed = new URL(trimmed)
    if (parsed.username || parsed.password) {
      parsed.username = ''
      parsed.password = ''
      return parsed.toString().replace(/\/$/, parsed.pathname === '/' && !trimmed.endsWith('/') ? '' : '/')
    }
    return trimmed
  }
  catch {
    return trimmed
  }
}

env.BSP_RUNTIME_MODE = mode
setDefaultEnv('DB_PATH', `./data/dev-${mode}.sqlite`)
setDefaultEnv('SERVER_LOG_DIR', `./logs/dev-${mode}`)
setDefaultEnv('BSP_INSTANCES_ROOT', path.join(modeRoot, 'instances'))
setDefaultEnv('BSP_BACKUPS_ROOT', path.join(modeRoot, 'backups'))
setDefaultEnv('BSP_NATIVE_RUNTIME_DIR', path.join(modeRoot, 'runtime'))
setDefaultEnv('BSP_NATIVE_UPDATE_DIR', path.join(modeRoot, 'panel-update'))
setDefaultEnv('BSP_PLUGINS_ROOT', path.join(modeRoot, 'plugins'))

if (mode === 'docker') {
  if (!hasAnyEnv(['BSP_STEAMCMD_HTTP_PROXY', 'GSH_STEAMCMD_HTTP_PROXY'])) {
    const hostHttpProxy = env.HTTP_PROXY?.trim() || env.http_proxy?.trim() || ''
    if (hostHttpProxy) {
      env.BSP_STEAMCMD_HTTP_PROXY = resolveContainerReachableProxy(hostHttpProxy)
    }
  }
  if (!hasAnyEnv(['BSP_STEAMCMD_HTTPS_PROXY', 'GSH_STEAMCMD_HTTPS_PROXY'])) {
    const hostHttpsProxy = env.HTTPS_PROXY?.trim() || env.https_proxy?.trim() || env.BSP_STEAMCMD_HTTP_PROXY?.trim() || ''
    if (hostHttpsProxy) {
      env.BSP_STEAMCMD_HTTPS_PROXY = resolveContainerReachableProxy(hostHttpsProxy)
    }
  }
  if (!hasAnyEnv(['BSP_STEAMCMD_NO_PROXY', 'GSH_STEAMCMD_NO_PROXY'])) {
    const hostNoProxy = env.NO_PROXY?.trim() || env.no_proxy?.trim() || ''
    if (hostNoProxy) {
      env.BSP_STEAMCMD_NO_PROXY = hostNoProxy
    }
  }
}

if (mode === 'native') {
  const userSteamcmd = path.join(os.homedir(), 'runtime', 'steamcmd', 'steamcmd.sh')
  if ((!env.BSP_NATIVE_STEAMCMD_PATH || !env.BSP_NATIVE_STEAMCMD_PATH.trim()) && fs.existsSync(userSteamcmd)) {
    env.BSP_NATIVE_STEAMCMD_PATH = userSteamcmd
  }

  if (process.platform === 'linux' && typeof process.getuid === 'function') {
    const uid = process.getuid()
    const runtimeDir = `/run/user/${uid}`
    if ((!env.XDG_RUNTIME_DIR || !env.XDG_RUNTIME_DIR.trim()) && fs.existsSync(runtimeDir)) {
      env.XDG_RUNTIME_DIR = runtimeDir
    }
    const busSocket = path.join(runtimeDir, 'bus')
    if ((!env.DBUS_SESSION_BUS_ADDRESS || !env.DBUS_SESSION_BUS_ADDRESS.trim()) && fs.existsSync(busSocket)) {
      env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${busSocket}`
    }
  }
}

if (isCliEntry) {
  const steamcmdProxy = env.BSP_STEAMCMD_HTTPS_PROXY?.trim()
    || env.GSH_STEAMCMD_HTTPS_PROXY?.trim()
    || env.BSP_STEAMCMD_HTTP_PROXY?.trim()
    || env.GSH_STEAMCMD_HTTP_PROXY?.trim()
    || ''

  console.log(
    `[dev-mode] mode=${env.BSP_RUNTIME_MODE} db=${env.DB_PATH} instances=${env.BSP_INSTANCES_ROOT}`
    + (mode === 'native' ? ` steamcmd=${env.BSP_NATIVE_STEAMCMD_PATH || 'default'}` : '')
    + (mode === 'docker' && steamcmdProxy ? ` steamcmdProxy=${redactProxyForLog(steamcmdProxy)}` : ''),
  )

  const result = spawnSync('pnpm', ['run', 'dev'], {
    cwd: repoRoot,
    env,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })

  if (result.error) {
    console.error(`[dev-mode] 启动失败：${result.error.message}`)
    process.exit(1)
  }

  process.exit(result.status ?? 1)
}
