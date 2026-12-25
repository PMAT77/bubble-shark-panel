import assert from 'node:assert/strict'
import { it } from 'node:test'
import { formatInstallLogContent, parseInstallLogPhase, parseSteamcmdProgressPercent, summarizeInstallFailure } from './log-format'

it('preserves stage percentages and distinguishes actual SteamCMD stages', () => {
  assert.equal(parseSteamcmdProgressPercent('Update state (0x61) downloading, progress: 56.25'), 56.25)
  assert.equal(parseSteamcmdProgressPercent('[ 42%] Downloading update'), 42)
  assert.equal(parseSteamcmdProgressPercent('progress: 120'), 100)
  assert.equal(parseSteamcmdProgressPercent('progress: unknown'), null)
  for (const [state, expected] of [['reconfiguring', 'connect'], ['preallocating', 'download'], ['downloading', 'download'], ['verifying', 'verify'], ['validating', 'verify'], ['staging', 'stage'], ['committing', 'commit']] as const) {
    assert.equal(parseInstallLogPhase(`Update state (0x61) ${state}, progress: 50`), expected)
  }
  assert.equal(parseInstallLogPhase('Connecting anonymously to Steam Public...Retrying...'), 'connect')
  assert.equal(parseInstallLogPhase('Loading Steam API...OK'), 'connect')
  assert.equal(parseInstallLogPhase("Success! App '343050' fully installed."), 'finalize')
  assert.equal(parseInstallLogPhase('正在准备游戏运行环境镜像'), 'runtime')
  assert.equal(parseInstallLogPhase('正在解压离线安装包（dst.zip）...'), 'extract')
  assert.equal(parseInstallLogPhase('离线包解压并提交完成'), 'extract')
  for (const text of ['progress: 90', 'Unloading Steam API...OK', '[SteamCMD 诊断] Update state (0x61) downloading, progress: 20', '[资源快照] progress: 50', 'Unknown update message']) {
    assert.equal(parseInstallLogPhase(text), null)
  }
})

it('cleans ANSI and carriage returns without collapsing progress history', () => {
  const raw = '\u0001ERROR!\r\n[0m Update state (0x61) downloading, progress: 50.00\rUpdate state (0x61) downloading, progress: 99.00'
  assert.equal(formatInstallLogContent(raw), 'ERROR!\nUpdate state (0x61) downloading, progress: 50.00\nUpdate state (0x61) downloading, progress: 99.00')
})

it('uses evidence-based failure advice and removes technical output from the summary', () => {
  const failure = summarizeInstallFailure('SteamCMD 安装失败：磁盘写入失败。SteamCMD 输出：Not enough disk space')
  assert.equal(failure.message, '磁盘空间不足或写入失败。')
  assert.match(failure.advice, /磁盘/)
  assert.match(summarizeInstallFailure('SteamCMD 网络连接失败。SteamCMD 输出：network connection failed').advice, /网络/)
  assert.equal(summarizeInstallFailure('SteamCMD 镜像未就绪：unauthorized').code, 'image_pull_failed')
  const native = summarizeInstallFailure('SteamCMD 启动失败: spawn /tools/steamcmd EACCES')
  assert.equal(native.code, 'steamcmd_unavailable')
  assert.match(native.advice, /执行权限/)
  const denied = summarizeInstallFailure("SteamCMD 安装 343050 失败：Steam 拒绝获取 Depot 内容清单（Access Denied）。SteamCMD 输出：[SteamCMD 诊断] CDepotDownloadMgr::BYldRequestDepotManifest(App: 343050, Depot: 343052, Manifest: 5351080740317260085, branch: ): Failed to get manifest request code, 'Access Denied'")
  assert.equal(denied.code, 'manifest_denied')
  assert.match(denied.message, /Depot 内容清单/)
  assert.match(denied.advice, /清单恢复/)
  const offlineDisk = summarizeInstallFailure('目标磁盘可用空间不足（需要约 5.0 GB，当前可用 2.0 GB）')
  assert.equal(offlineDisk.code, 'disk')
  assert.match(offlineDisk.advice, /磁盘/)
  const offlineBad = summarizeInstallFailure('离线安装包不完整（缺少 dst-server/data 资源目录）')
  assert.equal(offlineBad.code, 'offline_package_invalid')
  assert.match(offlineBad.advice, /离线包/)
})

it('keeps summarizeInstallFailure idempotent across repeated summarization', () => {
  const samples = [
    "SteamCMD 安装 343050 失败：Steam 拒绝获取 Depot 内容清单（Access Denied）。SteamCMD 输出：CDepotDownloadMgr::BYldRequestDepotManifest(App: 343050, Depot: 343051, Manifest: 9200430313907092761, branch: ): Failed to get manifest request code, 'Access Denied'",
    'SteamCMD 网络连接失败。SteamCMD 输出：network connection failed',
    'SteamCMD 安装 343050 失败（下载超时）。SteamCMD 输出：GSH-STEAMCMD-TIMEOUT',
    'SteamCMD 安装 343050 失败（Missing file permissions）。SteamCMD 输出：permission denied',
    'SteamCMD 安装 343050 失败（No subscription）。SteamCMD 输出：No subscription',
    'SteamCMD 安装失败：磁盘写入失败。SteamCMD 输出：Not enough disk space',
    'SteamCMD 安装 343050 失败：BSP-STEAMCMD-OOM',
    'SteamCMD 安装 343050 失败：Missing configuration',
    'SteamCMD 镜像未就绪：unauthorized',
    '游戏运行镜像下载失败：manifest unknown',
    '游戏运行镜像下载失败：no space left on device',
    '离线安装包不完整（缺少 dst-server/data 资源目录）',
    '无法确认 SteamCMD 进程已停止',
    '无法连接 Native 运行环境的用户服务管理器（systemd user bus）',
    '自定义未知失败原因（无关键字）',
  ]
  for (const raw of samples) {
    const first = summarizeInstallFailure(raw)
    const second = summarizeInstallFailure(`${first.message}\n${first.advice}`)
    assert.deepEqual(second, first, `expected idempotent summary for: ${raw}`)
  }
})
