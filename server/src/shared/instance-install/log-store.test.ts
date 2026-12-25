import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { it, type TestContext } from 'node:test'
import { deleteInstallLogFile, INSTALL_LOG_TAIL_BYTES, InstanceInstallLogWriter, readInstallLogTail, readInstallProgress } from './log-store'

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-install-log-'))
  const writer = new InstanceInstallLogWriter(dir, 'test')
  t.after(() => { writer.dispose(); fs.rmSync(dir, { recursive: true, force: true }) })
  writer.clear(3)
  return { dir, writer, file: path.join(dir, 'test.log') }
}

it('retains thousands of raw lines and stage history while coalescing snapshots', (t) => {
  const { dir, writer, file } = fixture(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const rename = t.mock.method(fs, 'renameSync')
  writer.appendLine('Connecting anonymously to Steam Public...OK')
  for (let i = 1; i <= 3000; i++) writer.appendLine(`Update state (0x61) downloading, progress: ${(i / 30).toFixed(2)}`)
  assert.equal(rename.mock.callCount(), 2, 'only stage changes are saved immediately')
  assert.equal(fs.readFileSync(file, 'utf8').trimEnd().split('\n').length, 3001)
  assert.equal(writer.progress.percent, 100)
  assert.equal(writer.progress.status, 'running', 'download 100% is not installation success')
  t.mock.timers.tick(1000)
  const progress = readInstallProgress(dir, 'test')!
  assert.equal(progress.percent, 100)
  assert.deepEqual(progress.events.map(event => event.message), ['安装任务已开始', '连接 Steam', '下载游戏文件'])
  assert.equal(readInstallLogTail(dir, 'test')!.content.split('\n').length, 500)
  assert.ok(writer.readContent().includes('progress: 0.03'))
})

it('resets percentages at stage and attempt boundaries and rejects late terminal updates', (t) => {
  const { dir, writer } = fixture(t)
  writer.appendLine('Update state (0x61) downloading, progress: 56.25')
  writer.appendLine('[SteamCMD 诊断] Update state (0x81) verifying update, progress: 99')
  writer.appendLine('progress: 80')
  assert.equal(writer.progress.phaseCode, 'download')
  assert.equal(writer.progress.percent, 56.25)
  writer.appendLine('Update state (0x81) verifying update')
  assert.equal(writer.progress.percent, null)
  writer.appendLine('Update state (0x81) verifying update, progress: 30')
  writer.waitForRetry(2, 3, 8000)
  assert.equal(writer.progress.phaseCode, 'retry')
  assert.equal(writer.progress.percent, null)
  assert.ok(writer.progress.retryAt)
  writer.beginAttempt(2, 3, true)
  assert.equal(writer.progress.phaseCode, 'connect')
  assert.equal(writer.progress.retryAt, null)
  writer.appendLine('Update state (0x61) downloading, progress: 10')
  writer.beginAttempt(1, 3, true)
  assert.equal(writer.progress.percent, null)
  writer.finish('failed', '安装已由用户中断')
  const terminal = structuredClone(writer.progress)
  writer.appendLine('Update state (0x61) downloading, progress: 99')
  writer.finish('success', '迟到的完成输出')
  assert.deepEqual(writer.progress, terminal)
  assert.deepEqual(new InstanceInstallLogWriter(dir, 'test').progress, terminal, 'reopening restores stage and events')
  writer.clear(3)
  assert.equal(writer.readContent(), '')
  assert.equal(readInstallProgress(dir, 'test')!.failure, null)
  assert.equal(readInstallProgress(dir, 'test')!.events.length, 1)
})

it('reads a bounded UTF-8 tail and cleans up both raw log and snapshot', (t) => {
  const { dir, file, writer } = fixture(t)
  fs.writeFileSync(file, Array.from({ length: 2000 }, (_, index) => `日志-${index} ${'中文'.repeat(30)}`).join('\n') + '\n')
  const read = t.mock.method(fs, 'readSync')
  const tail = readInstallLogTail(dir, 'test')!
  assert.equal(tail.truncated, true)
  assert.ok(tail.content.endsWith(`日志-1999 ${'中文'.repeat(30)}`))
  assert.ok(tail.content.split('\n').length <= 500)
  assert.ok(Buffer.byteLength(tail.content) <= INSTALL_LOG_TAIL_BYTES)
  assert.ok(!tail.content.includes('\uFFFD'))
  assert.ok(read.mock.calls.every(call => Number((call.arguments as unknown[])[3]) <= INSTALL_LOG_TAIL_BYTES))
  writer.dispose()
  deleteInstallLogFile(dir, 'test')
  assert.equal(readInstallLogTail(dir, 'test'), null)
  assert.equal(readInstallProgress(dir, 'test'), null)
})

it('ignores benign setlocale warnings and env var hints while keeping real failure warnings', (t) => {
  const { writer } = fixture(t)
  writer.appendLine("WARNING: setlocale('en_US.UTF-8') failed, using locale: 'C'. International characters may not work.")
  writer.appendLine('SteamCMD app_update 单次超时上限: 60 分钟（BSP_STEAMCMD_APP_UPDATE_TIMEOUT_MS 可调；大体积游戏慢速下载需调高）')
  assert.equal(writer.progress.events.some(event => event.message.includes('SteamCMD 返回异常')), false)

  writer.appendLine("ERROR! Failed to install app '343050' (Missing configuration)")
  assert.equal(writer.progress.events.some(event => event.message.includes('SteamCMD 返回异常')), true)

  const { writer: timeoutWriter } = fixture(t)
  timeoutWriter.appendLine('GSH-STEAMCMD-TIMEOUT: app_update 超过 60 分钟上限，已终止容器')
  assert.equal(timeoutWriter.progress.events.some(event => event.message.includes('SteamCMD 返回异常')), true)
})

it('replays a clean Docker install log without false warnings or phase regressions', (t) => {
  const { writer } = fixture(t)
  writer.beginAttempt(1, 5, false)
  const lines = [
    'SteamCMD 容器已启动',
    "WARNING: setlocale('en_US.UTF-8') failed, using locale: 'C'.",
    '[ 0%] Checking for available updates...',
    'Loading Steam API...CCompatManager::UpdateInvalidPlatformTracking: ignoring k_nAppIdAll',
    '"@ShutdownOnFailedCommand" = "1"',
    'Connecting anonymously to Steam Public...OK',
    'Update state (0x3) reconfiguring, progress: 0.00 (0 / 0)',
    'Update state (0x3) reconfiguring, progress: 0.00 (0 / 0)',
    'Update state (0x11) preallocating, progress: 49.60 (2281728624 / 4600524118)',
    'Update state (0x61) downloading, progress: 12.50 (575065514 / 4600524118)',
    'Update state (0x81) verifying update, progress: 100.00 (4600524118 / 4600524118)',
    'Update state (0x101) committing, progress: 100.00 (4600524118 / 4600524118)',
    "Success! App '343050' fully installed.",
    'Unloading Steam API...OK',
    'SteamCMD app_update 已完成',
    '[资源快照 steamcmd_after] 2026-12-02T15:52:10.473Z',
    '[资源快照]   附加: {"ok":true,"exitCode":0,"cancelled":false,"timedOut":false,"oomKilled":false}',
  ]
  for (const line of lines) {
    writer.appendLine(line)
  }
  assert.equal(writer.progress.phaseCode, 'finalize')
  assert.equal(writer.progress.events.some(event => event.level === 'warning'), false)
  assert.deepEqual(
    writer.progress.events.map(event => event.message),
    [
      '安装任务已开始',
      '连接 Steam',
      '第 1/5 次尝试，匿名连接 Steam',
      '正在获取游戏配置与文件清单…',
      '下载游戏文件',
      '正在预分配磁盘空间…',
      '校验游戏文件',
      '提交游戏文件',
      '准备启动文件',
    ],
  )
})

it('reports manifest backup recovery cleanly and preserves manifest_denied failure metadata', (t) => {
  const { writer } = fixture(t)
  writer.appendLine('Steam 拒绝获取旧版 Depot 清单；已备份安装清单至 D:\\data\\steamapps\\appmanifest_343050.acf.denied-abc.bak，下一次尝试将重新校验现有游戏文件（不增加重试次数）。')
  assert.equal(writer.progress.events.some(event => event.message.includes('SteamCMD 返回异常')), false)
  assert.equal(writer.progress.events.some(event => event.message.includes('已自动备份旧版安装清单')), true)

  writer.finish('failed', 'Steam 拒绝获取 Depot 内容清单。\n查看日志中的清单恢复结果后重试；现有游戏文件和存档会保留。')
  assert.equal(writer.progress.failure?.code, 'manifest_denied')
  assert.equal(writer.progress.failure?.message, 'Steam 拒绝获取 Depot 内容清单。')
  assert.equal(writer.progress.failure?.advice, '查看日志中的清单恢复结果后重试；现有游戏文件和存档会保留。')
})
