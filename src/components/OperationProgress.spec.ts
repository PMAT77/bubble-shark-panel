import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import OperationProgress from './OperationProgress.vue'

describe('OperationProgress', () => {
  it('传入 error 时直接渲染错误告警而不显示进度条', () => {
    const wrapper = mount(OperationProgress, {
      props: {
        phase: '下载中',
        percent: 45,
        error: '校验失败',
      },
    })

    expect(wrapper.text()).toContain('校验失败')
    expect(wrapper.find('[role="progressbar"]').exists()).toBe(false)
  })

  it('百分比超出 0-100 范围时自动裁剪', () => {
    const over = mount(OperationProgress, {
      props: { phase: '解包中', percent: 135 },
    })
    expect(over.text()).toContain('解包中')
    expect(over.text()).toContain('100%')
    expect(over.find('[role="progressbar"]').attributes('aria-valuenow')).toBe('100')

    const under = mount(OperationProgress, {
      props: { phase: '准备中', percent: -12 },
    })
    expect(under.text()).toContain('0%')
    expect(under.find('[role="progressbar"]').attributes('aria-valuenow')).toBe('0')
  })

  it('未传 percent 时显示默认等待提示且不渲染进度条', () => {
    const wrapper = mount(OperationProgress)

    expect(wrapper.text()).toContain('处理中，请稍候')
    expect(wrapper.find('[role="progressbar"]').exists()).toBe(false)
  })
})
