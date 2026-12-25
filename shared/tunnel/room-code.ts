/**
 * 零中心服务器「房间码 / 紧凑邀请码」协议（前后端通用，零 Node 依赖）。
 *
 * - 默认公共节点：12 位 Crockford Base32 短码（`F403 AEF7 0E49`）
 *   位布局（60 bit）：4-bit header (2-bit version=1 + 2-bit poolIdx 0..3) + 48-bit seed + 8-bit CRC-8 (poly 0x07)
 * - 自建 BGP 节点：`BSP1-<base64url(json)>-<crc8hex>` 紧凑邀请码
 */

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const ROOM_CODE_VERSION = 1

export interface DecodedRoomCode {
  kind: 'room-code'
  version: number
  poolIdx: number
  seedBytes: Uint8Array
  seedHex: string
  code: string
  formattedCode: string
}

export interface CompactInvitePayload {
  /** 版本号，当前固定为 1 */
  v: 1
  /** 6 字节（12 hex）或更长种子的十六进制表示 */
  s: string
  /** 自定义引导/中继节点 URI 列表 */
  p: string[]
  /** 建议模式 */
  m?: 'tun' | 'no-tun'
  /** 是否强制中继（disable-p2p） */
  r?: boolean
  /** 自定义 10.144.<c>.x 网段 */
  c?: number
  /** 游戏标签（如 dst / gen） */
  g?: string
  /** 主端口 */
  pt?: number
}

export interface DecodedCompactInvite {
  kind: 'invite-code'
  payload: CompactInvitePayload
  seedBytes: Uint8Array
  code: string
  formattedCode: string
}

export type DecodedJoinCode = DecodedRoomCode | DecodedCompactInvite

export interface HostHostnameMeta {
  mode: 'tun' | 'no-tun'
  gameTag: string
  primaryPort: number
  extraPortCount: number
}

/** 计算 CRC-8（多项式 0x07，初值 0x00） */
export function computeCrc8(bytes: Uint8Array): number {
  let crc = 0
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i]!
    for (let bit = 0; bit < 8; bit += 1) {
      if ((crc & 0x80) !== 0) {
        crc = ((crc << 1) ^ 0x07) & 0xFF
      }
      else {
        crc = (crc << 1) & 0xFF
      }
    }
  }
  return crc & 0xFF
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0')
  }
  return out
}

export function hexToBytes(hex: string): Uint8Array | null {
  const clean = hex.trim().toLowerCase()
  if (!clean || clean.length % 2 !== 0 || !/^[0-9a-f]+$/.test(clean)) {
    return null
  }
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

function encodeBase64UrlUtf8(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function decodeBase64UrlUtf8(b64url: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/.test(b64url)) {
    return null
  }
  try {
    const padded = b64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64url.length % 4)) % 4)
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i)
    }
    return new TextDecoder().decode(bytes)
  }
  catch {
    return null
  }
}

/** 格式化 12 位房间码为 `F403 AEF7 0E49` */
export function formatRoomCode(raw: string): string {
  const clean = normalizeRoomCodeText(raw)
  if (clean.length !== 12) return raw.trim()
  return `${clean.slice(0, 4)} ${clean.slice(4, 8)} ${clean.slice(8, 12)}`
}

/** 归一化房间码文本：去空格/短横线、转大写、易混淆字符映射 I/L->1, O->0 */
export function normalizeRoomCodeText(raw: string): string {
  return raw
    .replace(/[\s_-]+/g, '')
    .toUpperCase()
    .replace(/[IL]/g, '1')
    .replace(/O/g, '0')
}

/** 生成 6 字节随机房间种子（兼容浏览器 Web Crypto 与 Node 22） */
export function createRandomRoomSeed(): Uint8Array {
  const out = new Uint8Array(6)
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(out)
    return out
  }
  throw new Error('当前运行环境缺少安全随机数生成器')
}

/** 将 48-bit 种子与节点池索引编码为 12 位 Crockford Base32 房间码 */
export function encodeRoomCode(seedBytes: Uint8Array, poolIdx = 0): string {
  if (seedBytes.length !== 6) {
    throw new Error('房间码种子长度必须为 6 字节（48 bit）')
  }
  if (!Number.isInteger(poolIdx) || poolIdx < 0 || poolIdx > 3) {
    throw new Error('公共节点池索引必须为 0-3')
  }
  const header = ((ROOM_CODE_VERSION & 0b11) << 2) | (poolIdx & 0b11)
  const crcInput = new Uint8Array(7)
  crcInput[0] = header
  crcInput.set(seedBytes, 1)
  const crc = computeCrc8(crcInput)

  let packed = BigInt(header)
  for (let i = 0; i < 6; i += 1) {
    packed = (packed << 8n) | BigInt(seedBytes[i]!)
  }
  packed = (packed << 8n) | BigInt(crc)

  let chars = ''
  for (let shift = 55; shift >= 0; shift -= 5) {
    const idx = Number((packed >> BigInt(shift)) & 0x1Fn)
    chars += CROCKFORD_ALPHABET[idx]
  }
  return chars
}

/** 校验并解码 12 位 Crockford Base32 房间码 */
export function decodeRoomCode(raw: string): DecodedRoomCode | null {
  const normalized = normalizeRoomCodeText(raw)
  if (normalized.length !== 12) {
    return null
  }
  let packed = 0n
  for (let i = 0; i < 12; i += 1) {
    const idx = CROCKFORD_ALPHABET.indexOf(normalized[i]!)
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
  if (version !== ROOM_CODE_VERSION) {
    return null
  }

  const crcInput = new Uint8Array(7)
  crcInput[0] = header
  crcInput.set(seedBytes, 1)
  if (computeCrc8(crcInput) !== crc) {
    return null
  }

  const formattedCode = formatRoomCode(normalized)
  return {
    kind: 'room-code',
    version,
    poolIdx,
    seedBytes,
    seedHex: bytesToHex(seedBytes),
    code: normalized,
    formattedCode,
  }
}

/** 将自建节点参数编码为紧凑邀请码 `BSP1-<base64url>-<crc8hex>` */
export function encodeCompactInviteCode(payload: CompactInvitePayload): string {
  const normalizedPeers = payload.p.map(item => item.trim()).filter(Boolean)
  if (normalizedPeers.length === 0) {
    throw new Error('紧凑邀请码至少需要一个节点地址')
  }
  const seed = hexToBytes(payload.s)
  if (!seed || seed.length < 6) {
    throw new Error('邀请码种子必须为合法十六进制且至少 6 字节')
  }
  const body: CompactInvitePayload = {
    v: 1,
    s: payload.s.trim().toLowerCase(),
    p: normalizedPeers,
    ...(payload.m ? { m: payload.m } : {}),
    ...(payload.r !== undefined ? { r: payload.r } : {}),
    ...(payload.c !== undefined ? { c: payload.c } : {}),
    ...(payload.g ? { g: payload.g } : {}),
    ...(payload.pt !== undefined ? { pt: payload.pt } : {}),
  }
  const jsonText = JSON.stringify(body)
  const crcHex = computeCrc8(new TextEncoder().encode(jsonText)).toString(16).padStart(2, '0')
  return `BSP1-${encodeBase64UrlUtf8(jsonText)}-${crcHex}`
}

/** 校验并解码紧凑邀请码 `BSP1-...` */
export function decodeCompactInviteCode(raw: string): DecodedCompactInvite | null {
  const trimmed = raw.trim()
  const match = /^BSP1-([A-Za-z0-9_-]+)-([0-9a-fA-F]{2})$/.exec(trimmed)
  if (!match) return null
  const jsonText = decodeBase64UrlUtf8(match[1]!)
  if (!jsonText) return null
  const expectedCrc = computeCrc8(new TextEncoder().encode(jsonText)).toString(16).padStart(2, '0')
  if (expectedCrc !== match[2]!.toLowerCase()) {
    return null
  }
  try {
    const parsed = JSON.parse(jsonText) as Partial<CompactInvitePayload>
    if (parsed.v !== 1 || typeof parsed.s !== 'string' || !Array.isArray(parsed.p) || parsed.p.length === 0) {
      return null
    }
    const seedBytes = hexToBytes(parsed.s)
    if (!seedBytes || seedBytes.length < 6) return null
    const peers = parsed.p.filter((item): item is string => typeof item === 'string' && /^(?:tcp|udp|ws|wss|wg|quic):\/\/[^\s"']+$/i.test(item.trim()))
    if (peers.length === 0 || peers.length !== parsed.p.length) return null
    const payload: CompactInvitePayload = {
      v: 1,
      s: parsed.s.toLowerCase(),
      p: peers.map(item => item.trim()),
      ...(parsed.m === 'tun' || parsed.m === 'no-tun' ? { m: parsed.m } : {}),
      ...(typeof parsed.r === 'boolean' ? { r: parsed.r } : {}),
      ...(typeof parsed.c === 'number' && Number.isInteger(parsed.c) && parsed.c >= 1 && parsed.c <= 253 ? { c: parsed.c } : {}),
      ...(typeof parsed.g === 'string' && parsed.g.trim() ? { g: parsed.g.trim().slice(0, 16) } : {}),
      ...(typeof parsed.pt === 'number' && Number.isInteger(parsed.pt) && parsed.pt >= 1 && parsed.pt <= 65535 ? { pt: parsed.pt } : {}),
    }
    return {
      kind: 'invite-code',
      payload,
      seedBytes,
      code: trimmed,
      formattedCode: trimmed,
    }
  }
  catch {
    return null
  }
}

/** 从任意粘贴文本/新手邀请文案中智能提取首个合法的 `BSP1-...` 或 12 位房间码 */
export function extractJoinCode(rawText: string): DecodedJoinCode | null {
  if (!rawText || typeof rawText !== 'string') return null
  const text = rawText.trim()
  if (!text) return null

  const inviteMatches = text.match(/BSP1-[A-Za-z0-9_-]+-[0-9a-fA-F]{2}/g)
  if (inviteMatches) {
    for (const candidate of inviteMatches) {
      const decoded = decodeCompactInviteCode(candidate)
      if (decoded) return decoded
    }
  }

  const directRoom = decodeRoomCode(text)
  if (directRoom) return directRoom

  const candidateRe = /(?:^|[^A-Za-z0-9])([A-Za-z0-9]{4}[\s-]?[A-Za-z0-9]{4}[\s-]?[A-Za-z0-9]{4})(?=$|[^A-Za-z0-9])/g
  let match: RegExpExecArray | null
  while ((match = candidateRe.exec(text)) !== null) {
    const decoded = decodeRoomCode(match[1]!)
    if (decoded) return decoded
  }
  return null
}

/** 构造房主广播 hostname 标签：`bsph1-<t|n>-<gameTag>-<primaryPort>[-<extraCount>]`（合规 ≤ 63 字节） */
export function buildHostHostnameTag(meta: HostHostnameMeta): string {
  const modeChar = meta.mode === 'tun' ? 't' : 'n'
  const safeTag = (meta.gameTag || 'gen').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) || 'gen'
  const port = Math.min(65535, Math.max(1, Math.floor(meta.primaryPort)))
  const extra = Math.max(0, Math.floor(meta.extraPortCount || 0))
  const tag = extra > 0 ? `bsph1-${modeChar}-${safeTag}-${port}-${extra}` : `bsph1-${modeChar}-${safeTag}-${port}`
  return tag.slice(0, 63)
}

/** 解析房主 hostname 标签 */
export function parseHostHostnameTag(hostname: string): HostHostnameMeta | null {
  const match = /^bsph1-([tn])-([a-z0-9]{1,12})-(\d{1,5})(?:-(\d{1,3}))?$/i.exec(hostname.trim())
  if (!match) return null
  const primaryPort = Number.parseInt(match[3]!, 10)
  if (!Number.isInteger(primaryPort) || primaryPort < 1 || primaryPort > 65535) return null
  const extraPortCount = match[4] ? Number.parseInt(match[4], 10) : 0
  return {
    mode: match[1]!.toLowerCase() === 't' ? 'tun' : 'no-tun',
    gameTag: match[2]!.toLowerCase(),
    primaryPort,
    extraPortCount: Number.isFinite(extraPortCount) && extraPortCount >= 0 ? extraPortCount : 0,
  }
}

/** 生成给好友复制的新手纯文本邀请文案 */
export function buildBeginnerInviteText(input: {
  roomName?: string | null
  formattedCode: string
  isCustomNodes: boolean
}): string {
  const title = input.roomName?.trim() ? `「${input.roomName.trim()}」` : '联机房间'
  const label = input.isCustomNodes ? '邀请码' : '房间码'
  return [
    `来一起玩${title}！`,
    `${label}：${input.formattedCode}`,
    '打开 BubbleSharkPanel 桌面端，点「加入朋友」粘贴上面整段文字即可一键加入。',
  ].join('\n')
}
