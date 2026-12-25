import { describe, expect, it } from 'vitest'
import {
  buildParameterizedFirewallPowerShellScript,
  buildStructuredFirewallRules,
} from './firewall'

describe('desktop firewall 参数化安全规则', () => {
  it('为 DST 可执行文件保留兼容规则名，为通用程序与端口生成稳定规则名', () => {
    const rules = buildStructuredFirewallRules({
      programs: [
        'D:\\BubbleSharkData\\instances\\w1\\bin64\\dontstarve_dedicated_server_nullrenderer_x64.exe',
        'D:\\BubbleSharkData\\runtime\\network-tools\\easytier\\v2.7.2\\win32-x64\\easytier-core.exe',
      ],
      ports: [
        { protocol: 'udp', port: 10999, label: '主世界' },
        { protocol: 'tcp', port: 27015, label: 'RCON' },
        { protocol: 'udp', port: 10999, label: '重复去重' },
      ],
    }, { checkFileExists: false })

    expect(rules).toHaveLength(4)
    expect(rules[0]?.name).toMatch(/^BubbleSharkPanel-DST-[a-z0-9]+$/)
    expect(rules[1]?.name).toMatch(/^BubbleSharkPanel-App-[a-z0-9]+$/)
    expect(rules[2]).toEqual({
      name: 'BubbleSharkPanel-Port-UDP-10999',
      kind: 'port',
      protocol: 'UDP',
      localPort: '10999',
    })
    expect(rules[3]).toEqual({
      name: 'BubbleSharkPanel-Port-TCP-27015',
      kind: 'port',
      protocol: 'TCP',
      localPort: '27015',
    })
  })

  it('拒绝非法路径、引号注入字符与越界端口', () => {
    expect(() => buildStructuredFirewallRules({
      programs: ['D:\\foo" & calc.exe'],
    }, { checkFileExists: false })).toThrow(/非法字符/)

    expect(() => buildStructuredFirewallRules({
      programs: ['D:\\foo\r\ncalc.exe'],
    }, { checkFileExists: false })).toThrow(/非法字符/)

    expect(() => buildStructuredFirewallRules({
      programs: ['relative\\app.exe'],
    }, { checkFileExists: false })).toThrow(/绝对路径/)

    expect(() => buildStructuredFirewallRules({
      ports: [{ protocol: 'udp', port: 70000 }],
    }, { checkFileExists: false })).toThrow(/端口号无效/)
  })

  it('生成的提权脚本完全参数化且绝不包含 cmd.exe 拼接', () => {
    const script = buildParameterizedFirewallPowerShellScript("C:\\Temp\\bsp's-rules.json")
    expect(script).not.toContain('cmd.exe')
    expect(script).toContain('ConvertFrom-Json')
    expect(script).toContain("C:\\Temp\\bsp''s-rules.json")
    expect(script).toContain('& netsh.exe advfirewall firewall add rule')
  })
})
