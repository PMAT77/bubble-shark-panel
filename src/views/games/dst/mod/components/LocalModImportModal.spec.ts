import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import type { ModImportLimits } from '../../../../../../shared/contracts/mod'
import LocalModImportModal from './LocalModImportModal.vue'

const { getImportLimits, getGlobalModBlacklist, inspectImport, openFileDialog } = vi.hoisted(() => ({
  getImportLimits: vi.fn(),
  getGlobalModBlacklist: vi.fn(),
  inspectImport: vi.fn(),
  openFileDialog: vi.fn(),
}))

vi.mock('@/api/modules/mod', () => ({
  default: {
    getImportLimits,
    getGlobalModBlacklist,
    inspectImport,
    discardImport: vi.fn().mockResolvedValue({}),
    commitImport: vi.fn(),
  },
}))

vi.mock('@/composables/app/auth', () => ({
  useAppAuth: () => ({ auth: () => true }),
}))

vi.mock('naive-ui', () => ({
  NModal: { props: ['show'], template: '<div v-if="show"><slot /><slot name="footer" /></div>' },
  NButton: {
    props: ['disabled', 'loading'],
    emits: ['click'],
    template: '<button :disabled="disabled" :data-loading="loading ? \'true\' : undefined" @click="$emit(\'click\', $event)"><slot /></button>',
  },
  NAlert: { template: '<div role="alert"><slot /></div>' },
  NCheckbox: { template: '<label><slot /></label>' },
  NFlex: { template: '<div><slot /></div>' },
  NInput: { template: '<input>' },
  NProgress: { template: '<div role="progressbar" />' },
  NText: { template: '<span><slot /></span>' },
  NUpload: {
    name: 'NUpload',
    props: ['disabled', 'fileList', 'max', 'accept', 'showFileList', 'defaultUpload'],
    emits: ['change'],
    methods: { openOpenFileDialog: openFileDialog },
    template: '<div><slot /></div>',
  },
  NUploadDragger: { template: '<div class="n-upload-dragger"><slot /></div>' },
  useThemeVars: () => ({
    value: {
      actionColor: '#111',
      borderColor: '#222',
      borderRadius: '4px',
      dividerColor: '#444',
      hoverColor: '#555',
      primaryColor: '#333',
      primaryColorHover: '#666',
      textColor1: '#fff',
      textColor3: '#aaa',
    },
  }),
}))

const limits: ModImportLimits = {
  maxArchiveBytes: 1024 ** 3,
  maxTotalUncompressedBytes: 4 * 1024 ** 3,
  maxEntries: 50_000,
  maxDepth: 32,
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

function mountModal() {
  return mount(LocalModImportModal, {
    props: { show: true, instanceId: 'inst-1', stopped: true, existingIds: [] },
  })
}

function selectButton(wrapper: ReturnType<typeof mountModal>) {
  return wrapper.findAll('button').find(button => button.text().includes('点击选择或拖拽 ZIP 文件到此处'))!
}

function emitSelection(wrapper: ReturnType<typeof mountModal>, file: { name: string, size: number }) {
  wrapper.findComponent({ name: 'NUpload' }).vm.$emit('change', { file: { file } })
}

beforeEach(() => {
  vi.clearAllMocks()
  getGlobalModBlacklist.mockResolvedValue({ data: { items: [] } })
})

describe('LocalModImportModal import limits', () => {
  it('keeps choosing a ZIP disabled until the server limit loads, then allows a 300 MiB archive', async () => {
    const pending = deferred<{ data: ModImportLimits }>()
    getImportLimits.mockReturnValue(pending.promise)
    inspectImport.mockReturnValue(new Promise(() => {}))
    const wrapper = mountModal()

    await flushPromises()
    expect(getImportLimits).toHaveBeenCalledWith('inst-1')
    expect(wrapper.text()).toContain('正在读取导入限制')
    expect(selectButton(wrapper).attributes('disabled')).toBeDefined()
    expect(wrapper.findComponent({ name: 'NUpload' }).props('disabled')).toBe(true)
    expect(wrapper.text()).not.toContain('一个ZIP可包含多个Mod')

    pending.resolve({ data: limits })
    await flushPromises()
    expect(wrapper.text()).toContain('支持单包内含多个 Mod · 压缩包上限 1 GB，解压后上限 4 GB')
    expect(selectButton(wrapper).attributes('disabled')).toBeUndefined()
    expect(wrapper.findComponent({ name: 'NUpload' }).props('disabled')).toBe(false)
    expect(wrapper.findComponent({ name: 'NUpload' }).props('fileList')).toEqual([])
    const upload = wrapper.findComponent({ name: 'NUpload' })
    expect(upload.props('accept')).toBe('.zip')
    expect(upload.props('max')).toBe(1)
    expect(upload.props('showFileList')).toBe(false)
    expect(upload.props('defaultUpload')).toBe(false)
    await selectButton(wrapper).trigger('click')
    expect(openFileDialog).toHaveBeenCalledOnce()

    const file = { name: 'large.zip', size: 300 * 1024 ** 2 }
    emitSelection(wrapper, file)
    await flushPromises()
    expect(wrapper.text()).not.toContain('文件超过上传上限')
    expect(inspectImport).toHaveBeenCalledOnce()
    expect(inspectImport.mock.calls[0]?.slice(0, 2)).toEqual(['inst-1', file])
    expect(wrapper.find('.import-file__name').text()).toBe('large.zip')
    expect(wrapper.find('.import-file__name').attributes('title')).toBe('large.zip')
    expect(wrapper.find('.import-file__size').text()).toBe('300 MB')
    expect(wrapper.findComponent({ name: 'NUpload' }).props('fileList')).toEqual([])
    expect(wrapper.findComponent({ name: 'NUpload' }).props('disabled')).toBe(true)
    expect(wrapper.findAll('button').find(button => button.text().includes('重新选择'))?.attributes('disabled')).toBeDefined()
    expect(wrapper.findAll('button').find(button => button.text().includes('确认安装'))?.attributes('data-loading')).toBe('true')

    const onProgress = inspectImport.mock.calls[0]?.[3] as (value: number) => void
    onProgress(100)
    await nextTick()
    expect(wrapper.find('.import-progress__percent').text()).toBe('100%')
    expect(wrapper.text()).toContain('正在分析…')
    wrapper.unmount()
  })

  it('shows the loaded cap in preflight errors and offers a retry when loading fails', async () => {
    getImportLimits.mockRejectedValueOnce(new Error('读取导入限制失败'))
      .mockResolvedValueOnce({ data: { ...limits, maxArchiveBytes: 768 * 1024 ** 2 } })
    const wrapper = mountModal()

    await flushPromises()
    expect(wrapper.text()).toContain('读取导入限制失败')
    expect(selectButton(wrapper).attributes('disabled')).toBeDefined()
    const retry = wrapper.findAll('button').find(button => button.text() === '重试读取导入限制')
    expect(retry).toBeDefined()
    await retry!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('压缩包上限 768 MiB，解压后上限 4 GB')
    expect(selectButton(wrapper).attributes('disabled')).toBeUndefined()

    emitSelection(wrapper, { name: 'too-large.zip', size: 769 * 1024 ** 2 })
    await flushPromises()
    expect(wrapper.text()).toContain('文件超过上传上限 768 MiB')
    expect(inspectImport).not.toHaveBeenCalled()
    expect(wrapper.find('.import-file__name').exists()).toBe(false)
    wrapper.unmount()
  })

  it('keeps the selected file in a compact card and opens the picker to replace it', async () => {
    getImportLimits.mockResolvedValue({ data: limits })
    inspectImport.mockRejectedValueOnce(new Error('读取 ZIP 失败')).mockReturnValueOnce(new Promise(() => {}))
    const wrapper = mountModal()
    await flushPromises()

    emitSelection(wrapper, { name: 'broken.zip', size: 2048 })
    await flushPromises()
    expect(wrapper.text()).toContain('读取 ZIP 失败')
    expect(wrapper.find('.import-file__name').text()).toBe('broken.zip')
    expect(wrapper.find('.import-file__size').text()).toBe('2 KB')
    expect(wrapper.findComponent({ name: 'NUpload' }).props('disabled')).toBe(false)

    const reselect = wrapper.findAll('button').find(button => button.text().includes('重新选择'))!
    await reselect.trigger('click')
    expect(openFileDialog).toHaveBeenCalledOnce()

    emitSelection(wrapper, { name: 'next.zip', size: 1024 })
    await flushPromises()
    expect(wrapper.find('.import-file__name').text()).toBe('next.zip')
    expect(wrapper.find('.import-file__size').text()).toBe('1 KB')
    expect(wrapper.text()).not.toContain('读取 ZIP 失败')
    expect(inspectImport).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })

  it('ignores an old limits response after the dialog is closed and reopened', async () => {
    const first = deferred<{ data: ModImportLimits }>()
    const second = deferred<{ data: ModImportLimits }>()
    getImportLimits.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const wrapper = mountModal()
    await flushPromises()

    await wrapper.setProps({ show: false })
    await wrapper.setProps({ show: true })
    await flushPromises()
    expect(getImportLimits).toHaveBeenCalledTimes(2)
    expect(selectButton(wrapper).attributes('disabled')).toBeDefined()

    first.resolve({ data: { ...limits, maxArchiveBytes: 400 * 1024 ** 2 } })
    await flushPromises()
    expect(wrapper.text()).not.toContain('压缩包上限 400 MiB')
    expect(selectButton(wrapper).attributes('disabled')).toBeDefined()

    second.resolve({ data: limits })
    await flushPromises()
    expect(wrapper.text()).toContain('压缩包上限 1 GB，解压后上限 4 GB')
    expect(selectButton(wrapper).attributes('disabled')).toBeUndefined()
    wrapper.unmount()
  })
})
