<div align="center">

<p>
  <img src="desktop/build/logo.png" alt="BubbleSharkPanel Logo" width="84" />
</p>

<h1>BubbleSharkPanel</h1>

<p><strong>Self-hosted Open-Source Server Management Panel for Don't Starve Together (DST)</strong></p>

<p><a href="README.md">简体中文</a> | English</p>

<p>
  <a href="https://github.com/PMAT77/bubble-shark-panel/stargazers"><img src="https://img.shields.io/github/stars/PMAT77/bubble-shark-panel?style=flat-square&color=E8923A" alt="GitHub Stars" height="20" /></a>
  <a href="https://github.com/PMAT77/bubble-shark-panel/releases/latest"><img src="https://img.shields.io/badge/release-v1.4.2-brightgreen?style=flat-square" alt="Release v1.4.2" height="20" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="License: MIT" height="20" /></a>
  <a href="https://github.com/PMAT77/bubble-shark-panel/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/PMAT77/bubble-shark-panel/ci.yml?branch=main&style=flat-square&label=CI" alt="CI" height="20" /></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20NAS-2b251f?style=flat-square" alt="Platform" height="20" />
</p>

<p>
  <a href="https://bubble-shark.online/">Website</a> ·
  <a href="http://111.170.172.120:50155">Live Read-Only Demo</a> ·
  <a href="#visual-preview">Visual Preview</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#save-import">Save Import</a>
</p>

<p>
  <img src="docs/assets/hero-desktop-workbench.png" alt="BubbleSharkPanel Windows Desktop Workbench" width="100%" />
</p>

</div>

---

## Deployment Options

BubbleSharkPanel ships under the MIT License with all core features included across four deployment modes, with no ads or hosting affiliate links.

| Mode | Best For | Runtime & Isolation | Guide |
| --- | --- | --- | --- |
| **Windows Desktop App** | Hosting on a Windows 10/11 PC while managing local & remote Linux/NAS panels | Electron installer / portable zip with bundled 64-bit DST server, SteamCMD, tray guard, and proxy bridge | [Windows Setup](#windows-desktop-app) |
| **NAS Single Container (`embedded`)** | Synology DSM, fnOS, UGREEN, Zspace, Unraid (`x86_64`) | Manages panel and DST inside one container without mounting `/var/run/docker.sock`; graceful `c_shutdown(true)` on stop | [NAS Setup](#nas-single-container) |
| **Linux Docker** | Cloud VPS and game communities using container orchestration | Runs panel and DST shards in separate Docker containers with Compose | [Docker Setup](#docker-mode) |
| **Linux Native `systemd`** | Bare-metal Debian / Ubuntu servers without Docker | Panel runs as a system service; game shards run as unprivileged `bsp` user `systemd` units with cgroup limits | [Native Setup](#native-systemd-mode) |

## Live Read-Only Demo

Open the [Live Demo](http://111.170.172.120:50155) to inspect instances, world configuration, terrain maps, mods, players, and backups directly in the browser without registration. Write actions are disabled in guest preview mode.

## Visual Preview

<table>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="docs/assets/feature-terrain-map.webp" alt="Interactive Hand-Drawn Terrain Map" width="100%" />
      <br />
      <strong>Interactive Hand-Drawn Terrain Map</strong>
      <br />
      <sub>Zoom/pan canvas, live coordinates, wormhole pair highlights, and 19 landmark categories</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="docs/assets/feature-portal-pairing.webp" alt="Dual-Map Multi-World Portal Pairing" width="100%" />
      <br />
      <strong>Multi-World Dual-Map Portal Pairing</strong>
      <br />
      <sub>Multiple surface & cave worlds per instance with side-by-side map pairing and topology view</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center" valign="top">
      <img src="docs/assets/feature-ai-diagnose.gif" alt="AI Log Diagnosis with Read-Only Tool Calling and Mod Analysis Demo" width="100%" />
      <br />
      <strong>AI Log Diagnosis (Offline Rule Engine + BYOK Multi-Protocol LLMs)</strong>
      <br />
      <sub>Inspects live shard states, logs, and mod health via read-only tool calls with credential redaction and direct navigation links</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="docs/assets/feature-web-overview.webp" alt="Linux and NAS Host Monitor and Web Cockpit" width="100%" />
      <br />
      <strong>Host Monitor & Web Cockpit</strong>
      <br />
      <sub>Available memory + swap headroom guard, shard states, and auto-start controls</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="docs/assets/feature-mods-rbac.webp" alt="Workshop Mod Blacklist and 54-Permission RBAC" width="100%" />
      <br />
      <strong>Mod Blacklist & 54-Permission RBAC</strong>
      <br />
      <sub>Chunked Steam CDN downloader, global mod blacklist, role permissions, and operation audit logs</sub>
    </td>
  </tr>
</table>

## Core Capabilities

- **Multi-Instance Lifecycle**: Run multiple isolated DST instances on Linux, NAS, or Windows with SteamCMD install/update and local installation reuse.
- **AI Log Diagnosis**: Combines a zero-config local offline rule engine with native OpenAI-compatible, Anthropic Claude, and Google Gemini BYOK models; inspects shard state, crash logs, and mod health via read-only tool calling with optional web search and pre-send credential redaction, without executing write actions.
- **Room & Multi-World Management**: Structured editors for `cluster.ini` (`cluster_language` supported), world rules, worldgen presets, multi-surface / multi-cave management, two-way portal pairing, and automatic pre-rollback / pre-reset safety backups.
- **Terrain Map & Landmarks**: Exports world terrain from live shards and renders a native-style map overlay with 19 landmark types, numbered world portals, and linked wormholes.
- **Workshop Mod Downloader & Blacklist**: Search, subscribe, toggle, drag-reorder, and configure mod options; built-in chunked Steam CDN downloader with shared local cache, multi-mod ZIP import, and cross-instance global mod blacklist enforcement.
- **Players & Real-Time Console**: Manage admin, whitelist, and blacklist entries, inspect online players across worlds with instant kick/ban, stream SSE logs, download disk-rotated logs, send commands, and push server announcements.
- **Backups & SQLite Snapshots**: Scheduled, manual, and pre-mutation hot backups plus independent panel database snapshots (`VACUUM INTO`) with one-click restore.
- **Role-Based Access & Audit**: 54 granular permissions with per-instance scoping and redacted audit records for mutations and denied attempts.
- **Memory Guard & Self-Check**: Pre-flight memory estimation based on shard count and active mods alongside 9 environment and upstream health checks.

## Save Import

Existing DST cluster directories containing `cluster.ini` can be uploaded directly to import port allocations, player lists, and mod lists (including offline mod archives). The Windows Desktop client can also scan and import local `Cluster_*` saves from Documents. Detailed migration steps are documented in [docs/migrate-from-other-panel.md](docs/migrate-from-other-panel.md).

## Quick Start

Current release: `v1.4.2` · Installer generator: [bubble-shark.online/install](https://bubble-shark.online/install)

### Windows Desktop App

Download the 64-bit Windows 10/11 build from [GitHub Releases](https://github.com/PMAT77/bubble-shark-panel/releases/latest):

- Installer: `BubbleSharkPanel-Setup-1.4.2-x64.exe` (supports in-app auto updates)
- Portable: `BubbleSharkPanel-Portable-1.4.2-x64.zip`

Includes bundled 64-bit DST server binaries, SteamCMD, one-click Windows Firewall rules, and system proxy detection. See [docs/install-windows.md](docs/install-windows.md).

### NAS Single Container

For `x86_64` NAS systems (Synology, fnOS, UGREEN, Zspace, Unraid) running `BSP_RUNTIME_MODE=embedded` without Docker Socket access, use [`docker-compose.nas.yml`](docker-compose.nas.yml):

```bash
mkdir -p ./data
docker compose -f docker-compose.nas.yml up -d
```

See [docs/install-nas.md](docs/install-nas.md) for `PUID` / `PGID` and host/bridge networking details.

### Docker Mode

On Debian 12 or Ubuntu 22.04 / 24.04 (`x86_64`):

```bash
curl -fsSL "https://raw.githubusercontent.com/PMAT77/bubble-shark-panel/v1.4.2/scripts/install.linux.sh" \
  | sudo bash -s -- --mode docker
```

For restricted networks in mainland China, append `--network cn` to use local apt mirrors and verified Release offline image packages.

### Native `systemd` Mode

To run directly on Linux without Docker:

```bash
curl -fsSL "https://raw.githubusercontent.com/PMAT77/bubble-shark-panel/v1.4.2/scripts/install.linux.sh" \
  | sudo bash -s -- --mode native
```

Open port `9527` (default web UI) and the instance UDP ports (`10999`, `11000`, etc.) in your firewall/security group. Run `sudo bsp doctor` to diagnose host issues.

Documentation index (Chinese): [Windows](docs/install-windows.md) · [NAS](docs/install-nas.md) · [Docker](docs/install-docker.md) · [Native](docs/install-native.md) · [Migration](docs/migrate-from-other-panel.md) · [Reference](docs/reference.md) · [Memory Tiers](docs/MEMORY.md)

## Security & Current Scope

- **Supported Platforms**: `x86_64` Debian/Ubuntu Linux (`docker` / `embedded` / `native`) and 64-bit Windows 10/11 desktop (`desktop`). ARM64 is not currently supported for production deployments.
- **Supported Game**: Full support for Don't Starve Together (`AppID 343050`).
- **Docker Boundary**: Docker mode mounts the host Docker Socket, meaning panel admin access is equivalent to host root access; deploy only in trusted networks. NAS (`embedded`) and Native modes do not mount `docker.sock`.
- **Planned**: Multi-node orchestration, organization/tenant isolation, SSO, and online plugin distribution.

See [SECURITY.md](SECURITY.md) for the full security policy.

## Contributing & Community

Issues and Pull Requests are welcome! See [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md).

- Tech stack: Vue 3, Vite, Naive UI, Fastify, Drizzle ORM, SQLite, Electron, pnpm.
- Issue tracker: [GitHub Issues](https://github.com/PMAT77/bubble-shark-panel/issues) · QQ Group: `1055694763`

If BubbleSharkPanel helps you host worlds with friends, consider leaving a **Star** on GitHub.

## License

Community source code is licensed under the [MIT License](LICENSE).

```text
Copyright (c) 2026 BubbleSharkPanel
SPDX-License-Identifier: MIT
```
