import { flushPromises, mount } from '@vue/test-utils'
import { NModal, NUpload } from 'naive-ui'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import SaveImportModal from './SaveImportModal.vue'

const {
  uploadSaveImportArchiveMock,
  importSaveMock,
  dialogWarningMock,
} = vi.hoisted(() => ({
  uploadSaveImportArchiveMock: vi.fn(),
  importSaveMock: vi.fn(),
  dialogWarningMock: vi.fn(),
}))

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
}))

vi.mock('@/composables/app/auth', () => ({
  useAppAuth: () => ({ auth: () => true }),
}))

vi.mock('@/api/modules/backup', () => ({
  default: {
    uploadSaveImportArchive: uploadSaveImportArchiveMock,
    importSave: importSaveMock,
  },
}))

vi.mock('naive-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('naive-ui')>()
  return {
    ...actual,
    useDialog: () => ({
      warning: dialogWarningMock,
    }),
  }
})

vi.stubGlobal('faToast', {
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
})

function selectArchive(wrapper: ReturnType<typeof mount>, file: File) {
  wrapper.findComponent(NUpload).vm.$emit('change', {
    file: { id: 'test-file', name: file.name, status: 'pending', file },
    fileList: [],
  })
}

function extractVNodeText(node: unknown): string {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(extractVNodeText).join('')
  if (typeof node === 'object' && 'children' in node) {
    return extractVNodeText((node as { children?: unknown }).children)
  }
  return ''
}

describe('SaveImportModal.vue', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    dialogWarningMock.mockImplementation((options: Record<string, unknown>) => ({ ...options }))
  })

  it('prevents stacked confirm dialogs and locks modal while submitting', async () => {
    uploadSaveImportArchiveMock.mockResolvedValue({
      data: {
        uploadId: 'upload-1',
        sourceName: 'Cluster_1.zip',
        sourcePath: '/tmp/extract',
        warnings: [],
        candidates: [
          {
            dirName: 'Cluster_1',
            clusterPath: '/tmp/extract/Cluster_1',
            clusterName: '测试房',
            worldGenerated: true,
            shards: ['master'],
            sizeBytes: 2048,
            sizeIncomplete: false,
            modCount: 0,
            hasTokenFile: false,
            warnings: [],
          },
        ],
      },
    })
    let resolveImport!: () => void
    importSaveMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveImport = () => resolve({
        data: {
          isSuccess: true,
          importedShards: ['master'],
          modCount: 0,
          missingWorkshopContent: [],
          tokenSource: 'none',
          gamePortSynced: false,
          warnings: [],
        },
      })
    }))

    const wrapper = mount(SaveImportModal, {
      props: {
        show: false,
        instanceId: 'inst-1',
        instanceName: '测试世界',
      },
    })

    await wrapper.setProps({ show: true })
    await flushPromises()

    const fileInput = document.body.querySelector('input[type="file"]') as HTMLInputElement | null
    expect(fileInput).not.toBeNull()
    const file = new File(['dummy'], 'Cluster_1.zip', { type: 'application/zip' })
    Object.defineProperty(fileInput!, 'files', { value: [file], configurable: true })
    fileInput!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushPromises()

    const submitBtn = [...document.body.querySelectorAll('button')].find(btn => btn.textContent?.includes('导入并覆盖实例存档'))
    expect(submitBtn).toBeDefined()

    // 连续点击两次只应打开一个确认对话框
    submitBtn!.click()
    submitBtn!.click()
    await flushPromises()
    expect(dialogWarningMock).toHaveBeenCalledTimes(1)

    const dialogOptions = dialogWarningMock.mock.calls[0]![0]
    const confirmDialog = dialogWarningMock.mock.results[0]!.value
    const initialContent = extractVNodeText(dialogOptions.content())
    expect(initialContent).toContain('即将覆盖「测试世界」当前的存档。')
    expect(initialContent).toContain('覆盖前会自动备份旧存档，请先确保世界已停止。')
    expect(initialContent).not.toContain('整体替换为所选房间存档')
    expect(initialContent).not.toContain('缺文件项保留为待下载')

    const firstClick = dialogOptions.onPositiveClick()
    const secondClick = dialogOptions.onPositiveClick()
    await flushPromises()

    expect(importSaveMock).toHaveBeenCalledTimes(1)
    expect(await secondClick).toBe(false)
    expect(confirmDialog.loading).toBe(true)
    expect(confirmDialog.positiveText).toBe('正在导入…')
    expect(confirmDialog.closable).toBe(false)
    expect(confirmDialog.maskClosable).toBe(false)
    expect(confirmDialog.closeOnEsc).toBe(false)
    expect(confirmDialog.negativeButtonProps).toEqual({ disabled: true })
    expect(extractVNodeText(dialogOptions.content())).toContain('正在备份旧存档并导入，请稍候…')
    expect(dialogOptions.onNegativeClick()).toBe(false)
    expect(dialogOptions.onClose()).toBe(false)

    const modal = wrapper.findComponent(NModal)
    expect(modal.props('maskClosable')).toBe(false)
    expect(modal.props('closable')).toBe(false)

    resolveImport()
    await Promise.all([firstClick, secondClick])
    await flushPromises()
    expect(confirmDialog.loading).toBe(false)
    expect(document.body.textContent).toContain('存档导入完成')
    wrapper.unmount()
  })

  it('shows only mod counts without listing mod ids in migration preview', async () => {
    uploadSaveImportArchiveMock.mockResolvedValue({
      data: {
        uploadId: 'upload-mig',
        sourceName: 'migration-Cluster_1.tar.gz',
        sourcePath: '/tmp/extract',
        warnings: [],
        candidates: [
          {
            dirName: 'Cluster_1',
            clusterPath: '/tmp/extract/Cluster_1',
            clusterName: '泡泡鲨鱼萌新服',
            worldGenerated: true,
            shards: ['master', 'caves'],
            sizeBytes: 189 * 1024 * 1024,
            sizeIncomplete: false,
            modCount: 39,
            hasTokenFile: true,
            warnings: [],
            migration: {
              includeMods: false,
              includedModCount: 0,
              missingModIds: ['1216718131', '1608191708'],
            },
          },
        ],
      },
    })

    const wrapper = mount(SaveImportModal, {
      props: {
        show: true,
        instanceId: 'inst-1',
        instanceName: '测试世界',
      },
    })
    await flushPromises()

    selectArchive(wrapper, new File(['dummy'], 'migration-Cluster_1.tar.gz', { type: 'application/gzip' }))
    await flushPromises()

    const text = document.body.textContent ?? ''
    expect(text).not.toContain('上传你电脑上的 Klei 存档压缩包')
    expect(text).toContain('泡泡鲨鱼萌新服')
    expect(text).toContain('迁移包')
    expect(text).toContain('世界已生成')
    expect(text).toContain('39 个')
    expect(text).toContain('待补齐 2 个')
    expect(text).not.toContain('1216718131')
    expect(text).not.toContain('1608191708')
    wrapper.unmount()
  })

  it('shows only missing mod count without listing mod ids in import result', async () => {
    uploadSaveImportArchiveMock.mockResolvedValue({
      data: {
        uploadId: 'upload-res',
        sourceName: 'Cluster_1.zip',
        sourcePath: '/tmp/extract',
        warnings: [],
        candidates: [
          {
            dirName: 'Cluster_1',
            clusterPath: '/tmp/extract/Cluster_1',
            clusterName: '结果测试服',
            worldGenerated: true,
            shards: ['master'],
            sizeBytes: 4096,
            sizeIncomplete: false,
            modCount: 2,
            hasTokenFile: false,
            warnings: [],
            migration: {
              includeMods: false,
              includedModCount: 0,
              missingModIds: ['1216718131', '1608191708'],
            },
          },
        ],
      },
    })
    importSaveMock.mockResolvedValue({
      data: {
        isSuccess: true,
        importedShards: ['master'],
        modCount: 2,
        missingWorkshopContent: ['1216718131', '1608191708'],
        tokenSource: 'none',
        gamePortSynced: false,
        warnings: [],
      },
    })

    const wrapper = mount(SaveImportModal, {
      props: {
        show: true,
        instanceId: 'inst-1',
        instanceName: '测试世界',
      },
    })
    await flushPromises()

    selectArchive(wrapper, new File(['dummy'], 'Cluster_1.zip', { type: 'application/zip' }))
    await flushPromises()

    const submitBtn = [...document.body.querySelectorAll('button')].find(btn => btn.textContent?.includes('导入并覆盖实例存档'))
    submitBtn!.click()
    await flushPromises()

    const dialogOptions = dialogWarningMock.mock.calls[0]![0]
    const migrationDialogText = extractVNodeText(dialogOptions.content())
    expect(migrationDialogText).toContain('即将覆盖「测试世界」当前的存档与 Mod 配置。')
    expect(migrationDialogText).toContain('覆盖前会自动备份旧存档，缺失的 Mod 导入后再补齐；请先确保世界已停止。')
    expect(migrationDialogText).not.toContain('整体替换为所选房间存档')
    expect(migrationDialogText).not.toContain('缺文件项保留为待下载')

    await dialogOptions.onPositiveClick()
    await flushPromises()

    const text = document.body.textContent ?? ''
    expect(text).toContain('存档导入完成')
    expect(text).toContain('2 个 Mod 文件待补齐')
    expect(text).toContain('前往「Mod 管理 → 已订阅」补齐文件')
    expect(text).not.toContain('查看缺失 Mod ID')
    expect(text).not.toContain('1216718131')
    expect(text).not.toContain('1608191708')
    wrapper.unmount()
  })

  it('rejects unsupported archive extensions before uploading', async () => {
    const wrapper = mount(SaveImportModal, {
      props: {
        show: true,
        instanceId: 'inst-1',
        instanceName: '测试世界',
      },
    })
    await flushPromises()

    selectArchive(wrapper, new File(['hello'], 'notes.txt', { type: 'text/plain' }))
    await flushPromises()

    expect(uploadSaveImportArchiveMock).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('仅支持 .zip / .tar.gz / .tgz 格式的存档包')
    wrapper.unmount()
  })
})
