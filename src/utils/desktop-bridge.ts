import type { BspDesktopBridge } from '../../shared/contracts/desktop-ipc'

declare global {
  interface Window {
    bspDesktop?: BspDesktopBridge
  }
}

export function getDesktopBridge(): BspDesktopBridge | null {
  if (typeof window === 'undefined') {
    return null
  }
  return window.bspDesktop ?? null
}

export function isDesktopShell(): boolean {
  return getDesktopBridge() !== null
}
