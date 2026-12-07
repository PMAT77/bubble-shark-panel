import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { validateInstallPath } from './install-path-validation'

describe('validateInstallPath Windows ASCII constraints', () => {
  it('rejects Chinese characters, spaces, and special characters in Windows paths', () => {
    assert.match(
      validateInstallPath('D:\\饥荒服务器\\demo', { platform: 'win32' }) ?? '',
      /不能包含中文、空格或特殊字符/,
    )
    assert.match(
      validateInstallPath('D:\\Bubble Shark\\demo', { platform: 'win32' }) ?? '',
      /不能包含中文、空格或特殊字符/,
    )
    assert.match(
      validateInstallPath('D:\\BubbleShark\\demo@1', { platform: 'win32' }) ?? '',
      /不能包含中文、空格或特殊字符/,
    )
    assert.match(
      validateInstallPath('C:\\Users\\Administrator\\dst', { platform: 'win32' }) ?? '',
      /命中过滤规则/,
    )
  })

  it('accepts clean ASCII Windows paths and preserves Linux path validation', () => {
    assert.equal(
      validateInstallPath('D:\\BubbleSharkData\\instances\\dst-1', {
        platform: 'win32',
        policy: 'instances-root',
        instancesRoot: 'D:\\BubbleSharkData\\instances',
      }),
      undefined,
    )
    assert.equal(
      validateInstallPath('/var/lib/bubblesharkpanel/instances/中文实例', {
        platform: 'linux',
        policy: 'instances-root',
        instancesRoot: '/var/lib/bubblesharkpanel/instances',
      }),
      undefined,
    )
  })
})
