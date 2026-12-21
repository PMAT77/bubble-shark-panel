import { flushPromises, mount } from '@vue/test-utils'
import { NInput, NModal } from 'naive-ui'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import InstanceCreateModal from './InstanceCreateModal.vue'

const {
  createInstanceMock,
  validateMock,
  toastSuccessMock,
} = vi.hoisted(() => ({
  createInstanceMock: vi.fn(),
  validateMock: vi.fn(),
  toastSuccessMock: vi.fn(),
}))

vi.mock('@/api/index', () => ({
  default: {},
}))

vi.mock('@/router', () => ({
  default: { push: vi.fn(), replace: vi.fn() },
}))

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
}))

vi.mock('@/api/modules/instance', () => ({
  default: {
    createInstance: createInstanceMock,
  },
}))

vi.mock('@/api/modules/system', () => ({
  default: {
    getDirectoryList: vi.fn().mockResolvedValue({ data: { path: '', parentPath: null, items: [] } }),
  },
}))

vi.mock('naive-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('naive-ui')>()
  return {
    ...actual,
    useNotification: () => ({
      warning: vi.fn(),
      error: vi.fn(),
      success: vi.fn(),
      info: vi.fn(),
    }),
  }
})

vi.stubGlobal('faToast', {
  success: toastSuccessMock,
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
})

describe('InstanceCreateModal.vue', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('guards against double-click during async form validation and sends requestId', async () => {
    let resolveValidate!: () => void
    validateMock.mockImplementationOnce(() => new Promise<void>((resolve) => {
      resolveValidate = resolve
    }))
    let resolveCreate!: () => void
    createInstanceMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolveCreate = () => resolve({ data: { id: 'inst-created', name: '测试世界' } })
    }))

    const wrapper = mount(InstanceCreateModal, {
      props: {
        show: false,
        nodes: [{ id: 'local-node', name: '本机' } as never],
        installableGames: [{ appId: '343050', name: '饥荒联机' } as never],
        isSingleNode: true,
      },
      global: {
        stubs: {
          AppAuth: { template: '<div><slot /></div>' },
          Form: {
            name: 'Form',
            template: '<form><slot /></form>',
            setup(_: unknown, { expose }: { expose: (exposed: Record<string, unknown>) => void }) {
              expose({
                validate: validateMock,
                restoreValidation: vi.fn(),
              })
            },
          },
        },
      },
    })

    await wrapper.setProps({ show: true })
    await flushPromises()

    const nameInput = wrapper.findComponent(NInput)
    expect(nameInput.exists()).toBe(true)
    nameInput.vm.$emit('update:value', '测试世界')
    await flushPromises()

    const confirmBtn = [...document.body.querySelectorAll('button')].find(btn => btn.textContent?.trim() === '确定')
    expect(confirmBtn).toBeDefined()

    // 连续触发两次点击：validate 仍未 resolve 时第二次必须被同步守卫拦截
    confirmBtn!.click()
    confirmBtn!.click()
    await flushPromises()
    expect(validateMock).toHaveBeenCalledTimes(1)
    expect(confirmBtn!.disabled).toBe(true)

    const modal = wrapper.findComponent(NModal)
    expect(modal.props('maskClosable')).toBe(false)
    expect(modal.props('closable')).toBe(false)

    resolveValidate()
    await flushPromises()
    expect(createInstanceMock).toHaveBeenCalledTimes(1)
    expect(createInstanceMock).toHaveBeenCalledWith(expect.objectContaining({
      nodeId: 'local-node',
      name: '测试世界',
      gameCode: '343050',
      requestId: expect.any(String),
    }))
    const payload = createInstanceMock.mock.calls[0]![0]
    expect(payload.requestId.length).toBeGreaterThan(0)

    resolveCreate()
    await flushPromises()
    expect(wrapper.emitted('created')).toHaveLength(1)
    expect(wrapper.emitted('update:show')?.[0]).toEqual([false])
    wrapper.unmount()
  })
})
