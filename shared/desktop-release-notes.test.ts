import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  parseChangelogToReleaseNotes,
  simplifyGithubReleaseBody,
  summarizeGitCommitsToReleaseNotes,
} from './desktop-release-notes.mjs'

describe('desktop release notes summarization', () => {
  it('groups user-facing git commits into plain Chinese sections and filters engineering noise', () => {
    const entry = summarizeGitCommitsToReleaseNotes(
      [
        'chore(release): 发布 v1.2.4',
        'docs(changelog): 记录桌面端更新',
        'fix(ci): 修正 desktop-windows.yml SHA',
        'test(mod): 补充黑名单单元测试',
        'Merge branch "main" into feat/foo',
        'feat(desktop): 更换 Windows 桌面端应用与托盘图标 (#42)',
        'feat(cluster): 房间设置新增 cluster_language 服务器语言选择',
        'fix(mod): 修复市场订阅后占位名称显示异常',
        'perf(console): 优化历史日志渲染性能。',
        'fix(mod): 修复市场订阅后占位名称显示异常',
      ],
      'v1.2.4',
      '2026-12-15T08:00:00Z',
    )

    assert.equal(entry.version, '1.2.4')
    assert.equal(entry.date, '2026-12-15')
    assert.deepEqual(entry.added, [
      { scope: '桌面端', text: '更换 Windows 桌面端应用与托盘图标' },
      { scope: '房间设置', text: '房间设置新增 cluster_language 服务器语言选择' },
    ])
    assert.deepEqual(entry.fixed, [
      { scope: 'Mod 管理', text: '修复市场订阅后占位名称显示异常' },
    ])
    assert.deepEqual(entry.improved, [
      { scope: '控制台', text: '优化历史日志渲染性能' },
    ])
    assert.equal(entry.summary, '本次包含 2 项新增功能、1 项问题修复、1 项体验优化')
  })

  it('parses CHANGELOG.md fallback entries when git tags are unavailable', () => {
    const markdown = [
      '# Changelog',
      '',
      '## [Unreleased]',
      '',
      '## [1.2.3] - 2026-12-13',
      '### Added',
      '- **桌面端**：更换全新的 Windows 应用与托盘图标',
      '',
      '### Fixed',
      '- **Mod 市场**：修正订阅后名称刷新问题',
      '',
      '## [1.2.2] - 2026-12-12',
      '### Fixed',
      '- 修复洞穴世界生成失败',
    ].join('\n')

    const parsed = parseChangelogToReleaseNotes(markdown, 5)
    assert.equal(parsed.length, 2)
    assert.equal(parsed[0]!.version, '1.2.3')
    assert.equal(parsed[0]!.added[0]!.scope, '桌面端')
    assert.equal(parsed[0]!.fixed[0]!.text, '修正订阅后名称刷新问题')
    assert.equal(parsed[1]!.version, '1.2.2')
    assert.equal(parsed[1]!.fixed[0]!.text, '修复洞穴世界生成失败')
  })

  it('simplifies GitHub release body and updater notes array cleanly', () => {
    const fromGithub = simplifyGithubReleaseBody(
      [
        '## What\'s Changed',
        '* feat(blacklist): 新增全局禁用 Mod 黑名单 by @user in https://github.com/org/repo/pull/10',
        '* fix(steam): 修复创意工坊列表拉取被截断',
        '* chore(deps): bump vitest',
        '',
        '## New Contributors',
        '* @someone made their first contribution',
        '',
        '**Full Changelog**: https://github.com/org/repo/compare/v1.2.2...v1.2.3',
      ].join('\n'),
      'v1.2.4',
      '2026-12-15',
      'https://github.com/PMAT77/bubble-shark-panel/releases/tag/v1.2.4',
    )

    assert.equal(fromGithub.added.length, 1)
    assert.equal(fromGithub.added[0]!.scope, 'Mod 黑名单')
    assert.equal(fromGithub.added[0]!.text, '新增全局禁用 Mod 黑名单')
    assert.equal(fromGithub.fixed.length, 1)
    assert.equal(fromGithub.fixed[0]!.scope, 'Steam 工坊')

    const fromUpdaterArray = simplifyGithubReleaseBody(
      [{ version: '1.2.4', note: '- fix(updater): 修复更新检查状态未刷新' }],
      '1.2.4',
    )
    assert.equal(fromUpdaterArray.fixed[0]!.text, '修复更新检查状态未刷新')
  })
})
