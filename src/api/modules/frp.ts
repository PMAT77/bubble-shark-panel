import api from '../index'
import type {
  FrpConfigPayload,
  FrpProxiesSavePayload,
  FrpStatusSnapshot,
  FrpsWizardRequest,
  FrpsWizardResult,
  FrpTomlParseResult,
} from '../../../shared/contracts/frp'
import type { TunnelAssetStatus } from '../../../shared/contracts/tunnel'

/**
 * FRP 内网穿透 API 模块（所有方法名均带 Frp 领域前缀，满足菜单页权限门禁规范）。
 */
const apiFrp = {
  getFrpStatus: () => api.get<FrpStatusSnapshot>('api/v1/frp/status'),
  enableFrpPlugin: () =>
    api.post<{ enabled: boolean, ready: boolean, message: string }>('api/v1/frp/enable-plugin', {}),
  saveFrpConfig: (payload: FrpConfigPayload) =>
    api.put<FrpStatusSnapshot>('api/v1/frp/config', payload),
  saveFrpProxies: (payload: FrpProxiesSavePayload) =>
    api.put<FrpStatusSnapshot>('api/v1/frp/proxies', payload),
  startFrp: () => api.post<FrpStatusSnapshot>('api/v1/frp/start', {}),
  stopFrp: () => api.post<FrpStatusSnapshot>('api/v1/frp/stop', {}),
  reloadFrp: () => api.post<FrpStatusSnapshot>('api/v1/frp/reload', {}),
  parseFrpToml: (rawToml: string) =>
    api.post<FrpTomlParseResult>('api/v1/frp/parse-toml', { rawToml }),
  generateFrpsWizard: (payload: FrpsWizardRequest) =>
    api.post<FrpsWizardResult>('api/v1/frp/frps-wizard', payload),
  getFrpAssetStatus: () => api.get<TunnelAssetStatus>('api/v1/frp/assets/status'),
  downloadFrpAsset: () =>
    api.post<{ message: string, status: TunnelAssetStatus }>('api/v1/frp/assets/download', {}),
  importFrpAsset: (file: File) => api.post<{ message: string, status: TunnelAssetStatus }>(
    'api/v1/frp/assets/import',
    file,
    {
      headers: { 'Content-Type': 'application/x-bsp-tunnel-asset' },
      timeout: 0,
    },
  ),
}

export default apiFrp
