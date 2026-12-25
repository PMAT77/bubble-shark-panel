import { hkdfSync, randomBytes } from 'node:crypto'

export interface DerivedEasyTierIdentity {
  networkName: string
  networkSecret: string
  subnetOctet: number
  hostVirtualIp: string
}

export function generateRoomSeedBytes(): Uint8Array {
  return new Uint8Array(randomBytes(6))
}

/**
 * 基于房间种子用 HKDF-SHA256 确定性派生 EasyTier 凭据与虚拟网段，
 * 实现零中心服务器下「输 12 位房间码即入同一加密私网」。
 */
export function deriveEasyTierIdentityFromSeed(
  roomSeedBytes: Uint8Array,
  customSubnetOctet?: number | null,
): DerivedEasyTierIdentity {
  if (roomSeedBytes.length < 6) {
    throw new Error('房间种子长度不足 6 字节')
  }
  const salt = Buffer.from('bsp-easytier-room-v1', 'utf8')
  const nameKey = Buffer.from(hkdfSync('sha256', roomSeedBytes, salt, Buffer.from('network-name', 'utf8'), 6))
  const secretKey = Buffer.from(hkdfSync('sha256', roomSeedBytes, salt, Buffer.from('network-secret', 'utf8'), 24))
  const subnetByte = Buffer.from(hkdfSync('sha256', roomSeedBytes, salt, Buffer.from('subnet-octet', 'utf8'), 1))[0]!

  const subnetOctet = (typeof customSubnetOctet === 'number'
    && Number.isInteger(customSubnetOctet)
    && customSubnetOctet >= 1
    && customSubnetOctet <= 253)
    ? customSubnetOctet
    : (10 + (subnetByte % 230))

  return {
    networkName: `bsp-${nameKey.toString('hex')}`,
    networkSecret: secretKey.toString('base64url'),
    subnetOctet,
    hostVirtualIp: `10.144.${subnetOctet}.1`,
  }
}
