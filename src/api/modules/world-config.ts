import api from '../index'
import type { InstanceWorldOverview, WorldConfigList, WorldConfigSave, WorldSeedProbe } from '../../../shared/contracts/world-config'
import type { WorldChange, PortalPair, PortalUnpair, WorldPortalList } from '../../../shared/contracts/world-management'
import type { WorldRegistryDto } from '../../../shared/contracts/world'
export type { InstanceWorldOverview, ManagedWorldOverview, WorldConfig, WorldConfigIssue, WorldConfigList, WorldConfigSave } from '../../../shared/contracts/world-config'

export default {
  previewAdoption: (input: { instanceId: string, directory: string }) => api.post('app/instance/worlds/adopt/preview', input, { suppressErrorToast: true }),
  change: (change: WorldChange) => {
    const url = 'app/instance/worlds/' + change.action
    const config = { suppressErrorToast: true }
    return (change.action === 'enabled' ? api.put(url, change.input, config) : api.post(url, change.input, config)) as Promise<{ data: { worldId: string, changed: boolean } }>
  },
  portals: (instanceId: string) => api.get('app/instance/worlds/portals', { params: { instanceId }, suppressErrorToast: true }) as Promise<{ data: WorldPortalList }>,
  pair: (body: PortalPair) => api.put('app/instance/worlds/portals/pair', body, { suppressErrorToast: true }) as Promise<{ data: WorldPortalList }>,
  unpair: (body: PortalUnpair) => api.put('app/instance/worlds/portals/unpair', body, { suppressErrorToast: true }) as Promise<{ data: WorldPortalList }>,
  registry: (instanceId: string) => api.get('app/instance/worlds', {
    params: { instanceId }, suppressErrorToast: true,
  }) as Promise<{ data: WorldRegistryDto }>,
  overview: (instanceId: string) => api.get('app/instance/worlds/overview', {
    params: { instanceId }, suppressErrorToast: true,
  }) as Promise<{ data: InstanceWorldOverview }>,
  list: (instanceId: string, background = false) => api.get('app/instance/worlds/config', { params: { instanceId }, suppressErrorToast: background }) as Promise<{ data: WorldConfigList }>,
  save: (payload: WorldConfigSave) => api.put('app/instance/worlds/config', payload) as Promise<{ data: { saved: true, restarted: boolean } }>,
  readSeed: (instanceId: string, worldId: string, background = false) => api.post('app/instance/worlds/read-seed', { instanceId, worldId }, { suppressErrorToast: background }) as Promise<{ data: WorldSeedProbe }>,
}
