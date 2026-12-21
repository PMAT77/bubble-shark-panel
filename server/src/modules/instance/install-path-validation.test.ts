import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  classifyInstallPathConflict,
  findConflictingInstallPathInstance,
  hasProtectedInstallPathReference,
  normalizeComparableInstallPath,
  validateInstallPath,
} from './install-path-validation'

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

describe('install path conflict and shared reference helpers', () => {
  it('normalizes and classifies Windows case-insensitive same and nested paths without prefix false positives', () => {
    assert.equal(
      normalizeComparableInstallPath('D:/BubbleShark/Instances/MyWorld/', 'win32'),
      'd:\\bubbleshark\\instances\\myworld',
    )
    assert.equal(
      classifyInstallPathConflict('D:\\Worlds\\Demo', 'd:/worlds/demo/', 'win32'),
      'same',
    )
    assert.equal(
      classifyInstallPathConflict('D:\\Worlds', 'd:\\worlds\\demo', 'win32'),
      'ancestor',
    )
    assert.equal(
      classifyInstallPathConflict('D:\\Worlds\\Demo\\Sub', 'd:\\worlds\\demo', 'win32'),
      'descendant',
    )
    assert.equal(
      classifyInstallPathConflict('C:\\foo', 'C:\\foobar', 'win32'),
      null,
    )
  })

  it('preserves POSIX case sensitivity and detects nested Linux directories', () => {
    assert.equal(
      classifyInstallPathConflict('/srv/dst/World', '/srv/dst/world', 'linux'),
      null,
    )
    assert.equal(
      classifyInstallPathConflict('/srv/dst/world/', '/srv/dst/world', 'linux'),
      'same',
    )
    assert.equal(
      classifyInstallPathConflict('/srv/dst', '/srv/dst/world', 'linux'),
      'ancestor',
    )
    assert.equal(
      classifyInstallPathConflict('/srv/dst/world/sub', '/srv/dst/world', 'linux'),
      'descendant',
    )
  })

  it('finds conflicting instances and protects shared or parent directories on deletion', () => {
    const instances = [
      { id: 'inst-1', name: '世界一', installPath: 'D:\\Worlds\\Demo' },
      { id: 'inst-2', name: '世界二', installPath: 'd:\\worlds\\demo' },
      { id: 'inst-3', name: '子目录世界', installPath: 'D:\\Worlds\\Demo\\Child' },
      { id: 'inst-4', name: '独立世界', installPath: 'D:\\Worlds\\Demo2' },
    ]
    assert.equal(
      findConflictingInstallPathInstance('D:\\Worlds\\Demo2', instances, { platform: 'win32' })?.instance.id,
      'inst-4',
    )
    assert.equal(
      findConflictingInstallPathInstance('D:\\Worlds\\Demo2', instances, { excludeInstanceId: 'inst-4', platform: 'win32' }),
      undefined,
    )
    // 删除共享目录的 inst-1 时必须保护（same）
    assert.equal(
      hasProtectedInstallPathReference('D:\\Worlds\\Demo', instances, { excludeInstanceId: 'inst-1', platform: 'win32' }),
      true,
    )
    // 删除父目录时必须保护子目录中的 inst-3（ancestor）
    assert.equal(
      hasProtectedInstallPathReference('D:\\Worlds\\Demo', [instances[0]!, instances[2]!], { excludeInstanceId: 'inst-1', platform: 'win32' }),
      true,
    )
    // 删除子目录 inst-3 不会连带删掉父目录 inst-1（descendant 不保护）
    assert.equal(
      hasProtectedInstallPathReference('D:\\Worlds\\Demo\\Child', [instances[0]!, instances[2]!], { excludeInstanceId: 'inst-3', platform: 'win32' }),
      false,
    )
    // 删除独立目录 inst-4 正常允许
    assert.equal(
      hasProtectedInstallPathReference('D:\\Worlds\\Demo2', instances, { excludeInstanceId: 'inst-4', platform: 'win32' }),
      false,
    )
  })
})
