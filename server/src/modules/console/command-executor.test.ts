import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  BSP_CMD_LOG_PREFIX,
  BSP_USER_ERROR_PREFIX,
  buildWrappedLuaCommand,
  escapeLuaDoubleQuotedString,
  formatCommandSuccessMessage,
  isInternalConsoleProtocolLine,
  parseCommandReceiptLine,
  shouldBypassCommandWrapper,
  translateDstLuaError,
} from './command-executor'

describe('command-executor', () => {
  it('escapes multiline quotes backslashes and unicode line separators into a single Lua string literal', () => {
    const raw = 'local a = "你好"\nlocal b = \'x\\y\'\r\n\0\u2028end'
    const escaped = escapeLuaDoubleQuotedString(raw)
    assert.equal(escaped.includes('\n'), false)
    assert.equal(escaped.includes('\r'), false)
    assert.equal(escaped.includes('\0'), false)
    assert.equal(escaped.includes('\u2028'), false)
    assert.ok(escaped.includes('\\"你好\\"'))
    assert.ok(escaped.includes('\\\\y'))
  })

  it('builds a strict single-line Lua 5.1 wrapper using loadstring without load(', () => {
    const wrapped = buildWrappedLuaCommand('TheNet:Announce("你好\\n世界")', 'tok-123')
    assert.equal(wrapped.includes('\n'), false)
    assert.equal(wrapped.includes('\r'), false)
    assert.ok(wrapped.includes('loadstring('))
    assert.equal(/\bload\s*\(/.test(wrapped), false)
    assert.ok(wrapped.includes(`${BSP_CMD_LOG_PREFIX}`))
    assert.ok(wrapped.includes('tok-123'))
  })

  it('identifies commands that must bypass the pcall wrapper', () => {
    assert.equal(shouldBypassCommandWrapper('c_shutdown(true)'), true)
    assert.equal(shouldBypassCommandWrapper('c_reset()'), true)
    assert.equal(shouldBypassCommandWrapper('c_regenerateworld()'), true)
    assert.equal(shouldBypassCommandWrapper('c_regenerateshard()'), true)
    assert.equal(shouldBypassCommandWrapper('c_rollback(2)'), true)
    assert.equal(shouldBypassCommandWrapper('Shutdown(0)'), true)
    assert.equal(shouldBypassCommandWrapper('TheNet:SendWorldRollbackRequestToServer(1)'), true)
    assert.equal(shouldBypassCommandWrapper('TheNet:SendWorldResetRequestToServer()'), true)
    assert.equal(shouldBypassCommandWrapper('c_save()'), false)
    assert.equal(shouldBypassCommandWrapper('TheNet:Announce("hello")'), false)
  })

  it('parses receipt lines with optional DST timestamp prefix and decodes newlines and backslashes', () => {
    const okLine = '[00:02:11]: BSPCMD:abc-1:OK:第一行\\n路径 C:\\\\dst\\\\save'
    assert.deepEqual(parseCommandReceiptLine(okLine, 'abc-1'), {
      status: 'ok',
      payload: '第一行\n路径 C:\\dst\\save',
    })
    assert.equal(parseCommandReceiptLine(okLine, 'other-token'), null)

    const errLine = 'BSPCMD:abc-1:ERR:[string "..."]:1: BSP_USER:玩家不在线'
    assert.deepEqual(parseCommandReceiptLine(errLine, 'abc-1'), {
      status: 'error',
      payload: '[string "..."]:1: BSP_USER:玩家不在线',
    })

    assert.equal(isInternalConsoleProtocolLine(okLine), true)
    assert.equal(isInternalConsoleProtocolLine('normal server output'), false)
  })

  it('translates common DST Lua 5.1 errors and BSP_USER messages into Chinese', () => {
    assert.equal(
      translateDstLuaError(`[string "..."]:1: ${BSP_USER_ERROR_PREFIX}物品代码 "foo_bar" 不存在`),
      '物品代码 "foo_bar" 不存在',
    )
    assert.ok(translateDstLuaError("attempt to index global 'ThePlayer' (a nil value)").includes('专用服务器'))
    assert.equal(
      translateDstLuaError("attempt to call global 'c_unknown' (a nil value)"),
      '指令或函数 "c_unknown" 不存在，请检查拼写或确认对应 Mod 已启用',
    )
    assert.ok(translateDstLuaError("attempt to index field 'components' (a nil value)").includes('不存在'))
    assert.ok(translateDstLuaError('syntax error near <eof>').includes('语法'))
    assert.ok(translateDstLuaError("bad argument #1 to 'pairs'").includes('参数'))
    assert.equal(translateDstLuaError('some custom runtime failure'), '执行出错：some custom runtime failure')
  })

  it('formats success messages cleanly', () => {
    assert.equal(formatCommandSuccessMessage(''), '指令已执行')
    assert.equal(formatCommandSuccessMessage('  \n '), '指令已执行')
    assert.equal(formatCommandSuccessMessage('已复活 2 名玩家'), '已复活 2 名玩家')
  })
})
