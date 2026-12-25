import fs from 'node:fs'
import path from 'node:path'
import { app, dialog, Menu, nativeImage, Tray, type BrowserWindow } from 'electron'
import type { DesktopRunningInstanceInfo } from '@shared/contracts/desktop-ipc'

export interface TrayControllerOptions {
  isPortable: boolean
  getMainWindow: () => BrowserWindow | null
  onShowMainWindow: () => void
  onStopInstance: (instanceId: string) => void
  onOpenDataRoot: () => void
  onOpenWorldRoot?: () => void
  onCheckUpdate: () => void
  onOpenReleaseNotes: () => void
  onQuitRequested: () => void
}

function resolveTrayIconPath(): string {
  const candidates = [
    path.join(process.resourcesPath, 'tray.png'),
    path.resolve(__dirname, '../../resources/tray.png'),
    path.resolve(__dirname, '../../../public/favicon.png'),
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate
    }
  }
  return candidates[0]!
}

export class DesktopTrayController {
  private readonly options: TrayControllerOptions
  private tray: Tray | null = null
  private runningInstances: DesktopRunningInstanceInfo[] = []
  private hintedMinimizeOnce = false
  private showSeparateWorldRoot = false

  constructor(options: TrayControllerOptions) {
    this.options = options
  }

  setShowSeparateWorldRoot(show: boolean): void {
    if (this.showSeparateWorldRoot === show) {
      return
    }
    this.showSeparateWorldRoot = show
    this.rebuildMenu()
  }

  init(): void {
    if (this.tray) return
    const iconPath = resolveTrayIconPath()
    const icon = fs.existsSync(iconPath)
      ? nativeImage.createFromPath(iconPath)
      : nativeImage.createEmpty()
    this.tray = new Tray(icon)
    this.tray.setToolTip('BubbleSharkPanel')
    this.tray.on('double-click', () => {
      this.options.onShowMainWindow()
    })
    this.rebuildMenu()
  }

  updateRunningInstances(instances: DesktopRunningInstanceInfo[]): void {
    this.runningInstances = instances
    if (this.tray) {
      const count = instances.length
      this.tray.setToolTip(count > 0 ? `BubbleSharkPanel - ${count} 个世界运行中` : 'BubbleSharkPanel')
      this.rebuildMenu()
    }
  }

  notifyMinimizedToTrayIfNeeded(): void {
    if (!this.tray || this.hintedMinimizeOnce) {
      return
    }
    this.hintedMinimizeOnce = true
    const runningCount = this.runningInstances.length
    if (process.platform === 'win32') {
      this.tray.displayBalloon({
        title: 'BubbleSharkPanel 仍在后台运行',
        content: runningCount > 0
          ? `当前有 ${runningCount} 个世界运行中，双击托盘图标可重新打开界面。`
          : '已收进系统托盘，双击图标可重新打开界面。',
      })
    }
  }

  async confirmQuitIfRunning(options: { mode?: 'quit' | 'update', targetVersion?: string | null } = {}): Promise<boolean> {
    if (this.runningInstances.length === 0) {
      return true
    }
    const win = this.options.getMainWindow()
    const names = this.runningInstances.map(i => `· ${i.instanceName}`).join('\n')
    const isUpdate = options.mode === 'update'
    const versionLabel = options.targetVersion ? ` v${options.targetVersion}` : ''
    const result = await dialog.showMessageBox(win ?? undefined as never, {
      type: 'warning',
      title: isUpdate ? '确认安全停服并安装更新' : '确认退出 BubbleSharkPanel',
      message: isUpdate
        ? `即将安装更新${versionLabel}，当前有 ${this.runningInstances.length} 个饥荒世界正在运行`
        : `当前有 ${this.runningInstances.length} 个饥荒世界正在运行`,
      detail: isUpdate
        ? `${names}\n\n安装前将自动执行游戏存档并安全停服，完成后静默升级并自动重启新版。`
        : `${names}\n\n退出前将自动执行游戏存档并安全停机，可能需要几秒钟。`,
      buttons: [isUpdate ? '安全停服并安装更新' : '安全停服并退出', '取消'],
      defaultId: 1,
      cancelId: 1,
    })
    return result.response === 0
  }

  private rebuildMenu(): void {
    if (!this.tray) return

    const runningSubmenu: Electron.MenuItemConstructorOptions[] = this.runningInstances.length > 0
      ? this.runningInstances.map(item => ({
          label: `${item.instanceName}（${item.shards.join('+') || '运行中'}）— 安全停服`,
          click: () => {
            this.options.onStopInstance(item.instanceId)
          },
        }))
      : [{ label: '当前无运行中世界', enabled: false }]

    const autoLaunchSupported = app.isPackaged && !this.options.isPortable

    const menu = Menu.buildFromTemplate([
      {
        label: '打开主界面',
        click: () => this.options.onShowMainWindow(),
      },
      {
        label: `运行中世界 (${this.runningInstances.length})`,
        submenu: runningSubmenu,
      },
      {
        label: '打开数据目录',
        click: () => this.options.onOpenDataRoot(),
      },
      ...(this.showSeparateWorldRoot && this.options.onOpenWorldRoot
        ? [{
            label: '打开世界目录',
            click: () => this.options.onOpenWorldRoot?.(),
          }]
        : []),
      { type: 'separator' },
      ...(autoLaunchSupported
        ? [{
            label: '开机自动启动',
            type: 'checkbox' as const,
            checked: app.getLoginItemSettings().openAtLogin,
            click: (menuItem: Electron.MenuItem) => {
              app.setLoginItemSettings({ openAtLogin: menuItem.checked })
            },
          }]
        : []),
      {
        label: '检查桌面端更新',
        click: () => this.options.onCheckUpdate(),
      },
      {
        label: '查看更新日志',
        click: () => this.options.onOpenReleaseNotes(),
      },
      { type: 'separator' },
      {
        label: '退出并停止所有世界',
        click: () => this.options.onQuitRequested(),
      },
    ])

    this.tray.setContextMenu(menu)
  }

  dispose(): void {
    this.tray?.destroy()
    this.tray = null
  }
}
