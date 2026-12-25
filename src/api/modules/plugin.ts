import api from '../index'
import type { LicenseStatusResponse } from '../../../shared/contracts/license'
import type {
  PluginConfigSchemaSpec,
  PluginImportInspectResult,
  PluginImportRequest,
  PluginImportResult,
  PluginListResult,
} from '../../../shared/contracts/plugin'

export interface PluginConfigUiResult {
  schema: PluginConfigSchemaSpec | null
  values: Record<string, unknown>
  secretConfiguredKeys: string[]
  hasSavedConfig: boolean
  notified?: boolean
}

export interface PluginLogsResult {
  logPath: string
  lines: string[]
}

const apiPlugin = {
  listPlugins: () => api.get<PluginListResult>('api/v1/plugins'),
  inspectPackage: (file: File) => api.post<PluginImportInspectResult>(
    `api/v1/plugins/import/inspect?fileName=${encodeURIComponent(file.name)}`,
    file,
    {
      headers: { 'Content-Type': 'application/x-bsp-plugin-package' },
      timeout: 0,
    },
  ),
  inspectUrl: (url: string) => api.post<PluginImportInspectResult>('api/v1/plugins/import/url', { url }),
  confirmImport: (payload: PluginImportRequest) => api.post<PluginImportResult>('api/v1/plugins/import/confirm', payload),
  toggle: (pluginId: string, enabled: boolean, acknowledgeDangerous?: boolean) =>
    api.post<{ message: string }>(`api/v1/plugins/${encodeURIComponent(pluginId)}/toggle`, { enabled, acknowledgeDangerous }),
  restart: (pluginId: string) =>
    api.post<{ restarted: boolean, pluginId: string }>(`api/v1/plugins/${encodeURIComponent(pluginId)}/restart`),
  uninstall: (pluginId: string, purgeData = false) =>
    api.delete<{ uninstalled: boolean, pluginId: string, purgedData: boolean }>(
      `api/v1/plugins/${encodeURIComponent(pluginId)}${purgeData ? '?purgeData=1' : ''}`,
    ),
  getLogs: (pluginId: string, lines = 200) =>
    api.get<PluginLogsResult>(`api/v1/plugins/${encodeURIComponent(pluginId)}/logs`, { params: { lines } }),
  getPluginConfig: (pluginId: string) =>
    api.get<PluginConfigUiResult>(`api/v1/plugins/${encodeURIComponent(pluginId)}/config`),
  savePluginConfig: (pluginId: string, payload: { values: Record<string, unknown>, clearSecretKeys?: string[] }) =>
    api.put<PluginConfigUiResult>(`api/v1/plugins/${encodeURIComponent(pluginId)}/config`, payload),
  invokeAction: (pluginId: string, actionId: string, payload?: unknown) =>
    api.post<unknown>(`api/v1/plugins/${encodeURIComponent(pluginId)}/actions/${encodeURIComponent(actionId)}`, payload ?? {}),
  getPluginLicenseStatus: () => api.get<LicenseStatusResponse>('api/v1/license/status'),
  activatePluginLicense: (input: string) => api.post<LicenseStatusResponse>('api/v1/license/activate', { input }),
}

export default apiPlugin
