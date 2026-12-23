import { mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import AiMarkdownBlock from './AiMarkdownBlock.vue'

vi.mock('naive-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('naive-ui')>()
  return {
    ...actual,
    useMessage: () => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }),
  }
})

describe('AiMarkdownBlock', () => {
  it('段落后无空行紧跟 GFM 表格时正确渲染为 HTML table，并支持对齐、行内格式与转义竖线', () => {
    const markdown = [
      '### 当前实例状态总览',
      '结论：实例运行正常，无启动失败或崩溃',
      '| 项目 | 状态 | 端口 |',
      '| :--- | :---: | ---: |',
      '| 实例名称 | **MyDSTWorld** | `10999` |',
      '| 转义示例 | A \\| B | 11000 |',
      '关键证据',
    ].join('\n')

    const wrapper = mount(AiMarkdownBlock, {
      props: { content: markdown, variant: 'desktop' },
    })

    expect(wrapper.find('p').text()).toBe('结论：实例运行正常，无启动失败或崩溃')
    const table = wrapper.find('table')
    expect(table.exists()).toBe(true)

    const headers = table.findAll('thead th')
    expect(headers.map(h => h.text())).toEqual(['项目', '状态', '端口'])
    expect(headers[0]!.classes()).toContain('text-left')
    expect(headers[1]!.classes()).toContain('text-center')
    expect(headers[2]!.classes()).toContain('text-right')

    const rows = table.findAll('tbody tr')
    expect(rows).toHaveLength(2)
    expect(rows[0]!.find('strong').text()).toBe('MyDSTWorld')
    expect(rows[0]!.find('code').text()).toBe('10999')
    expect(rows[1]!.findAll('td')[1]!.text()).toBe('A | B')
    expect(wrapper.text()).not.toContain('|---|')
    expect(wrapper.text()).toContain('关键证据')
  })

  it('流式阶段仅收到表头与分隔行时也能安全渲染空 tbody', () => {
    const wrapper = mount(AiMarkdownBlock, {
      props: { content: '| 项目 | 状态 |\n| --- | --- |', variant: 'web' },
    })
    expect(wrapper.find('table').exists()).toBe(true)
    expect(wrapper.findAll('thead th')).toHaveLength(2)
    expect(wrapper.findAll('tbody tr')).toHaveLength(0)
  })

  it('支持有序/无序列表、水平线、引用、代码块及安全链接，拦截 javascript 伪协议', () => {
    const markdown = [
      '1. 第一步',
      '2. 第二步',
      '',
      '- 无序项',
      '',
      '---',
      '',
      '> 提示引用 [官方文档](https://example.com/docs) 与 [恶意](javascript:alert(1))',
      '',
      '```log',
      'ERROR: mod failed',
      '```',
    ].join('\n')

    const wrapper = mount(AiMarkdownBlock, {
      props: { content: markdown, variant: 'web' },
    })

    expect(wrapper.find('ol').findAll('li').map(li => li.text())).toEqual(['第一步', '第二步'])
    expect(wrapper.find('ul').findAll('li').map(li => li.text())).toEqual(['无序项'])
    expect(wrapper.find('hr').exists()).toBe(true)
    expect(wrapper.find('blockquote').exists()).toBe(true)
    const links = wrapper.findAll('a')
    expect(links).toHaveLength(1)
    expect(links[0]!.attributes('href')).toBe('https://example.com/docs')
    expect(wrapper.text()).toContain('[恶意](javascript:alert(1))')
    expect(wrapper.find('pre').text()).toBe('ERROR: mod failed')
  })
})
