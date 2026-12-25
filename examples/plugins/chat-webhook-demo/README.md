# 社区示例：聊天联动与告警转发（API v2）

一个零外部依赖、可直接打包成 `.zip` 导入面板的社区插件完整范本，演示事件流订阅、聊天关键词回复全服公告、安全代理转发 Webhook、KV 持久化统计、声明式表单、快捷动作与自定义扩展查询路由。

## 功能概览

- **事件流订阅**：经 SSE 订阅 `player_chat`、`instance_exited_unexpectedly`、`player_joined`、`player_left`；
- **关键词公告联动**：当玩家聊天包含指定关键词（默认 `!help`）时，自动调用安全公告接口回复全服公告；
- **安全 Webhook 转发**：经宿主 `POST /capabilities/http/fetch` 转发 JSON（支持 `X-Webhook-Secret` 密钥头）；
- **统计持久化与查询**：通过 `storage:kv` 累计事件数、发送成功/失败数与触发次数，并通过 `GET /api/v1/plugins/community-chat-webhook-demo/ext/stats` 对外提供查询。

## 配置项

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `instanceId` | instanceSelect | 空 | 留空监听全部实例，选定后仅处理该实例事件 |
| `webhookUrl` | string | 空 | Webhook 接收地址（如 OneBot/Discord/飞书/自建服务） |
| `webhookSecret` | secret | 空 | 可选密钥，以 `X-Webhook-Secret` 头发送；留空保值 |
| `triggerKeyword` | string | `!help` | 聊天触发关键词，留空关闭自动回复 |
| `replyMessage` | textarea | 欢迎提示 | 命中关键词后发送的安全公告内容 |
| `forwardCrashAlerts` | boolean | `true` | 是否转发崩服异常事件 |
| `forwardPlayerEvents` | boolean | `false` | 是否转发玩家进出事件 |

## 打包与导入

1. 将本目录下的 `plugin.json`、`plugin.mjs`（可选含 `README.md`）打包为 `.zip`（注意文件直接在压缩包根目录或单层子目录均可）；
2. 打开面板「插件 → 导入插件包」，选择本地 `.zip` 或粘贴压缩包直链；
3. 核对风险与权限提示后确认导入，在卡片点「配置」填入 Webhook 地址并保存；
4. 启用插件后，可点击「发送测试 Webhook」验证连通性。

## 安全提示

- 示例默认设置 `"network": { "allowedHosts": [], "allowLocal": false }`：禁止访问本机/内网地址。正式分发自己的插件时，建议在 `allowedHosts` 中明确列出允许访问的目标域名（如 `["open.feishu.cn", "discord.com"]`）。
- 若需连接同机/局域网机器人（如本地 OneBot 服务），须在自己的插件包 `plugin.json` 中显式配置 `allowLocal: true` 与对应 `allowedHosts`。

## 查询扩展路由示例

启用并登录后调用：

```bash
curl -H "Token: <面板登录令牌或 PAT>" \
  "http://<面板地址>:<端口>/api/v1/plugins/community-chat-webhook-demo/ext/stats"
```
