import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parseDstRealtimeLogLine } from './chat-log-parser'
import { isNotifyChannelEventType } from '../../../modules/notify/events'

describe('parseDstRealtimeLogLine', () => {
  it('解析带 KU ID 的公屏与私聊消息', () => {
    const say = parseDstRealtimeLogLine('[00:12:34]: [Say] (KU_abc12345) Alice: #签到')
    assert.deepEqual(say, {
      kind: 'chat',
      channel: 'say',
      kuId: 'KU_abc12345',
      playerName: 'Alice',
      message: '#签到',
    })

    const whisper = parseDstRealtimeLogLine('[Whisper] (KU_xyz98765) Bob: hello: world')
    assert.deepEqual(whisper, {
      kind: 'chat',
      channel: 'whisper',
      kuId: 'KU_xyz98765',
      playerName: 'Bob',
      message: 'hello: world',
    })
  })

  it('解析不带 KU ID 的聊天消息与玩家进出日志', () => {
    assert.deepEqual(parseDstRealtimeLogLine('[Say] Charlie: 开饭啦'), {
      kind: 'chat',
      channel: 'say',
      kuId: null,
      playerName: 'Charlie',
      message: '开饭啦',
    })
    assert.deepEqual(parseDstRealtimeLogLine('[01:02:03]: [Join Announcement] Alice'), {
      kind: 'player_joined',
      kuId: null,
      playerName: 'Alice',
    })
    assert.deepEqual(parseDstRealtimeLogLine('[01:05:00]: [Leave Announcement] Alice'), {
      kind: 'player_left',
      kuId: null,
      playerName: 'Alice',
    })
    assert.deepEqual(parseDstRealtimeLogLine('Client authenticated: (KU_abc12345) Alice'), {
      kind: 'player_joined',
      kuId: 'KU_abc12345',
      playerName: 'Alice',
    })
  })

  it('忽略普通游戏日志', () => {
    assert.equal(parseDstRealtimeLogLine('[00:00:01]: Sim paused'), null)
    assert.equal(parseDstRealtimeLogLine(''), null)
  })

  it('扩展事件不会误触发既有通知渠道', () => {
    assert.equal(isNotifyChannelEventType('instance_exited_unexpectedly'), true)
    assert.equal(isNotifyChannelEventType('backup_failed'), true)
    assert.equal(isNotifyChannelEventType('player_chat'), false)
    assert.equal(isNotifyChannelEventType('player_joined'), false)
    assert.equal(isNotifyChannelEventType('player_left'), false)
    assert.equal(isNotifyChannelEventType('instance_started'), false)
    assert.equal(isNotifyChannelEventType('instance_stopped'), false)
  })
})
