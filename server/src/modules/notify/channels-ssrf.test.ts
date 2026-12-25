import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { sendNotification } from './channels'

describe('notify channel SSRF protection', () => {
  it('拦截云元数据与回环/内网地址', async () => {
    const base = { headers: {}, body: '{}', contentType: 'application/json' as const }
    await assert.rejects(
      sendNotification({ ...base, url: 'http://169.254.169.254/latest/meta-data/' }),
      /元数据|链路本地/,
    )
    await assert.rejects(
      sendNotification({ ...base, url: 'http://127.0.0.1:8888/health' }),
      /本地或内网/,
    )
    await assert.rejects(
      sendNotification({ ...base, url: 'http://10.0.0.5/hook' }),
      /本地或内网/,
    )
    await assert.rejects(
      sendNotification({ ...base, url: 'https://internal.example.com/hook' }, {
        dnsLookup: async () => [{ address: '192.168.1.10', family: 4 }],
      }),
      /内网|回环/,
    )
  })
})
