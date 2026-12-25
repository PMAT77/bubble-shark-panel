# 示例插件：调用记录播报（API v2）

一个零外部依赖、可直接打包成 `.zip` 导入面板的示例插件，用来演示插件 v2 与宿主之间的核心约定。它**不做任何破坏性操作**：读取表单配置、实例列表与自己的调用记录，把结果写到插件独立数据目录。

## 安装方式

### 方式一：通过面板导入压缩包（推荐）

将本目录内的 `plugin.json`、`plugin.mjs`（可选含本说明）打包为 `.zip`，然后打开面板「插件」页：

1. 点击「导入插件包」选择本地 `.zip`，或粘贴压缩包直链一键安全导入；
2. 在确认弹窗核对权限列表后完成导入；
3. 可点击卡片「配置」调整 `最近审计记录条数` 与 `包含已停止实例`；
4. 点击启用即可运行。

### 方式二：手工复制到插件目录

```bash
# Native： /var/lib/bubblesharkpanel/plugins/
# Docker： docker cp ./audit-reporter <面板容器>:/app/data/plugins/
cp -r examples/plugins/audit-reporter /var/lib/bubblesharkpanel/plugins/
```

然后在「插件」页刷新列表并启用。

## 运行产物与查看位置

- **独立数据目录**：`<数据目录>/plugin-data/example-audit-reporter/summary.json`（覆盖升级或卸载默认保留数据）；
- **运行日志**：`<数据目录>/plugin-logs/example-audit-reporter.log`，也可直接在面板「插件」卡片点「日志」在线查看（宿主自动脱敏敏感凭据）；
- **进程状态**：该示例跑完即以退出码 `0` 正常结束，面板显示为「已正常退出」且不会反复重启；
- **调用审计**：面板「插件调用记录」中可见 `config:get`、`instances:list` 与 `audit:self`。

## 示例演示的 v2 约定

| 约定 | 位置 |
| --- | --- |
| 清单、v2 API 与配置表单 | `plugin.json`：`apiVersion: 2`、`capabilities`、`configSchema` |
| 环境变量与独立数据目录 | `plugin.mjs`：`BSP_PLUGIN_ID`、`BSP_PLUGIN_DATA_DIR`、`BSP_CAPABILITY_URL`、`BSP_PLUGIN_TOKEN` |
| 调用宿主能力 | `POST /capabilities/config/get`、`/capabilities/instances`、`/capabilities/audit`（头带 `x-bsp-plugin-token`） |
| 优雅退出语义 | `process.exitCode = 0`，避免强行退出导致未刷盘或句柄未关闭 |

## 注意事项

1. **不要硬编码能力服务地址**：端口每次面板启动都不同，只能从 `BSP_CAPABILITY_URL` 读取。
2. **禁止原生二进制扩展**：面板拒绝包含 `.node`、`.dll`、`.so`、`.dylib`、`.exe` 或符号链接的插件包。
3. **写数据务必用 `BSP_PLUGIN_DATA_DIR`**：不要写入 `BSP_PLUGIN_DIR` 代码目录，覆盖升级时会替换代码目录并保留独立数据目录。
4. **越权调用会被记账**：未在 `capabilities` 中声明的能力调用会返回 403 并记入宿主审计。
5. **商业插件需 v2 全文件签名**：`kind: "commercial"` 必须附带覆盖清单与全部文件的 `plugin.signature.json`；社区示例使用 `community` 无需签名。
