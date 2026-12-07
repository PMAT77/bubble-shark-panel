import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parsePowerShellProcessMetrics, sampleProcessMetricsWithDeps } from './process-metrics'

describe('process-metrics Win11 24H2 PowerShell fallback', () => {
  it('falls back to Get-Process JSON when pidusage fails on win32 and computes delta CPU%', async () => {
    let psCalls = 0
    const cpuHistory = new Map<number, { cpuSeconds: number, atMs: number }>()
    const first = parsePowerShellProcessMetrics(
      4321,
      JSON.stringify({ WorkingSet64: 512 * 1024 * 1024, CPU: 10.0, StartTime: '/Date(1700000000000)/' }),
      1_700_000_050_000,
      4,
      cpuHistory,
    )
    assert.deepEqual(first, {
      cpuUsageRate: 0,
      memoryMb: 512,
      elapsedSeconds: 50,
    })

    const second = parsePowerShellProcessMetrics(
      4321,
      JSON.stringify({ WorkingSet64: 600 * 1024 * 1024, CPU: 14.0, StartTime: '/Date(1700000000000)/' }),
      1_700_000_052_000,
      4,
      cpuHistory,
    )
    assert.deepEqual(second, {
      cpuUsageRate: 50,
      memoryMb: 600,
      elapsedSeconds: 52,
    })

    const sampled = await sampleProcessMetricsWithDeps(99999, {
      platform: 'win32',
      bypassFallbackMemory: true,
      cpuCount: 2,
      now: () => 1_700_000_100_000,
      samplePidusage: async () => {
        throw new Error('wmic ENOENT')
      },
      execPowerShell: async () => {
        psCalls += 1
        return JSON.stringify({ WorkingSet64: 256 * 1024 * 1024, CPU: 2.5, StartTime: '/Date(1700000090000)/' })
      },
    })
    assert.equal(psCalls, 1)
    assert.equal(sampled?.memoryMb, 256)
    assert.equal(sampled?.elapsedSeconds, 10)
  })

  it('returns null when pidusage fails on linux', async () => {
    const sampled = await sampleProcessMetricsWithDeps(99998, {
      platform: 'linux',
      bypassFallbackMemory: true,
      samplePidusage: async () => {
        throw new Error('no proc')
      },
    })
    assert.equal(sampled, null)
  })
})
