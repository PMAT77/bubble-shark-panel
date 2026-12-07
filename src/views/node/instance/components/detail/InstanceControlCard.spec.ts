import { flushPromises, mount } from '@vue/test-utils'
import { computed, ref } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import InstanceControlCard from './InstanceControlCard.vue'

const { getRuntimeMetaMock } = vi.hoisted(() => ({
  getRuntimeMetaMock: vi.fn(),
}))

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useRoute: () => ({ name: 'nodeInstanceDetail' }),
}))

vi.mock('@/api/modules/system', () => ({
  default: {
    getRuntimeMeta: getRuntimeMetaMock,
  },
}))

vi.mock('@/api/modules/instance', () => ({
  default: {
    checkInstanceUpdates: vi.fn(),
    setInstanceAutoStart: vi.fn(),
  },
}))

vi.mock('@/composables/app/auth', () => ({
  useAppAuth: () => ({
    auth: () => true,
  }),
}))

vi.mock('../../composables/useInstanceLifecycleActions', () => ({
  canUpdateInstance: () => true,
  getUpdateInstanceButtonTitle: () => '更新服务端',
  useInstanceLifecycleActions: () => ({
    isActionLoading: () => false,
    isInstanceActionRunning: () => false,
    confirmStartInstance: vi.fn(),
    confirmUpdateInstance: vi.fn(),
    confirmDangerousInstanceAction: vi.fn(),
  }),
}))

vi.mock('../../composables/useInstanceRuntimeObservability', () => ({
  useInstanceRuntimeObservability: () => ({
    uptimeNowMs: ref(Date.now()),
    syncRuntimeObservabilityPolling: vi.fn(),
    stopRuntimeObservability: vi.fn(),
    getMetricsForInstance: () => null,
  }),
}))

vi.mock('../../composables/useInstanceAnomalyNotice', () => ({
  useInstanceAnomalyNotice: () => ({
    anomalies: computed(() => []),
    detailsVisible: ref(false),
    showDetails: vi.fn(),
  }),
}))

vi.mock('naive-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('naive-ui')>()
  return {
    ...actual,
    useMessage: () => ({
      success: vi.fn(),
      error: vi.fn(),
      warning: vi.fn(),
      info: vi.fn(),
    }),
  }
})

const sampleInstance = {
  id: 'inst-1',
  nodeId: 'local-node',
  name: '测试实例',
  gameCode: '343050',
  status: 'stopped',
  autoStart: false,
  installPath: '/data/instances/inst-1',
  configPath: null,
  queryPort: null,
  gamePort: 10999,
  rconPort: null,
  createdAt: '2026-12-07T00:00:00.000Z',
  updatedAt: '2026-12-07T00:00:00.000Z',
  updateAvailable: false,
} as never

function mountCard() {
  return mount(InstanceControlCard, {
    props: {
      instance: sampleInstance,
    },
    global: {
      stubs: {
        FaIcon: true,
        InstanceInstallLogModal: true,
        NDropdown: { template: '<div><slot /></div>' },
        NModal: true,
      },
    },
  })
}

describe('InstanceControlCard', () => {
  beforeEach(() => {
    getRuntimeMetaMock.mockReset()
  })

  it('docker 模式下不渲染「随面板自启」开关', async () => {
    getRuntimeMetaMock.mockResolvedValue({
      data: {
        runtimeMode: 'docker',
        runtimeStatus: 'running',
      },
    })

    const wrapper = mountCard()
    await flushPromises()

    expect(wrapper.text()).toContain('启动')
    expect(wrapper.text()).not.toContain('随面板自启')
  })

  it('embedded 模式下渲染「随面板自启」开关', async () => {
    getRuntimeMetaMock.mockResolvedValue({
      data: {
        runtimeMode: 'embedded',
        runtimeStatus: 'running',
      },
    })

    const wrapper = mountCard()
    await flushPromises()

    expect(wrapper.text()).toContain('启动')
    expect(wrapper.text()).toContain('随面板自启')
  })

  it('desktop 模式下渲染「随面板自启」开关', async () => {
    getRuntimeMetaMock.mockResolvedValue({
      data: {
        runtimeMode: 'desktop',
        runtimeStatus: 'running',
      },
    })

    const wrapper = mountCard()
    await flushPromises()

    expect(wrapper.text()).toContain('启动')
    expect(wrapper.text()).toContain('随面板自启')
  })
})
