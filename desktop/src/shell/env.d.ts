import type { BspShellBridge } from '../main/types'

declare global {
  interface Window {
    bspShell: BspShellBridge
  }
}

export {}
