import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { RuntimeEnvironmentInput } from './steamcmdPanelPresentation.ts'
import { resolveRuntimeEnvironmentView } from './steamcmdPanelPresentation.ts'

const UNIFIED_REF = 'ghcr.io/pmat77/bubblesharkpanel:v0.4.2'

function baseInput(overrides: Partial<RuntimeEnvironmentInput> = {}): RuntimeEnvironmentInput {
  return {
    isNativeMode: false,
    runtimeAvailable: true,
    steamcmdInstalled: true,
    gameDstInstalled: true,
    steamcmdImage: UNIFIED_REF,
    gameDstImage: UNIFIED_REF,
    ...overrides,
  }
}

function tagsOf(input: RuntimeEnvironmentInput): string[] {
  return resolveRuntimeEnvironmentView(input).tags.map(tag => tag.text)
}

describe('resolveRuntimeEnvironmentView', () => {
  it('Docker 同源：合并为一行游戏镜像与一条就绪标签', () => {
    const view = resolveRuntimeEnvironmentView(baseInput())

    assert.equal(view.imageUnified, true)
    assert.deepEqual(view.imageRows, [{ label: '游戏镜像', value: UNIFIED_REF }])
    assert.deepEqual(tagsOf(baseInput()), ['Docker 可用', '游戏镜像已就绪'])
    assert.equal(view.primaryActionLabel, '准备游戏镜像')
    assert.equal(view.secondaryPullVisible, false)
    assert.equal(view.hint, null)
  })

  it('Docker 同源且镜像缺失：标签与提示都说游戏镜像，且不给出等价的第二入口', () => {
    const input = baseInput({ steamcmdInstalled: false, gameDstInstalled: false })
    const view = resolveRuntimeEnvironmentView(input)

    assert.deepEqual(tagsOf(input), ['Docker 可用', '游戏镜像未就绪'])
    assert.equal(view.hint?.tone, 'warning')
    assert.match(view.hint?.text ?? '', /提前准备/)
    // 同源时两个入口拉同一个引用，第二个按钮只是主按钮的重复
    assert.equal(view.secondaryPullVisible, false)
  })

  it('Docker 异构：退回两行镜像与三条标签', () => {
    const input = baseInput({
      steamcmdInstalled: true,
      gameDstInstalled: false,
      gameDstImage: 'ghcr.io/pmat77/bubblesharkpanel:v0.3.10',
    })
    const view = resolveRuntimeEnvironmentView(input)

    assert.equal(view.imageUnified, false)
    assert.deepEqual(view.imageRows, [
      { label: '安装镜像', value: UNIFIED_REF },
      { label: '运行镜像', value: 'ghcr.io/pmat77/bubblesharkpanel:v0.3.10' },
    ])
    assert.deepEqual(tagsOf(input), ['Docker 可用', '安装镜像已就绪', '安装实例后自动准备'])
    assert.equal(view.secondaryPullVisible, true)
  })

  it('Docker 异构且运行镜像已就绪：不再需要第二个入口', () => {
    const input = baseInput({
      gameDstInstalled: true,
      gameDstImage: 'ghcr.io/pmat77/bubblesharkpanel:v0.3.10',
    })

    assert.equal(resolveRuntimeEnvironmentView(input).secondaryPullVisible, false)
  })

  it('两侧均为空不误判为同源，也不误报已就绪', () => {
    const input = baseInput({ steamcmdImage: '', gameDstImage: '' })
    const view = resolveRuntimeEnvironmentView(input)

    assert.equal(view.imageUnified, false)
    assert.equal(view.imageRows.length, 2)
    assert.deepEqual(tagsOf(input), ['Docker 可用', '安装镜像已就绪', '运行镜像已就绪'])
  })

  it('只有一侧为空按异构处理', () => {
    const view = resolveRuntimeEnvironmentView(baseInput({ gameDstImage: '' }))

    assert.equal(view.imageUnified, false)
    assert.equal(view.imageRows[1]?.value, '')
  })

  it('首尾空格不影响同源判定', () => {
    const view = resolveRuntimeEnvironmentView(baseInput({ steamcmdImage: ` ${UNIFIED_REF} `, gameDstImage: UNIFIED_REF }))

    assert.equal(view.imageUnified, true)
  })

  it('Docker 不可用时给出连接排障提示，而不是「镜像未就绪」提示', () => {
    const input = baseInput({ runtimeAvailable: false, steamcmdInstalled: false, gameDstInstalled: false })
    const view = resolveRuntimeEnvironmentView(input)

    assert.deepEqual(tagsOf(input), ['Docker 不可用', '游戏镜像未就绪'])
    assert.equal(view.hint?.tone, 'error')
    assert.match(view.hint?.text ?? '', /Docker 已启动/)
  })

  it('Native 模式：SteamCMD 路径单行、无运行镜像行与 Docker 标签', () => {
    const input = baseInput({
      isNativeMode: true,
      steamcmdImage: '/opt/bubblesharkpanel/runtime/steamcmd/steamcmd.sh',
      gameDstImage: '',
    })
    const view = resolveRuntimeEnvironmentView(input)

    assert.equal(view.imageUnified, false)
    assert.deepEqual(view.imageRows, [{ label: 'SteamCMD 路径', value: '/opt/bubblesharkpanel/runtime/steamcmd/steamcmd.sh' }])
    assert.deepEqual(tagsOf(input), ['运行环境正常', 'SteamCMD 已就绪'])
    assert.equal(view.primaryActionLabel, '检查 SteamCMD')
    assert.equal(view.secondaryPullVisible, false)
    assert.equal(view.hint, null)
  })

  it('Native 运行环境不可用时提示排障并隐藏拉取镜像入口', () => {
    const view = resolveRuntimeEnvironmentView(baseInput({
      isNativeMode: true,
      runtimeAvailable: false,
      steamcmdInstalled: false,
      gameDstInstalled: false,
    }))

    assert.equal(view.hint?.tone, 'error')
    assert.match(view.hint?.text ?? '', /运行环境不可用/)
    assert.equal(view.secondaryPullVisible, false)
  })

  it('Embedded 单容器模式：显示单容器运行中与 SteamCMD 检查按钮，隐藏拉取镜像入口', () => {
    const input = baseInput({
      runtimeMode: 'embedded',
      steamcmdImage: '/data/steamcmd/runtime/steamcmd.sh',
      gameDstImage: '',
    })
    const view = resolveRuntimeEnvironmentView(input)

    assert.equal(view.imageUnified, false)
    assert.deepEqual(view.imageRows, [{ label: 'SteamCMD 路径', value: '/data/steamcmd/runtime/steamcmd.sh' }])
    assert.deepEqual(tagsOf(input), ['单容器运行中', 'SteamCMD 已就绪'])
    assert.equal(view.primaryActionLabel, '检查 SteamCMD')
    assert.equal(view.secondaryPullVisible, false)
    assert.equal(view.hint, null)

    const unhealthy = resolveRuntimeEnvironmentView(baseInput({
      runtimeMode: 'embedded',
      runtimeAvailable: false,
      steamcmdInstalled: false,
      gameDstInstalled: false,
    }))
    assert.equal(unhealthy.hint?.tone, 'error')
    assert.match(unhealthy.hint?.text ?? '', /单容器运行环境异常/)
    assert.equal(unhealthy.secondaryPullVisible, false)
  })

  it('Desktop 桌面模式：显示桌面模式运行中与 SteamCMD 检查按钮，隐藏拉取镜像入口', () => {
    const input = baseInput({
      runtimeMode: 'desktop',
      steamcmdImage: 'D:\\BubbleSharkData\\steamcmd\\runtime\\steamcmd.exe',
      gameDstImage: '',
    })
    const view = resolveRuntimeEnvironmentView(input)

    assert.equal(view.imageUnified, false)
    assert.deepEqual(view.imageRows, [{ label: 'SteamCMD 路径', value: 'D:\\BubbleSharkData\\steamcmd\\runtime\\steamcmd.exe' }])
    assert.deepEqual(tagsOf(input), ['桌面模式运行中', 'SteamCMD 已就绪'])
    assert.equal(view.primaryActionLabel, '检查 SteamCMD')
    assert.equal(view.secondaryPullVisible, false)
    assert.equal(view.hint, null)

    const unhealthy = resolveRuntimeEnvironmentView(baseInput({
      runtimeMode: 'desktop',
      runtimeAvailable: false,
      steamcmdInstalled: false,
      gameDstInstalled: false,
    }))
    assert.equal(unhealthy.hint?.tone, 'error')
    assert.match(unhealthy.hint?.text ?? '', /桌面运行环境异常/)
    assert.equal(unhealthy.secondaryPullVisible, false)
  })
})
