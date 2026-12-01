#!/usr/bin/env node
/**
 * 前端 UI 分层边界守卫：**壳层归 Fantastic-admin，业务视图交互归 Naive UI**。
 *
 * 为什么需要它：项目保留了 Fantastic-admin 作为应用壳层（布局、标签栏、明暗主题、登录页），
 * 而全部业务页面使用 Naive UI。若没有机械守卫，后续改动很容易在业务视图中混入
 * `<FaButton>` / `<FaInput>` / `<FaSwitch>` 等控件，导致样式与交互心智双轨分裂。
 *
 * 判定方式：
 * 1. `src/views/` 下所有 `.vue` 仅允许使用框架级容器/图标 `<FaPageMain>` 与 `<FaIcon>`，
 *    其余交互控件一律使用 Naive UI；
 * 2. `src/components/` 顶层 `.vue`（不含 `App*` 壳层子目录）仅允许
 *    `FaPageMain` / `FaIcon` / `FaFixedBar` / `FaProgress`；
 * 3. `src/views/` 下 `.vue` 与 `.ts` 禁止直接引入 `reka-ui` 或 `@/ui/shadcn`。
 */
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const repoRoot = path.resolve(import.meta.dirname, '..')

const VIEW_ALLOWED_FA_TAGS = new Set(['FaPageMain', 'FaIcon'])
const SHARED_BUSINESS_COMPONENT_ALLOWED_FA_TAGS = new Set([
  'FaPageMain',
  'FaIcon',
  'FaFixedBar',
  'FaProgress',
])

const FA_TAG_RE = /<(Fa[A-Z][A-Za-z0-9]*)\b/g
const FORBIDDEN_IMPORT_RE = /from\s+['"](?:reka-ui|@\/ui\/shadcn[^'"]*)['"]/

function walk(dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      walk(full, acc)
    }
    else {
      acc.push(full)
    }
  }
  return acc
}

const problems = []
let checkedFiles = 0

const viewFiles = walk(path.join(repoRoot, 'src/views'))
  .filter(file => /\.(vue|ts)$/.test(file) && !file.endsWith('.test.ts'))

for (const file of viewFiles) {
  checkedFiles += 1
  const text = fs.readFileSync(file, 'utf8')
  const rel = path.relative(repoRoot, file).replace(/\\/g, '/')

  if (FORBIDDEN_IMPORT_RE.test(text)) {
    problems.push(`${rel}: 业务视图禁止直接引入 reka-ui 或 @/ui/shadcn，请统一使用 Naive UI`)
  }

  if (file.endsWith('.vue')) {
    const disallowed = new Set()
    for (const match of text.matchAll(FA_TAG_RE)) {
      if (!VIEW_ALLOWED_FA_TAGS.has(match[1])) {
        disallowed.add(match[1])
      }
    }
    if (disallowed.size > 0) {
      problems.push(`${rel}: 禁止在业务视图使用 <${[...disallowed].join('>, <')}>，请改用 Naive UI 对应组件`)
    }
  }
}

const sharedComponentFiles = fs.readdirSync(path.join(repoRoot, 'src/components'), { withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name.endsWith('.vue'))
  .map(entry => path.join(repoRoot, 'src/components', entry.name))

for (const file of sharedComponentFiles) {
  checkedFiles += 1
  const text = fs.readFileSync(file, 'utf8')
  const rel = path.relative(repoRoot, file).replace(/\\/g, '/')
  const disallowed = new Set()
  for (const match of text.matchAll(FA_TAG_RE)) {
    if (!SHARED_BUSINESS_COMPONENT_ALLOWED_FA_TAGS.has(match[1])) {
      disallowed.add(match[1])
    }
  }
  if (disallowed.size > 0) {
    problems.push(`${rel}: 顶层业务组件禁止使用 <${[...disallowed].join('>, <')}>，请改用 Naive UI 对应组件`)
  }
}

if (problems.length > 0) {
  console.error('[ui-boundary] 发现违反「壳层归 Fantastic-admin / 业务归 Naive UI」边界的组件用法：')
  for (const problem of problems) {
    console.error(`  - ${problem}`)
  }
  process.exit(1)
}

console.log(`[ui-boundary] 已检查 ${checkedFiles} 个业务视图与通用组件，UI 分层边界合规`)
