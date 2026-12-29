#!/usr/bin/env node
/**
 * 官方随包插件：内网穿透（FRP）
 *
 * - 零外部 npm 依赖，仅使用 Node.js 内置模块并通过宿主能力服务通信；
 * - 仅对接标准开源 fatedier/frp（frpc），坚持 BYOS（自带服务端）；
 * - auth.token 经宿主 AES-256-GCM 加密 KV 存储，接口回显仅返回 tokenConfigured；
 * - 支持不断服热重载（verify + reload）、5 项红绿灯体检、BGP 服务端向导与标准 frpc.toml 白名单提取。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import net from 'node:net'
import process from 'node:process'

const pluginId = (process.env.BSP_PLUGIN_ID ?? process.env.GSH_PLUGIN_ID ?? 'official-frp').trim()
const baseUrl = (process.env.BSP_CAPABILITY_URL ?? process.env.GSH_CAPABILITY_URL ?? '').trim()
const token = (process.env.BSP_PLUGIN_TOKEN ?? process.env.GSH_PLUGIN_TOKEN ?? '').trim()

const FRP_VERSION = 'v0.72.1'
const FRP_RELEASE_NUM = '0.72.1'
const KV_STATE_KEY = 'state'
const KV_AUTH_TOKEN_KEY = 'secret.authToken'
const SERVER_PROBE_CACHE_MS = 5_000
const SERVER_PROBE_TIMEOUT_MS = 2_500

const SERVER_ADDR_RE = /^[A-Za-z0-9.:[\]-]{1,253}$/
const USER_RE = /^[A-Za-z0-9_.-]{0,64}$/
const META_KEY_RE = /^[A-Za-z0-9_.-]{1,48}$/
const PROXY_NAME_SAFE_RE = /[^A-Za-z0-9_.-]+/g

const callbackSecret = randomBytes(24).toString('hex')
let callbackServer = null
let cachedState = null
let cachedAuthToken = null
let probeCache = { key: '', at: 0, reachable: null, rttMs: null }

function log(message) {
  console.log(`[${new Date().toISOString()}] [${pluginId}] ${message}`)
}

function safeEqual(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string') return false
  if (expected.length !== actual.length) return false
  return timingSafeEqual(Buffer.from(expected), Buffer.from(actual))
}

function buildDirectCommand(connectTemplate, host, port) {
  if (!host || !port) return null
  if (connectTemplate?.consoleCommandTemplate) {
    const safeHost = String(host).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    return connectTemplate.consoleCommandTemplate
      .replace('${host}', safeHost)
      .replace('${port}', String(port))
  }
  const format = connectTemplate?.addressFormat || '${host}:${port}'
  return format.replace('${host}', host).replace('${port}', String(port))
}

function makeProxyName(instanceId, portId, protocol) {
  const raw = `bsp-${instanceId}-${portId}-${protocol}`.replace(PROXY_NAME_SAFE_RE, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
  if (raw.length <= 64) return raw
  const hash = createHash('sha256').update(`${instanceId}:${portId}:${protocol}`).digest('hex').slice(0, 8)
  return `${raw.slice(0, 55)}-${hash}`
}

function translateFrpError(rawError) {
  const text = String(rawError || '').trim()
  if (!text) return ''
  if (/token in login doesn't match/i.test(text)) {
    return '认证令牌（auth.token）与服务端不一致，请核对是否漏填或前后有空格'
  }
  if (/port already used|port unavailable/i.test(text)) {
    return '远程端口已被占用，请更换公网端口或检查云服务器是否有其他程序占用'
  }
  if (/proxy .* already exists/i.test(text)) {
    return '代理名称冲突，若与他人共用 frps 请在高级设置填写唯一的 user 前缀'
  }
  if (/connection refused|i\/o timeout|connectex|no route to host/i.test(text)) {
    return '无法连上 FRP 服务端，请检查云服务器是否已启动 frps 且安全组放行了服务端端口'
  }
  if (/tls|handshake|unexpected eof|eof/i.test(text)) {
    return 'TLS 握手失败，请核对服务端是否启用 TLS 或在高级设置切换 TLS 开关'
  }
  if (/port not allowed/i.test(text)) {
    return '目标远程端口不在服务端 allowPorts 允许范围内，请调整服务端配置或更换端口'
  }
  return text.slice(0, 180)
}

function extractRecentFrpErrorFromLogs(lines) {
  if (!Array.isArray(lines)) return null
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = String(lines[i] || '')
    if (/login to server failed|token in login doesn't match|start proxy error|port already used|proxy .* already exists|connect to server error|port not allowed/i.test(line)) {
      return translateFrpError(line)
    }
  }
  return null
}

function computeConnectionFingerprint(config, authToken) {
  const sortedMeta = Object.keys(config.metadatas || {})
    .sort()
    .map(key => [key, config.metadatas[key]])
  const canonical = JSON.stringify({
    serverAddr: String(config.serverAddr || '').trim().toLowerCase(),
    serverPort: Number(config.serverPort) || 7000,
    authToken: String(authToken || ''),
    protocol: config.protocol === 'quic' || config.protocol === 'kcp' ? config.protocol : 'tcp',
    tlsEnable: config.tlsEnable !== false,
    user: String(config.user || '').trim(),
    metadatas: sortedMeta,
  })
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

function sanitizeConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const serverAddrRaw = typeof input.serverAddr === 'string' ? input.serverAddr.trim() : ''
  const serverAddr = serverAddrRaw && SERVER_ADDR_RE.test(serverAddrRaw) ? serverAddrRaw : ''
  const serverPortNum = Number(input.serverPort)
  const serverPort = Number.isInteger(serverPortNum) && serverPortNum >= 1 && serverPortNum <= 65535 ? serverPortNum : 7000
  const protocol = input.protocol === 'quic' || input.protocol === 'kcp' ? input.protocol : 'tcp'
  const tlsEnable = typeof input.tlsEnable === 'boolean' ? input.tlsEnable : true
  const userRaw = typeof input.user === 'string' ? input.user.trim() : ''
  const user = USER_RE.test(userRaw) ? userRaw : ''
  const metadatas = {}
  if (input.metadatas && typeof input.metadatas === 'object' && !Array.isArray(input.metadatas)) {
    for (const [key, value] of Object.entries(input.metadatas).slice(0, 16)) {
      if (META_KEY_RE.test(key) && typeof value === 'string') {
        metadatas[key] = value.slice(0, 128)
      }
    }
  }
  return { serverAddr, serverPort, protocol, tlsEnable, user, metadatas }
}

function sanitizeProxies(raw) {
  if (!Array.isArray(raw)) return []
  const result = []
  const seen = new Set()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const instanceId = String(item.instanceId || '').trim()
    const portId = String(item.portId || '').trim()
    const protocol = item.protocol === 'tcp' ? 'tcp' : (item.protocol === 'udp' ? 'udp' : '')
    const localPort = Number(item.localPort)
    const remotePort = Number(item.remotePort)
    if (!instanceId || !portId || !protocol) continue
    if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) continue
    if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) continue
    const dedupeKey = `${instanceId}:${portId}:${protocol}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    result.push({
      instanceId,
      portId,
      protocol,
      localPort,
      remotePort,
      enabled: Boolean(item.enabled),
    })
    if (result.length >= 64) break
  }
  return result
}

async function callCapability(pathname, body = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-bsp-plugin-token': token,
    },
    body: JSON.stringify(body),
  })
  const payload = await response.json().catch(() => null)
  if (!response.ok || payload?.ok === false) {
    const err = new Error(payload?.error || `能力调用失败（HTTP ${response.status}）`)
    err.status = response.status
    err.data = payload?.data
    throw err
  }
  return payload.data
}

async function loadState() {
  if (cachedState && cachedAuthToken !== null) {
    return { state: cachedState, authToken: cachedAuthToken }
  }
  const [stateRes, tokenRes] = await Promise.all([
    callCapability('/capabilities/kv/get', { key: KV_STATE_KEY }).catch(() => ({ value: null })),
    callCapability('/capabilities/kv/get', { key: KV_AUTH_TOKEN_KEY }).catch(() => ({ value: null })),
  ])
  const raw = stateRes?.value && typeof stateRes.value === 'object' ? stateRes.value : {}
  cachedState = {
    config: sanitizeConfig(raw.config),
    proxies: sanitizeProxies(raw.proxies),
    appliedConnectionFingerprint: typeof raw.appliedConnectionFingerprint === 'string' ? raw.appliedConnectionFingerprint : null,
  }
  cachedAuthToken = typeof tokenRes?.value === 'string' ? tokenRes.value : ''
  return { state: cachedState, authToken: cachedAuthToken }
}

async function saveState(nextState) {
  cachedState = nextState
  await callCapability('/capabilities/kv/set', { key: KV_STATE_KEY, value: nextState })
}

async function saveAuthToken(nextToken) {
  const clean = typeof nextToken === 'string' ? nextToken : ''
  cachedAuthToken = clean
  await callCapability('/capabilities/kv/set', { key: KV_AUTH_TOKEN_KEY, value: clean, encrypt: true })
}

function probeTcpServer(host, port) {
  const key = `${host}:${port}`
  const now = Date.now()
  if (probeCache.key === key && now - probeCache.at < SERVER_PROBE_CACHE_MS) {
    return Promise.resolve({ reachable: probeCache.reachable, rttMs: probeCache.rttMs })
  }
  return new Promise((resolve) => {
    const started = Date.now()
    let settled = false
    const sock = new net.Socket()
    const finish = (reachable, rttMs) => {
      if (settled) return
      settled = true
      try { sock.destroy() } catch {}
      probeCache = { key, at: Date.now(), reachable, rttMs }
      resolve({ reachable, rttMs })
    }
    sock.setTimeout(SERVER_PROBE_TIMEOUT_MS)
    sock.once('connect', () => finish(true, Math.max(1, Date.now() - started)))
    sock.once('timeout', () => finish(false, null))
    sock.once('error', () => finish(false, null))
    try {
      sock.connect(port, host)
    }
    catch {
      finish(false, null)
    }
  })
}

function buildDaemonConfig(state, authToken) {
  const enabledProxies = state.proxies.filter(p => p.enabled)
  if (enabledProxies.length === 0) {
    throw new Error('请至少勾选一条需要穿透的游戏端口映射')
  }
  if (!state.config.serverAddr) {
    throw new Error('请先填写 FRP 服务端地址（serverAddr）')
  }
  return {
    serverAddr: state.config.serverAddr,
    serverPort: state.config.serverPort,
    authToken,
    protocol: state.config.protocol,
    tlsEnable: state.config.tlsEnable,
    user: state.config.user,
    metadatas: state.config.metadatas,
    proxies: enabledProxies.map(p => ({
      name: makeProxyName(p.instanceId, p.portId, p.protocol),
      type: p.protocol,
      localPort: p.localPort,
      remotePort: p.remotePort,
      instanceId: p.instanceId,
      portId: p.portId,
    })),
  }
}

function parseRuntimeProxyMap(rawStatus) {
  const map = new Map()
  if (!rawStatus || typeof rawStatus !== 'object') return map
  for (const proto of ['tcp', 'udp']) {
    const list = Array.isArray(rawStatus[proto]) ? rawStatus[proto] : []
    for (const item of list) {
      if (!item || typeof item !== 'object' || !item.name) continue
      map.set(String(item.name), {
        status: String(item.status || '').toLowerCase(),
        err: item.err ? String(item.err) : '',
        remoteAddr: item.remote_addr ? String(item.remote_addr) : null,
      })
    }
  }
  return map
}

function stripTomlQuotes(raw) {
  const trimmed = String(raw || '').trim()
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
  return trimmed.replace(/\s+#.*$/, '').trim()
}

function stripTomlComment(line) {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (ch === '\\' && inDouble) {
      i += 1
      continue
    }
    if (ch === "'" && !inDouble) inSingle = !inSingle
    else if (ch === '"' && !inSingle) inDouble = !inDouble
    else if (ch === '#' && !inSingle && !inDouble) return line.slice(0, i)
  }
  return line
}

/**
 * 纯函数白名单提取标准 frpc.toml 连接字段（严禁原文落盘执行）。
 */
function parseFrpcTomlWhitelist(rawToml) {
  const extracted = { metadatas: {}, proxyHints: [] }
  const ignoredKeys = new Set()
  const warnings = []
  let section = 'root'
  let currentProxy = null
  let ignoredSection = false

  const flushProxy = () => {
    if (!currentProxy) return
    if (currentProxy._hasPlugin) {
      warnings.push(`代理「${currentProxy.name || 'unnamed'}」包含 plugin 配置，已按安全策略忽略`)
    }
    else if (currentProxy.type && currentProxy.type !== 'udp' && currentProxy.type !== 'tcp') {
      warnings.push(`代理「${currentProxy.name || 'unnamed'}」类型为 ${currentProxy.type}，仅允许 udp/tcp，已忽略`)
    }
    else if (currentProxy.type && Number.isInteger(currentProxy.remotePort) && currentProxy.remotePort >= 1 && currentProxy.remotePort <= 65535) {
      extracted.proxyHints.push({
        name: currentProxy.name || `proxy-${currentProxy.type}-${currentProxy.remotePort}`,
        type: currentProxy.type,
        remotePort: currentProxy.remotePort,
      })
    }
    currentProxy = null
  }

  for (const rawLine of String(rawToml || '').split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim()
    if (!line) continue

    if (line.startsWith('[[') && line.endsWith(']]')) {
      flushProxy()
      const header = line.slice(2, -2).trim()
      if (header === 'proxies') {
        section = 'proxies'
        ignoredSection = false
        currentProxy = {}
      }
      else {
        section = header
        ignoredSection = true
        ignoredKeys.add(`[[${header}]]`)
      }
      continue
    }

    if (line.startsWith('[') && line.endsWith(']')) {
      flushProxy()
      const header = line.slice(1, -1).trim()
      if (header === 'auth' || header === 'transport' || header === 'transport.tls' || header === 'metadatas') {
        section = header
        ignoredSection = false
      }
      else if (header.startsWith('proxies.plugin')) {
        ignoredSection = true
        ignoredKeys.add(`[${header}]`)
        warnings.push(`检测到 [${header}]，已按安全策略禁用全部代理插件`)
      }
      else {
        section = header
        ignoredSection = true
        ignoredKeys.add(`[${header}]`)
        if (header === 'webServer') {
          warnings.push('已忽略 [webServer] 段（本地管理端口与凭据由面板动态接管）')
        }
      }
      continue
    }

    const eqIdx = line.indexOf('=')
    if (eqIdx <= 0) continue
    const key = line.slice(0, eqIdx).trim()
    const rawVal = line.slice(eqIdx + 1).trim()
    const val = stripTomlQuotes(rawVal)

    if (ignoredSection) {
      ignoredKeys.add(`${section}.${key}`)
      continue
    }

    const fullKey = section === 'root' ? key : `${section}.${key}`
    if (fullKey === 'serverAddr') {
      if (SERVER_ADDR_RE.test(val)) extracted.serverAddr = val
      else warnings.push('serverAddr 包含非法字符，已跳过')
    }
    else if (fullKey === 'serverPort') {
      const port = Number.parseInt(val, 10)
      if (Number.isInteger(port) && port >= 1 && port <= 65535) extracted.serverPort = port
    }
    else if (fullKey === 'auth.token') {
      extracted.authToken = val.slice(0, 256)
    }
    else if (fullKey === 'transport.protocol') {
      if (val === 'tcp' || val === 'quic' || val === 'kcp') extracted.protocol = val
      else ignoredKeys.add(fullKey)
    }
    else if (fullKey === 'transport.tls.enable') {
      if (val === 'true' || val === 'false') extracted.tlsEnable = val === 'true'
    }
    else if (fullKey === 'user') {
      if (USER_RE.test(val)) extracted.user = val
      else warnings.push('user 前缀包含非法字符，已跳过')
    }
    else if (fullKey.startsWith('metadatas.')) {
      const metaKey = fullKey.slice('metadatas.'.length)
      if (META_KEY_RE.test(metaKey) && Object.keys(extracted.metadatas).length < 16) {
        extracted.metadatas[metaKey] = val.slice(0, 128)
      }
      else {
        ignoredKeys.add(fullKey)
      }
    }
    else if (section === 'proxies' && currentProxy) {
      if (key === 'name') currentProxy.name = val.slice(0, 64)
      else if (key === 'type') currentProxy.type = val.toLowerCase()
      else if (key === 'remotePort') currentProxy.remotePort = Number.parseInt(val, 10)
      else if (key.startsWith('plugin')) currentProxy._hasPlugin = true
      else if (key === 'localIP' || key === 'localPort') {
        ignoredKeys.add(`proxies.${key}`)
      }
      else {
        ignoredKeys.add(`proxies.${key}`)
      }
    }
    else {
      ignoredKeys.add(fullKey)
      if (fullKey === 'includes') {
        warnings.push('已忽略 includes（禁止外部文件引用）')
      }
      if (fullKey.startsWith('webServer.')) {
        warnings.push('已忽略 webServer 配置项（由面板动态接管）')
      }
    }
  }

  flushProxy()
  if (Object.keys(extracted.metadatas).length === 0) {
    delete extracted.metadatas
  }
  return {
    extracted,
    ignoredKeys: [...ignoredKeys].sort(),
    warnings: [...new Set(warnings)],
  }
}

function buildFrpsWizardResult(input, state) {
  const bindPort = Number.isInteger(Number(input?.bindPort)) && Number(input.bindPort) >= 1 && Number(input.bindPort) <= 65535
    ? Number(input.bindPort)
    : 7000
  const protocol = input?.protocol === 'quic' || input?.protocol === 'kcp' ? input.protocol : 'tcp'
  const tlsOnly = input?.tlsOnly !== false
  const serverAddr = (typeof input?.serverAddr === 'string' && input.serverAddr.trim() && SERVER_ADDR_RE.test(input.serverAddr.trim()))
    ? input.serverAddr.trim()
    : (state.config.serverAddr || '你的云服务器公网IP')
  const generatedToken = randomBytes(24).toString('base64url')

  const enabledProxies = state.proxies.filter(p => p.enabled)
  const uniquePorts = [...new Set(enabledProxies.map(p => p.remotePort))].sort((a, b) => a - b)
  const allowPortsToml = uniquePorts.length > 0
    ? `allowPorts = [\n${uniquePorts.map(p => `  { single = ${p} }`).join(',\n')}\n]`
    : 'allowPorts = [\n  { start = 10998, end = 11050 }\n]'

  const lines = [
    `bindPort = ${bindPort}`,
  ]
  if (protocol === 'quic') {
    lines.push(`quicBindPort = ${bindPort}`)
  }
  if (protocol === 'kcp') {
    lines.push(`kcpBindPort = ${bindPort}`)
  }
  lines.push(
    '',
    '[auth]',
    'method = "token"',
    `token = "${generatedToken}"`,
    '',
    '[transport.tls]',
    `force = ${tlsOnly ? 'true' : 'false'}`,
    '',
    allowPortsToml,
    '',
  )
  const frpsToml = lines.join('\n')

  const dockerCommand = [
    'mkdir -p /opt/bsp-frps && cat > /opt/bsp-frps/frps.toml <<\'EOF\'',
    frpsToml.trimEnd(),
    'EOF',
    'chmod 600 /opt/bsp-frps/frps.toml',
    `docker run -d --name bsp-frps --restart unless-stopped --network host -v /opt/bsp-frps/frps.toml:/etc/frp/frps.toml:ro fatedier/frps:${FRP_VERSION} -c /etc/frp/frps.toml`,
  ].join('\n')

  const binaryScript = [
    'set -euo pipefail',
    'ARCH=$(uname -m | sed \'s/x86_64/amd64/;s/aarch64/arm64/\')',
    `PKG="frp_${FRP_RELEASE_NUM}_linux_\${ARCH}.tar.gz"`,
    'mkdir -p /opt/bsp-frps && cd /tmp',
    `curl -fL -o "$PKG" "https://gh-proxy.com/https://github.com/fatedier/frp/releases/download/${FRP_VERSION}/$PKG"`,
    `curl -fL -o frp_sha256_checksums.txt "https://gh-proxy.com/https://github.com/fatedier/frp/releases/download/${FRP_VERSION}/frp_sha256_checksums.txt"`,
    'awk -v pkg="$PKG" \'$2 == pkg\' frp_sha256_checksums.txt | sha256sum -c -',
    `tar -xzf "$PKG" --strip-components=1 -C /opt/bsp-frps "frp_${FRP_RELEASE_NUM}_linux_\${ARCH}/frps"`,
    'chmod 755 /opt/bsp-frps/frps',
    'cat > /opt/bsp-frps/frps.toml <<\'EOF\'',
    frpsToml.trimEnd(),
    'EOF',
    'chmod 600 /opt/bsp-frps/frps.toml',
    'cat > /etc/systemd/system/bsp-frps.service <<\'EOF\'',
    '[Unit]',
    'Description=BubbleSharkPanel frps service',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    'ExecStart=/opt/bsp-frps/frps -c /opt/bsp-frps/frps.toml',
    'Restart=on-failure',
    'RestartSec=3',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    'EOF',
    'systemctl daemon-reload && systemctl enable --now bsp-frps',
  ].join('\n')

  const firewallPorts = [
    { protocol: 'tcp', port: bindPort, purpose: 'FRP 控制通道（必填）' },
  ]
  if (protocol === 'quic' || protocol === 'kcp') {
    firewallPorts.push({ protocol: 'udp', port: bindPort, purpose: `FRP ${protocol.toUpperCase()} 传输通道` })
  }
  const seenFw = new Set(firewallPorts.map(item => `${item.protocol}:${item.port}`))
  for (const proxy of enabledProxies) {
    const key = `${proxy.protocol}:${proxy.remotePort}`
    if (seenFw.has(key)) continue
    seenFw.add(key)
    firewallPorts.push({
      protocol: proxy.protocol,
      port: proxy.remotePort,
      purpose: `游戏穿透端口（本地 ${proxy.localPort}）`,
    })
  }

  return {
    version: FRP_VERSION,
    serverAddr,
    bindPort,
    protocol,
    tlsOnly,
    generatedToken,
    frpsToml,
    dockerCommand,
    binaryScript,
    firewallPorts,
  }
}

async function buildStatusSnapshot(extras = {}) {
  const { state, authToken } = await loadState()
  const [daemonStatus, firewallInfo, rawInstances] = await Promise.all([
    callCapability('/capabilities/daemon/status', { profileId: 'frpc' }).catch(() => ({
      running: false,
      lastError: null,
      connectionFingerprint: null,
    })),
    callCapability('/capabilities/host/firewall-status', {}).catch(() => ({
      platform: process.platform,
      runtimeMode: 'desktop',
      hintCommand: null,
      supportsUac: false,
    })),
    callCapability('/capabilities/instances/endpoints', {}).catch(() => []),
  ])

  const instancesRaw = Array.isArray(rawInstances) ? rawInstances : []
  const instanceMap = new Map(instancesRaw.map(inst => [inst.instanceId, inst]))
  const running = Boolean(daemonStatus?.running)
  const desiredFingerprint = computeConnectionFingerprint(state.config, authToken)
  const configDirtyNeedsRestart = Boolean(
    running
    && daemonStatus?.connectionFingerprint
    && daemonStatus.connectionFingerprint !== desiredFingerprint,
  )

  let runtimeProxyMap = new Map()
  let recentLogLines = []
  if (running) {
    const queried = await callCapability('/capabilities/daemon/query', { profileId: 'frpc', subcommand: 'status' }).catch(() => null)
    if (queried && typeof queried === 'object') {
      runtimeProxyMap = parseRuntimeProxyMap(queried.status)
      recentLogLines = Array.isArray(queried.recentLogLines) ? queried.recentLogLines : []
    }
  }

  const probeResult = state.config.serverAddr
    ? await probeTcpServer(state.config.serverAddr, state.config.serverPort)
    : { reachable: null, rttMs: null }

  const proxies = state.proxies.map((proxy) => {
    const inst = instanceMap.get(proxy.instanceId)
    const ep = inst?.endpoints?.find(item => item.id === proxy.portId && item.protocol === proxy.protocol) ?? null
    const proxyName = makeProxyName(proxy.instanceId, proxy.portId, proxy.protocol)
    const requiresPortParity = Boolean(ep?.requiresPortParity)
    const parityMismatch = Boolean(proxy.enabled && requiresPortParity && proxy.remotePort !== proxy.localPort)
    const runtimeEntry = runtimeProxyMap.get(proxyName)
    let runtimeStatus = 'stopped'
    let runtimeError = null
    if (running && proxy.enabled) {
      if (runtimeEntry?.status === 'running') {
        runtimeStatus = 'running'
      }
      else if (runtimeEntry?.status === 'wait start' || runtimeEntry?.status === 'new') {
        runtimeStatus = 'starting'
      }
      else if (runtimeEntry?.err) {
        runtimeStatus = 'error'
        runtimeError = translateFrpError(runtimeEntry.err)
      }
      else if (runtimeEntry) {
        runtimeStatus = runtimeEntry.status.includes('err') ? 'error' : 'starting'
      }
      else {
        runtimeStatus = 'starting'
      }
    }
    const remoteAddress = state.config.serverAddr ? `${state.config.serverAddr}:${proxy.remotePort}` : null
    const isPrimaryGamePort = ep ? (ep.exposure === 'primary' || ep.portPurpose === 'game') : false
    const directAddress = proxy.enabled && isPrimaryGamePort ? remoteAddress : null
    const directCommand = directAddress && inst?.connectTemplate
      ? buildDirectCommand(inst.connectTemplate, state.config.serverAddr, proxy.remotePort)
      : null

    return {
      ...proxy,
      proxyName,
      instanceName: inst?.name ?? proxy.instanceId,
      portLabel: ep?.label ?? `${proxy.protocol.toUpperCase()} ${proxy.localPort}`,
      requiresPortParity,
      parityMismatch,
      runtimeStatus,
      runtimeError,
      remoteAddress,
      directAddress,
      directCommand,
    }
  })

  const instances = instancesRaw.map((inst) => {
    const primaryEp = inst.endpoints?.find(ep => ep.exposure === 'primary') ?? inst.endpoints?.find(ep => ep.exposure !== 'internal') ?? null
    const mappedPrimary = primaryEp
      ? proxies.find(p => p.enabled && p.instanceId === inst.instanceId && p.portId === primaryEp.id)
      : null
    const directAddress = mappedPrimary?.remoteAddress ?? null
    const directCommand = mappedPrimary && state.config.serverAddr
      ? buildDirectCommand(inst.connectTemplate, state.config.serverAddr, mappedPrimary.remotePort)
      : null
    return {
      instanceId: inst.instanceId,
      instanceName: inst.name,
      gameCode: inst.gameCode,
      gameTag: inst.connectTemplate?.gameTag ?? 'gen',
      status: inst.status,
      endpoints: Array.isArray(inst.endpoints) ? inst.endpoints : [],
      connectTemplate: inst.connectTemplate,
      directAddress,
      directCommand,
    }
  })

  // 5 项红绿灯体检
  const recentLogErr = extractRecentFrpErrorFromLogs(recentLogLines)
  const engineCheck = running
    ? (recentLogErr && runtimeProxyMap.size === 0
        ? { id: 'engine', label: '穿透引擎（frpc）', light: 'red', summary: '运行中，但连接服务端异常', suggestion: recentLogErr }
        : { id: 'engine', label: '穿透引擎（frpc）', light: 'green', summary: configDirtyNeedsRestart ? '运行中（连接配置待重启生效）' : '运行中' })
    : {
        id: 'engine',
        label: '穿透引擎（frpc）',
        light: daemonStatus?.lastError ? 'red' : 'unknown',
        summary: daemonStatus?.lastError ? translateFrpError(daemonStatus.lastError) : '未启动',
      }

  const serverCheck = !state.config.serverAddr
    ? { id: 'server', label: 'FRP 服务端连通性', light: 'unknown', summary: '尚未填写服务端地址' }
    : probeResult.reachable === true
      ? {
          id: 'server',
          label: 'FRP 服务端连通性',
          light: probeResult.rttMs !== null && probeResult.rttMs >= 80 ? 'yellow' : 'green',
          summary: `${state.config.serverAddr}:${state.config.serverPort} · ${probeResult.rttMs ?? '-'} ms`,
          suggestion: probeResult.rttMs !== null && probeResult.rttMs >= 80 ? '到服务端延迟偏高，建议选用离玩家更近的国内 BGP 节点。' : undefined,
        }
      : {
          id: 'server',
          label: 'FRP 服务端连通性',
          light: 'red',
          summary: `无法连接 ${state.config.serverAddr}:${state.config.serverPort}`,
          suggestion: '请检查云服务器 frps 是否运行、以及云安全组是否已放行对应端口。',
        }

  const enabledProxies = proxies.filter(p => p.enabled)
  const runningCount = enabledProxies.filter(p => p.runtimeStatus === 'running').length
  const errorProxies = enabledProxies.filter(p => p.runtimeStatus === 'error')
  const proxiesCheck = enabledProxies.length === 0
    ? { id: 'proxies', label: '隧道注册状态', light: 'unknown', summary: '尚未勾选要穿透的游戏端口' }
    : !running
      ? { id: 'proxies', label: '隧道注册状态', light: 'unknown', summary: `已勾选 ${enabledProxies.length} 条端口，等待启动` }
      : errorProxies.length > 0
        ? {
            id: 'proxies',
            label: '隧道注册状态',
            light: 'red',
            summary: `${runningCount}/${enabledProxies.length} 正常，${errorProxies.length} 条报错`,
            suggestion: errorProxies[0].runtimeError || '请检查远程端口是否已被占用。',
          }
        : runningCount === enabledProxies.length
          ? { id: 'proxies', label: '隧道注册状态', light: 'green', summary: `${runningCount}/${enabledProxies.length} 条隧道在线` }
          : { id: 'proxies', label: '隧道注册状态', light: 'yellow', summary: `${runningCount}/${enabledProxies.length} 条已注册，其余同步中…` }

  const mismatchList = enabledProxies.filter(p => p.parityMismatch)
  const parityCheck = enabledProxies.length === 0
    ? { id: 'port-parity', label: '多世界端口一致性', light: 'unknown', summary: '暂无已勾选映射' }
    : mismatchList.length > 0
      ? {
          id: 'port-parity',
          label: '多世界端口一致性',
          light: 'yellow',
          summary: `${mismatchList.length} 条映射内外端口不一致`,
          suggestion: `如 ${mismatchList[0].localPort} → ${mismatchList[0].remotePort}：多世界（DST 洞穴等）内外端口不一致会导致跨分片掉线，建议将实例端口与公网端口对齐。`,
        }
      : { id: 'port-parity', label: '多世界端口一致性', light: 'green', summary: '端口映射一致' }

  const localListeningCount = enabledProxies.filter((p) => {
    const inst = instanceMap.get(p.instanceId)
    const ep = inst?.endpoints?.find(item => item.id === p.portId && item.protocol === p.protocol)
    return Boolean(ep?.listening)
  }).length

  const localCheck = firewallInfo.supportsUac
    ? {
        id: 'local-listen',
        label: '本地监听与防火墙',
        light: enabledProxies.length === 0 ? 'unknown' : (localListeningCount === enabledProxies.length ? 'yellow' : 'red'),
        summary: enabledProxies.length === 0
          ? 'Windows 桌面端可按需一键放行'
          : `${localListeningCount}/${enabledProxies.length} 个本地端口监听中`,
        suggestion: localListeningCount < enabledProxies.length ? '请确认对应游戏实例已启动；若连接超时可点击一键放行防火墙。' : 'Windows 防火墙异常时可点击一键放行。',
        action: { kind: 'open-firewall-uac', label: '一键放行' },
      }
    : {
        id: 'local-listen',
        label: '本地监听与防火墙',
        light: enabledProxies.length === 0 ? 'unknown' : (localListeningCount === enabledProxies.length ? 'green' : 'yellow'),
        summary: enabledProxies.length === 0
          ? (firewallInfo.runtimeMode === 'docker' ? 'Docker 兄弟容器直通回环' : '待勾选实例端口')
          : `${localListeningCount}/${enabledProxies.length} 个本地端口监听中`,
        suggestion: firewallInfo.hintCommand || undefined,
        action: firewallInfo.hintCommand
          ? { kind: 'copy-command', label: '复制命令', payload: firewallInfo.hintCommand }
          : undefined,
      }

  return {
    providerId: pluginId,
    providerKind: 'port-tunnel',
    running,
    config: {
      serverAddr: state.config.serverAddr,
      serverPort: state.config.serverPort,
      tokenConfigured: Boolean(authToken),
      protocol: state.config.protocol,
      tlsEnable: state.config.tlsEnable,
      user: state.config.user,
      metadatas: state.config.metadatas,
    },
    configDirtyNeedsRestart,
    serverReachable: probeResult.reachable,
    serverRttMs: probeResult.rttMs,
    runtimeMode: firewallInfo.runtimeMode || 'desktop',
    checks: [engineCheck, serverCheck, proxiesCheck, parityCheck, localCheck],
    instances,
    proxies,
    lastError: daemonStatus?.lastError ? translateFrpError(daemonStatus.lastError) : recentLogErr,
    ...extras,
    updatedAt: new Date().toISOString(),
  }
}

async function readRequestBody(req) {
  return await new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > 1024 * 1024) {
        reject(new Error('请求体超出上限'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.once('error', reject)
  })
}

function writeJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(payload))
}

async function handleExtRoute(method, subPath, body) {
  if (method === 'GET' && subPath === '/status') {
    return { status: 200, body: { ok: true, data: await buildStatusSnapshot() } }
  }

  if (method === 'PUT' && subPath === '/config') {
    const { state, authToken } = await loadState()
    const nextConfig = sanitizeConfig({ ...state.config, ...(body && typeof body === 'object' ? body : {}) })
    let nextAuthToken = authToken
    if (body?.clearAuthToken === true) {
      nextAuthToken = ''
      await saveAuthToken('')
    }
    else if (typeof body?.authToken === 'string' && body.authToken.length > 0) {
      nextAuthToken = body.authToken.slice(0, 256)
      await saveAuthToken(nextAuthToken)
    }

    const nextState = { ...state, config: nextConfig }
    await saveState(nextState)
    probeCache = { key: '', at: 0, reachable: null, rttMs: null }

    const daemonStatus = await callCapability('/capabilities/daemon/status', { profileId: 'frpc' }).catch(() => ({ running: false }))
    const desiredFp = computeConnectionFingerprint(nextConfig, nextAuthToken)
    const changed = Boolean(daemonStatus?.running && daemonStatus?.connectionFingerprint && daemonStatus.connectionFingerprint !== desiredFp)

    if (changed && body?.applyImmediately === true) {
      const daemonCfg = buildDaemonConfig(nextState, nextAuthToken)
      await callCapability('/capabilities/daemon/start', { profileId: 'frpc', config: daemonCfg })
      return { status: 200, body: { ok: true, data: await buildStatusSnapshot({ restarted: true }) } }
    }
    return { status: 200, body: { ok: true, data: await buildStatusSnapshot({ requiresRestart: changed }) } }
  }

  if (method === 'PUT' && subPath === '/proxies') {
    const { state, authToken } = await loadState()
    const submitted = sanitizeProxies(body?.proxies)
    let nextProxies = submitted
    if (Array.isArray(body?.scopedInstanceIds)) {
      const scopeSet = new Set(body.scopedInstanceIds.map(id => String(id)))
      const preserved = state.proxies.filter(p => !scopeSet.has(p.instanceId))
      if (preserved.length + submitted.length > 64) {
        return { status: 400, body: { ok: false, error: '端口映射总数超过 64 条上限' } }
      }
      nextProxies = sanitizeProxies([...preserved, ...submitted])
    }
    const nextState = { ...state, proxies: nextProxies }
    await saveState(nextState)

    const daemonStatus = await callCapability('/capabilities/daemon/status', { profileId: 'frpc' }).catch(() => ({ running: false }))
    if (!daemonStatus?.running) {
      return { status: 200, body: { ok: true, data: await buildStatusSnapshot() } }
    }
    const enabledCount = nextProxies.filter(p => p.enabled).length
    if (enabledCount === 0) {
      await callCapability('/capabilities/daemon/stop', { profileId: 'frpc' })
      return { status: 200, body: { ok: true, data: await buildStatusSnapshot() } }
    }
    const daemonCfg = buildDaemonConfig(nextState, authToken)
    try {
      await callCapability('/capabilities/daemon/reload', { profileId: 'frpc', config: daemonCfg })
      return { status: 200, body: { ok: true, data: await buildStatusSnapshot({ reloaded: true }) } }
    }
    catch (err) {
      if (err?.data?.requiresRestart) {
        return { status: 200, body: { ok: true, data: await buildStatusSnapshot({ requiresRestart: true }) } }
      }
      throw err
    }
  }

  if (method === 'POST' && subPath === '/start') {
    const { state, authToken } = await loadState()
    const daemonCfg = buildDaemonConfig(state, authToken)
    await callCapability('/capabilities/daemon/start', { profileId: 'frpc', config: daemonCfg })
    await saveState({ ...state, appliedConnectionFingerprint: computeConnectionFingerprint(state.config, authToken) })
    return { status: 200, body: { ok: true, data: await buildStatusSnapshot() } }
  }

  if (method === 'POST' && subPath === '/stop') {
    await callCapability('/capabilities/daemon/stop', { profileId: 'frpc' })
    return { status: 200, body: { ok: true, data: await buildStatusSnapshot() } }
  }

  if (method === 'POST' && subPath === '/reload') {
    const { state, authToken } = await loadState()
    const daemonCfg = buildDaemonConfig(state, authToken)
    try {
      await callCapability('/capabilities/daemon/reload', { profileId: 'frpc', config: daemonCfg })
      return { status: 200, body: { ok: true, data: await buildStatusSnapshot({ reloaded: true }) } }
    }
    catch (err) {
      if (err?.data?.requiresRestart) {
        await callCapability('/capabilities/daemon/start', { profileId: 'frpc', config: daemonCfg })
        return { status: 200, body: { ok: true, data: await buildStatusSnapshot({ restarted: true }) } }
      }
      throw err
    }
  }

  if (method === 'POST' && subPath === '/parse-toml') {
    const rawToml = typeof body?.rawToml === 'string' ? body.rawToml : ''
    if (!rawToml.trim()) {
      return { status: 400, body: { ok: false, error: '请粘贴 frpc.toml 内容' } }
    }
    return { status: 200, body: { ok: true, data: parseFrpcTomlWhitelist(rawToml) } }
  }

  if (method === 'POST' && subPath === '/frps-wizard') {
    const { state } = await loadState()
    return { status: 200, body: { ok: true, data: buildFrpsWizardResult(body, state) } }
  }

  return { status: 404, body: { ok: false, error: `未知 FRP 路由：${method} ${subPath}` } }
}

async function startServer() {
  callbackServer = http.createServer(async (req, res) => {
    const provided = String(req.headers['x-bsp-callback-secret'] || '')
    if (!safeEqual(callbackSecret, provided)) {
      writeJson(res, 403, { ok: false, error: '回调密钥无效' })
      return
    }
    const method = String(req.method || 'GET').toUpperCase()
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1')
    const pathname = parsedUrl.pathname

    try {
      if (method === 'POST' && pathname === '/__bsp/config-updated') {
        writeJson(res, 200, { ok: true })
        return
      }
      if (pathname.startsWith('/__bsp/ext/')) {
        const subPath = pathname.slice('/__bsp/ext'.length) || '/'
        const rawBody = ['GET', 'HEAD', 'OPTIONS'].includes(method) ? '' : await readRequestBody(req)
        let body = {}
        if (rawBody) {
          try { body = JSON.parse(rawBody) } catch { body = {} }
        }
        const out = await handleExtRoute(method, subPath, body)
        writeJson(res, out.status, out.body)
        return
      }
      writeJson(res, 404, { ok: false, error: '未知回调端点' })
    }
    catch (error) {
      log(`处理请求异常：${error instanceof Error ? error.message : String(error)}`)
      writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  })

  await new Promise((resolve, reject) => {
    callbackServer.once('error', reject)
    callbackServer.listen(0, '127.0.0.1', resolve)
  })
  const addr = callbackServer.address()
  if (!addr || typeof addr === 'string') {
    throw new Error('插件回调服务监听失败')
  }
  await callCapability('/capabilities/runtime/register-callback', {
    port: addr.port,
    secret: callbackSecret,
  })
  log(`已就绪，回环端口 ${addr.port}`)
}

async function main() {
  if (!baseUrl || !token) {
    log('缺少宿主注入的环境变量，请由面板启动')
    process.exitCode = 1
    return
  }
  await startServer()
  await loadState().catch(() => {})
}

function shutdown() {
  if (callbackServer) {
    callbackServer.close(() => {
      process.exitCode = 0
    })
    callbackServer = null
    return
  }
  process.exitCode = 0
}

process.once('SIGTERM', shutdown)
process.once('SIGINT', shutdown)

main().catch((error) => {
  log(`启动失败：${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
