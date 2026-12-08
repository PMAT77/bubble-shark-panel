import { powerSaveBlocker } from 'electron'

export class SleepPreventionController {
  private blockerId: number | null = null

  syncRunningCount(runningInstanceCount: number): void {
    if (runningInstanceCount > 0) {
      if (this.blockerId === null || !powerSaveBlocker.isStarted(this.blockerId)) {
        this.blockerId = powerSaveBlocker.start('prevent-app-suspension')
      }
      return
    }
    this.release()
  }

  release(): void {
    if (this.blockerId !== null && powerSaveBlocker.isStarted(this.blockerId)) {
      powerSaveBlocker.stop(this.blockerId)
    }
    this.blockerId = null
  }
}
