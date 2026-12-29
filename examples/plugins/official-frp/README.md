# official-frp

BubbleSharkPanel 官方随包插件：基于标准开源 `fatedier/frp`（`frpc v0.72.1`）提供内网穿透能力。

- 零额外 npm 依赖，全程纯用户态 TCP/UDP 转发，四端（Windows 桌面 / NAS `embedded` / Linux Native / Linux Docker）均无需特权与虚拟网卡。
- 仅支持 BYOS（自带服务端）：覆盖自建 BGP `frps` 与兼容标准 `frpc.toml` 的第三方节点，不内置公共穿透节点或闭源魔改客户端。
- 宿主强制执行安全边界：`localIP` 固定 `127.0.0.1`、`localPort` 强制归属面板托管游戏实例对外端口、仅允许 `udp`/`tcp` 协议、禁止一切 `[proxies.plugin]`。
