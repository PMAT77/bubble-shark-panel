import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import type { DesktopReleaseNotesState, ReleaseNoteVersionEntry } from '../../../../shared/contracts/desktop-ipc'
import DesktopReleaseNotesModal from '../DesktopReleaseNotesModal.vue'

function buildState(): DesktopReleaseNotesState {
  return {
    currentVersion: '1.3.0',
    lastSeenVersion: '1.2.3',
    hasUnread: true,
    currentEntry: {
      version: '1.3.0',
      date: '2026-12-15',
      summary: '本次包含 1 项新增功能、1 项问题修复',
      added: [{ scope: '房间设置', text: '新增 cluster_language 语言选项' }],
      fixed: [{ scope: 'Mod 管理', text: '防止拉黑 Mod 误启用' }],
      improved: [],
      releaseUrl: 'https://github.com/PMAT77/bubble-shark-panel/releases/tag/v1.3.0',
      source: 'git',
    },
    versions: [
      {
        version: '1.3.0',
        date: '2026-12-15',
        summary: '本次包含 1 项新增功能、1 项问题修复',
        added: [{ scope: '房间设置', text: '新增 cluster_language 语言选项' }],
        fixed: [{ scope: 'Mod 管理', text: '防止拉黑 Mod 误启用' }],
        improved: [],
        releaseUrl: 'https://github.com/PMAT77/bubble-shark-panel/releases/tag/v1.3.0',
        source: 'git',
      },
      {
        version: '1.2.3',
        date: '2026-12-13',
        summary: '本次包含 1 项问题修复',
        added: [],
        fixed: [{ scope: '桌面端', text: '修复窗口按钮样式' }],
        improved: [],
        releaseUrl: 'https://github.com/PMAT77/bubble-shark-panel/releases/tag/v1.2.3',
        source: 'git',
      },
    ],
    availableUpdate: null,
    releaseUrl: 'https://github.com/PMAT77/bubble-shark-panel/releases/tag/v1.3.0',
  }
}

describe('DesktopReleaseNotesModal.vue', () => {
  it('renders grouped sections and emits close/seen events on confirm', async () => {
    const wrapper = mount(DesktopReleaseNotesModal, {
      props: {
        show: true,
        state: buildState(),
      },
    })
    await flushPromises()

    expect(document.body.textContent).toContain('新增功能')
    expect(document.body.textContent).toContain('新增 cluster_language 语言选项')
    expect(document.body.textContent).toContain('防止拉黑 Mod 误启用')

    const confirmBtn = Array.from(document.body.querySelectorAll('button')).find(b => b.textContent?.includes('我知道了'))
    expect(confirmBtn).toBeDefined()
    confirmBtn!.click()
    await flushPromises()

    expect(wrapper.emitted('update:show')?.[0]).toEqual([false])
    expect(wrapper.emitted('seen')).toHaveLength(1)
    wrapper.unmount()
  })

  it('supports previewing an available remote update entry', async () => {
    const openExternalUrl = vi.fn()
    const previewEntry: ReleaseNoteVersionEntry = {
      version: '1.4.0',
      date: '2026-12-20',
      summary: '本次包含 1 项体验优化',
      added: [],
      fixed: [],
      improved: [{ scope: '更新器', text: '支持更新前预览变更内容' }],
      releaseUrl: 'https://github.com/PMAT77/bubble-shark-panel/releases/tag/v1.4.0',
      source: 'github',
    }
    const wrapper = mount(DesktopReleaseNotesModal, {
      props: {
        show: true,
        state: buildState(),
        previewEntry,
      },
    })
    await flushPromises()

    expect(document.body.textContent).toContain('新版本 v1.4.0 更新内容')
    expect(document.body.textContent).toContain('支持更新前预览变更内容')
    expect(openExternalUrl).not.toHaveBeenCalled()
    wrapper.unmount()
  })
})
