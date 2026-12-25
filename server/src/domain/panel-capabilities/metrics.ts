import { collectHostResourceSnapshot } from '../../shared/host-metrics'

export interface HostMetricsSummary {
  cpuUsageRate: number
  cpuCores: number
  memoryTotalGb: number
  memoryUsedGb: number
  diskTotalGb: number
  diskFreeGb: number
}

export function getHostMetricsSummary(): HostMetricsSummary {
  const snapshot = collectHostResourceSnapshot()
  return {
    cpuUsageRate: snapshot.cpu.usageRate,
    cpuCores: snapshot.cpu.cores,
    memoryTotalGb: snapshot.memory.totalGb,
    memoryUsedGb: snapshot.memory.usedGb,
    diskTotalGb: snapshot.disk.totalGb,
    diskFreeGb: snapshot.disk.freeGb,
  }
}
