import path from 'node:path'
import { readBrandEnv } from '../../../../shared/brand-env'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { ErrorCode } from '../../../../shared/constants/error-code'
import type { ApiErrorResponse, ApiSuccessResponse } from '../../../../shared/contracts/api'
import type { CommercialSupport } from '../../../../shared/contracts/commercial'
import { decodeLicenseInput } from '../../../../shared/contracts/license'
import type { PluginRuntime } from '../../plugins/host'
import { loadServerConfig } from '../../shared/config'
import { readLicenseState, resolveLicenseFilePath, writeLicenseFileAtomically } from '../../shared/license'
import { hasConfiguredLicensePublicKey, resolveMachineFingerprintForLicense } from '../../shared/license/verify'
import { success } from '../../shared/http/response'
import { v1Fail, v1FromAuthError, v1Ok } from '../../shared/http/v1-response'
import { requirePermission, resolveAnyReadPermission, resolveAuthorizedContext } from './auth'

/**
 * Pro 能力的真实状态。界面文案由这里统一给，避免各处自己写。
 *
 * 措辞必须与交付现状一致：插件宿主、操作审计与异地备份已经能跑，
 * 但**还没有随包发布的插件**，客户拿到的面板里不会自带这些能力。
 * 写"已交付"会让人以为装上面板就有，写"尚未开发"又与仓库现状不符——所以分开说。
 */
const PRO_STATUS = '均尚未随包发布'

const PRO_CAPABILITIES: CommercialSupport['proCapabilities'] = [
  { id: 'multi-node', name: '多节点统一管理', detail: '一个面板管多台服务器的实例、日志与批量操作（开发中）' },
  { id: 'audit-log', name: '操作审计日志', detail: '谁在什么时候改了房间、重启了世界，可查询可导出（待随包发布）' },
  { id: 'remote-backup', name: '异地与云备份', detail: '把存档备份到对象存储或另一台服务器，支持定时与保留策略（待随包发布）' },
  { id: 'advanced-rbac', name: '高级权限与角色', detail: '角色模板、组织与租户、按实例归属隔离，供托管商与多团队场景（开发中）' },
]

/** 付费服务清单：与仓库 README「赞助与商业合作」一节同源，改一处必须同步另一处 */
const SERVICES: CommercialSupport['services'] = [
  {
    id: 'setup',
    name: '单机代搭建',
    detail: '装面板、建实例、世界能进，附端口与安全组清单和一份交接说明',
    priceRange: '50～200 元/次',
  },
  {
    id: 'migration',
    name: '存档与面板迁移',
    detail: '从旧机器或旧面板迁走存档、集群配置、Mod 与端口，迁完能进服，并给一份回滚包',
    priceRange: '150～400 元/次',
  },
  {
    id: 'private-deploy',
    name: '私有化部署',
    detail: '内网、代理受限或无公网环境的部署与反向代理，含离线安装包与校验流程',
    priceRange: '500～1000 元/次',
  },
  {
    id: 'custom',
    name: '功能定制开发',
    detail: '按你的玩法或运营需求做专属功能，交付形式按需求商定',
    priceRange: '1500～10000 元/项目',
  },
]

const EXCLUSIONS = [
  '不代买、不代付、不代办云厂商账号',
  '不改动游戏本体与官方接口；接口变更导致的适配按新工作量另算',
  'Windows 上开服与多用户权限隔离不在服务范围',
]

const SPONSOR_NOTE = '赞助是心意，不等同于购买 Pro 授权、故障处理时限或一对一支持。'

export interface CommercialSupportOptions {
  /** 联系方式与仓库地址允许用环境变量覆盖；默认值与 README 保持一致 */
  wechat: string
  qqGroup: string
  /** 外部订阅入口（可空）；为空时界面回落到微信与 QQ 群 */
  feishu: string
  repository: string
}

const DEFAULT_CONTACT: CommercialSupportOptions = {
  wechat: 'PMAT77',
  qqGroup: '1055694763',
  // 默认不给外链：面板里没有下单与支付，默认行为就是给出人工渠道
  feishu: '',
  repository: 'https://github.com/PMAT77/bubble-shark-panel',
}

/**
 * 联系方式直接读环境变量而不是进 panel.env.example：这三项是可选覆盖，
 * 不写也不影响任何功能，没必要为它们增加一份用户需要理解的配置项
 * （新增 BSP_* 变量会牵动面板配置预设一致性检查的使用面）。
 */
function resolveContact(): CommercialSupportOptions {
  return {
    wechat: readBrandEnv('BSP_COMMERCIAL_WECHAT')?.trim() || DEFAULT_CONTACT.wechat,
    qqGroup: readBrandEnv('BSP_COMMERCIAL_QQ_GROUP')?.trim() || DEFAULT_CONTACT.qqGroup,
    feishu: readBrandEnv('BSP_COMMERCIAL_FEISHU')?.trim() || DEFAULT_CONTACT.feishu,
    repository: readBrandEnv('BSP_COMMERCIAL_REPOSITORY')?.trim() || DEFAULT_CONTACT.repository,
  }
}

const activateLicenseBodySchema = z.object({
  input: z.string().trim().min(1, '请粘贴激活码或 license.json 内容').max(65_536, '授权内容过长'),
})

function buildLicenseStatusPayload(licenseOverride?: ReturnType<typeof readLicenseState>) {
  const dataDir = path.dirname(resolveLicenseFilePath())
  return {
    license: licenseOverride ?? readLicenseState(),
    fingerprint: resolveMachineFingerprintForLicense(dataDir),
    publicKeyConfigured: hasConfiguredLicensePublicKey(),
  }
}

/** 只读的商业支持与 Pro 说明，以及授权状态查询/在线激活码导入接口 */
export function registerCommercialSupportRoutes(
  app: FastifyInstance,
  getRuntime?: () => PluginRuntime | null,
): void {
  app.get('/app/system/commercial', async (request): Promise<ApiSuccessResponse<CommercialSupport> | ApiErrorResponse> => {
    const authError = await requirePermission(request, 'license:read')
    if (authError) {
      return authError
    }
    const config = loadServerConfig()
    const contact = resolveContact()
    const license = readLicenseState()
    return success({
      releaseVersion: config.releaseVersion,
      // 有生效许可即视为 Pro 形态；没有则照实说 community
      edition: license.status === 'active' ? 'pro' : config.edition,
      coreFree: true,
      proStatus: PRO_STATUS,
      proLicensed: license.status === 'active',
      license,
      services: SERVICES,
      proCapabilities: PRO_CAPABILITIES,
      exclusions: EXCLUSIONS,
      contact: {
        ...contact,
        noteHint: '添加时请备注来意，建议格式：身份 / 需求 / 规模',
      },
      sponsorNote: SPONSOR_NOTE,
    }, request)
  })

  app.get('/api/v1/license/status', async (request, reply) => {
    const auth = await resolveAnyReadPermission(request, ['plugin:read', 'license:read'])
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    return v1Ok(reply, buildLicenseStatusPayload(), request)
  })

  app.post('/api/v1/license/activate', async (request, reply) => {
    const auth = await resolveAuthorizedContext(request, { permissions: 'plugin:manage', allowPat: false })
    if (auth.error || !auth.context) {
      return v1FromAuthError(reply, auth.error!, request)
    }
    const parsedBody = activateLicenseBodySchema.safeParse(request.body ?? {})
    if (!parsedBody.success) {
      return v1Fail(
        reply,
        parsedBody.error.issues[0]?.message ?? '请求参数无效',
        ErrorCode.INVALID_PARAMS,
        request,
        400,
      )
    }
    const decoded = decodeLicenseInput(parsedBody.data.input)
    if (!decoded.ok) {
      return v1Fail(reply, decoded.message, ErrorCode.INVALID_PARAMS, request, 400)
    }
    const written = writeLicenseFileAtomically(decoded.file)
    if (!written.ok) {
      return v1Fail(reply, written.message, ErrorCode.BUSINESS_RULE_VIOLATION, request, 400)
    }
    try {
      getRuntime?.()?.sync()
    }
    catch (error) {
      app.log.warn({ error }, '激活授权后同步插件进程失败')
    }
    app.log.info({ customer: written.state.customer, capabilities: written.state.capabilities }, '已激活商业授权')
    return v1Ok(reply, buildLicenseStatusPayload(written.state), request)
  })
}
