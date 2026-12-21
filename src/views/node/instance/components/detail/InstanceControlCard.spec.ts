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

function mountCard(instance: unknown = sampleInstance) {
  return mount(InstanceControlCard, {
    props: {
      instance: instance as never,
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

  it('主世界运行中仅洞穴/从世界失败时禁用「启动」按钮且不渲染重复整服红横幅', async () => {
    getRuntimeMetaMock.mockResolvedValue({ data: { runtimeMode: 'desktop', runtimeStatus: 'running' } })
    const partial = {
      ...(sampleInstance as Record<string, unknown>),
      status: 'running',
      runtimeReadyAt: '2026-12-07T00:01:00.000Z',
      startup: {
        taskId: 't-1',
        status: 'failed',
        phase: 'failed',
        elapsedSeconds: 300,
        remainingSeconds: null,
        master: { state: 'ready', memoryPeakMb: null },
        caves: { state: 'failed', memoryPeakMb: null, diagnosis: { code: 'shard_connect_timeout', message: '洞穴未连接主世界' } },
        diagnosis: { code: 'shard_connect_timeout', message: '洞穴未连接主世界' },
      },
    }
    const wrapper = mountCard(partial)
    await flushPromises()

    const startBtn = wrapper.findAll('button').find(btn => btn.text().trim() === '启动')
    expect(startBtn?.attributes('disabled')).toBeDefined()
    expect(wrapper.find('[data-testid="instance-inline-failure"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('主世界运行中 · 洞穴启动失败')
  })

  it('整服启动失败时在控制卡内联显示原因与直达入口', async () => {
    getRuntimeMetaMock.mockResolvedValue({ data: { runtimeMode: 'docker', runtimeStatus: 'running' } })
    const failed = {
      ...(sampleInstance as Record<string, unknown>),
      status: 'error',
      lastError: 'Klei 集群令牌被拒绝',
      lastErrorPhase: 'runtime',
      startup: {
        taskId: 't-2',
        status: 'failed',
        phase: 'failed',
        elapsedSeconds: 10,
        remainingSeconds: null,
        master: { state: 'failed', memoryPeakMb: null },
        caves: { state: 'stopped', memoryPeakMb: null },
        diagnosis: { code: 'DST_CLUSTER_TOKEN_INVALID', message: 'Klei 集群令牌被拒绝（E_INVALID_TOKEN）', evidenceVersion: 2 },
      },
    }
    const wrapper = mountCard(failed)
    await flushPromises()

    const alert = wrapper.find('[data-testid="instance-inline-failure"]')
    expect(alert.exists()).toBe(true)
    expect(alert.text()).toContain('Klei 集群令牌被拒绝')
    expect(alert.text()).toContain('前往房间设置')
  })
})
