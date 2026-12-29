import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const electronMocks = vi.hoisted(() => {
  const { EventEmitter: EE } = require('node:events') as typeof import('node:events')

  class MockWebContents extends EE {
    destroyed = false
    currentUrl = ''
    invalidate = vi.fn()
    loadURL = vi.fn(async (url: string) => {
      this.currentUrl = url
    })
    reload = vi.fn()
    close = vi.fn(() => {
      this.destroyed = true
    })
    getURL = vi.fn(() => this.currentUrl)
    setWindowOpenHandler = vi.fn()
    send = vi.fn()
    isDestroyed(): boolean {
      return this.destroyed
    }
  }

  class MockWebContentsView {
    webContents = new MockWebContents()
    visible = true
    bounds: { x: number, y: number, width: number, height: number } | null = null
    setVisible = vi.fn((visible: boolean) => {
      this.visible = visible
    })
    setBounds = vi.fn((bounds: { x: number, y: number, width: number, height: number }) => {
      this.bounds = bounds
    })
  }

  class MockBrowserWindow extends EE {
    webContents = new MockWebContents()
    contentView = {
      addChildView: vi.fn(),
      removeChildView: vi.fn(),
    }
    destroyed = false
    visible = false
    minimized = false
    maximized = false
    focused = false
    contentSize: [number, number] = [1320, 840]
    bounds = { x: 100, y: 120, width: 1320, height: 840 }
    normalBounds = { x: 100, y: 120, width: 1320, height: 840 }

    isDestroyed(): boolean {
      return this.destroyed
    }
    isVisible(): boolean {
      return this.visible
    }
    isMinimized(): boolean {
      return this.minimized
    }
    isMaximized(): boolean {
      return this.maximized
    }
    isFocused(): boolean {
      return this.focused
    }
    getContentSize(): [number, number] {
      return [...this.contentSize] as [number, number]
    }
    getBounds() {
      return { ...this.bounds }
    }
    getNormalBounds() {
      return { ...this.normalBounds }
    }
    show = vi.fn(() => {
      this.visible = true
      this.emit('show')
    })
    showInactive = vi.fn(() => {
      this.visible = true
      this.emit('show')
    })
    hide = vi.fn(() => {
      this.visible = false
      this.emit('hide')
    })
    restore = vi.fn(() => {
      this.minimized = false
      this.visible = true
      this.emit('restore')
    })
    focus = vi.fn(() => {
      this.focused = true
      this.emit('focus')
    })
    loadFile = vi.fn(async () => {})
    loadURL = vi.fn(async () => {})
  }

  const app = new EE()
  const powerMonitor = new EE()
  const screen = new EE()
  const windows: MockBrowserWindow[] = []
  const views: MockWebContentsView[] = []

  const BrowserWindowCtor = vi.fn(() => {
    const win = new MockBrowserWindow()
    windows.push(win)
    return win
  })

  const WebContentsViewCtor = vi.fn(() => {
    const view = new MockWebContentsView()
    views.push(view)
    return view
  })

  return {
    app,
    powerMonitor,
    screen,
    windows,
    views,
    BrowserWindowCtor,
    WebContentsViewCtor,
    session: {
      fromPartition: vi.fn(() => ({
        setCertificateVerifyProc: vi.fn(),
      })),
    },
    shell: {
      openExternal: vi.fn(),
    },
  }
})

vi.mock('electron', () => ({
  app: electronMocks.app,
  powerMonitor: electronMocks.powerMonitor,
  screen: electronMocks.screen,
  BrowserWindow: electronMocks.BrowserWindowCtor,
  WebContentsView: electronMocks.WebContentsViewCtor,
  session: electronMocks.session,
  shell: electronMocks.shell,
}))

import type { DesktopConfigStore } from './config-store'
import {
  computeActiveViewBounds,
  ensureDisabledChromiumFeatures,
  resolveLocalReloadUrl,
  WorkspaceManager,
} from './workspace-manager'

function createMockConfigStore(overrides: Partial<ReturnType<DesktopConfigStore['get']>> = {}) {
  const state = {
    version: 1,
    dataRoot: 'D:\\BubbleSharkData',
    followSystemProxy: true,
    minimizeToTray: true,
    autoLaunch: false,
    activeWorkspaceId: 'local',
    remoteWorkspaces: [],
    trustedCerts: {},
    windowBounds: { width: 1320, height: 840 },
    ...overrides,
  }
  return {
    get: vi.fn(() => structuredClone(state)),
    update: vi.fn((patch: Record<string, unknown>) => {
      Object.assign(state, patch)
      return structuredClone(state)
    }),
    trustCertificate: vi.fn(),
  } as unknown as DesktopConfigStore & {
    get: ReturnType<typeof vi.fn>
    update: ReturnType<typeof vi.fn>
    trustCertificate: ReturnType<typeof vi.fn>
  }
}

describe('resolveLocalReloadUrl', () => {
  it('preserves pathname, query, and hash when local port changes', () => {
    expect(resolveLocalReloadUrl('http://127.0.0.1:49200/#/desktop/settings?tab=dirs', 51300, true))
      .toBe('http://127.0.0.1:51300/#/desktop/settings?tab=dirs')
    expect(resolveLocalReloadUrl('http://127.0.0.1:49200/desktop/setup?step=1', 51300, true))
      .toBe('http://127.0.0.1:51300/desktop/setup?step=1')
  })

  it('skips reload when port is unchanged and origin already matches', () => {
    expect(resolveLocalReloadUrl('http://127.0.0.1:8888/#/desktop/settings', 8888, false)).toBeNull()
    expect(resolveLocalReloadUrl('', 8888, false)).toBe('http://127.0.0.1:8888/')
  })
})

describe('ensureDisabledChromiumFeatures', () => {
  it('appends features when switch is empty', () => {
    let value = ''
    const commandLine = {
      getSwitchValue: vi.fn(() => value),
      appendSwitch: vi.fn((_name: string, nextValue?: string) => {
        value = nextValue ?? ''
      }),
    }

    expect(ensureDisabledChromiumFeatures(commandLine, ['CalculateNativeWinOcclusion'])).toBe(true)
    expect(commandLine.appendSwitch).toHaveBeenCalledWith('disable-features', 'CalculateNativeWinOcclusion')
    expect(value).toBe('CalculateNativeWinOcclusion')
  })

  it('merges into existing features and stays idempotent', () => {
    let value = 'FooFeature, BarFeature'
    const commandLine = {
      getSwitchValue: vi.fn(() => value),
      appendSwitch: vi.fn((_name: string, nextValue?: string) => {
        value = nextValue ?? ''
      }),
    }

    expect(ensureDisabledChromiumFeatures(commandLine, ['CalculateNativeWinOcclusion', 'BarFeature'])).toBe(true)
    expect(value).toBe('FooFeature,BarFeature,CalculateNativeWinOcclusion')

    commandLine.appendSwitch.mockClear()
    expect(ensureDisabledChromiumFeatures(commandLine, ['CalculateNativeWinOcclusion'])).toBe(false)
    expect(commandLine.appendSwitch).not.toHaveBeenCalled()
  })
})

describe('computeActiveViewBounds', () => {
  it('returns null for minimized or invalid content dimensions', () => {
    expect(computeActiveViewBounds(0, 0)).toBeNull()
    expect(computeActiveViewBounds(800, 40)).toBeNull()
    expect(computeActiveViewBounds(800, 20)).toBeNull()
    expect(computeActiveViewBounds(Number.NaN, 600)).toBeNull()
  })

  it('subtracts header height for valid dimensions', () => {
    expect(computeActiveViewBounds(1320, 840)).toEqual({
      x: 0,
      y: 40,
      width: 1320,
      height: 800,
    })
  })
})

describe('WorkspaceManager visual recovery & lifecycle', () => {
  let manager: WorkspaceManager | null = null

  beforeEach(() => {
    vi.useFakeTimers()
    electronMocks.windows.length = 0
    electronMocks.views.length = 0
    electronMocks.app.removeAllListeners()
    electronMocks.powerMonitor.removeAllListeners()
    electronMocks.screen.removeAllListeners()
    vi.clearAllMocks()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    manager?.dispose()
    manager = null
    electronMocks.app.removeAllListeners()
    electronMocks.powerMonitor.removeAllListeners()
    electronMocks.screen.removeAllListeners()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  function setupReadyManager(callbacks?: {
    onMinimizeToTray?: () => void
    onShellReloaded?: () => void
    onWindowResumed?: (hiddenDurationMs: number) => void
    onQuerySessionEnd?: (event: Electron.WindowSessionEndEvent) => void
    onSessionEnd?: (event: Electron.WindowSessionEndEvent) => void
  }) {
    const configStore = createMockConfigStore()
    const onCertificatePrompt = vi.fn()
    const onMinimizeToTray = vi.fn(callbacks?.onMinimizeToTray)
    const onShellReloaded = vi.fn(callbacks?.onShellReloaded)
    const onWindowResumed = vi.fn(callbacks?.onWindowResumed)
    const onQuerySessionEnd = vi.fn(callbacks?.onQuerySessionEnd)
    const onSessionEnd = vi.fn(callbacks?.onSessionEnd)
    manager = new WorkspaceManager(configStore, {
      onCertificatePrompt,
      onMinimizeToTray,
      onShellReloaded,
      onWindowResumed,
      onQuerySessionEnd,
      onSessionEnd,
    })
    const win = manager.createWindow() as unknown as InstanceType<typeof EventEmitter> & {
      webContents: any
      contentView: {
        addChildView: ReturnType<typeof vi.fn>
        removeChildView: ReturnType<typeof vi.fn>
      }
      visible: boolean
      minimized: boolean
      focused: boolean
      contentSize: [number, number]
      bounds: { x: number, y: number, width: number, height: number }
      show: ReturnType<typeof vi.fn>
      showInactive: ReturnType<typeof vi.fn>
      hide: ReturnType<typeof vi.fn>
      restore: ReturnType<typeof vi.fn>
      focus: ReturnType<typeof vi.fn>
      loadFile: ReturnType<typeof vi.fn>
      loadURL: ReturnType<typeof vi.fn>
    }
    manager.onLocalBackendReady(49200)
    const localView = electronMocks.views[0]!
    win.visible = true
    win.webContents.invalidate.mockClear()
    localView.webContents.invalidate.mockClear()
    localView.setBounds.mockClear()
    localView.setVisible.mockClear()
    configStore.update.mockClear()
    return { configStore, onMinimizeToTray, onShellReloaded, onQuerySessionEnd, onSessionEnd, win, localView }
  }

  it('bounces active view bounds, invalidates webContents, and schedules delayed repaints on showWindow/show/restore', () => {
    const { win, localView } = setupReadyManager()

    // 模拟隐藏超过 30s 后通过 showWindow 恢复 -> 触发深恢复（立即 + 150ms + 500ms）
    win.hide()
    vi.advanceTimersByTime(35_000)

    manager!.showWindow()
    expect(localView.setVisible).toHaveBeenCalledWith(true)
    expect(localView.setBounds).toHaveBeenCalledWith({ x: 0, y: 40, width: 1320, height: 799 })
    expect(localView.setBounds).toHaveBeenCalledWith({ x: 0, y: 40, width: 1320, height: 800 })
    expect(win.webContents.invalidate).toHaveBeenCalledTimes(2) // show 事件 + showWindow 本身
    expect(localView.webContents.invalidate).toHaveBeenCalledTimes(2)

    win.webContents.invalidate.mockClear()
    localView.webContents.invalidate.mockClear()

    vi.advanceTimersByTime(150)
    expect(win.webContents.invalidate).toHaveBeenCalledTimes(1)
    expect(localView.webContents.invalidate).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(350)
    expect(win.webContents.invalidate).toHaveBeenCalledTimes(2)
    expect(localView.webContents.invalidate).toHaveBeenCalledTimes(2)

    // 模拟最小化后从任务栏 restore
    win.minimized = true
    win.emit('minimize')
    win.webContents.invalidate.mockClear()
    localView.webContents.invalidate.mockClear()
    localView.setBounds.mockClear()

    win.restore()
    expect(localView.setBounds).toHaveBeenCalledWith({ x: 0, y: 40, width: 1320, height: 799 })
    expect(localView.setBounds).toHaveBeenCalledWith({ x: 0, y: 40, width: 1320, height: 800 })
    expect(win.webContents.invalidate).toHaveBeenCalledTimes(1)
    expect(localView.webContents.invalidate).toHaveBeenCalledTimes(1)
  })

  it('ignores minimize resize/move, avoids 0x0 bounds, and debounces normal bounds persistence', () => {
    const { configStore, win, localView } = setupReadyManager()

    win.minimized = true
    win.contentSize = [0, 0]
    win.bounds = { x: -32000, y: -32000, width: 160, height: 28 }
    win.emit('resize')
    win.emit('move')
    vi.advanceTimersByTime(500)

    expect(localView.setBounds).not.toHaveBeenCalled()
    expect(configStore.update).not.toHaveBeenCalled()

    // 恢复正常尺寸后，连续 resize 应仅在 250ms 防抖后落盘一次
    win.minimized = false
    win.contentSize = [1400, 900]
    win.bounds = { x: 80, y: 90, width: 1400, height: 900 }
    win.emit('resize')
    win.emit('resize')
    expect(configStore.update).not.toHaveBeenCalled()

    vi.advanceTimersByTime(250)
    expect(configStore.update).toHaveBeenCalledTimes(1)
    expect(configStore.update).toHaveBeenCalledWith({
      windowBounds: {
        x: 80,
        y: 90,
        width: 1400,
        height: 900,
        maximized: false,
      },
    })

    // 持久化抛错不应中断进程
    configStore.update.mockImplementationOnce(() => {
      throw new Error('EBUSY')
    })
    win.emit('move')
    expect(() => vi.advanceTimersByTime(250)).not.toThrow()
  })

  it('handles powerMonitor and screen events immediately when visible and defers when hidden', () => {
    const { win, localView } = setupReadyManager()

    electronMocks.powerMonitor.emit('resume')
    expect(win.webContents.invalidate).toHaveBeenCalledTimes(1)
    expect(localView.webContents.invalidate).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(180)
    expect(win.webContents.invalidate).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(420)
    expect(win.webContents.invalidate).toHaveBeenCalledTimes(3)

    win.webContents.invalidate.mockClear()
    electronMocks.screen.emit('display-metrics-changed')
    expect(win.webContents.invalidate).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(600)
    expect(win.webContents.invalidate).toHaveBeenCalledTimes(3)

    // 窗口隐藏时收到解锁事件：不立即刷新，标记待深恢复
    win.hide()
    win.webContents.invalidate.mockClear()
    localView.webContents.invalidate.mockClear()

    electronMocks.powerMonitor.emit('unlock-screen')
    vi.advanceTimersByTime(1000)
    expect(win.webContents.invalidate).not.toHaveBeenCalled()

    // 下次 show 时应执行深恢复（立即 + 150ms + 500ms）
    win.show()
    expect(win.webContents.invalidate).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(150)
    expect(win.webContents.invalidate).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(350)
    expect(win.webContents.invalidate).toHaveBeenCalledTimes(3)
  })

  it('recovers GPU crashes with guarded hide/show bounce, cooldown, and ignores clean-exit or non-GPU processes', () => {
    const { win, onMinimizeToTray } = setupReadyManager()

    // 非 GPU 与 clean-exit 应忽略
    electronMocks.app.emit('child-process-gone', {}, { type: 'Utility', reason: 'crashed', exitCode: 1 })
    electronMocks.app.emit('child-process-gone', {}, { type: 'GPU', reason: 'clean-exit', exitCode: 0 })
    vi.advanceTimersByTime(1000)
    expect(win.hide).not.toHaveBeenCalled()

    // 可见且未聚焦 -> 200ms 后 hide -> showInactive，不触发 onMinimizeToTray
    win.focused = false
    electronMocks.app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: -1073741819 })
    expect(win.hide).not.toHaveBeenCalled()
    vi.advanceTimersByTime(200)
    expect(win.hide).toHaveBeenCalledTimes(1)
    expect(win.showInactive).toHaveBeenCalledTimes(1)
    expect(win.show).not.toHaveBeenCalled()
    expect(onMinimizeToTray).not.toHaveBeenCalled()

    // 5 秒冷却期内再次崩溃 -> 不再 hide/show bounce，仅触发刷新（立即 + 200ms + 600ms）
    win.webContents.invalidate.mockClear()
    electronMocks.app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 1 })
    expect(win.webContents.invalidate).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(200)
    expect(win.hide).toHaveBeenCalledTimes(1)
    expect(win.webContents.invalidate).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(400)
    expect(win.webContents.invalidate).toHaveBeenCalledTimes(3)

    // 冷却期结束后且窗口聚焦 -> hide -> show -> focus
    vi.advanceTimersByTime(5_500)
    win.focused = true
    electronMocks.app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 1 })
    vi.advanceTimersByTime(200)
    expect(win.hide).toHaveBeenCalledTimes(2)
    expect(win.show).toHaveBeenCalledTimes(1)
    expect(win.focus).toHaveBeenCalledTimes(1)
    expect(onMinimizeToTray).not.toHaveBeenCalled()

    // 隐藏态 GPU 崩溃 -> 仅记脏，不执行 hide/show
    win.hide()
    win.hide.mockClear()
    vi.advanceTimersByTime(6_000)
    electronMocks.app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 1 })
    vi.advanceTimersByTime(1000)
    expect(win.hide).not.toHaveBeenCalled()
  })

  it('auto-reloads shell and localView on render-process-gone up to 3 times per 60s', () => {
    const { win, localView, onShellReloaded } = setupReadyManager()

    win.loadFile.mockClear()
    win.webContents.emit('render-process-gone', {}, { reason: 'clean-exit', exitCode: 0 })
    expect(win.loadFile).not.toHaveBeenCalled()

    for (let i = 1; i <= 3; i += 1) {
      win.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })
      expect(win.loadFile).toHaveBeenCalledTimes(i)
      win.webContents.emit('did-finish-load')
    }
    expect(onShellReloaded).toHaveBeenCalledTimes(3)

    // 第 4 次在 60s 内应熔断
    win.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })
    expect(win.loadFile).toHaveBeenCalledTimes(3)

    // localView 同样限制 60s 内最多 3 次
    localView.webContents.currentUrl = 'http://127.0.0.1:49200/#/desktop/settings'
    localView.webContents.loadURL.mockClear()
    localView.webContents.emit('render-process-gone', {}, { reason: 'clean-exit', exitCode: 0 })
    expect(localView.webContents.loadURL).not.toHaveBeenCalled()

    for (let i = 1; i <= 3; i += 1) {
      localView.webContents.emit('render-process-gone', {}, { reason: 'oom', exitCode: 1 })
      expect(localView.webContents.loadURL).toHaveBeenCalledTimes(i)
      expect(localView.webContents.loadURL).toHaveBeenLastCalledWith('http://127.0.0.1:49200/#/desktop/settings')
    }
    localView.webContents.emit('render-process-gone', {}, { reason: 'oom', exitCode: 1 })
    expect(localView.webContents.loadURL).toHaveBeenCalledTimes(3)
  })

  it('removes all system listeners and clears timers on dispose', () => {
    const { win, localView } = setupReadyManager()

    expect(electronMocks.powerMonitor.listenerCount('resume')).toBe(1)
    expect(electronMocks.powerMonitor.listenerCount('unlock-screen')).toBe(1)
    expect(electronMocks.screen.listenerCount('display-metrics-changed')).toBe(1)
    expect(electronMocks.app.listenerCount('child-process-gone')).toBe(1)

    // 挂起延迟刷新与 GPU 恢复定时器后再 dispose
    electronMocks.powerMonitor.emit('resume')
    electronMocks.app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 1 })
    win.webContents.invalidate.mockClear()
    localView.webContents.invalidate.mockClear()
    win.hide.mockClear()

    manager!.dispose()
    manager = null

    expect(electronMocks.powerMonitor.listenerCount('suspend')).toBe(0)
    expect(electronMocks.powerMonitor.listenerCount('lock-screen')).toBe(0)
    expect(electronMocks.powerMonitor.listenerCount('resume')).toBe(0)
    expect(electronMocks.powerMonitor.listenerCount('unlock-screen')).toBe(0)
    expect(electronMocks.screen.listenerCount('display-metrics-changed')).toBe(0)
    expect(electronMocks.screen.listenerCount('display-added')).toBe(0)
    expect(electronMocks.screen.listenerCount('display-removed')).toBe(0)
    expect(electronMocks.app.listenerCount('child-process-gone')).toBe(0)

    vi.advanceTimersByTime(10_000)
    expect(win.webContents.invalidate).not.toHaveBeenCalled()
    expect(localView.webContents.invalidate).not.toHaveBeenCalled()
    expect(win.hide).not.toHaveBeenCalled()
  })

  it('notifies onWindowResumed once with elapsed hidden duration and ignores GPU bounce', () => {
    const onWindowResumed = vi.fn()
    const { win } = setupReadyManager({ onWindowResumed })

    win.emit('hide')
    win.visible = false
    vi.advanceTimersByTime(31 * 60_000)

    manager!.showWindow()
    expect(onWindowResumed).toHaveBeenCalledTimes(1)
    expect(onWindowResumed.mock.calls[0]![0]).toBeGreaterThanOrEqual(31 * 60_000)

    // 模拟 GPU bounce：隐藏再显示但未真实长时间隐藏，不应触发 onWindowResumed
    onWindowResumed.mockClear()
    electronMocks.app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 1 })
    vi.advanceTimersByTime(1000)
    expect(onWindowResumed).not.toHaveBeenCalled()
  })

  it('forwards query-session-end and session-end callbacks and flushes pending window bounds', () => {
    const { configStore, onQuerySessionEnd, onSessionEnd, win } = setupReadyManager()

    win.bounds = { x: 120, y: 140, width: 1360, height: 860 }
    win.emit('move')
    expect(configStore.update).not.toHaveBeenCalled()

    const queryEvent = { reasons: ['shutdown'], preventDefault: vi.fn() } as unknown as Electron.WindowSessionEndEvent
    win.emit('query-session-end', queryEvent)
    expect(configStore.update).toHaveBeenCalledTimes(1)
    expect(onQuerySessionEnd).toHaveBeenCalledWith(queryEvent)

    const endEvent = { reasons: ['shutdown'] } as unknown as Electron.WindowSessionEndEvent
    win.emit('session-end', endEvent)
    expect(onSessionEnd).toHaveBeenCalledWith(endEvent)
  })

  it('suppresses tray interception, crash recovery, GPU bounce, and beforeunload during system shutdown or force close', () => {
    const { onMinimizeToTray, win, localView } = setupReadyManager()

    // 正常状态下关闭窗口会拦截并隐藏到托盘
    const normalClose = { preventDefault: vi.fn() }
    win.emit('close', normalClose)
    expect(normalClose.preventDefault).toHaveBeenCalledTimes(1)
    expect(onMinimizeToTray).toHaveBeenCalledTimes(1)

    // 正常状态下 will-prevent-unload 不绕过页面拦截
    const normalUnload = { preventDefault: vi.fn() }
    localView.webContents.emit('will-prevent-unload', normalUnload)
    expect(normalUnload.preventDefault).not.toHaveBeenCalled()

    // 切回可见并挂起 GPU bounce 定时器，随后触发系统关机清理
    win.visible = true
    win.hide.mockClear()
    win.loadFile.mockClear()
    localView.webContents.loadURL.mockClear()
    electronMocks.app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 1 })

    manager!.prepareForSystemShutdown()

    // 视图应先从 contentView 移除再以 waitForBeforeUnload: false 关闭
    expect(win.contentView.removeChildView).toHaveBeenCalledWith(localView)
    expect(localView.webContents.close).toHaveBeenCalledWith({ waitForBeforeUnload: false })
    expect(electronMocks.app.listenerCount('child-process-gone')).toBe(0)

    // 系统关机态关闭窗口不再缩进托盘
    onMinimizeToTray.mockClear()
    const shutdownClose = { preventDefault: vi.fn() }
    win.emit('close', shutdownClose)
    expect(shutdownClose.preventDefault).not.toHaveBeenCalled()
    expect(onMinimizeToTray).not.toHaveBeenCalled()

    // 系统关机态渲染进程退出与延迟 GPU 恢复定时器均不再触发重载或 hide/show
    win.webContents.emit('render-process-gone', {}, { reason: 'killed', exitCode: 1 })
    localView.webContents.emit('render-process-gone', {}, { reason: 'killed', exitCode: 1 })
    vi.advanceTimersByTime(2_000)
    expect(win.loadFile).not.toHaveBeenCalled()
    expect(localView.webContents.loadURL).not.toHaveBeenCalled()
    expect(win.hide).not.toHaveBeenCalled()

    // 强制关闭/系统关机态自动放行 will-prevent-unload
    const shellUnload = { preventDefault: vi.fn() }
    win.webContents.emit('will-prevent-unload', shellUnload)
    expect(shellUnload.preventDefault).toHaveBeenCalledTimes(1)
  })

  it('restores system listeners when cancelForceClosing is called after markForceClosing', () => {
    setupReadyManager()

    expect(electronMocks.app.listenerCount('child-process-gone')).toBe(1)
    manager!.markForceClosing()
    expect(electronMocks.app.listenerCount('child-process-gone')).toBe(0)

    manager!.cancelForceClosing()
    expect(electronMocks.app.listenerCount('child-process-gone')).toBe(1)
  })
})
