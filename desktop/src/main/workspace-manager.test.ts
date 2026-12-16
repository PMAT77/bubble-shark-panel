import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  BrowserWindow: class {},
  session: {},
  shell: {},
  WebContentsView: class {},
}))

import { resolveLocalReloadUrl } from './workspace-manager'

describe('resolveLocalReloadUrl', () => {
  it('preserves pathname, query, and hash when local port changes', () => {
    expect(resolveLocalReloadUrl('http://127.0.0.1:49200/#/desktop/settings?tab=dirs', 51300, true))
      .toBe('http://127.0.0.1:51300/#/desktop/settings?tab=dirs')
    expect(resolveLocalReloadUrl('http://127.0.0.1:49200/desktop/setup?step=1', 51300, true))
      .toBe('http://127.0.0.1:51300/desktop/setup?step=1')
  })

  it('skips reload when port is unchanged and origin already matches', () => {
    expect(resolveLocalReloadUrl('http://127.0.0.1:8888/#/desktop/settings', 8888, false)).toBeNull()
    expect(resolveLocalReloadUrl('', 8888, false)).toBe('http://127.0.0.1:8888/')
  })
})
