import assert from 'node:assert/strict'
import { it } from 'node:test'
import { ref } from 'vue'
import { useInstallDirectoryBrowser } from './useInstallDirectoryBrowser'

it('falls back to locations, prevents selecting roots and keeps a failed directory navigable', async () => {
  const installPath = ref('/missing')
  const calls: (string | undefined)[] = []
  const entry = (path: string) => ({ name: path, path, type: 'directory' as const })
  const browser = useInstallDirectoryBrowser(installPath, async (path) => {
    calls.push(path)
    if (path === '/missing' || path === '/qa/denied') throw Error('unavailable')
    return { data: [entry('/qa'), { name: 'notes', path: '/notes', type: 'file' as const }] }
  })
  await browser.openDirectoryBrowser()
  assert.deepEqual(calls, ['/missing', undefined])
  assert.equal(browser.dirBrowseParentPath.value, null)
  assert.deepEqual(browser.dirBrowseItems.value, [entry('/qa')])
  for (const path of ['/', 'D:\\', '/qa/denied']) {
    browser.enterBrowseDirectory(entry(path))
    await Promise.resolve()
    assert.equal(browser.canApplyBrowseDirectory.value, false)
    browser.applyBrowseDirectory()
    assert.equal(installPath.value, '/missing')
  }
  assert.equal(browser.dirBrowseParentPath.value, '/qa')
  browser.goBrowseParentDirectory()
  await Promise.resolve()
  browser.applyBrowseDirectory()
  assert.equal(installPath.value, '/qa')
  assert.equal(browser.dirBrowseVisible.value, false)
})

