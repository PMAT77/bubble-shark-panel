# Windows 桌面端安装

Windows 桌面端将管理面板、SteamCMD 与 64 位 DST 专用服务器打包为单机桌面客户端，并支持切换管理远程 Linux 或 NAS 上的面板实例。

**系统要求**：Windows 10 / Windows 11（64 位 `x64`），至少 4 GiB 内存，至少 6 GiB 可用磁盘空间（需为 DST 游戏文件与存档备份预留空间）。桌面端不依赖 Docker Desktop、Node.js 或 Python。

## 安装版与便携版

从 [GitHub Releases](https://github.com/PMAT77/bubble-shark-panel/releases/latest)（当前版本 `v1.1.0`）获取发布包：

| 版本形态 | 文件名 | 适用场景 | 配置存储位置 | 自动更新 |
| --- | --- | --- | --- | --- |
| 安装版 | `BubbleSharkPanel-Setup-1.1.0-x64.exe` | 个人电脑常规安装（单用户免 UAC） | `%AppData%\BubbleSharkPanel\` | 支持面板内下载与安装更新 |
| 便携版 | `BubbleSharkPanel-Portable-1.1.0-x64.zip` | 解压即用、随身 U 盘或免安装运行 | 程序同级 `portable-data\` | 检查更新后跳转到发布页手动下载 |

## 首次启动与数据目录

1. 首次打开自动进入初始化向导，在最大空闲容量的非系统盘推荐纯英文无空格目录（例如 `D:\BubbleSharkData`）。
2. 游戏服务端与存档路径仅允许英文字母、数字、点、下划线和短横线；中文用户名目录或带空格路径会被向导拦截。
3. 桌面端自动读取 Windows 系统代理配置用于下载 SteamCMD、游戏服务端与创意工坊 Mod，可在向导和设置页随时关闭。
4. 在「我的文档」或 OneDrive 文档重定向目录下的本地 `Klei\DoNotStarveTogether\Cluster_*` 存档可直接在向导或世界画廊中一键导入。

## 联机、防火墙与局域网共享

- **默认监听范围**：本地后端默认仅绑定 `127.0.0.1`（随机可用端口），外部设备无法访问面板；工作区切换由本机独立鉴权。
- **局域网共享面板**：在「系统设置 → 桌面局域网共享与更新」开启后，首次开启须设置管理员强密码并固定端口（默认 `8888`），重启本地服务生效。
- **Windows 防火墙**：开启公开房间前，可在世界画廊「更多 → 联机与防火墙」触发一次 UAC 授权放行服务端 UDP 入站规则。
- **迁移到云服务器**：在世界画廊或备份页导出迁移包后，可按 [从其他面板或裸机迁入](migrate-from-other-panel.md) 上传到 Linux / NAS 面板。

## 已知限制

- 公开测试阶段安装包尚未附加商业 EV 代码签名，Windows SmartScreen 首次运行会提示「Windows 已保护你的电脑」，核对发布页 `SHA256SUMS-windows.txt` 一致后点「更多信息 → 仍要运行」即可。
- 桌面端仅用于有图形界面的 Windows 10/11 个人电脑，不支持 Windows Server Core 无桌面环境或旧版 32 位系统。
- 若本机同时启用了其他桌面程序占用 UDP `10999` / `8766` / `12346` 端口，可在世界卡片点击启动前自动分配空闲端口。
