import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { app, dialog, ipcMain, shell } from 'electron'
import { BackendHost } from './backend-host'
import {
  buildDefaultDataRoot,
  DesktopConfigStore,
  detectLocalDrives,
  discoverExistingDataRoots,
  validateAsciiDirectoryPath,
} from './config-store'
import {
  checkDstFirewallStatus,
  checkGenericFirewallStatus,
  configureDstFirewallWithUac,
  configureGenericFirewallWithUac,
  type FirewallRuleTarget,
} from './firewall'
import { scanLocalKleiSaves } from './local-saves'
import { SleepPreventionController } from './power'
import { SystemProxyBridge } from './proxy-bridge'
import { DesktopTrayController } from './tray'
import { CHRISTMAS_TRAY_RETURN_THRESHOLD_MS } from '@shared/christmas-egg'
import type {
  ChangeDesktopDataRootInput,
  ChangeDesktopDataRootResult,
  DesktopDataRootInspectResult,
  DesktopExistingDataRootCandidate,
  DesktopPreferencesPatch,
  DesktopReleaseNotesOpenReason,
  DesktopRunningInstanceInfo,
  DesktopUpdateInstallResult,
  DesktopUpdateStatus,
} from '@shared/contracts/desktop-ipc'
import { validateDesktopDataPathAgainstInstallDir } from '@shared/desktop-path'
import {
  cleanupEmptyOriginDataRoot,
  copyDataRootContents,
  inspectExistingDataRoot,
  isOriginDataRootEmptyForCleanup,
  validateDataRootChangeTarget,
} from './data-root-migration'
import { DesktopReleaseNotesService } from './release-notes-service'
import { createSystemShutdownHandlers } from './shutdown-coordinator'
import type { PendingCertificatePrompt, ShellStateSnapshot } from './types'
import { DesktopUpdater } from './updater'
import { ensureDisabledChromiumFeatures, WorkspaceManager } from './workspace-manager'
import { isTrustedLocalSenderUrl } from './sender-guard'

export { isTrustedLocalSenderUrl }

function assertLocalSender(event: Electron.IpcMainInvokeEvent, localPort: number | null): void {
  const senderUrl = event.senderFrame?.url || event.sender.getURL()
  if (!isTrustedLocalSenderUrl(senderUrl, localPort)) {
    throw new Error('拒绝来自非本机面板工作区的特权 IPC 调用')
  }
}

function assertShellSender(event: Electron.IpcMainInvokeEvent, manager: WorkspaceManager): void {
  const win = manager.getWindow()
  if (!win || event.sender !== win.webContents) {
    throw new Error('拒绝来自非 Shell 视图的控制 IPC 调用')
  }
}

async function bootstrapApplication(): Promise<void> {
  const gotLock = app.requestSingleInstanceLock()
  if (!gotLock) {
    app.quit()
    return
  }

  if (process.platform === 'win32') {
    ensureDisabledChromiumFeatures(app.commandLine, ['CalculateNativeWinOcclusion'])
  }

  await app.whenReady()

  const configStore = new DesktopConfigStore()
  const dataRoot = await configStore.ensureInitialDataRoot()
  const proxyBridge = new SystemProxyBridge(configStore.get().followSystemProxy)
  const sleepPrevention = new SleepPreventionController()
  const releaseNotesService = new DesktopReleaseNotesService({
    appVersion: app.getVersion(),
    configStore,
  })
  releaseNotesService.initializeOnStartup()

  let runningInstances: DesktopRunningInstanceInfo[] = []
  let pendingCertPrompt: PendingCertificatePrompt | null = null
  let isQuitting = false
  let isSystemShuttingDown = false
  let isHandingOffToInstaller = false
  let isChangingDataRoot = false
  const appInstallDir = path.dirname(process.execPath)

  let workspaceManager: WorkspaceManager
  let trayController: DesktopTrayController
  let updater: DesktopUpdater

  const backendHost = new BackendHost(dataRoot, {
    onStateChange: (snapshot) => {
      if (snapshot.phase === 'ready' && snapshot.port) {
        workspaceManager.onLocalBackendReady(snapshot.port)
      }
      broadcastShellState()
    },
    onRuntimeActivity: (instances) => {
      runningInstances = instances
      sleepPrevention.syncRunningCount(instances.length)
      trayController.updateRunningInstances(instances)
      broadcastShellState()
    },
    onLog: (line) => {
      console.log(`[desktop-backend] ${line}`)
    },
  }, configStore.getDefaultWorldRoot())

  const performQuit = async (
    skipConfirm = false,
    options: { shutdownTimeoutMs?: number, useExit?: boolean } = {},
  ) => {
    if (isQuitting) return
    if (!skipConfirm) {
      const confirmed = await trayController.confirmQuitIfRunning()
      if (!confirmed) return
    }
    isQuitting = true
    proxyBridge.stopPolling()
    workspaceManager.markForceClosing()
    await backendHost.gracefulShutdown(options.shutdownTimeoutMs ?? 30_000)
    if (isSystemShuttingDown) {
      return
    }
    sleepPrevention.release()
    trayController.dispose()
    workspaceManager.dispose()
    if (options.useExit) {
      app.exit(0)
      return
    }
    app.quit()
  }

  const shutdownHandlers = createSystemShutdownHandlers({
    isQuitting: () => isQuitting,
    getRunningInstanceCount: () => runningInstances.length,
    onStartSilentShutdownForRunningInstances: () => {
      void performQuit(true, { shutdownTimeoutMs: 15_000, useExit: true })
    },
    onMarkSystemShuttingDown: () => {
      isSystemShuttingDown = true
      isQuitting = true
    },
    stopProxyPolling: () => proxyBridge.stopPolling(),
    releaseSleepPrevention: () => sleepPrevention.release(),
    disposeTray: () => trayController.dispose(),
    terminateBackendSync: () => backendHost.terminateForSystemShutdown(),
    prepareWorkspaceForSystemShutdown: () => workspaceManager.prepareForSystemShutdown(),
    exitApp: code => app.exit(code),
    onLog: message => console.log(message),
  })

  workspaceManager = new WorkspaceManager(configStore, {
    onCertificatePrompt: (prompt) => {
      pendingCertPrompt = prompt
      workspaceManager.setOverlayOpen(true)
      broadcastShellState()
    },
    onMinimizeToTray: () => {
      trayController.notifyMinimizedToTrayIfNeeded()
    },
    onShellReloaded: () => {
      broadcastShellState()
    },
    onWindowResumed: (hiddenDurationMs) => {
      if (hiddenDurationMs >= CHRISTMAS_TRAY_RETURN_THRESHOLD_MS) {
        workspaceManager.sendToLocalView('bsp-desktop:window-resumed', { hiddenDurationMs })
      }
    },
    onQuerySessionEnd: (event) => {
      shutdownHandlers.handleQuerySessionEnd(event)
    },
    onSessionEnd: (event) => {
      shutdownHandlers.handleSessionEnd(event)
    },
  })

  const buildShellState = (): ShellStateSnapshot => {
    const cfg = configStore.get()
    return {
      version: app.getVersion(),
      isPortable: configStore.isPortable,
      activeWorkspaceId: cfg.activeWorkspaceId,
      remoteWorkspaces: cfg.remoteWorkspaces,
      backend: backendHost.getState(),
      runningInstanceCount: runningInstances.length,
      runningInstances,
      updateStatus: updater.getStatus(),
      hasUnreadReleaseNotes: releaseNotesService.hasUnread(),
      trayPromptPendingCert: pendingCertPrompt,
    }
  }

  const broadcastShellState = () => {
    if (isSystemShuttingDown) return
    const win = workspaceManager.getWindow()
    if (!win || win.isDestroyed()) return
    win.webContents.send('bsp-shell:state', buildShellState())
  }

  const prepareForUpdateInstall = async (targetVersion: string | null): Promise<{ proceed: boolean, error?: string }> => {
    if (isQuitting) {
      return { proceed: false, error: '应用正在退出，请稍候' }
    }
    const confirmed = await trayController.confirmQuitIfRunning({ mode: 'update', targetVersion })
    if (!confirmed) {
      return { proceed: false }
    }
    // 交接给 autoUpdater.quitAndInstall：只释放后端/托盘并隐藏窗口，绝不提前调 app.quit()，
    // 避免主进程先于安装器子进程退出导致升级闪退。
    isQuitting = true
    isHandingOffToInstaller = true
    proxyBridge.stopPolling()
    workspaceManager.markForceClosing()
    workspaceManager.getWindow()?.hide()
    await backendHost.gracefulShutdown(30_000)
    sleepPrevention.release()
    trayController.dispose()
    return { proceed: true }
  }

  updater = new DesktopUpdater({
    isPortable: configStore.isPortable,
    onStatusChange: (status) => {
      releaseNotesService.setAvailableUpdateNotes(
        status.updateAvailable ? (status.releaseNotes ?? null) : null,
      )
      broadcastShellState()
      workspaceManager.sendToLocalView('bsp-desktop:update-status', status)
    },
    onBeforeQuitAndInstall: prepareForUpdateInstall,
    onInstallLaunchFailed: () => {
      if (isSystemShuttingDown) return
      isQuitting = false
      isHandingOffToInstaller = false
      workspaceManager.cancelForceClosing()
      trayController.init()
      workspaceManager.showWindow()
    },
    resolveProxy: () => proxyBridge.resolveCurrent(),
    getLogFilePath: () => path.join(configStore.get().dataRoot, 'logs', 'updater.log'),
  })

  const openReleaseNotesInLocalView = (reason: DesktopReleaseNotesOpenReason) => {
    workspaceManager.showWindow()
    workspaceManager.selectWorkspace('local')
    broadcastShellState()
    workspaceManager.sendToLocalView('bsp-desktop:open-release-notes', reason)
  }

  trayController = new DesktopTrayController({
    isPortable: configStore.isPortable,
    getMainWindow: () => workspaceManager.getWindow(),
    onShowMainWindow: () => workspaceManager.showWindow(),
    onStopInstance: instanceId => backendHost.stopInstance(instanceId),
    onOpenDataRoot: () => {
      const currentRoot = configStore.get().dataRoot
      fs.mkdirSync(currentRoot, { recursive: true })
      void shell.openPath(currentRoot)
    },
    onOpenWorldRoot: () => {
      const currentWorldRoot = configStore.getDefaultWorldRoot()
      fs.mkdirSync(currentWorldRoot, { recursive: true })
      void shell.openPath(currentWorldRoot)
    },
    onCheckUpdate: () => {
      workspaceManager.showWindow()
      void updater.checkForUpdates()
    },
    onOpenReleaseNotes: () => {
      openReleaseNotesInLocalView('manual')
    },
    onQuitRequested: () => {
      void performQuit(false)
    },
  })

  app.on('second-instance', () => {
    workspaceManager.showWindow()
  })

  app.on('before-quit', (event) => {
    if (!isQuitting) {
      event.preventDefault()
      void performQuit(false)
    }
  })

  app.on('window-all-closed', () => {
    if (!isHandingOffToInstaller && !isSystemShuttingDown) {
      app.quit()
    }
  })

  // 注册本机特权 IPC（仅允许 127.0.0.1:<localPort> 调用）
  ipcMain.on('bsp-desktop:get-meta-sync', (event) => {
    const senderUrl = event.senderFrame?.url || event.sender.getURL()
    if (!isTrustedLocalSenderUrl(senderUrl, workspaceManager.getLocalPort())) {
      event.returnValue = null
      return
    }
    event.returnValue = {
      version: app.getVersion(),
      isPortable: configStore.isPortable,
    }
  })

  ipcMain.handle('bsp-desktop:get-meta', (event) => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    return {
      version: app.getVersion(),
      isPortable: configStore.isPortable,
    }
  })

  ipcMain.handle('bsp-desktop:consume-bootstrap-session', (event) => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    return backendHost.getBootstrapSession()
  })

  ipcMain.handle('bsp-desktop:pick-ascii-directory', async (event, defaultPath?: string) => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    const win = workspaceManager.getWindow()
    const picked = await dialog.showOpenDialog(win ?? undefined as never, {
      title: '选择纯英文数据或存档目录',
      defaultPath: defaultPath || configStore.get().dataRoot,
      properties: ['openDirectory', 'createDirectory'],
    })
    if (picked.canceled || picked.filePaths.length === 0) {
      return { ok: false, error: '已取消选择' }
    }
    const chosen = picked.filePaths[0]!
    const invalid = validateAsciiDirectoryPath(chosen)
      ?? validateDesktopDataPathAgainstInstallDir(chosen, appInstallDir, { isPortable: configStore.isPortable })
    if (invalid) {
      return { ok: false, error: invalid }
    }
    return { ok: true, path: path.win32.normalize(chosen) }
  })

  ipcMain.handle('bsp-desktop:pick-offline-package', async (event, defaultPath?: string) => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    const win = workspaceManager.getWindow()
    let initialDir: string | undefined
    const trimmedDefault = typeof defaultPath === 'string' ? defaultPath.trim() : ''
    if (trimmedDefault) {
      try {
        if (fs.existsSync(trimmedDefault)) {
          initialDir = fs.statSync(trimmedDefault).isDirectory() ? trimmedDefault : path.dirname(trimmedDefault)
        }
        else if (fs.existsSync(path.dirname(trimmedDefault))) {
          initialDir = path.dirname(trimmedDefault)
        }
      }
      catch {
        initialDir = undefined
      }
    }
    if (!initialDir) {
      try {
        initialDir = app.getPath('downloads')
      }
      catch {
        initialDir = configStore.get().dataRoot
      }
    }
    const picked = await dialog.showOpenDialog(win ?? undefined as never, {
      title: '选择饥荒服务端离线安装包',
      defaultPath: initialDir,
      properties: ['openFile'],
      filters: [{ name: '离线安装包 (ZIP)', extensions: ['zip'] }],
    })
    if (picked.canceled || picked.filePaths.length === 0) {
      return { ok: false, error: '已取消选择' }
    }
    const chosen = picked.filePaths[0]!
    if (path.extname(chosen).toLowerCase() !== '.zip') {
      return { ok: false, error: '请选择 .zip 格式的离线安装包' }
    }
    try {
      const stat = fs.lstatSync(chosen)
      if (!stat.isFile()) {
        return { ok: false, error: '请选择有效的离线安装包文件（不支持目录或符号链接）' }
      }
    }
    catch {
      return { ok: false, error: '离线安装包不存在或无法读取' }
    }
    return { ok: true, path: path.win32.normalize(chosen) }
  })

  ipcMain.handle('bsp-desktop:suggest-default-data-root', async (event) => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    const drives = await detectLocalDrives()
    const suggested = buildDefaultDataRoot(drives, configStore.appRoot, configStore.isPortable)
    return {
      path: suggested.path,
      freeGb: suggested.freeGb,
      drives,
    }
  })

  ipcMain.handle('bsp-desktop:scan-local-klei-saves', async (event) => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    return scanLocalKleiSaves()
  })

  ipcMain.handle('bsp-desktop:open-path', async (event, targetPath: string) => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    const resolved = path.resolve(String(targetPath || ''))
    if (!resolved) {
      throw new Error('目标目录不存在')
    }
    const currentDataRoot = path.resolve(configStore.get().dataRoot)
    const currentWorldRoot = path.resolve(configStore.getDefaultWorldRoot())
    const currentPluginsRoot = path.join(currentDataRoot, 'panel', 'plugins')
    if (!fs.existsSync(resolved)) {
      if (
        resolved.toLowerCase() === currentDataRoot.toLowerCase()
        || resolved.toLowerCase() === currentWorldRoot.toLowerCase()
        || resolved.toLowerCase() === currentPluginsRoot.toLowerCase()
      ) {
        fs.mkdirSync(resolved, { recursive: true })
      }
      else {
        throw new Error('目标目录不存在')
      }
    }
    const openError = await shell.openPath(resolved)
    if (openError) {
      throw new Error(openError)
    }
  })

  ipcMain.handle('bsp-desktop:open-external', async (event, rawUrl: string) => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    const parsed = new URL(String(rawUrl || ''))
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('仅支持打开 http/https 链接')
    }
    await shell.openExternal(parsed.toString())
  })

  ipcMain.handle('bsp-desktop:get-proxy-status', async (event) => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    const info = await proxyBridge.resolveCurrent()
    return {
      enabled: info.enabled,
      detectedProxy: info.detectedProxy,
      followSystem: proxyBridge.getFollowSystem(),
    }
  })

  ipcMain.handle('bsp-desktop:set-follow-proxy', async (event, follow: boolean) => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    const next = Boolean(follow)
    configStore.update({ followSystemProxy: next })
    proxyBridge.setFollowSystem(next)
    const info = await proxyBridge.resolveCurrent()
    backendHost.updateProxy(info)
  })

  ipcMain.handle('bsp-desktop:check-firewall', async (event, installPaths: string[]) => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    return checkDstFirewallStatus(Array.isArray(installPaths) ? installPaths : [])
  })

  ipcMain.handle('bsp-desktop:configure-firewall', async (event, installPaths: string[]) => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    return configureDstFirewallWithUac(Array.isArray(installPaths) ? installPaths : [])
  })

  ipcMain.handle('bsp-desktop:check-generic-firewall', async (event, target: FirewallRuleTarget) => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    return checkGenericFirewallStatus(target && typeof target === 'object' ? target : {})
  })

  ipcMain.handle('bsp-desktop:configure-generic-firewall', async (event, target: FirewallRuleTarget) => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    return configureGenericFirewallWithUac(target && typeof target === 'object' ? target : {})
  })

  ipcMain.handle('bsp-desktop:restart-backend', async (event) => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    const proxy = await proxyBridge.resolveCurrent()
    return backendHost.restart(proxy)
  })

  ipcMain.handle('bsp-desktop:get-update-status', (event): DesktopUpdateStatus => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    return updater.getStatus()
  })

  ipcMain.handle('bsp-desktop:check-update', async (event): Promise<DesktopUpdateStatus> => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    return updater.checkForUpdates()
  })

  ipcMain.handle('bsp-desktop:download-update', async (event): Promise<DesktopUpdateStatus> => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    return updater.downloadUpdate()
  })

  ipcMain.handle('bsp-desktop:cancel-update-download', (event): DesktopUpdateStatus => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    return updater.cancelDownload()
  })

  ipcMain.handle('bsp-desktop:quit-and-install-update', async (event): Promise<DesktopUpdateInstallResult> => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    return updater.quitAndInstall()
  })

  ipcMain.handle('bsp-desktop:install-update', async (event) => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    await updater.downloadAndInstall()
  })

  ipcMain.handle('bsp-desktop:get-preferences', (event) => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    return configStore.getPreferences()
  })

  ipcMain.handle('bsp-desktop:update-preferences', async (event, patch: DesktopPreferencesPatch) => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    const next = configStore.updatePreferences(patch ?? {})
    if (patch?.defaultWorldRoot !== undefined) {
      backendHost.updateInstancesRoot(next.defaultWorldRoot)
      trayController.setShowSeparateWorldRoot(!configStore.isDefaultWorldRootFollowingDataRoot())
    }
    if (typeof patch?.followSystemProxy === 'boolean') {
      proxyBridge.setFollowSystem(next.followSystemProxy)
      const info = await proxyBridge.resolveCurrent()
      backendHost.updateProxy(info)
    }
    return next
  })

  ipcMain.handle('bsp-desktop:inspect-data-root', (event, targetPath: string): DesktopDataRootInspectResult => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    return inspectExistingDataRoot(String(targetPath || ''), {
      appInstallDir,
      isPortable: configStore.isPortable,
    })
  })

  ipcMain.handle('bsp-desktop:discover-existing-data-roots', async (event): Promise<DesktopExistingDataRootCandidate[]> => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    const drives = await detectLocalDrives()
    return discoverExistingDataRoots(drives, {
      currentDataRoot: configStore.get().dataRoot,
      appInstallDir,
      isPortable: configStore.isPortable,
    })
  })

  ipcMain.handle('bsp-desktop:change-data-root', async (event, input: ChangeDesktopDataRootInput): Promise<ChangeDesktopDataRootResult> => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    if (isChangingDataRoot) {
      return { ok: false, error: '正在更改面板数据目录，请稍候' }
    }
    if (runningInstances.length > 0) {
      return { ok: false, error: '当前有运行中的世界，请先安全停服后再更改面板数据目录' }
    }

    const mode = input?.mode === 'attach' ? 'attach' : 'migrate'
    const prevConfig = configStore.get()
    const check = validateDataRootChangeTarget(prevConfig.dataRoot, input?.nextDataRoot ?? '', {
      mode,
      appInstallDir,
      isPortable: configStore.isPortable,
    })
    if (!check.ok) {
      return { ok: false, error: check.error }
    }

    isChangingDataRoot = true
    const prevPort = workspaceManager.getLocalPort()
    const canCleanupOld = mode === 'migrate' && isOriginDataRootEmptyForCleanup(prevConfig.dataRoot)
    const proxy = await proxyBridge.resolveCurrent()

    try {
      await backendHost.gracefulShutdown(20_000)

      if (mode === 'migrate') {
        try {
          copyDataRootContents(prevConfig.dataRoot, check.normalizedTarget)
        }
        catch (error) {
          const msg = error instanceof Error ? error.message : '迁移数据目录文件失败'
          await backendHost.start(proxy).catch(() => {})
          return { ok: false, error: msg }
        }
      }

      const nextPrefs = configStore.setDataRoot(check.normalizedTarget, {
        syncDefaultWorldRoot: input?.syncDefaultWorldRoot,
      })
      backendHost.setDataRoot(nextPrefs.dataRoot)
      backendHost.setInstancesRoot(nextPrefs.defaultWorldRoot)

      try {
        const started = await backendHost.start(proxy)
        const cleanedPreviousRoot = canCleanupOld ? cleanupEmptyOriginDataRoot(prevConfig.dataRoot) : false
        trayController.setShowSeparateWorldRoot(!configStore.isDefaultWorldRootFollowingDataRoot())
        broadcastShellState()
        return {
          ok: true,
          mode,
          preferences: nextPrefs,
          previousDataRoot: prevConfig.dataRoot,
          cleanedPreviousRoot,
          reloaded: started.port !== prevPort,
        }
      }
      catch (error) {
        const msg = error instanceof Error ? error.message : (mode === 'attach' ? '关联已有数据目录后启动本地后端失败' : '新数据目录下启动本地后端失败')
        configStore.update({
          dataRoot: prevConfig.dataRoot,
          defaultWorldRoot: prevConfig.defaultWorldRoot,
        })
        backendHost.setDataRoot(prevConfig.dataRoot)
        backendHost.setInstancesRoot(configStore.getDefaultWorldRoot())
        await backendHost.start(proxy).catch(() => {})
        trayController.setShowSeparateWorldRoot(!configStore.isDefaultWorldRootFollowingDataRoot())
        broadcastShellState()
        return { ok: false, error: msg }
      }
    }
    finally {
      isChangingDataRoot = false
    }
  })

  ipcMain.handle('bsp-desktop:get-release-notes', async (event) => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    return releaseNotesService.getState()
  })

  ipcMain.handle('bsp-desktop:mark-release-notes-seen', async (event, version?: string) => {
    assertLocalSender(event, workspaceManager.getLocalPort())
    const nextState = await releaseNotesService.markSeen(version)
    broadcastShellState()
    return nextState
  })

  // 注册 Shell 控制 IPC（仅允许外框 BrowserWindow 调用）
  ipcMain.handle('bsp-shell:get-state', (event) => {
    assertShellSender(event, workspaceManager)
    return buildShellState()
  })

  ipcMain.handle('bsp-shell:select-workspace', (event, workspaceId: string) => {
    assertShellSender(event, workspaceManager)
    workspaceManager.selectWorkspace(workspaceId)
    broadcastShellState()
  })

  ipcMain.handle('bsp-shell:add-remote-workspace', (event, input: { name: string, url: string }) => {
    assertShellSender(event, workspaceManager)
    const res = configStore.addRemoteWorkspace(input.name, input.url)
    if (res.ok) {
      workspaceManager.selectWorkspace(res.workspace.id)
      broadcastShellState()
    }
    return res
  })

  ipcMain.handle('bsp-shell:remove-remote-workspace', (event, workspaceId: string) => {
    assertShellSender(event, workspaceManager)
    configStore.removeRemoteWorkspace(workspaceId)
    workspaceManager.removeRemoteWorkspaceView(workspaceId)
    broadcastShellState()
  })

  ipcMain.handle('bsp-shell:reload-workspace', (event) => {
    assertShellSender(event, workspaceManager)
    workspaceManager.reloadActiveWorkspace()
  })

  ipcMain.handle('bsp-shell:restart-backend', async (event) => {
    assertShellSender(event, workspaceManager)
    const proxy = await proxyBridge.resolveCurrent()
    return backendHost.restart(proxy)
  })

  ipcMain.handle('bsp-shell:check-update', async (event) => {
    assertShellSender(event, workspaceManager)
    return updater.checkForUpdates()
  })

  ipcMain.handle('bsp-shell:download-update', async (event) => {
    assertShellSender(event, workspaceManager)
    return updater.downloadUpdate()
  })

  ipcMain.handle('bsp-shell:cancel-update-download', (event) => {
    assertShellSender(event, workspaceManager)
    return updater.cancelDownload()
  })

  ipcMain.handle('bsp-shell:quit-and-install-update', async (event) => {
    assertShellSender(event, workspaceManager)
    return updater.quitAndInstall()
  })

  ipcMain.handle('bsp-shell:install-update', async (event) => {
    assertShellSender(event, workspaceManager)
    await updater.downloadAndInstall()
  })

  ipcMain.handle('bsp-shell:open-release-notes', (event) => {
    assertShellSender(event, workspaceManager)
    openReleaseNotesInLocalView('manual')
  })

  ipcMain.handle('bsp-shell:trigger-christmas-egg', (event) => {
    assertShellSender(event, workspaceManager)
    workspaceManager.sendToLocalView('bsp-desktop:christmas-trigger', { source: 'shell' })
  })

  ipcMain.handle('bsp-shell:set-overlay-open', (event, open: boolean) => {
    assertShellSender(event, workspaceManager)
    workspaceManager.setOverlayOpen(Boolean(open))
  })

  ipcMain.handle('bsp-shell:respond-cert-prompt', (event, requestId: string, trust: boolean) => {
    assertShellSender(event, workspaceManager)
    if (pendingCertPrompt?.requestId === requestId) {
      pendingCertPrompt = null
      workspaceManager.setOverlayOpen(false)
    }
    workspaceManager.resolveCertificatePrompt(requestId, Boolean(trust))
    broadcastShellState()
  })

  ipcMain.handle('bsp-shell:window-minimize', (event) => {
    assertShellSender(event, workspaceManager)
    workspaceManager.getWindow()?.minimize()
  })

  ipcMain.handle('bsp-shell:window-toggle-maximize', (event) => {
    assertShellSender(event, workspaceManager)
    const win = workspaceManager.getWindow()
    if (!win) return { maximized: false }
    if (win.isMaximized()) {
      win.unmaximize()
      return { maximized: false }
    }
    win.maximize()
    return { maximized: true }
  })

  ipcMain.handle('bsp-shell:window-close', (event) => {
    assertShellSender(event, workspaceManager)
    workspaceManager.getWindow()?.close()
  })

  ipcMain.handle('bsp-shell:window-is-maximized', (event) => {
    assertShellSender(event, workspaceManager)
    return workspaceManager.getWindow()?.isMaximized() ?? false
  })

  workspaceManager.createWindow()
  trayController.init()
  trayController.setShowSeparateWorldRoot(!configStore.isDefaultWorldRootFollowingDataRoot())

  const initialProxy = await proxyBridge.resolveCurrent()
  proxyBridge.startPolling((nextProxy) => {
    backendHost.updateProxy(nextProxy)
  })

  try {
    await backendHost.start(initialProxy)
  }
  catch (error) {
    console.error('[desktop] 启动本地后端失败:', error)
    broadcastShellState()
  }
}

if (process.versions.electron && app && typeof app.requestSingleInstanceLock === 'function' && !process.env.VITEST) {
  void bootstrapApplication()
}
