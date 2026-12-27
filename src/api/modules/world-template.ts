import api from '../index'
import type { WorldKind } from '../../../shared/contracts/world'
import type {
  WorldTemplateCreatePayload,
  WorldTemplateDto,
  WorldTemplateImportPayload,
  WorldTemplateImportResult,
  WorldTemplateListResponse,
  WorldTemplateParseLuaPayload,
  WorldTemplateParseLuaResult,
  WorldTemplateUpdatePayload,
} from '../../../shared/contracts/world-template'

export type {
  WorldTemplateCreatePayload,
  WorldTemplateDto,
  WorldTemplateExportBundle,
  WorldTemplateExportItem,
  WorldTemplateImportConflictStrategy,
  WorldTemplateImportPayload,
  WorldTemplateImportResult,
  WorldTemplateListResponse,
  WorldTemplateParseLuaPayload,
  WorldTemplateParseLuaResult,
  WorldTemplateUpdatePayload,
} from '../../../shared/contracts/world-template'

export default {
  listWorldTemplates: (worldKind?: WorldKind) => api.get('app/world-templates', {
    params: worldKind ? { worldKind } : undefined,
    suppressErrorToast: true,
  }) as Promise<{ data: WorldTemplateListResponse }>,

  createWorldTemplate: (payload: WorldTemplateCreatePayload) => api.post(
    'app/world-templates',
    payload,
    { suppressErrorToast: true },
  ) as Promise<{ data: WorldTemplateDto }>,

  updateWorldTemplate: (templateId: string, payload: WorldTemplateUpdatePayload) => api.put(
    `app/world-templates/${encodeURIComponent(templateId)}`,
    payload,
    { suppressErrorToast: true },
  ) as Promise<{ data: WorldTemplateDto }>,

  deleteWorldTemplate: (templateId: string) => api.delete(
    `app/world-templates/${encodeURIComponent(templateId)}`,
    { suppressErrorToast: true },
  ) as Promise<{ data: { deleted: true } }>,

  parseWorldTemplateLua: (payload: WorldTemplateParseLuaPayload) => api.post(
    'app/world-templates/parse-lua',
    payload,
    { suppressErrorToast: true },
  ) as Promise<{ data: WorldTemplateParseLuaResult }>,

  importWorldTemplates: (payload: WorldTemplateImportPayload) => api.post(
    'app/world-templates/import',
    payload,
    { suppressErrorToast: true },
  ) as Promise<{ data: WorldTemplateImportResult }>,
}
