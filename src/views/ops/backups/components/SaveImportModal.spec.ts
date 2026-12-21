import { flushPromises, mount } from '@vue/test-utils'
import { NModal } from 'naive-ui'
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

describe('SaveImportModal.vue', () => {
  beforeEach(() => {
    vi.clearAllMocks()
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
    const firstClick = dialogOptions.onPositiveClick()
    const secondClick = dialogOptions.onPositiveClick()
    await flushPromises()

    expect(importSaveMock).toHaveBeenCalledTimes(1)
    const modal = wrapper.findComponent(NModal)
    expect(modal.props('maskClosable')).toBe(false)
    expect(modal.props('closable')).toBe(false)

    resolveImport()
    await Promise.all([firstClick, secondClick])
    await flushPromises()
    expect(document.body.textContent).toContain('存档导入完成')
    wrapper.unmount()
  })
})
