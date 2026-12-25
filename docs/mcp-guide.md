# MCP 接入指南

BubbleSharkPanel 内置无状态 **Streamable HTTP MCP Server**（端点 `POST /mcp`，复用面板现有端口，无需额外部署中转服务器），供本地 AI Agent（如 Antigravity、Claude Desktop、Cursor）直接连接并安全排查或执行受控运维操作。

- **协议版本**：`2025-03-26`（兼容 `2024-11-05`）
- **传输方式**：仅支持 `POST /mcp`（JSON-RPC 2.0）；`GET /mcp` 与 `DELETE /mcp` 返回 `405`（`Allow: POST`）
- **鉴权方式**：`Authorization: Bearer bsp_pat_...`（或 `Token: bsp_pat_...`）

## 第一步：创建个人访问令牌（PAT）

1. 登录面板并进入对应入口：
   - **Web 端**：`系统设置 → MCP 与访问令牌`
   - **Windows 桌面端**：`桌面设置 → MCP 与访问令牌`
2. 点击「新建访问令牌」，配置：
   - **名称**：用于区分接入客户端（操作审计会记录为 `<账号> [PAT:<令牌名>]`）。
   - **能力档位**：默认选择 `readonly`（只读诊断）；确需启停、发公告、备份、开关 Mod 或踢人时才显式选择 `safe-ops`。
   - **实例范围**：可限制为「全部已授权实例」或「仅指定实例」。
   - **有效期**：建议按需设置过期天数，不再使用时随时一键吊销。
3. 复制生成的 `bsp_pat_` 明文令牌——明文**仅显示一次**，服务端只存储哈希。

> 权限取交集原则：令牌实际可执行的操作 = **档位允许范围 ∩ 创建者账号当前权限 ∩ 令牌选定实例范围**。游客账号不可创建或使用 PAT；停用或删除成员账号时，其名下 PAT 会自动级联吊销。PAT 不可用于管理成员、角色或其他 PAT。

## 第二步：配置本地 Agent 客户端

将 `<面板地址>`（如 `http://127.0.0.1:9527`）与 `<你的 PAT>` 替换为实际值。

### Antigravity / 通用 Streamable HTTP MCP 客户端

```json
{
  "mcpServers": {
    "bubblesharkpanel": {
      "url": "http://127.0.0.1:9527/mcp",
      "headers": {
        "Authorization": "Bearer bsp_pat_替换为你的令牌"
      }
    }
  }
}
```

### DeepSeek Harness

将以下配置追加到 `~/.dsh/profiles/web/cordis.patch.yml` 并重启 DeepSeek Harness：

```yaml
- insert:
  - id: mcp-bubblesharkpanel
    name: '@deepseek-ai/dsh-mcp-client'
    config:
      serverName: bubblesharkpanel
      transport: streamable-http
      url: http://127.0.0.1:9527/mcp
      headers:
        Authorization: Bearer bsp_pat_替换为你的令牌
```

### WorkBuddy

将以下服务合并到 `~/.workbuddy/mcp.json` 的 `mcpServers` 字段中，保存后在 WorkBuddy 连接器管理页面手动信任并启用：

```json
{
  "mcpServers": {
    "bubblesharkpanel": {
      "type": "streamableHttp",
      "url": "http://127.0.0.1:9527/mcp",
      "headers": {
        "Authorization": "Bearer bsp_pat_替换为你的令牌"
      }
    }
  }
}
```

### Claude Desktop（通过 `mcp-remote` 转发）

```json
{
  "mcpServers": {
    "bubblesharkpanel": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "http://127.0.0.1:9527/mcp",
        "--header",
        "Authorization: Bearer bsp_pat_替换为你的令牌"
      ]
    }
  }
}
```

### Cursor（`.cursor/mcp.json`）

```json
{
  "mcpServers": {
    "bubblesharkpanel": {
      "url": "http://127.0.0.1:9527/mcp",
      "headers": {
        "Authorization": "Bearer bsp_pat_替换为你的令牌"
      }
    }
  }
}
```

> 远程公网或 NAS 环境建议经反向代理启用 HTTPS，不要在不受信任的明文网络传输 `bsp_pat_` 令牌。

## 工具清单与权限映射

### 只读诊断档位（`readonly`，默认，共 13 项）

所有只读输出在返回给 Agent 前均强制脱敏敏感凭据、路径与公网 IP；只读档位查询在线玩家时会自动隐藏 `KU_` 玩家 ID。

| 工具名 | 所需权限 | 说明 |
| --- | --- | --- |
| `list_instances` | `instance:read` | 列出当前令牌有权访问的 DST 实例摘要 |
| `get_instance_overview` | `instance:read` | 获取实例运行状态、端口与失败归因摘要 |
| `get_world_logs` | `instance.console:read` | 读取指定世界 `server_log.txt` 尾部或关键词上下文 |
| `get_recent_console_logs` | `instance.console:read` | 获取最近的面板内存控制台日志 |
| `get_cluster_and_world_config` | `room:read` 或 `world:read` | 读取脱敏后的 `cluster.ini` 与 `server.ini` 配置 |
| `list_instance_mods` | `mod:read` | 列出实例订阅 Mod、启用状态、排序与黑名单命中情况 |
| `get_mod_detail` | `mod:read` | 查询单个工坊 Mod 的安装状态与 `modoverrides` 片段 |
| `list_online_players` | `player:read` | 查询当前各分片在线玩家 |
| `list_backups` | `backup:read` | 查询有权访问实例的备份列表（隐藏宿主机绝对路径） |
| `list_schedules` | `schedule:read` | 查询计划任务列表 |
| `get_host_metrics` | `console.monitor:read` | 获取宿主机 CPU、内存与磁盘使用摘要 |
| `run_local_diagnostics` | `instance:read` | 执行本地规则健康体检与报错归因 |
| `get_operation_audit` | `audit:read` | 查询操作审计记录（仅限全实例范围令牌） |

### 安全运维档位（`safe-ops`，须显式选择，额外 7 项）

每次调用写工具都会写入面板操作审计，路径记为 `/mcp/tools/<工具名>`，操作者记为 `<账号> [PAT:<令牌名>]`。

| 工具名 | 所需权限 | 说明 |
| --- | --- | --- |
| `start_instance` | `instance:lifecycle` | 启动指定实例（受内存保护锁定约束） |
| `stop_instance` | `instance:lifecycle` | 安全停止指定实例 |
| `restart_instance` | `instance:lifecycle` | 重启指定实例（受内存保护锁定约束） |
| `send_game_announcement` | `maintenance:write` | 发送安全转义后的全服公告（禁止原始 Lua） |
| `create_backup` | `backup:create` | 手动创建存档备份 |
| `toggle_instance_mod` | `mod:toggle` | 启用/停用已就绪 Mod（命中全局黑名单时拒绝启用） |
| `kick_player` | `player:kick` | 踢出在线玩家并复查结果 |

## 永久禁用的高危操作

以下 7 类操作在任何 PAT 档位下都**永久不向 MCP 暴露**，即使创建者是超级管理员：

1. 删除实例
2. 删除或恢复备份
3. 重置或回档世界
4. 读写任意宿主机或实例文件
5. 修改成员、角色或访问令牌
6. 检查或安装面板更新
7. 执行原始 Lua 或 Shell 指令

## 常见问题排查

| 现象 | 常见原因 | 处理方式 |
| --- | --- | --- |
| `HTTP 401` | 未携带 `bsp_pat_` 令牌、格式错误、已过期或已吊销 | 在「MCP 与访问令牌」确认状态，必要时重新签发并更新客户端配置 |
| `HTTP 403` / `MCP_TOOL_FORBIDDEN` | 档位为 `readonly`、账号缺少对应权限，或实例不在令牌范围内 | 检查令牌档位、实例勾选范围以及创建者账号的角色权限 |
| `HTTP 405` | 客户端对 `/mcp` 发起了 `GET`（尝试打开旧式 SSE 流）或 `DELETE` | 本服务为无状态 Streamable HTTP，仅支持 `POST /mcp`；请升级或切换客户端传输模式为 Streamable HTTP |
| 启动/重启返回被拒绝 | 实例处于内存保护锁定状态 | 按面板提示释放内存或核查 OOM 原因后在面板界面人工解除锁定 |
| `toggle_instance_mod` 失败 | Mod 尚未下载完成或命中全局禁用黑名单 | 在面板 Mod 管理完成下载或检查全局黑名单设置 |
