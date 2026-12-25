import { ErrorCode } from '../../../../shared/constants/error-code'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { ApiErrorResponse, ApiSuccessResponse } from '../../../../shared/contracts/api'
import {
  desktopNetworkSettingsUpdateRequestSchema,
  type DesktopNetworkSettings,
} from '../../../../shared/contracts/system'
import { isStrongPassword, PASSWORD_POLICY_MESSAGE } from '../../../../shared/constants/password'
import { loadServerConfig } from '../../shared/config'
import {
  findUserByAccount,
  getSystemDesktopNetworkConfig,
  saveSystemDesktopNetworkConfig,
  updateUserPassword,
} from '../../shared/db/index'
import { businessError, success } from '../../shared/http/response'
import { requirePermission } from './auth'

const DESKTOP_LAN_DEFAULT_PORT = 8888

export function listLanIpv4Addresses(): string[] {
  const interfaces = os.networkInterfaces()
  const addresses: string[] = []
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal && entry.address) {
        addresses.push(entry.address)
      }
    }
  }
  return [...new Set(addresses)]
}

export function resolveDesktopNetworkFilePath(dataRoot: string): string {
  return path.join(dataRoot, 'panel', 'desktop-network.json')
}

export function writeDesktopNetworkRuntimeFile(
  dataRoot: string,
  payload: { lanAccessEnabled: boolean, port: number },
): void {
  if (!dataRoot) {
    return
  }
  const target = resolveDesktopNetworkFilePath(dataRoot)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const temp = `${target}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  fs.renameSync(temp, target)
}

export function registerDesktopSettingsRoutes(app: FastifyInstance): void {
  app.get('/app/system/desktop/network', async (request): Promise<ApiSuccessResponse<DesktopNetworkSettings> | ApiErrorResponse> => {
    const authError = await requirePermission(request, 'settings:read')
    if (authError) {
      return authError
    }
    const config = loadServerConfig()
    if (config.runtimeMode !== 'desktop') {
      return businessError('当前运行模式不支持桌面端网络设置', request)
    }
    const stored = await getSystemDesktopNetworkConfig()
    const lanAccessEnabled = stored?.lanAccessEnabled ?? config.desktopLanAccess
    return success({
      lanAccessEnabled,
      port: stored?.port ?? (config.port > 0 ? config.port : DESKTOP_LAN_DEFAULT_PORT),
      host: lanAccessEnabled ? '0.0.0.0' : '127.0.0.1',
      lanAddresses: listLanIpv4Addresses(),
      hasCustomPassword: stored?.hasCustomPassword ?? false,
    }, request)
  })

  app.post('/app/system/desktop/network', async (request): Promise<ApiSuccessResponse<DesktopNetworkSettings> | ApiErrorResponse> => {
    const authError = await requirePermission(request, 'settings:write')
    if (authError) {
      return authError
    }
    const config = loadServerConfig()
    if (config.runtimeMode !== 'desktop') {
      return businessError('当前运行模式不支持桌面端网络设置', request)
    }
    const parsed = desktopNetworkSettingsUpdateRequestSchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return businessError('请求参数无效', request, ErrorCode.INVALID_PARAMS)
    }

    const existing = await getSystemDesktopNetworkConfig()
    let hasCustomPassword = existing?.hasCustomPassword ?? false
    const nextLanEnabled = parsed.data.lanAccessEnabled
    const nextPort = parsed.data.port ?? existing?.port ?? DESKTOP_LAN_DEFAULT_PORT
    const nextPassword = nextLanEnabled ? (parsed.data.newPassword?.trim() ?? '') : ''

    if (nextLanEnabled && !hasCustomPassword && !nextPassword) {
      return businessError(`首次开启局域网访问必须设置管理员密码（${PASSWORD_POLICY_MESSAGE}）`, request)
    }

    if (nextPassword) {
      if (!isStrongPassword(nextPassword)) {
        return businessError(PASSWORD_POLICY_MESSAGE, request)
      }
      const adminUser = await findUserByAccount(config.adminUsername)
      if (!adminUser) {
        return businessError(`未找到管理员账号: ${config.adminUsername}`, request)
      }
      await updateUserPassword(adminUser.id, nextPassword, { keepSessions: true })
      hasCustomPassword = true
    }

    await saveSystemDesktopNetworkConfig({
      lanAccessEnabled: nextLanEnabled,
      port: nextPort,
      hasCustomPassword,
    })
    writeDesktopNetworkRuntimeFile(config.dataRoot, {
      lanAccessEnabled: nextLanEnabled,
      port: nextPort,
    })

    return success({
      lanAccessEnabled: nextLanEnabled,
      port: nextPort,
      host: nextLanEnabled ? '0.0.0.0' : '127.0.0.1',
      lanAddresses: listLanIpv4Addresses(),
      hasCustomPassword,
      restartRequired: true,
    }, request)
  })
}
