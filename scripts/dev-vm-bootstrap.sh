#!/usr/bin/env bash
# Linux 开发虚拟机（Debian 12 / Ubuntu 24.04）幂等初始化脚本：
# 一次备齐 Node 22、pnpm 10.33.0、原生 Docker Engine + Compose v2、
# systemd --user linger、DST 32 位运行库与 SteamCMD。
set -euo pipefail

DEV_USER="${SUDO_USER:-$(id -un)}"
PROXY_URL=""
SKIP_DOCKER=0

usage() {
  cat <<'EOF'
用法: sudo bash scripts/dev-vm-bootstrap.sh [选项]
选项:
  --user <username>   开发用户名（默认当前非 root 用户或 SUDO_USER）
  --proxy <url>       可选代理地址，例如 http://192.168.190.1:7892
  --skip-docker       跳过 Docker Engine 安装与配置
  -h, --help          显示帮助
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --user)
      DEV_USER="${2:-}"
      shift 2
      ;;
    --proxy)
      PROXY_URL="${2:-}"
      shift 2
      ;;
    --skip-docker)
      SKIP_DOCKER=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[dev-bootstrap] 未知参数：$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ "$(id -u)" -ne 0 ]]; then
  echo "[dev-bootstrap] 请使用 root 或 sudo 运行此脚本" >&2
  exit 1
fi

if [[ -z "${DEV_USER}" || "${DEV_USER}" == "root" ]]; then
  echo "[dev-bootstrap] 请通过 --user 指定非 root 开发用户" >&2
  exit 1
fi

if ! id "${DEV_USER}" >/dev/null 2>&1; then
  echo "[dev-bootstrap] 用户不存在：${DEV_USER}" >&2
  exit 1
fi

DEV_HOME="$(getent passwd "${DEV_USER}" | cut -d: -f6)"
DEV_UID="$(id -u "${DEV_USER}")"
DEV_GID="$(id -g "${DEV_USER}")"
NO_PROXY_VAL="localhost,127.0.0.1,::1,192.168.0.0/16,10.0.0.0/8"

if [[ -n "${PROXY_URL}" ]]; then
  export http_proxy="${PROXY_URL}"
  export https_proxy="${PROXY_URL}"
  export HTTP_PROXY="${PROXY_URL}"
  export HTTPS_PROXY="${PROXY_URL}"
  export no_proxy="${NO_PROXY_VAL}"
  export NO_PROXY="${NO_PROXY_VAL}"

  cat >/etc/apt/apt.conf.d/90-dev-proxy.conf <<EOF
Acquire::http::Proxy "${PROXY_URL}";
Acquire::https::Proxy "${PROXY_URL}";
EOF
  echo "[dev-bootstrap] 已配置代理：${PROXY_URL}"
fi

echo "[dev-bootstrap] 1/6 安装基础依赖与 DST 32 位运行库..."
export DEBIAN_FRONTEND=noninteractive
if ! dpkg --print-foreign-architectures | grep -Fxq i386; then
  dpkg --add-architecture i386
fi
apt-get update -y
apt-get install -y --no-install-recommends \
  tar gzip xz-utils ca-certificates curl gnupg util-linux git build-essential \
  jq ripgrep rsync tmux open-vm-tools \
  lib32gcc-s1 lib32stdc++6 libc6-i386 libcurl3-gnutls libcurl4 libcurl4:i386 \
  libgcc-s1 libstdc++6 libstdc++6:i386

echo "[dev-bootstrap] 2/6 安装或校验 Node.js 22 与 pnpm 10.33.0..."
NEED_NODE=1
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0)"
  if [[ "${NODE_MAJOR}" -ge 22 ]]; then
    NEED_NODE=0
  fi
fi
if [[ "${NEED_NODE}" -eq 1 ]]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
corepack enable
corepack prepare pnpm@10.33.0 --activate

if [[ "${SKIP_DOCKER}" -eq 0 ]]; then
  echo "[dev-bootstrap] 3/6 安装原生 Docker Engine 与 Compose v2..."
  if ! command -v docker >/dev/null 2>&1; then
    install -m 0755 -d /etc/apt/keyrings
    . /etc/os-release
    DOCKER_REPO_DIST="${ID:-debian}"
    DOCKER_CODENAME="${VERSION_CODENAME:-bookworm}"
    if curl -fsSL "https://download.docker.com/linux/${DOCKER_REPO_DIST}/gpg" | gpg --dearmor --yes -o /etc/apt/keyrings/docker.gpg; then
      chmod a+r /etc/apt/keyrings/docker.gpg
      echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/${DOCKER_REPO_DIST} ${DOCKER_CODENAME} stable" \
        >/etc/apt/sources.list.d/docker.list
      apt-get update -y
      apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
    else
      echo "[dev-bootstrap] Docker 官方源不可达，回退 Debian 自带 docker.io" >&2
      apt-get install -y docker.io docker-compose-plugin || apt-get install -y docker.io
    fi
  fi

  if getent group docker >/dev/null 2>&1; then
    usermod -aG docker "${DEV_USER}"
  fi

  if [[ -n "${PROXY_URL}" ]]; then
    mkdir -p /etc/systemd/system/docker.service.d
    cat >/etc/systemd/system/docker.service.d/http-proxy.conf <<EOF
[Service]
Environment="HTTP_PROXY=${PROXY_URL}"
Environment="HTTPS_PROXY=${PROXY_URL}"
Environment="NO_PROXY=${NO_PROXY_VAL}"
EOF
  fi

  systemctl daemon-reload
  systemctl enable --now docker
else
  echo "[dev-bootstrap] 3/6 已跳过 Docker 安装 (--skip-docker)"
fi

echo "[dev-bootstrap] 4/6 启用 ${DEV_USER} 的 systemd --user linger..."
loginctl enable-linger "${DEV_USER}"
systemctl start "user@${DEV_UID}.service"

echo "[dev-bootstrap] 5/6 准备 SteamCMD..."
STEAMCMD_DIR="${DEV_HOME}/runtime/steamcmd"
STEAMCMD_SH="${STEAMCMD_DIR}/steamcmd.sh"
if [[ ! -x "${STEAMCMD_SH}" ]]; then
  mkdir -p "${STEAMCMD_DIR}"
  TMP_ARCHIVE="$(mktemp /tmp/steamcmd-XXXXXX.tar.gz)"
  if ! curl -fL --retry 3 --max-time 60 -o "${TMP_ARCHIVE}" "https://steamcdn-a.akamaihd.net/client/installer/steamcmd_linux.tar.gz"; then
    curl -fL --retry 3 --max-time 60 -o "${TMP_ARCHIVE}" "https://media.steampowered.com/client/installer/steamcmd_linux.tar.gz"
  fi
  tar -xzf "${TMP_ARCHIVE}" -C "${STEAMCMD_DIR}"
  rm -f "${TMP_ARCHIVE}"
  chown -R "${DEV_UID}:${DEV_GID}" "${DEV_HOME}/runtime"
fi
chmod +x "${STEAMCMD_SH}"
su - "${DEV_USER}" -c "http_proxy='${PROXY_URL}' https_proxy='${PROXY_URL}' '${STEAMCMD_SH}' +quit >/dev/null 2>&1 || true"

echo "[dev-bootstrap] 6/6 自检摘要"
echo "  User         : ${DEV_USER} (uid=${DEV_UID}, linger=$(loginctl show-user "${DEV_USER}" -p Linger --value))"
echo "  Node / pnpm  : $(node -v) / $(pnpm -v)"
if command -v docker >/dev/null 2>&1; then
  echo "  Docker       : $(docker --version)"
  echo "  Compose      : $(docker compose version 2>/dev/null || echo unavailable)"
fi
echo "  User systemd : $(su - "${DEV_USER}" -c "XDG_RUNTIME_DIR=/run/user/${DEV_UID} DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${DEV_UID}/bus systemctl --user is-system-running 2>/dev/null || true")"
echo "  SteamCMD     : ${STEAMCMD_SH} ($(test -x "${STEAMCMD_SH}" && echo ready || echo missing))"
