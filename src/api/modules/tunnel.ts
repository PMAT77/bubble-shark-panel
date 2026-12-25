import api from '../index'
import type {
  InstanceTunnelInfo,
  TunnelAssetStatus,
  TunnelConfigPayload,
  TunnelSharePayload,
  TunnelStatusSnapshot,
} from '../../../shared/contracts/tunnel'

/**
 * 外网联机 API 模块（所有方法名均带 Tunnel 领域前缀，满足菜单页权限门禁规范）。
 */
const apiTunnel = {
  getTunnelStatus: () => api.get<TunnelStatusSnapshot>('api/v1/tunnel/status'),
  getTunnelInstanceInfo: (instanceId: string) =>
    api.get<InstanceTunnelInfo>(`api/v1/tunnel/instances/${encodeURIComponent(instanceId)}`),
  getTunnelSharePayload: () => api.get<TunnelSharePayload>('api/v1/tunnel/share'),
  enableTunnelPlugin: () =>
    api.post<{ enabled: boolean, ready: boolean, message: string }>('api/v1/tunnel/enable-plugin', {}),
  startTunnelHost: (config?: Partial<TunnelConfigPayload>) =>
    api.post<TunnelStatusSnapshot>('api/v1/tunnel/host/start', config ?? {}),
  stopTunnelHost: () => api.post<TunnelStatusSnapshot>('api/v1/tunnel/host/stop', {}),
  rotateTunnelRoomCode: () =>
    api.post<{ share: TunnelSharePayload, status: TunnelStatusSnapshot }>('api/v1/tunnel/host/rotate-code', {}),
  connectTunnelGuest: (payload: { code: string, preferredMode?: 'tun' | 'no-tun', disableP2p?: boolean }) =>
    api.post<TunnelStatusSnapshot>('api/v1/tunnel/guest/connect', payload),
  disconnectTunnelGuest: () => api.post<TunnelStatusSnapshot>('api/v1/tunnel/guest/disconnect', {}),
  saveTunnelConfig: (payload: Partial<TunnelConfigPayload>) =>
    api.put<TunnelStatusSnapshot>('api/v1/tunnel/config', payload),
  getTunnelAssetStatus: () => api.get<TunnelAssetStatus>('api/v1/tunnel/assets/status'),
  downloadTunnelAsset: () =>
    api.post<{ message: string, status: TunnelAssetStatus }>('api/v1/tunnel/assets/download', {}),
  importTunnelAsset: (file: File) => api.post<{ message: string, status: TunnelAssetStatus }>(
    'api/v1/tunnel/assets/import',
    file,
    {
      headers: { 'Content-Type': 'application/x-bsp-tunnel-asset' },
      timeout: 0,
    },
  ),
}

export default apiTunnel
