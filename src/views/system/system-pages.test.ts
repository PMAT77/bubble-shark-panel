import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

// 保留 ?tab= 深链和切换页签前填写的表单草稿。
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const SETTINGS_PAGE_PATH = 'src/views/system/settings.vue'
const TABS_COMPONENT_PATH = 'src/views/system/SystemSettingsTabs.vue'

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8')
}

/** 只取 `<script setup>` 段：模板里的文案不该被当作代码断言的目标 */
function readScriptSection(source: string): string {
  const matched = source.match(/<script[^>]*>([\s\S]*?)<\/script>/)
  assert.ok(matched, '组件应当有 <script> 段')
  return matched[1]!
}

describe('系统设置页的页内 tab', () => {

  it('切 tab 不写地址栏、不跳路由：组件里只有一次不带导航的历史改写', () => {
    const script = readScriptSection(readRepoFile(TABS_COMPONENT_PATH))

    for (const forbidden of ['router.push(', 'router.replace(']) {
      assert.equal(
        script.includes(forbidden),
        false,
        `tab 切换不得触发路由跳转（出现 ${forbidden}），否则地址栏一变整页会按 route.fullPath 重建`,
      )
    }

    const replaceStateCalls = script.match(/window\.history\.replaceState\(/g) ?? []
    assert.equal(
      replaceStateCalls.length,
      1,
      `地址栏整理只允许一处 history.replaceState（进入时去掉 ?tab=），实际 ${replaceStateCalls.length} 处`,
    )
    assert.ok(
      script.includes('route.query.tab'),
      '深链 ?tab= 与旧地址 /system/notify 的重定向仍要能落到对应 tab，挂载时应当读一次 query',
    )
  })

  it('设置页不给 tab 容器绑 key，也不自己改写地址栏', () => {
    const settingsSource = readRepoFile(SETTINGS_PAGE_PATH)

    // `<SystemSettingsTabs :key="..."` 这类写法会在切 tab 时换掉 key，等于强制重建整页
    assert.equal(
      /<SystemSettingsTabs[^>]*\s:key=/.test(settingsSource),
      false,
      '设置页不得给 tab 容器绑 key，否则切 tab 会重建整页并丢掉未保存的输入',
    )
    assert.equal(
      settingsSource.includes('history.replaceState'),
      false,
      '地址栏整理应当收在 tab 组件里，避免设置页在别处又写一次地址栏',
    )
  })
})
