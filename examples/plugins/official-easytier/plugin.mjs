#!/usr/bin/env node
/**
 * 官方随包插件：外网联机（EasyTier）
 *
 * - 零外部 npm 依赖，仅使用 Node.js 内置模块并通过宿主能力服务通信；
 * - 宿主机级单进程：通过受控 daemon:managed-binary 能力拉起 easytier-core；
 * - 零中心服务器房间码：12 位 Crockford Base32 短码 / 自建节点 BSP1- 紧凑邀请码 + HKDF-SHA256 派生。
 */
import { hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto'
import dgram from 'node:dgram'
import http from 'node:http'
import net from 'node:net'
import process from 'node:process'

const pluginId = (process.env.BSP_PLUGIN_ID ?? process.env.GSH_PLUGIN_ID ?? 'official-easytier').trim()
const baseUrl = (process.env.BSP_CAPABILITY_URL ?? process.env.GSH_CAPABILITY_URL ?? '').trim()
const token = (process.env.BSP_PLUGIN_TOKEN ?? process.env.GSH_PLUGIN_TOKEN ?? '').trim()

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const ROOM_CODE_VERSION = 1
const EASYTIER_PUBLIC_PEER_POOLS = [
  ['tcp://public.easytier.top:11010'],
  ['tcp://public.easytier.cn:11010'],
]
const KV_STATE_KEY = 'state'

const NAT_LABELS = {
  OpenInternet: { label: '公网直通（极易直连）', light: 'green', suggestion: '网络环境理想，好友可优先建立 P2P 直连。' },
  FullCone: { label: '全锥形 NAT（易直连）', light: 'green', suggestion: '打洞成功率高，推荐保持 P2P 直连。' },
  Restricted: { label: '受限锥形 NAT（较易直连）', light: 'green', suggestion: '大多数情况下可顺利完成 P2P 打洞。' },
  PortRestricted: { label: '端口受限锥形 NAT（可直连）', light: 'green', suggestion: '常见家用宽带类型，通常可与锥形网络好友直连。' },
  Symmetric: { label: '对称型 NAT（打洞较难）', light: 'yellow', suggestion: '若好友也是对称型 NAT，可能走中继转发；延迟偏高时可配置自建 BGP 中继或二期 FRP。' },
  SymUdpFirewall: { label: '对称 UDP 防火墙（打洞受限）', light: 'yellow', suggestion: 'UDP 穿透受限，建议开启「延迟优先」或填写自建 BGP 中继节点。' },
  Unknown: { label: '检测中 / 未知', light: 'unknown', suggestion: '等待 STUN 探测完成，稍后刷新查看。' },
}

const callbackSecret = randomBytes(24).toString('hex')
let callbackServer = null
let cachedState = null
let forwardingRestartLock = false
let guestForwardTargetKey = ''

function log(message) {
  console.log(`[${new Date().toISOString()}] [${pluginId}] ${message}`)
}

function safeEqual(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string') return false
  if (expected.length !== actual.length) return false
  return timingSafeEqual(Buffer.from(expected), Buffer.from(actual))
}

function computeCrc8(bytes) {
  let crc = 0
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i]
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 0x80) !== 0 ? (((crc << 1) ^ 0x07) & 0xFF) : ((crc << 1) & 0xFF)
    }
  }
  return crc & 0xFF
}

function normalizeRoomCodeText(raw) {
  return String(raw || '')
    .replace(/[\s_-]+/g, '')
    .toUpperCase()
    .replace(/[IL]/g, '1')
    .replace(/O/g, '0')
}

function formatRoomCode(raw) {
  const clean = normalizeRoomCodeText(raw)
  if (clean.length !== 12) return String(raw || '').trim()
  return `${clean.slice(0, 4)} ${clean.slice(4, 8)} ${clean.slice(8, 12)}`
}

function hexToBytes(hex) {
  const clean = String(hex || '').trim().toLowerCase()
  if (!clean || clean.length % 2 !== 0 || !/^[0-9a-f]+$/.test(clean)) return null
  return new Uint8Array(Buffer.from(clean, 'hex'))
}

function encodeRoomCode(seedBytes, poolIdx = 0) {
  const header = ((ROOM_CODE_VERSION & 0b11) << 2) | (poolIdx & 0b11)
  const crcInput = new Uint8Array(7)
  crcInput[0] = header
  crcInput.set(seedBytes, 1)
  const crc = computeCrc8(crcInput)

  let packed = BigInt(header)
  for (let i = 0; i < 6; i += 1) {
    packed = (packed << 8n) | BigInt(seedBytes[i])
  }
  packed = (packed << 8n) | BigInt(crc)

  let chars = ''
  for (let shift = 55; shift >= 0; shift -= 5) {
    chars += CROCKFORD_ALPHABET[Number((packed >> BigInt(shift)) & 0x1Fn)]
  }
  return chars
}

function decodeRoomCode(raw) {
  const normalized = normalizeRoomCodeText(raw)
  if (normalized.length !== 12) return null
  let packed = 0n
  for (let i = 0; i < 12; i += 1) {
    const idx = CROCKFORD_ALPHABET.indexOf(normalized[i])
    if (idx < 0) return null
    packed = (packed << 5n) | BigInt(idx)
  }
  const crc = Number(packed & 0xFFn)
  const body = packed >> 8n
  const seedBytes = new Uint8Array(6)
  for (let i = 5; i >= 0; i -= 1) {
    seedBytes[i] = Number((body >> BigInt((5 - i) * 8)) & 0xFFn)
  }
  const header = Number((body >> 48n) & 0x0Fn)
  const version = (header >> 2) & 0b11
  const poolIdx = header & 0b11
  if (version !== ROOM_CODE_VERSION) return null
  const crcInput = new Uint8Array(7)
  crcInput[0] = header
  crcInput.set(seedBytes, 1)
  if (computeCrc8(crcInput) !== crc) return null
  return {
    kind: 'room-code',
    version,
    poolIdx,
    seedBytes,
    seedHex: Buffer.from(seedBytes).toString('hex'),
    code: normalized,
    formattedCode: formatRoomCode(normalized),
  }
}

function encodeCompactInviteCode(payload) {
  const body = {
    v: 1,
    s: String(payload.s).trim().toLowerCase(),
    p: payload.p.map(item => String(item).trim()).filter(Boolean),
    ...(payload.m ? { m: payload.m } : {}),
    ...(payload.r !== undefined ? { r: Boolean(payload.r) } : {}),
    ...(payload.c !== undefined && payload.c !== null ? { c: payload.c } : {}),
    ...(payload.g ? { g: payload.g } : {}),
    ...(payload.pt !== undefined && payload.pt !== null ? { pt: payload.pt } : {}),
  }
  const jsonText = JSON.stringify(body)
  const crcHex = computeCrc8(Buffer.from(jsonText, 'utf8')).toString(16).padStart(2, '0')
  return `BSP1-${Buffer.from(jsonText, 'utf8').toString('base64url')}-${crcHex}`
}

function decodeCompactInviteCode(raw) {
  const trimmed = String(raw || '').trim()
  const match = /^BSP1-([A-Za-z0-9_-]+)-([0-9a-fA-F]{2})$/.exec(trimmed)
  if (!match) return null
  let jsonText
  try {
    jsonText = Buffer.from(match[1], 'base64url').toString('utf8')
  }
  catch {
    return null
  }
  const expectedCrc = computeCrc8(Buffer.from(jsonText, 'utf8')).toString(16).padStart(2, '0')
  if (expectedCrc !== match[2].toLowerCase()) return null
  try {
    const parsed = JSON.parse(jsonText)
    if (parsed.v !== 1 || typeof parsed.s !== 'string' || !Array.isArray(parsed.p) || parsed.p.length === 0) return null
    const seedBytes = hexToBytes(parsed.s)
    if (!seedBytes || seedBytes.length < 6) return null
    const peers = parsed.p.filter(item => typeof item === 'string' && /^(?:tcp|udp|ws|wss|wg|quic):\/\/[^\s"']+$/i.test(item.trim()))
    if (peers.length === 0 || peers.length !== parsed.p.length) return null
    return {
      kind: 'invite-code',
      payload: {
        v: 1,
        s: parsed.s.toLowerCase(),
        p: peers.map(item => item.trim()),
        m: parsed.m === 'tun' || parsed.m === 'no-tun' ? parsed.m : undefined,
        r: typeof parsed.r === 'boolean' ? parsed.r : undefined,
        c: typeof parsed.c === 'number' && Number.isInteger(parsed.c) && parsed.c >= 1 && parsed.c <= 253 ? parsed.c : undefined,
        g: typeof parsed.g === 'string' && parsed.g.trim() ? parsed.g.trim().slice(0, 16) : undefined,
        pt: typeof parsed.pt === 'number' && Number.isInteger(parsed.pt) && parsed.pt >= 1 && parsed.pt <= 65535 ? parsed.pt : undefined,
      },
      seedBytes,
      seedHex: Buffer.from(seedBytes).toString('hex'),
      code: trimmed,
      formattedCode: trimmed,
    }
  }
  catch {
    return null
  }
}

function extractJoinCode(rawText) {
  const text = String(rawText || '').trim()
  if (!text) return null
  const invites = text.match(/BSP1-[A-Za-z0-9_-]+-[0-9a-fA-F]{2}/g)
  if (invites) {
    for (const candidate of invites) {
      const decoded = decodeCompactInviteCode(candidate)
      if (decoded) return decoded
    }
  }
  const direct = decodeRoomCode(text)
  if (direct) return direct
  const re = /(?:^|[^A-Za-z0-9])([A-Za-z0-9]{4}[\s-]?[A-Za-z0-9]{4}[\s-]?[A-Za-z0-9]{4})(?=$|[^A-Za-z0-9])/g
  let match
  while ((match = re.exec(text)) !== null) {
    const decoded = decodeRoomCode(match[1])
    if (decoded) return decoded
  }
  return null
}

function deriveEasyTierIdentityFromSeed(seedBytes, customSubnetOctet = null) {
  const salt = Buffer.from('bsp-easytier-room-v1', 'utf8')
  const nameKey = Buffer.from(hkdfSync('sha256', seedBytes, salt, Buffer.from('network-name', 'utf8'), 6))
  const secretKey = Buffer.from(hkdfSync('sha256', seedBytes, salt, Buffer.from('network-secret', 'utf8'), 24))
  const subnetByte = Buffer.from(hkdfSync('sha256', seedBytes, salt, Buffer.from('subnet-octet', 'utf8'), 1))[0]
  const subnetOctet = (typeof customSubnetOctet === 'number' && Number.isInteger(customSubnetOctet) && customSubnetOctet >= 1 && customSubnetOctet <= 253)
    ? customSubnetOctet
    : (10 + (subnetByte % 230))
  return {
    networkName: `bsp-${nameKey.toString('hex')}`,
    networkSecret: secretKey.toString('base64url'),
    subnetOctet,
    hostVirtualIp: `10.144.${subnetOctet}.1`,
  }
}

function buildHostHostnameTag(mode, gameTag, primaryPort, extraPortCount) {
  const modeChar = mode === 'tun' ? 't' : 'n'
  const safeTag = String(gameTag || 'gen').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) || 'gen'
  const port = Math.min(65535, Math.max(1, Math.floor(primaryPort || 10999)))
  const extra = Math.max(0, Math.floor(extraPortCount || 0))
  return (extra > 0 ? `bsph1-${modeChar}-${safeTag}-${port}-${extra}` : `bsph1-${modeChar}-${safeTag}-${port}`).slice(0, 63)
}

function parseHostHostnameTag(hostname) {
  const match = /^bsph1-([tn])-([a-z0-9]{1,12})-(\d{1,5})(?:-(\d{1,3}))?$/i.exec(String(hostname || '').trim())
  if (!match) return null
  const primaryPort = Number.parseInt(match[3], 10)
  if (!Number.isInteger(primaryPort) || primaryPort < 1 || primaryPort > 65535) return null
  const extraPortCount = match[4] ? Number.parseInt(match[4], 10) : 0
  return {
    mode: match[1].toLowerCase() === 't' ? 'tun' : 'no-tun',
    gameTag: match[2].toLowerCase(),
    primaryPort,
    extraPortCount: Number.isFinite(extraPortCount) && extraPortCount >= 0 ? extraPortCount : 0,
  }
}

function buildBeginnerInviteText({ roomName, formattedCode, isCustomNodes }) {
  const title = roomName && String(roomName).trim() ? `「${String(roomName).trim()}」` : '联机房间'
  const label = isCustomNodes ? '邀请码' : '房间码'
  return [
    `来一起玩${title}！`,
    `${label}：${formattedCode}`,
    '打开 BubbleSharkPanel 桌面端，点「加入朋友」粘贴上面整段文字即可一键加入。',
  ].join('\n')
}

function buildDirectCommand(gameTag, host, port, hasPassword = false) {
  if (!host || !port) return null
  if (gameTag === 'dst') {
    const safeHost = String(host).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    return hasPassword ? `c_connect("${safeHost}", ${port}, "<密码>")` : `c_connect("${safeHost}", ${port})`
  }
  return `${host}:${port}`
}

function formatBytesText(bytes) {
  const num = Number(bytes)
  if (!Number.isFinite(num) || num <= 0) return '0 B'
  if (num < 1024) return `${Math.round(num)} B`
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`
  return `${(num / 1024 / 1024).toFixed(1)} MB`
}

function parseMetricNumber(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw !== 'string') return null
  const clean = raw.replace(/%/g, '').trim()
  if (!clean || clean === '-') return null
  const parsed = Number.parseFloat(clean)
  return Number.isFinite(parsed) ? parsed : null
}

function stripCidr(raw) {
  return String(raw || '').split('/')[0].trim()
}

function sanitizeConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const customPeers = Array.isArray(input.customPeers)
    ? input.customPeers
        .map(item => String(item || '').trim())
        .filter(item => /^(?:tcp|udp|ws|wss|wg|quic):\/\/[^\s"']+$/i.test(item))
        .slice(0, 12)
    : []
  const octet = Number(input.customSubnetOctet)
  return {
    latencyFirst: typeof input.latencyFirst === 'boolean' ? input.latencyFirst : true,
    disableP2p: typeof input.disableP2p === 'boolean' ? input.disableP2p : false,
    preferredMode: input.preferredMode === 'tun' ? 'tun' : 'no-tun',
    customPeers,
    customSubnetOctet: Number.isInteger(octet) && octet >= 1 && octet <= 253 ? octet : null,
  }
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
    throw err
  }
  return payload.data
}

async function loadState() {
  if (cachedState) return cachedState
  const res = await callCapability('/capabilities/kv/get', { key: KV_STATE_KEY }).catch(() => ({ value: null }))
  const raw = res?.value && typeof res.value === 'object' ? res.value : {}
  const seedHex = (typeof raw.roomSeedHex === 'string' && hexToBytes(raw.roomSeedHex)?.length === 6)
    ? raw.roomSeedHex.toLowerCase()
    : randomBytes(6).toString('hex')
  cachedState = {
    role: raw.role === 'host' || raw.role === 'guest' ? raw.role : null,
    roomSeedHex: seedHex,
    poolIdx: Number.isInteger(raw.poolIdx) && raw.poolIdx >= 0 && raw.poolIdx <= 1 ? raw.poolIdx : 0,
    config: sanitizeConfig(raw.config),
    guestSession: raw.guestSession && typeof raw.guestSession === 'object' ? raw.guestSession : null,
  }
  if (cachedState.roomSeedHex !== raw.roomSeedHex) {
    await saveState(cachedState).catch(() => {})
  }
  return cachedState
}

async function saveState(next) {
  cachedState = next
  await callCapability('/capabilities/kv/set', { key: KV_STATE_KEY, value: next })
}

async function pickFreePort(preferredPort) {
  const checkTcp = port => new Promise((resolve) => {
    const srv = net.createServer()
    srv.once('error', () => resolve(null))
    srv.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
      const addr = srv.address()
      const chosen = typeof addr === 'object' && addr ? addr.port : null
      srv.close(() => resolve(chosen))
    })
  })
  const checkUdp = port => new Promise((resolve) => {
    const sock = dgram.createSocket('udp4')
    sock.once('error', () => {
      try { sock.close() } catch {}
      resolve(false)
    })
    sock.bind(port, '127.0.0.1', () => {
      try { sock.close() } catch {}
      resolve(true)
    })
  })
  if (preferredPort && Number.isInteger(preferredPort) && preferredPort >= 1024 && preferredPort <= 65535) {
    const okTcp = await checkTcp(preferredPort)
    const okUdp = okTcp ? await checkUdp(preferredPort) : false
    if (okTcp && okUdp) return preferredPort
  }
  for (let i = 0; i < 6; i += 1) {
    const candidate = await checkTcp(0)
    if (candidate && await checkUdp(candidate)) return candidate
  }
  return (await checkTcp(0)) || 10999
}

async function selectHostInstance() {
  const instances = await callCapability('/capabilities/instances/endpoints', {}).catch(() => [])
  if (!Array.isArray(instances) || instances.length === 0) return null
  return instances.find(item => item.status === 'running') ?? instances[0]
}

function resolveEffectivePeers(state) {
  if (state.config.customPeers.length > 0) {
    return { peers: state.config.customPeers, isCustomNodes: true }
  }
  return {
    peers: EASYTIER_PUBLIC_PEER_POOLS[state.poolIdx] ?? EASYTIER_PUBLIC_PEER_POOLS[0],
    isCustomNodes: false,
  }
}

async function startHostDaemon(state) {
  const instance = await selectHostInstance()
  const endpoints = Array.isArray(instance?.endpoints) ? instance.endpoints : []
  const primaryEp = endpoints.find(ep => ep.exposure === 'primary') ?? endpoints.find(ep => ep.exposure !== 'internal') ?? null
  const primaryPort = primaryEp?.port ?? instance?.connectTemplate?.primaryPort ?? 10999
  const extraPortCount = endpoints.filter(ep => ep.exposure === 'secondary').length
  const gameTag = instance?.connectTemplate?.gameTag ?? 'gen'

  const seedBytes = hexToBytes(state.roomSeedHex)
  const identity = deriveEasyTierIdentityFromSeed(seedBytes, state.config.customSubnetOctet)
  const { peers } = resolveEffectivePeers(state)
  const useNoTun = state.config.preferredMode !== 'tun'
  const hostname = buildHostHostnameTag(useNoTun ? 'no-tun' : 'tun', gameTag, primaryPort, extraPortCount)

  // Phase 0 实证结论：纯虚拟 IP 直通不加 proxy_network / mapped_cidr，no_tun+use_smoltcp 下 UDP/TCP 全通
  const daemonStatus = await callCapability('/capabilities/daemon/start', {
    profileId: 'easytier',
    config: {
      instanceName: 'bsp-easytier',
      hostname,
      ipv4: `${identity.hostVirtualIp}/24`,
      dhcp: false,
      networkName: identity.networkName,
      networkSecret: identity.networkSecret,
      peers,
      listeners: [],
      noTun: useNoTun,
      useSmoltcp: true,
      latencyFirst: state.config.latencyFirst,
      disableP2p: state.config.disableP2p,
      proxyNetworks: [],
      portForwards: [],
    },
  })

  guestForwardTargetKey = ''
  const nextState = { ...state, role: 'host', guestSession: null }
  await saveState(nextState)
  return { daemonStatus, identity, instance, primaryPort }
}

async function startGuestDaemon(state, guestSession, forwardTarget = null) {
  const seedBytes = hexToBytes(guestSession.seedHex)
  const identity = deriveEasyTierIdentityFromSeed(seedBytes, guestSession.customSubnetOctet ?? null)
  const useNoTun = guestSession.preferredMode !== 'tun'
  const guestOctet = guestSession.guestOctet || (20 + (randomBytes(1)[0] % 220))
  const guestIp = `10.144.${identity.subnetOctet}.${guestOctet}/24`
  const portForwards = []
  let localForwardPort = null

  if (useNoTun && forwardTarget?.hostIp && forwardTarget?.hostPort) {
    localForwardPort = guestSession.localForwardPort || await pickFreePort(forwardTarget.hostPort)
    portForwards.push(
      { bindAddr: `127.0.0.1:${localForwardPort}`, dstAddr: `${forwardTarget.hostIp}:${forwardTarget.hostPort}`, proto: 'udp' },
      { bindAddr: `127.0.0.1:${localForwardPort}`, dstAddr: `${forwardTarget.hostIp}:${forwardTarget.hostPort}`, proto: 'tcp' },
    )
  }

  const daemonStatus = await callCapability('/capabilities/daemon/start', {
    profileId: 'easytier',
    config: {
      instanceName: 'bsp-easytier',
      hostname: `bspg-${guestOctet}`,
      ipv4: guestIp,
      dhcp: false,
      networkName: identity.networkName,
      networkSecret: identity.networkSecret,
      peers: guestSession.peers,
      listeners: [],
      noTun: useNoTun,
      useSmoltcp: true,
      latencyFirst: state.config.latencyFirst,
      disableP2p: Boolean(guestSession.disableP2p),
      proxyNetworks: [],
      portForwards,
    },
  })

  const updatedSession = {
    ...guestSession,
    guestOctet,
    forwardedHostIp: forwardTarget?.hostIp ?? guestSession.forwardedHostIp ?? null,
    forwardedPort: forwardTarget?.hostPort ?? guestSession.forwardedPort ?? null,
    localForwardPort: localForwardPort ?? guestSession.localForwardPort ?? null,
  }
  guestForwardTargetKey = (forwardTarget?.hostIp && forwardTarget?.hostPort)
    ? `${forwardTarget.hostIp}:${forwardTarget.hostPort}`
    : ''
  await saveState({ ...state, role: 'guest', guestSession: updatedSession })
  return { daemonStatus, guestSession: updatedSession }
}

function buildSharePayload(state, primaryInstance, virtualIp, effectiveMode) {
  const seedBytes = hexToBytes(state.roomSeedHex)
  const { peers, isCustomNodes } = resolveEffectivePeers(state)
  const identity = deriveEasyTierIdentityFromSeed(seedBytes, state.config.customSubnetOctet)
  const endpoints = Array.isArray(primaryInstance?.endpoints) ? primaryInstance.endpoints : []
  const primaryEp = endpoints.find(ep => ep.exposure === 'primary') ?? endpoints.find(ep => ep.exposure !== 'internal') ?? null
  const primaryPort = primaryEp?.port ?? primaryInstance?.connectTemplate?.primaryPort ?? null
  const gameTag = primaryInstance?.connectTemplate?.gameTag ?? 'gen'
  const hasPassword = Boolean(primaryInstance?.connectTemplate?.hasPassword)
  const connectIp = virtualIp || identity.hostVirtualIp

  let code
  let formattedCode
  let format
  if (isCustomNodes) {
    format = 'invite-code'
    code = encodeCompactInviteCode({
      v: 1,
      s: state.roomSeedHex,
      p: peers,
      m: effectiveMode,
      r: state.config.disableP2p,
      c: state.config.customSubnetOctet ?? undefined,
      g: gameTag,
      pt: primaryPort ?? undefined,
    })
    formattedCode = code
  }
  else {
    format = 'room-code'
    code = encodeRoomCode(seedBytes, state.poolIdx)
    formattedCode = formatRoomCode(code)
  }

  return {
    format,
    code,
    formattedCode,
    beginnerInviteText: buildBeginnerInviteText({
      roomName: primaryInstance?.name ?? null,
      formattedCode,
      isCustomNodes,
    }),
    roomName: primaryInstance?.name ?? null,
    virtualIp: connectIp,
    connectIp,
    primaryPort,
    directCommand: buildDirectCommand(gameTag, connectIp, primaryPort, hasPassword),
    isCustomNodes,
    nativeEasyTier: {
      networkName: identity.networkName,
      networkSecret: identity.networkSecret,
      peers,
      virtualIp: connectIp,
      connectIp,
      port: primaryPort,
    },
  }
}

function buildPeerMetrics(rawPeers) {
  if (!Array.isArray(rawPeers)) return []
  return rawPeers
    .filter(item => item && typeof item === 'object' && String(item.cost || '').toLowerCase() !== 'local')
    .map((item) => {
      const costRaw = String(item.cost || '').toLowerCase()
      const routeKind = costRaw === 'p2p' ? 'p2p' : costRaw === 'relay' ? 'relay' : 'unknown'
      const hostname = String(item.hostname || '')
      const hostMeta = parseHostHostnameTag(hostname)
      return {
        peerId: String(item.id ?? item.peer_id ?? ''),
        hostname,
        virtualIp: stripCidr(item.ipv4),
        routeKind,
        latencyMs: parseMetricNumber(item.lat_ms),
        packetLossPct: parseMetricNumber(item.loss_rate),
        natType: item.nat_type ? String(item.nat_type) : undefined,
        tunnelProto: item.tunnel_proto ? String(item.tunnel_proto) : undefined,
        rxBytesText: formatBytesText(item.rx_bytes),
        txBytesText: formatBytesText(item.tx_bytes),
        isHost: Boolean(hostMeta),
        proxyTargetIp: null,
        hostMeta,
      }
    })
}

async function buildStatusSnapshot() {
  const state = await loadState()
  const [daemonStatus, firewallInfo, primaryInstance] = await Promise.all([
    callCapability('/capabilities/daemon/status', { profileId: 'easytier' }).catch(() => ({
      running: false,
      mode: state.config.preferredMode,
      tunAvailable: false,
      lastError: null,
    })),
    callCapability('/capabilities/host/firewall-status', {}).catch(() => ({
      platform: process.platform,
      runtimeMode: 'desktop',
      hintCommand: null,
      supportsUac: false,
    })),
    selectHostInstance(),
  ])

  const running = Boolean(daemonStatus?.running)
  const effectiveMode = running ? (daemonStatus?.mode || state.config.preferredMode) : state.config.preferredMode
  let nodeInfo = null
  let peers = []

  if (running) {
    const [nodeRes, peerRes] = await Promise.all([
      callCapability('/capabilities/daemon/query', { profileId: 'easytier', subcommand: 'node' }).catch(() => null),
      callCapability('/capabilities/daemon/query', { profileId: 'easytier', subcommand: 'peer' }).catch(() => []),
    ])
    nodeInfo = nodeRes && typeof nodeRes === 'object' ? nodeRes : null
    peers = buildPeerMetrics(peerRes)
  }

  const virtualIp = stripCidr(nodeInfo?.ipv4_addr) || null
  const natType = nodeInfo?.stun_info?.udp_nat_type ? String(nodeInfo.stun_info.udp_nat_type) : null
  const natInfo = natType ? (NAT_LABELS[natType] ?? { label: natType, light: 'unknown', suggestion: '等待更多探测结果。' }) : NAT_LABELS.Unknown
  const { isCustomNodes } = resolveEffectivePeers(state)

  // 朋友端无 TUN 自动发现 bsph1- 房主并建立本地端口转发
  let guestConnection = null
  if (state.role === 'guest' && state.guestSession) {
    const hostPeer = peers.find(item => item.hostMeta && item.virtualIp) ?? peers.find(item => item.virtualIp.endsWith('.1')) ?? null
    const hostIp = hostPeer?.virtualIp || state.guestSession.forwardedHostIp || null
    const hostPort = hostPeer?.hostMeta?.primaryPort || state.guestSession.forwardedPort || null
    const gameTag = hostPeer?.hostMeta?.gameTag || state.guestSession.gameTag || 'gen'

    if (running && effectiveMode === 'no-tun' && hostIp && hostPort) {
      const targetKey = `${hostIp}:${hostPort}`
      if (targetKey !== guestForwardTargetKey && !forwardingRestartLock) {
        forwardingRestartLock = true
        void startGuestDaemon(state, { ...state.guestSession, gameTag }, { hostIp, hostPort })
          .catch(err => log(`自动绑定端口转发失败：${err.message}`))
          .finally(() => {
            forwardingRestartLock = false
          })
      }
    }

    const activeLocalPort = effectiveMode === 'no-tun' ? (state.guestSession.localForwardPort || null) : null
    const connectHost = effectiveMode === 'no-tun'
      ? (activeLocalPort ? '127.0.0.1' : null)
      : hostIp
    const connectPort = effectiveMode === 'no-tun' ? activeLocalPort : hostPort

    guestConnection = {
      roomCodeFormatted: state.guestSession.formattedCode || null,
      hostPeerId: hostPeer?.peerId || null,
      hostHostname: hostPeer?.hostname || null,
      hostConnectIp: hostIp,
      hostPort,
      gameTag,
      routeKind: hostPeer?.routeKind || 'unknown',
      latencyMs: hostPeer?.latencyMs ?? null,
      packetLossPct: hostPeer?.packetLossPct ?? null,
      localForwardPort: activeLocalPort,
      directAddress: connectHost && connectPort ? `${connectHost}:${connectPort}` : null,
      directCommand: connectHost && connectPort ? buildDirectCommand(gameTag, connectHost, connectPort, false) : null,
    }
  }

  // 4 项基础红绿灯体检
  const endpoints = Array.isArray(primaryInstance?.endpoints) ? primaryInstance.endpoints : []
  const exposedEndpoints = endpoints.filter(ep => ep.exposure !== 'internal')
  const listeningCount = exposedEndpoints.filter(ep => ep.listening).length
  const engineCheck = running
    ? (virtualIp
        ? { id: 'engine', label: '组网引擎与虚拟 IP', light: 'green', summary: `运行中 · ${virtualIp}` }
        : { id: 'engine', label: '组网引擎与虚拟 IP', light: 'yellow', summary: '已启动，正在分配虚拟 IP' })
    : {
        id: 'engine',
        label: '组网引擎与虚拟 IP',
        light: 'unknown',
        summary: daemonStatus?.lastError ? `未运行（${daemonStatus.lastError}）` : '未启动',
      }

  const natCheck = {
    id: 'nat',
    label: '本机 NAT 类型',
    light: running ? natInfo.light : 'unknown',
    summary: running ? natInfo.label : '启动组网后自动检测',
    suggestion: running ? natInfo.suggestion : undefined,
  }

  const portsCheck = state.role === 'guest'
    ? {
        id: 'ports',
        label: '本地转发端口',
        light: guestConnection?.localForwardPort || (running && effectiveMode === 'tun') ? 'green' : (running ? 'yellow' : 'unknown'),
        summary: effectiveMode === 'tun'
          ? 'TUN 模式直连房主虚拟 IP'
          : (guestConnection?.localForwardPort ? `已映射 127.0.0.1:${guestConnection.localForwardPort}` : '等待发现房主端口'),
      }
    : exposedEndpoints.length === 0
      ? { id: 'ports', label: '实例端口监听', light: 'unknown', summary: '尚未检测到游戏实例端口' }
      : listeningCount === exposedEndpoints.length
        ? { id: 'ports', label: '实例端口监听', light: 'green', summary: `${listeningCount}/${exposedEndpoints.length} 个端口监听中` }
        : listeningCount > 0
          ? { id: 'ports', label: '实例端口监听', light: 'yellow', summary: `${listeningCount}/${exposedEndpoints.length} 个端口监听中`, suggestion: '部分端口未就绪，请检查实例是否完整启动。' }
          : { id: 'ports', label: '实例端口监听', light: 'red', summary: '游戏端口未监听', suggestion: '请先启动游戏实例，好友才能进入。' }

  const firewallCheck = firewallInfo.supportsUac
    ? {
        id: 'firewall',
        label: '宿主机防火墙',
        light: 'yellow',
        summary: 'Windows 桌面端可按需一键放行',
        suggestion: '好友连接超时或无法进服时，点击放行当前实例游戏端口。',
        action: { kind: 'open-firewall-uac', label: '一键放行' },
      }
    : {
        id: 'firewall',
        label: '宿主机防火墙',
        light: firewallInfo.runtimeMode === 'docker' ? 'green' : 'yellow',
        summary: firewallInfo.runtimeMode === 'docker' ? 'Docker host 网络直通' : '请确认已放行游戏端口',
        suggestion: firewallInfo.hintCommand || undefined,
        action: firewallInfo.hintCommand
          ? { kind: 'copy-command', label: '复制放行命令', payload: firewallInfo.hintCommand }
          : undefined,
      }

  let diagnosisHint = null
  if (running && peers.length > 0) {
    const worstLatency = Math.max(...peers.map(item => item.latencyMs ?? 0))
    const worstLoss = Math.max(...peers.map(item => item.packetLossPct ?? 0))
    if (worstLatency >= 120 || worstLoss >= 2) {
      diagnosisHint = {
        level: 'network_issue',
        message: '检测到好友链路延迟偏高或丢包，建议确认已开启「延迟优先」、配置自建 BGP 中继，或考虑二期 FRP 内网穿透。',
      }
    }
    else {
      diagnosisHint = {
        level: 'check_compute_or_mod',
        message: '当前网络链路指标正常；若游戏内仍卡顿，建议前往 AI 日志诊断或内存守卫排查算力与 Mod。',
      }
    }
  }
  else if (running) {
    diagnosisHint = {
      level: 'ok',
      message: state.role === 'guest' ? '已接入虚拟网络，正在等待房主节点响应…' : '房间已就绪，把房间码发给好友即可入网。',
    }
  }

  const roomCodePreview = state.role === 'guest' && state.guestSession?.formattedCode
    ? state.guestSession.formattedCode
    : (isCustomNodes ? 'BSP1-自建节点' : formatRoomCode(encodeRoomCode(hexToBytes(state.roomSeedHex), state.poolIdx)))

  return {
    providerId: pluginId,
    providerKind: 'mesh-vpn',
    running,
    role: state.role,
    mode: effectiveMode,
    virtualIp,
    connectIp: state.role === 'guest' ? (guestConnection?.directAddress?.split(':')[0] ?? null) : virtualIp,
    natType,
    natLabel: running ? natInfo.label : null,
    roomCodePreview,
    isCustomNodes,
    config: state.config,
    runtimeMode: firewallInfo.runtimeMode || 'desktop',
    tunAvailable: Boolean(daemonStatus?.tunAvailable),
    checks: [engineCheck, natCheck, portsCheck, firewallCheck],
    peers,
    mappings: guestConnection?.localForwardPort && guestConnection?.hostPort
      ? [{
          portId: 'guest:primary',
          protocol: 'udp',
          localPort: guestConnection.localForwardPort,
          remoteAddress: `${guestConnection.hostConnectIp || ''}:${guestConnection.hostPort}`,
          healthy: running,
        }]
      : [],
    guestConnection,
    diagnosisHint,
    lastError: daemonStatus?.lastError ?? null,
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

  if (method === 'GET' && subPath === '/share') {
    const state = await loadState()
    const [daemonStatus, primaryInstance] = await Promise.all([
      callCapability('/capabilities/daemon/status', { profileId: 'easytier' }).catch(() => null),
      selectHostInstance(),
    ])
    let virtualIp = null
    if (daemonStatus?.running) {
      const nodeRes = await callCapability('/capabilities/daemon/query', { profileId: 'easytier', subcommand: 'node' }).catch(() => null)
      virtualIp = stripCidr(nodeRes?.ipv4_addr) || null
    }
    const mode = daemonStatus?.mode || state.config.preferredMode
    return { status: 200, body: { ok: true, data: buildSharePayload(state, primaryInstance, virtualIp, mode) } }
  }

  if (method === 'POST' && subPath === '/host/start') {
    const state = await loadState()
    const nextConfig = body && typeof body === 'object' && Object.keys(body).length > 0
      ? sanitizeConfig({ ...state.config, ...body })
      : state.config
    await startHostDaemon({ ...state, config: nextConfig })
    return { status: 200, body: { ok: true, data: await buildStatusSnapshot() } }
  }

  if (method === 'POST' && subPath === '/host/stop') {
    const state = await loadState()
    await callCapability('/capabilities/daemon/stop', { profileId: 'easytier' })
    guestForwardTargetKey = ''
    await saveState({ ...state, role: null, guestSession: null })
    return { status: 200, body: { ok: true, data: await buildStatusSnapshot() } }
  }

  if (method === 'POST' && subPath === '/host/rotate-code') {
    const state = await loadState()
    const rotated = { ...state, roomSeedHex: randomBytes(6).toString('hex') }
    const daemonStatus = await callCapability('/capabilities/daemon/status', { profileId: 'easytier' }).catch(() => null)
    if (daemonStatus?.running && state.role === 'host') {
      await startHostDaemon(rotated)
    }
    else {
      await saveState(rotated)
    }
    const primaryInstance = await selectHostInstance()
    return {
      status: 200,
      body: {
        ok: true,
        data: {
          share: buildSharePayload(rotated, primaryInstance, null, rotated.config.preferredMode),
          status: await buildStatusSnapshot(),
        },
      },
    }
  }

  if (method === 'POST' && subPath === '/guest/connect') {
    const rawCode = String(body?.code ?? '').trim()
    const decoded = extractJoinCode(rawCode)
    if (!decoded) {
      return { status: 400, body: { ok: false, error: '未识别到有效的 12 位房间码或 BSP1- 邀请码，请核对是否漏填字符。' } }
    }
    const state = await loadState()
    const isInvite = decoded.kind === 'invite-code'
    const peers = isInvite
      ? decoded.payload.p
      : (EASYTIER_PUBLIC_PEER_POOLS[decoded.poolIdx] ?? EASYTIER_PUBLIC_PEER_POOLS[0])
    const preferredMode = isInvite && decoded.payload.m
      ? decoded.payload.m
      : (body?.preferredMode === 'tun' ? 'tun' : state.config.preferredMode)
    const disableP2p = isInvite && typeof decoded.payload.r === 'boolean'
      ? decoded.payload.r
      : (typeof body?.disableP2p === 'boolean' ? body.disableP2p : state.config.disableP2p)
    const customSubnetOctet = isInvite ? (decoded.payload.c ?? null) : null
    const guestSession = {
      rawCode: decoded.code,
      formattedCode: decoded.formattedCode,
      seedHex: decoded.seedHex,
      peers,
      disableP2p,
      customSubnetOctet,
      preferredMode,
      gameTag: isInvite ? (decoded.payload.g || 'gen') : 'gen',
      forwardedHostIp: null,
      forwardedPort: isInvite ? (decoded.payload.pt ?? null) : null,
      localForwardPort: null,
      guestOctet: 20 + (randomBytes(1)[0] % 220),
    }
    const forwardTarget = isInvite && decoded.payload.pt
      ? { hostIp: deriveEasyTierIdentityFromSeed(decoded.seedBytes, customSubnetOctet).hostVirtualIp, hostPort: decoded.payload.pt }
      : null
    await startGuestDaemon(state, guestSession, forwardTarget)
    return { status: 200, body: { ok: true, data: await buildStatusSnapshot() } }
  }

  if (method === 'POST' && subPath === '/guest/disconnect') {
    const state = await loadState()
    await callCapability('/capabilities/daemon/stop', { profileId: 'easytier' })
    guestForwardTargetKey = ''
    await saveState({ ...state, role: null, guestSession: null })
    return { status: 200, body: { ok: true, data: await buildStatusSnapshot() } }
  }

  if (method === 'PUT' && subPath === '/config') {
    const state = await loadState()
    const nextConfig = sanitizeConfig({ ...state.config, ...(body && typeof body === 'object' ? body : {}) })
    const updated = { ...state, config: nextConfig }
    await saveState(updated)
    const daemonStatus = await callCapability('/capabilities/daemon/status', { profileId: 'easytier' }).catch(() => null)
    if (daemonStatus?.running && state.role === 'host') {
      await startHostDaemon(updated)
    }
    return { status: 200, body: { ok: true, data: await buildStatusSnapshot() } }
  }

  return { status: 404, body: { ok: false, error: `未知联机路由：${method} ${subPath}` } }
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
