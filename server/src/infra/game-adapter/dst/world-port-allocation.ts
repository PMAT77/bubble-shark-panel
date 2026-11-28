import { DST_LAN_GAME_PORT_MIN, DST_LAN_GAME_PORT_MAX } from './constants'
import { findHostUdpPortConflicts } from './port-conflict'

export function createWorldPortAllocator(reserved: Set<number>) {
  return async (preferred?: number | null, lanGamePort = false): Promise<number> => {
    const min = lanGamePort ? DST_LAN_GAME_PORT_MIN : 1024
    const max = lanGamePort ? DST_LAN_GAME_PORT_MAX : 65535
    const count = max - min + 1
    const first = preferred && preferred >= min && preferred <= max ? preferred : lanGamePort ? min : 20000
    for (let offset = 0; offset < count; offset++) {
      const port = min + (first - min + offset) % count
      if (reserved.has(port)) continue
      if ((await findHostUdpPortConflicts([port])).length) { reserved.add(port); continue }
      reserved.add(port); return port
    }
    throw new Error(lanGamePort ? '同节点已无可用的离线或局域网游戏端口' : '同节点没有可用的世界 UDP 端口')
  }
}
