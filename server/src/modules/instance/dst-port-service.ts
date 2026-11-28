import type { DbGameInstance } from '../../shared/db/index'
import { listGameInstances } from '../../shared/db/index'
import {
  allocateDstGamePortFromReserved,
  collectDstPortBlock,
  collectReservedDstPortsFromInstances,
  type CollectReservedDstPortsOptions,
} from '../../infra/game-adapter/dst/port-allocation'
import { findHostUdpPortConflicts } from '../../infra/game-adapter/dst/port-conflict'

export function isDstPortBlockAvailable(gamePort: number, reserved: Set<number>): boolean {
  const ports = collectDstPortBlock(gamePort)
  return new Set(ports).size === ports.length && ports.every(port => Number.isInteger(port) && port >= 1 && port <= 65535 && !reserved.has(port))
}

export async function collectReservedDstPortsOnNode(
  nodeId: string,
  excludeInstanceId?: string,
  options?: CollectReservedDstPortsOptions,
): Promise<Set<number>> {
  const instances = await listGameInstances({ nodeId })
  return collectReservedDstPortsFromInstances(instances, excludeInstanceId, options)
}

export async function allocateDstGamePort(
  nodeId: string,
  excludeInstanceId?: string,
  options?: { preferred?: number | null, extraReserved?: Iterable<number> },
): Promise<number> {
  const reserved = await collectReservedDstPortsOnNode(nodeId, excludeInstanceId)
  for (const port of options?.extraReserved ?? []) reserved.add(port)
  let preferred = options?.preferred
  for (;;) {
    const port = preferred != null && isDstPortBlockAvailable(preferred, reserved) ? preferred : allocateDstGamePortFromReserved(reserved)
    const conflicts = await findHostUdpPortConflicts(collectDstPortBlock(port))
    if (!conflicts.length) return port
    for (const conflict of conflicts) reserved.add(conflict)
    preferred = undefined
  }
}

export async function collectReservedDstPortsForInstances(
  instances: DbGameInstance[],
  excludeInstanceId?: string,
  options?: CollectReservedDstPortsOptions,
): Promise<Set<number>> {
  return collectReservedDstPortsFromInstances(instances, excludeInstanceId, options)
}
