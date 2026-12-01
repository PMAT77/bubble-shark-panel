import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import ConsoleConnectCard from './ConsoleConnectCard.vue'

describe('ConsoleConnectCard', () => {
  const sampleInfo = {
    instanceId: 'inst-1',
    roomName: '饥荒测试服',
    running: true,
    hasPassword: false,
    isPlaceholder: false,
    networkMode: 'public' as const,
    networkModeLabel: '公开房间',
    host: '203.0.113.10',
    port: 10999,
    hostSource: 'auto' as const,
    hostSourceLabel: '自动检测',
    preferredMode: 'local' as const,
    command: 'c_connect("203.0.113.10", 10999)',
    localCommand: 'c_connect("127.0.0.1", 10999)',
    lanCommand: 'c_connect("192.168.1.8", 10999)',
    udpPorts: [10999, 11000],
    hints: ['请确认安全组放行 UDP'],
    consoleShards: {
      masterRunning: true,
      cavesConfigured: false,
      cavesRunning: false,
    },
  }

  it('按 preferredMode 展示初始档位，并可循环切换 local -> lan -> public', async () => {
    const wrapper = mount(ConsoleConnectCard, {
      props: {
        connectInfo: sampleInfo,
        loading: false,
      },
      global: {
        stubs: {
          FaIcon: true,
        },
      },
    })

    expect(wrapper.text()).toContain('饥荒测试服')
    expect(wrapper.text()).toContain('本机进服')
    expect(wrapper.text()).toContain('c_connect("127.0.0.1", 10999)')
    expect(wrapper.text()).toContain('10999、11000')

    const toggleBtn = wrapper.find('button[aria-label*="切换为"]')
    await toggleBtn.trigger('click')
    expect(wrapper.text()).toContain('局域网进服')
    expect(wrapper.text()).toContain('c_connect("192.168.1.8", 10999)')

    await toggleBtn.trigger('click')
    expect(wrapper.text()).toContain('公网 / 对外')
    expect(wrapper.text()).toContain('c_connect("203.0.113.10", 10999)')
  })

  it('connectInfo 为空且未在加载时展示回退提示', () => {
    const wrapper = mount(ConsoleConnectCard, {
      props: {
        connectInfo: null,
        loading: false,
      },
    })

    expect(wrapper.text()).toContain('无法加载连接信息')
  })
})
