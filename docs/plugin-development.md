# 插件开发指南（API v2）

BubbleSharkPanel 提供进程外、能力受控、零中心商城服务器的插件体系。官方插件与社区自制插件共用同一套底座，支持本地 `.zip` / `.tar.gz` 压缩包导入以及粘贴直链一键安全导入。

## 架构与目录隔离

每个插件运行在独立的 Node.js 子进程中，通过回环 HTTP/SSE 服务与宿主通信。插件崩溃、挂死或版本不兼容均不会影响面板核心和运行中的游戏实例。

四平台（Docker、NAS 单容器 `embedded`、Linux Native `systemd`、Windows Electron `desktop`）统一在数据根目录下做物理隔离：

| 目录 | 环境变量 | 用途 | 升级 / 卸载行为 |
| --- | --- | --- | --- |
| `<数据目录>/plugins/<id>/` | `BSP_PLUGINS_ROOT` / `BSP_PLUGIN_DIR` | 插件代码与清单（只读约定） | 覆盖升级替换；卸载删除 |
| `<数据目录>/plugin-data/<id>/` | `BSP_PLUGIN_DATA_ROOT` / `BSP_PLUGIN_DATA_DIR` | `config.json`、`kv.json` 与插件运行期数据 | 覆盖升级保留；卸载默认保留（可选清理） |
| `<数据目录>/plugin-logs/<id>.log` | `BSP_PLUGIN_LOGS_ROOT` | 插件 stdout/stderr 日志（超 5 MiB 启动前自动轮转） | 面板「日志」弹窗脱敏展示 |
| `<数据目录>/plugin-import/` | `BSP_PLUGIN_IMPORT_ROOT` | 导入预检暂存目录（1 小时后自动清理） | 仅用于导入过渡 |

> 不要把配置、状态或归档写进 `BSP_PLUGIN_DIR`，一律写入 `BSP_PLUGIN_DATA_DIR`。

## 安全边界与硬限制

- **纯 JS/ESM 运行时**：插件包（以及本地目录装载）**严禁**包含 `.node`、`.dll`、`.so`、`.so.*`、`.dylib`、`.exe` 等原生二进制扩展和符号链接，确保 Windows 与 Linux 容器跨平台一致。
- **独立身份与最小环境**：宿主不透传全量 `process.env`（不泄露管理员密码、Steam 令牌与 API Key），仅为每个已启动插件签发独立随机 `BSP_PLUGIN_TOKEN`；请求体若携带不一致的 `pluginId` 会直接返回 `403` 并记审计。
- **出网受控与 SSRF 防护**：`POST /capabilities/http/fetch` 与直链导入默认拦截本机回环、内网与云元数据地址；插件如需限制目标域名，可在 `plugin.json` 中配置 `network.allowedHosts`。
- **进程隔离说明**：插件运行在与宿主相同的操作系统用户下，属于**进程外隔离而非内核级沙箱**；仅建议导入来源可信的插件。

## 安装、升级与分发

面板不依赖中心化商店服务器，支持两种导入途径：

1. **本地压缩包导入**：在「插件 → 导入插件包」拖拽或选择 `.zip` / `.tar.gz`（上限默认 `64 MiB`），先预检再确认落盘，支持同名覆盖升级（保留 `plugin-data/<id>`）。
2. **直链一键拉取**：粘贴插件压缩包 HTTP/HTTPS 直链（每跳均做 SSRF 检查，最多 5 跳重定向），预检通过后同样由管理员确认导入。

导入后默认保持停用状态；若清单包含危险能力（见下文），启用时须管理员二次确认。

## `plugin.json` Manifest v2 规范

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | 是 | 小写字母开头，允许小写字母、数字与连字符，长度 3–64 |
| `name` | 是 | 插件显示名称（1–80 字符） |
| `version` | 是 | 语义化版本（如 `1.0.0`） |
| `apiVersion` | 是 | 面向的宿主 API 版本；当前宿主为 `2`，兼容 `1` 与 `2` |
| `kind` | 是 | `community`（无需签名）或 `commercial`（须有效 v2 签名与授权） |
| `entry` | 是 | 入口相对路径（如 `plugin.mjs`），禁止 `..` 逃逸 |
| `capabilities` | 是 | 申请的宿主能力数组（最多 24 项），未声明即拒绝 `403` 并记审计 |
| `description` / `author` / `license` | 否 | 展示说明、作者与许可文本 |
| `minPanelVersion` / `homepage` / `repository` | 否 | v2 可选元数据 |
| `network` | 否 | `{ allowedHosts?: string[], allowLocal?: boolean }`，约束 `/capabilities/http/fetch` |
| `configSchema` | 否 | 声明式表单配置（详见下节） |
| `actions` | 否 | 声明式快捷按钮（最多 16 个），在面板卡片上触发插件回调 |
| `extApi` | 否 | `{ enabled: boolean, description?: string }`，开启 `/api/v1/plugins/:id/ext/*` 代理网关 |
| `commercial` | 否 | `{ requiredLicense?: string \| null }`，显式指定商业插件所需的授权能力名 |

### 宿主能力列表（18 项）

| 能力名 | 危险能力 | 说明 |
| --- | --- | --- |
| `instances:read` | 否 | 读取实例列表与摘要 |
| `instances:lifecycle` | **是** | 启停、重启实例 |
| `console:read` | 否 | 读取最近控制台日志 |
| `console:write` | **是** | 下发原始控制台命令 |
| `console:announce` | 否 | 发送安全转义后的全服游戏公告 |
| `players:read` | 否 | 查询在线玩家名单 |
| `players:kick` | **是** | 踢出在线玩家 |
| `metrics:read` | 否 | 读取主机 CPU/内存/磁盘指标 |
| `backups:read` | 否 | 读取备份列表与流式读取备份包 |
| `backups:write` | **是** | 触发创建新备份 |
| `backups:delete` | **是** | 删除指定备份 |
| `operations:read` | 否 | 读取面板用户操作审计 |
| `storage:kv` | 否 | 使用宿主提供的私有 KV 存储（单插件上限 `200` 键 / `1 MiB`） |
| `network:outbound` | **是** | 经宿主 `/capabilities/http/fetch` 代理发起外部 HTTP 请求 |
| `events:subscribe` | 否 | 经 SSE 订阅面板事件流 |
| `scheduler:manage` | 否 | 注册由宿主托管的周期调度任务（单插件上限 `10` 个，间隔 `30–86400` 秒） |
| `http:route` | 否 | 挂载隔离扩展路由 `/api/v1/plugins/:id/ext/*` |
| `ui:panel` | 否 | 预留界面扩展能力标记 |

> 读取自身配置（`/capabilities/config/get`）、自身审计（`/capabilities/audit`）与登记回环回调（`/capabilities/runtime/register-callback`）为内置基础能力，无需在 `capabilities` 中重复声明。

### 声明式配置表单 `configSchema`

支持 8 种字段类型：`string`、`secret`、`number`、`boolean`、`select`、`multiselect`、`instanceSelect`、`textarea`。

- `config.json` 原子写入 `plugin-data/<id>/config.json`（非 Windows 下权限设为 `0600`）。
- 所有 `secret` 字段在面板读取时一律返回空串，仅通过 `secretConfiguredKeys` 标注「已配置」；用户保存表单时留空表示**保留原密钥**，如需清空须显式操作。

## 开发方式

### 方式一：使用 `@bubbleshark/plugin-sdk` 编写并打包为单文件（推荐）

仓库内置零依赖 SDK：[packages/plugin-sdk/](../packages/plugin-sdk/index.mjs)（类型定义见 [packages/plugin-sdk/index.d.ts](../packages/plugin-sdk/index.d.ts)）。由于独立插件包运行在宿主外部、不包含仓库 `node_modules`，推荐用 `esbuild` 将入口与 SDK 打包为单个 `plugin.mjs`：

```js
// src/plugin.mjs
import { definePlugin } from '@bubbleshark/plugin-sdk'

definePlugin(async (ctx) => {
  const cfg = await ctx.config.get()
  ctx.log.info('插件已启动', { endpoint: cfg.endpoint })

  ctx.config.onChange(async (next) => {
    ctx.log.info('收到配置热更新', { endpoint: next.endpoint })
  })

  ctx.events.subscribe(['player_chat', 'instance_exited_unexpectedly'], async (event) => {
    await ctx.kv.set('lastEvent', event)
  })

  ctx.actions.handle('ping', async (_payload, { operator }) => {
    return { ok: true, message: `pong (${operator.account})` }
  })

  ctx.routes.handle('GET', '/status', async () => {
    return { ok: true, lastEvent: await ctx.kv.get('lastEvent') }
  })
})
```

打包命令示例：

```bash
npx esbuild src/plugin.mjs --bundle --platform=node --format=esm --outfile=dist/plugin.mjs
```

> 不要在 `definePlugin(async (ctx) => { ... })` 末尾写 `await new Promise(() => {})`：回调服务会在 `setup(ctx)` 返回后自动启动监听并保持事件循环存活。

### 方式二：零构建纯内置模块对接

参考仓库 `examples/plugins/` 下的 2 个免费社区示例（可直接打包导入、零外部依赖）：

- [audit-reporter](../examples/plugins/audit-reporter/README.md)：最小 v2 社区示例（随面板附带，读取配置、实例列表与自身审计，输出到 `plugin-data`）。
- [chat-webhook-demo](../examples/plugins/chat-webhook-demo/README.md)：社区全功能范本（事件订阅、关键词公告、安全代理 Webhook、KV 统计、动作按钮与 `/ext/stats` 扩展路由）。

官方商业插件随授权单独交付，不存放在公开示例目录中；拿到激活码与商业插件包后，可在面板「插件管理」页面点击「激活授权」粘贴激活码，再点击「导入插件包」导入 `.zip` 即可启用。

## 事件总线（14 类事件）

插件声明 `events:subscribe` 后可连接 `GET /capabilities/events/stream?types=事件1,事件2`（SSE）：

- 运维与资源：`instance_exited_unexpectedly`、`backup_completed`、`backup_failed`、`update_available`、`scheduled_update_failed`、`resource_threshold`
- 生命周期与维护：`instance_started`、`instance_stopped`、`world_rolled_back`、`world_reset`、`mod_update_detected`
- 玩家与聊天：`player_joined`、`player_left`、`player_chat`

## 商业插件 v2 全文件签名

`kind: "commercial"` 必须携带 `plugin.signature.json`（v2 格式覆盖规范化 `plugin.json` SHA-256 与目录内全部受控文件的 SHA-256，防止替换脚本绕过验签）。旧版 v1 仅签清单的签名会被运行时拒绝装载。

```bash
pnpm exec tsx scripts/plugins/sign-plugin.ts \
  --dir <插件目录> \
  --key <私钥路径> \
  --publisher gsh-official --force
```

清单或任意文件变更后必须重新签发。相关环境变量默认值见 [参数速查](reference.md#插件与-mcp)。
