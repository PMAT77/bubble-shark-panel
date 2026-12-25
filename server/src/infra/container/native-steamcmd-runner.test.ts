import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { after, afterEach, beforeEach, it } from 'node:test'
import { runNativeSteamcmdJob, cancelNativeSteamcmdJob, runSteamcmdWorkshopDownloadNative, runSteamcmdAppInfoNative, runSteamcmdAppUpdateNative, resolveNativeSteamcmdDepotCacheDirs } from './native-steamcmd-runner'
import type { ServerContainerConfig } from '../../shared/config/container'
import { withSteamcmdAppUpdateLock, isSteamcmdAppUpdateQueued } from './steamcmd-app-update-queue'
import { parsePublicBuildIdFromAppInfo } from '../../shared/steam-update/app-info'
import { registerNativeSteamcmdProcess, cancelRecordedNativeSteamcmdProcess } from './native-steamcmd-process'
import { abortable } from '../../shared/abort'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-steamcmd-query-'))
const previousPath = process.env.BSP_NATIVE_STEAMCMD_PATH
const envKeys = ['HOME', 'BSP_STEAMCMD_DOWNLOAD_REGION', 'GSH_STEAMCMD_DOWNLOAD_REGION', 'STEAMCMD_FORCE_DOWNLOAD_REGION', 'BSP_STEAMCMD_INTER_JOB_COOLDOWN_MS', 'BSP_NATIVE_RUNTIME_DIR']
const previousEnv = envKeys.map(key => process.env[key])
beforeEach(() => { process.env.BSP_NATIVE_RUNTIME_DIR = root })
afterEach(() => envKeys.forEach((key, index) => {
  if (previousEnv[index] === undefined) delete process.env[key]
  else process.env[key] = previousEnv[index]
}))
process.env.BSP_NATIVE_STEAMCMD_PATH = process.execPath
after(() => {
  if (previousPath === undefined) {
    delete process.env.BSP_NATIVE_STEAMCMD_PATH
  }
  else {
    process.env.BSP_NATIVE_STEAMCMD_PATH = previousPath
  }
  fs.rmSync(root, { recursive: true, force: true })
})

async function run(source: string, timeoutMs = 5000, options: Partial<Parameters<typeof runNativeSteamcmdJob>[0]> = {}) {
  const script = path.join(root, 'fake-steamcmd.cjs')
  fs.writeFileSync(script, source)
  return runNativeSteamcmdJob({ kind: 'app-info', timeoutMs, ...options, args: [script, ...(options.args ?? [])] })
}

it('collects split stdout including more than 80 lines and an unterminated final line', async () => {
  const result = await run(`
    process.stdout.write('"343050" {\\n"depots" {\\n');
    for (let i = 0; i < 100; i++) console.log('"depot' + i + '" { "public" { "gid" "1" } }');
    process.stdout.write('"branches" { "pub');
    setTimeout(() => process.stdout.write('lic" { "buildid" "25643504" } "updatebeta" { "buildid" "25540104" } } } }'), 20);
  `)
  assert.equal(result.ok, true)
  assert.equal(parsePublicBuildIdFromAppInfo(result.output, '343050'), '25643504')
})

it('rejects excess output, nonzero exits and timeouts', async () => {
  const excess = await run(`process.stdout.write(' '.repeat(1024 * 1024 + 1))`)
  assert.equal(excess.ok, false)
  assert.match(excess.output, /超过 1 MiB/)
  const failed = await run(`console.log('"appid" "343050"'); process.exitCode = 1`)
  assert.equal(failed.ok, false)
  const timeout = await run('setInterval(() => {}, 1000)', 100)
  assert.equal(timeout.ok, false)
  assert.equal(timeout.timedOut, true)
})

it('terminates safely when writing installation progress fails', async () => {
  const result = await run("console.log('READY'); setInterval(() => {}, 1000)", 5000, {
    onLogLine: () => { throw new Error('EACCES: install log unavailable') },
  })
  assert.equal(result.ok, false)
  assert.match(result.output, /EACCES/)
})

it('collects only this native job diagnostics and redacts secrets', async () => {
  process.env.HOME = root
  const logs = path.join(root, 'Steam', 'logs')
  fs.mkdirSync(logs, { recursive: true })
  fs.writeFileSync(path.join(logs, 'content_log.txt'), 'OLD: Not enough disk space\n')
  const received: string[] = []
  const result = await run(`
    const fs = require('fs'); const path = require('path');
    const logs = path.join(process.env.HOME, 'Steam', 'logs');
    console.log('Logging directory: ' + logs);
    setTimeout(() => {
      fs.appendFileSync(path.join(logs, 'content_log.txt'), 'CURRENT: HTTP error 503 user-secret pass-secret\\n');
      fs.writeFileSync(path.join(logs, 'stderr.txt'), 'https://u:p@cdn/file?token=secret-token\\n');
      console.log("Error! App '343050' state is 0x402 after update job.");
      process.exitCode = 8;
    }, 20);
  `, 5000, { kind: 'app-update', args: ['+login', 'user-secret', 'pass-secret'], onLogLine: line => received.push(line) })
  assert.equal(result.ok, false)
  assert.match(result.output, /CURRENT: HTTP error 503/)
  assert.match(result.output, /0x402/)
  assert.doesNotMatch(result.output, /OLD:|Not enough disk|user-secret|pass-secret|u:p|secret-token/)
  assert.match(received.join('\n'), /content_log.txt/)
})

it('ignores canonical and legacy region configs and the old injected environment', async () => {
  for (const key of ['BSP_STEAMCMD_DOWNLOAD_REGION', 'GSH_STEAMCMD_DOWNLOAD_REGION']) {
    process.env[key] = 'cn'
    process.env.STEAMCMD_FORCE_DOWNLOAD_REGION = 'china'
    const result = await run("console.log('REGION:' + String(process.env.STEAMCMD_FORCE_DOWNLOAD_REGION))")
    assert.match(result.output, /REGION:undefined/)
    delete process.env[key]
  }
})

it('honors a cancellation before spawn and during the workshop start callback', async () => {
  await cancelNativeSteamcmdJob('before-spawn')
  const result = await run("throw new Error('must not start')", 5000, { kind: 'app-update', cancelKey: 'before-spawn' })
  assert.equal(result.cancelled, true)
  assert.doesNotMatch(result.output, /must not start/)
  process.env.BSP_STEAMCMD_INTER_JOB_COOLDOWN_MS = '0'
  const workshop = await runSteamcmdWorkshopDownloadNative({
    hostInstallPath: root, workshopIds: ['123'], cancelKey: 'workshop-before-spawn',
    onPreparingSteamcmd: () => { void cancelNativeSteamcmdJob('workshop-before-spawn') },
  })
  assert.equal(workshop.cancelled, true)
})

it('cancels a running native job and permits a later job with the same key', async () => {
  const result = await run("console.log('READY'); setInterval(() => {}, 1000)", 5000, {
    kind: 'app-update', cancelKey: 'running-native',
    onLogLine: line => { if (line === 'READY') void cancelNativeSteamcmdJob('running-native') },
  })
  assert.equal(result.cancelled, true)
  assert.equal(result.timedOut, false)
  const later = await run("console.log('DONE')", 5000, { cancelKey: 'running-native' })
  assert.equal(later.ok, true)
})

it('kills a Linux process group including a child ignoring SIGTERM', { skip: process.platform !== 'linux' }, async () => {
  const pidFile = path.join(root, 'descendant.pid')
  const result = await run(`
    const {spawn} = require('child_process'); const fs = require('fs');
    const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); console.log('READY'); setInterval(() => {}, 1000)"], {stdio: ['ignore', 'pipe', 'inherit']});
    child.stdout.once('data', () => { fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid)); console.log('READY'); });
    setInterval(() => {}, 1000);
  `, 1000, { kind: 'app-update' })
  assert.equal(result.timedOut, true)
  const pid = Number(fs.readFileSync(pidFile, 'utf8'))
  // Linux 上已死亡但尚未被 init 回收的子进程可能短暂处于 zombie 状态。
  const stat = `/proc/${pid}/stat`
  if (fs.existsSync(stat)) assert.match(fs.readFileSync(stat, 'utf8'), /\) Z /)
})

it('cleans a recorded Linux process after losing the in-memory task, without killing reused PIDs', { skip: process.platform !== 'linux' }, async (t) => {
  process.env.BSP_NATIVE_RUNTIME_DIR = root
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); console.log('READY'); setInterval(() => {}, 1000)"], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
  const closed = once(child, 'close')
  t.after(() => { try { process.kill(-child.pid!, 'SIGKILL') } catch { /* 已结束。 */ } })
  await once(child.stdout!, 'data')
  const forget = registerNativeSteamcmdProcess('restarted', child.pid!)
  const file = path.join(root, 'steamcmd-jobs', 'restarted.json')
  const recorded = JSON.parse(fs.readFileSync(file, 'utf8'))
  fs.writeFileSync(file, JSON.stringify({ ...recorded, started: '0' }))
  await cancelRecordedNativeSteamcmdProcess('restarted')
  assert.doesNotThrow(() => process.kill(child.pid!, 0), 'a reused identity is not killed')
  registerNativeSteamcmdProcess('restarted', child.pid!)
  await cancelRecordedNativeSteamcmdProcess('restarted')
  assert.equal(fs.existsSync(file), false)
  await closed
  assert.throws(() => process.kill(child.pid!, 0))
  forget()
})

it('allows bootstrap to exceed the task timeout and reports preparation after spawning', async () => {
  let prepared = false
  const result = await run(`
    console.log('Checking for available updates...');
    setTimeout(() => {
      console.log('Steam Console Client (c) Valve Corporation');
      setTimeout(() => console.log('Success!'), 100);
    }, 600);
  `, 500, { kind: 'app-update', onStarted: () => { prepared = true } })
  assert.equal(prepared, true)
  assert.equal(result.ok, true)
  assert.equal(result.timedOut, false)
})

it('cancels native jobs during preparation and Workshop downloading without retaining timers', async () => {
  for (const line of ['Checking for available updates...', 'Downloading item 123 ...']) {
    const key = `cancel-stage-${line[0]}`
    const result = await run(`console.log(${JSON.stringify(line)}); setInterval(() => {}, 1000)`, 1000, {
      kind: 'app-update', cancelKey: key,
      onLogLine: value => { if (value === line) void cancelNativeSteamcmdJob(key) },
    })
    assert.equal(result.cancelled, true)
    assert.equal(result.timedOut, false)
    assert.equal(result.timeoutPhase, undefined)
  }
})

it('serializes Native version queries behind an active SteamCMD job', async () => {
  process.env.BSP_STEAMCMD_INTER_JOB_COOLDOWN_MS = '0'
  let release!: () => void
  const hold = withSteamcmdAppUpdateLock('install-fixture', () => new Promise<void>(resolve => { release = resolve }))
  await new Promise(resolve => setImmediate(resolve))
  const query = runSteamcmdAppInfoNative('343050')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(isSteamcmdAppUpdateQueued(), true)
  release()
  await Promise.all([hold, query])
  assert.equal(isSteamcmdAppUpdateQueued(), false)
})

it('pauses a queued Native Mod job immediately and keeps its resumed job behind the active lock', async () => {
  process.env.BSP_STEAMCMD_INTER_JOB_COOLDOWN_MS = '0'
  let release!: () => void
  const active = withSteamcmdAppUpdateLock('active-version-query', () => new Promise<void>(resolve => { release = resolve }))
  await new Promise(resolve => setImmediate(resolve))
  const input = { hostInstallPath: root, workshopIds: ['123'], cancelKey: 'queued-native-mod' }
  try {
    const pending = runSteamcmdWorkshopDownloadNative(input)
    await cancelNativeSteamcmdJob(input.cancelKey)
    const stopped = await abortable(pending, AbortSignal.timeout(1000))
    assert.equal(stopped.cancelled, true)
    let prepared = false
    const resumed = runSteamcmdWorkshopDownloadNative({ ...input, onPreparingSteamcmd: () => {
      prepared = true
      void cancelNativeSteamcmdJob(input.cancelKey)
    } })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(prepared, false)
    release()
    assert.equal((await resumed).cancelled, true)
    assert.equal(prepared, true, 'the queued cancellation flag must not discard the resumed job')
  }
  finally { release(); await active }
})

it('emits native carriage-return progress before the process exits, including split CRLF', async () => {
  const received: string[] = []
  const result = await run(`
    process.stdout.write('Update state (0x61) downloading, progress: 56.25\\r');
    setTimeout(() => process.stderr.write('checkpoint\\n'), 40);
    setTimeout(() => process.stdout.write('\\nUpdate state (0x81) verifying update, progress: 2'), 80);
  `, 5000, { kind: 'app-update', onLogLine: line => received.push(line) })
  assert.equal(result.ok, true)
  assert.deepEqual(received, [
    'Update state (0x61) downloading, progress: 56.25',
    'checkpoint',
    'Update state (0x81) verifying update, progress: 2',
  ])
})

it('retries once and only once when steamcmd exits with code 7 after first self-update', async () => {
  const marker = path.join(root, 'exit7-count.txt')
  fs.writeFileSync(marker, '0')
  const logs: string[] = []
  const result = await run(`
    const fs = require('fs');
    const count = Number(fs.readFileSync(${JSON.stringify(marker)}, 'utf8')) + 1;
    fs.writeFileSync(${JSON.stringify(marker)}, String(count));
    if (count === 1) {
      console.log('Self-updating SteamCMD...');
      process.exitCode = 7;
    } else {
      console.log('Success! App 343050 up to date.');
      process.exitCode = 0;
    }
  `, 5000, {
    kind: 'app-update',
    retryOnExitCode7: true,
    onLogLine: line => logs.push(line),
  })
  assert.equal(result.ok, true)
  assert.equal(fs.readFileSync(marker, 'utf8'), '2')
  assert.ok(logs.some(line => line.includes('退出码 7')))

  // 若第二次依然退出 7，绝不能无限循环
  const stuck = await run('process.exitCode = 7', 5000, {
    kind: 'app-update',
    retryOnExitCode7: true,
  })
  assert.equal(stuck.ok, false)
})

it('allows Chinese bootstrap past app-info timeout and continues after exit code 7', async () => {
  const marker = path.join(root, 'zh-bootstrap-count.txt')
  fs.writeFileSync(marker, '0')
  const result = await run(`
    const fs = require('fs');
    const count = Number(fs.readFileSync(${JSON.stringify(marker)}, 'utf8')) + 1;
    fs.writeFileSync(${JSON.stringify(marker)}, String(count));
    if (count === 1) {
      console.log('[ 6%] 正在下载更新 (已下载 1,021, 共 16,247 KB)...');
      setTimeout(() => { process.exitCode = 7; }, 550);
    } else {
      console.log('Steam Console Client (c) Valve Corporation - version 1');
      console.log('"343050" { "depots" { "branches" { "public" { "buildid" "25643504" } } } }');
      process.exitCode = 0;
    }
  `, 400, {
    kind: 'app-info',
    retryOnExitCode7: true,
  })
  assert.equal(result.ok, true)
  assert.equal(result.timedOut, false)
  assert.equal(fs.readFileSync(marker, 'utf8'), '2')
  assert.equal(parsePublicBuildIdFromAppInfo(result.output, '343050'), '25643504')
})

it('resolves depotcache candidates for desktop, embedded, and native modes', () => {
  process.env.HOME = path.join(root, 'env-home')
  const base = {
    desktopShell: false,
    desktopLanAccess: false,
    networkProfile: 'global',
    dockerHost: '',
    dataRoot: root,
    instancesRoot: path.join(root, 'instances'),
    backupsRoot: path.join(root, 'backups'),
    nativeRuntimeDir: root,
    nativeSteamcmdPath: path.join(root, 'steamcmd', 'runtime', 'steamcmd.exe'),
    nativeSystemdUnitDir: '',
    gameDstImage: '',
    steamcmdImage: '',
    imageMirrors: [],
    edition: 'community',
  } satisfies Omit<ServerContainerConfig, 'runtimeMode' | 'steamcmdRoot'>

  for (const mode of ['desktop', 'embedded'] as const) {
    const steamcmdRoot = path.join(root, `steamcmd-${mode}`)
    const steamcmdPath = path.join(steamcmdRoot, 'runtime', mode === 'desktop' ? 'steamcmd.exe' : 'steamcmd.sh')
    const homeDir = path.join(steamcmdRoot, 'home')
    assert.deepEqual(
      resolveNativeSteamcmdDepotCacheDirs(steamcmdPath, { ...base, runtimeMode: mode, steamcmdRoot }),
      [
        path.join(path.dirname(steamcmdPath), 'depotcache'),
        path.join(homeDir, 'Steam', 'depotcache'),
        path.join(homeDir, '.steam', 'steam', 'depotcache'),
        path.join(homeDir, '.local', 'share', 'Steam', 'depotcache'),
      ],
    )
  }

  const nativePath = path.join(root, 'native-steamcmd', 'steamcmd.sh')
  assert.deepEqual(
    resolveNativeSteamcmdDepotCacheDirs(nativePath, { ...base, runtimeMode: 'native', steamcmdRoot: path.join(root, 'ignored-root') }),
    [
      path.join(path.dirname(nativePath), 'depotcache'),
      path.join(process.env.HOME, 'Steam', 'depotcache'),
      path.join(process.env.HOME, '.steam', 'steam', 'depotcache'),
      path.join(process.env.HOME, '.local', 'share', 'Steam', 'depotcache'),
    ],
  )
})

it('recovers a denied old depot manifest from native depotcache without 200 OK output', { skip: process.platform === 'win32' }, async () => {
  const prevMode = process.env.BSP_RUNTIME_MODE
  const prevSteamcmdPath = process.env.BSP_NATIVE_STEAMCMD_PATH
  const prevCooldown = process.env.BSP_STEAMCMD_INTER_JOB_COOLDOWN_MS
  const caseRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-native-manifest-recovery-'))
  const binDir = path.join(caseRoot, 'steamcmd-bin')
  const logsDir = path.join(binDir, 'logs')
  const cacheDir = path.join(binDir, 'depotcache')
  const installDir = path.join(caseRoot, 'instance')
  const steamappsDir = path.join(installDir, 'steamapps')
  fs.mkdirSync(logsDir, { recursive: true })
  fs.mkdirSync(cacheDir, { recursive: true })
  fs.mkdirSync(steamappsDir, { recursive: true })
  fs.writeFileSync(path.join(cacheDir, '343052_8683614463113575289.manifest'), 'cached-new-manifest')
  const manifestPath = path.join(steamappsDir, 'appmanifest_343050.acf')
  fs.writeFileSync(
    manifestPath,
    '"AppState" { "appid" "343050" "StateFlags" "6" "buildid" "25643504" "InstalledDepots" { "343052" { "manifest" "5351080740317260085" } } }\n',
  )
  const scriptPath = path.join(binDir, 'steamcmd.sh')
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
fs.appendFileSync(path.join(${JSON.stringify(logsDir)}, 'content_log.txt'), "CDepotDownloadMgr::BYldRequestDepotManifest(App: 343050, Depot: 343052, Manifest: 5351080740317260085, branch: ): Failed to get manifest request code, 'Access Denied'\\n");
console.log("Logging directory: '" + ${JSON.stringify(logsDir)} + "'");
console.log("Error! App '343050' state is 0x6 after update job.");
process.exitCode = 8;
`,
    { mode: 0o755 },
  )
  process.env.BSP_RUNTIME_MODE = 'native'
  process.env.BSP_NATIVE_STEAMCMD_PATH = scriptPath
  process.env.BSP_STEAMCMD_INTER_JOB_COOLDOWN_MS = '0'
  try {
    const result = await runSteamcmdAppUpdateNative({
      hostInstallPath: installDir,
      appId: '343050',
      loginArgs: ['+login', 'anonymous'],
    })
    assert.equal(result.ok, false)
    assert.equal(fs.existsSync(manifestPath), false)
    assert.equal(fs.readdirSync(steamappsDir).filter(name => name.includes('.denied-')).length, 1)
    assert.match(result.output, /已备份安装清单/)
  }
  finally {
    if (prevMode === undefined) delete process.env.BSP_RUNTIME_MODE
    else process.env.BSP_RUNTIME_MODE = prevMode
    if (prevSteamcmdPath === undefined) delete process.env.BSP_NATIVE_STEAMCMD_PATH
    else process.env.BSP_NATIVE_STEAMCMD_PATH = prevSteamcmdPath
    if (prevCooldown === undefined) delete process.env.BSP_STEAMCMD_INTER_JOB_COOLDOWN_MS
    else process.env.BSP_STEAMCMD_INTER_JOB_COOLDOWN_MS = prevCooldown
    fs.rmSync(caseRoot, { recursive: true, force: true })
  }
})
