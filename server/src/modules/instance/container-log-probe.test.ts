import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { it } from 'node:test'
import { resolveClusterRoot } from '../../infra/game-adapter/dst/shard-layout'
import { instanceConsoleLogStore } from '../../shared/instance-runtime/console-log-store'
import { classifyKleiStartupLoginFailure, findManagedWorldRuntimeFatalFailure, findManagedWorldStartupFailure } from './container-log-probe'

const TERMINAL = 'Your Server Will Not Start'

it('没有引擎终止句时，普通 CURL、令牌和账号日志都不是登录失败', () => {
  for (const sample of [
    'CURL ERROR: (dst.metrics.klei.com) [28]Operation timed out after 0 milliseconds with 0 out of 0 bytes received',
    'CURL ERROR: SSL connect error to https://alice:secret@login.kleientertainment.com/login?token=abc123 (pds-supersecret)',
    'E_INVALID_TOKEN',
    'Invalid cluster token provided',
    'Klei error: ACCOUNT_NOT_OWNED',
    'Account Failed (6)',
    'SteamNetworkingSockets IPC function call IsP2PPacketAvailable',
    'LUA ERROR stack traceback: scripts/example.lua:42',
  ]) {
    assert.equal(classifyKleiStartupLoginFailure(sample), null, sample)
  }
})

it('只有引擎终止句本身时只给通用登录失败，不归咎于令牌或网络', () => {
  const generic = classifyKleiStartupLoginFailure(`${TERMINAL}: Account Failed (6)`)
  assert.equal(generic?.code, 'KLEI_LOGIN_FAILED')
  assert.equal(generic?.evidenceVersion, 2)
  assert.doesNotMatch(generic?.message ?? '', /令牌/)
})

it('真正属于 Klei 登录主机的网络错误优先于通用失败，并隐藏 URL 凭据', () => {
  const failure = classifyKleiStartupLoginFailure([
    'CURL ERROR: SSL connect error to https://alice:secret@login.kleientertainment.com/login?token=abc123 (pds-supersecret)',
    `${TERMINAL}: Account Failed (6)`,
  ].join('\n'))
  assert.equal(failure?.code, 'KLEI_LOGIN_NETWORK_FAILURE')
  assert.equal(failure?.evidenceVersion, 2)
  assert.match(failure?.message ?? '', /CURL ERROR/)
  assert.doesNotMatch(failure?.message ?? '', /secret|abc123|pds-supersecret|alice/)
})

it('接受 Klei 登录主机的括号形式与地区标签，忽略大小写和末尾点', () => {
  for (const host of [
    'login.kleientertainment.com',
    'login-eu.kleientertainment.com',
    'LOGIN.kleientertainment.com.',
  ]) {
    const failure = classifyKleiStartupLoginFailure(`CURL ERROR: (${host}) [28]Operation timed out\n${TERMINAL}`)
    assert.equal(failure?.code, 'KLEI_LOGIN_NETWORK_FAILURE', host)
    assert.equal(failure?.evidenceVersion, 2)
  }
})

it('即使有终止句，非登录主机、相似域名以及 URL path/query 里的登录域名也不能算登录网络故障', () => {
  for (const curl of [
    'CURL ERROR: (dst.metrics.klei.com) [28]Operation timed out after 0 milliseconds with 0 out of 0 bytes received',
    'CURL ERROR: (lobby.klei.com) [28]Operation timed out',
    'CURL ERROR: (login.kleientertainment.com.evil.example) [28]Operation timed out',
    'CURL ERROR: (login.us.kleientertainment.com) [28]Operation timed out',
    'CURL ERROR: failed https://example.test/login.kleientertainment.com?next=login.kleientertainment.com',
    'CURL ERROR: failed https://example.test/?host=login.kleientertainment.com',
  ]) {
    const failure = classifyKleiStartupLoginFailure(`${curl}\n${TERMINAL}`)
    assert.equal(failure?.code, 'KLEI_LOGIN_FAILED', curl)
    assert.doesNotMatch(failure?.message ?? '', /CURL ERROR|dst\.metrics/, curl)
  }
})

it('有终止句时按明确令牌拒绝、账号无拥有权、登录网络、通用原因排序', () => {
  const network = 'CURL ERROR: (login.kleientertainment.com) [28]Operation timed out'
  const cases = [
    [`${TERMINAL}\nE_INVALID_TOKEN\nACCOUNT_NOT_OWNED\n${network}`, 'DST_CLUSTER_TOKEN_INVALID'],
    [`${TERMINAL}\nInvalid cluster token provided\n${network}`, 'DST_CLUSTER_TOKEN_INVALID'],
    [`${TERMINAL}\nKlei error: ACCOUNT_NOT_OWNED\n${network}`, 'KLEI_ACCOUNT_NOT_OWNED'],
    [`${TERMINAL}\n${network}`, 'KLEI_LOGIN_NETWORK_FAILURE'],
    [`${TERMINAL}\nAccount Failed (6)`, 'KLEI_LOGIN_FAILED'],
  ] as const
  for (const [sample, code] of cases) {
    const failure = classifyKleiStartupLoginFailure(sample)
    assert.equal(failure?.code, code)
    assert.equal(failure?.evidenceVersion, 2)
  }
})

it('只有本轮控制台可以触发多世界登录失败，磁盘 tail 中的终止句不够', (t) => {
  const instanceId = randomUUID()
  const installPath = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-log-source-'))
  const world = { id: 'caves', directory: 'Caves', displayName: '洞穴' }
  const line = `${TERMINAL}\nCURL ERROR: (login.kleientertainment.com) [28]Operation timed out`
  t.after(() => {
    instanceConsoleLogStore.removeInstance(instanceId)
    fs.rmSync(installPath, { recursive: true, force: true })
  })
  const dir = path.join(resolveClusterRoot(installPath), 'Caves')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'server_log.txt'), line)

  assert.equal(findManagedWorldStartupFailure(instanceId, installPath, world), null)
  assert.equal(findManagedWorldRuntimeFatalFailure(instanceId, installPath, world), null)

  instanceConsoleLogStore.appendWorldLine(instanceId, line, world.id)
  assert.equal(findManagedWorldStartupFailure(instanceId, installPath, world)?.code, 'KLEI_LOGIN_NETWORK_FAILURE')
  assert.equal(findManagedWorldRuntimeFatalFailure(instanceId, installPath, world), null)

  instanceConsoleLogStore.appendWorldLine(instanceId, 'LUA ERROR stack traceback:\n[string "scripts/example.lua"]:12: failed', world.id)
  assert.equal(findManagedWorldRuntimeFatalFailure(instanceId, installPath, world)?.code, 'lua_error')
})

it('多世界实时日志超过 500 行默认窗口后，仍能命中最近 2000 行内的登录与 Lua 错误', (t) => {
  const instanceId = randomUUID()
  const installPath = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-log-window-'))
  const world = { id: 'forest-2', directory: 'Forest2', displayName: '第二地上' }
  t.after(() => {
    instanceConsoleLogStore.removeInstance(instanceId)
    fs.rmSync(installPath, { recursive: true, force: true })
  })
  instanceConsoleLogStore.appendWorldLine(
    instanceId,
    `${TERMINAL}\nCURL ERROR: (login.kleientertainment.com) [28]Operation timed out`,
    world.id,
  )
  for (let i = 0; i < 600; i += 1) {
    instanceConsoleLogStore.appendWorldLine(instanceId, `[00:01:00]: mod line ${i}`, world.id)
  }
  assert.equal(findManagedWorldStartupFailure(instanceId, installPath, world)?.code, 'KLEI_LOGIN_NETWORK_FAILURE')
})
