export const STEAMCMD_CACHE_CONTAINER_MOUNT = '/home/steam/.bsp-cache'
export const STEAMCMD_IMAGE_DIR = '/home/steam/steamcmd'

/** 每次 app_update 使用新容器，Depot 清单必须与游戏文件一起保留。参数独立传递，不能拼进 shell。 */
export function buildSteamcmdCachedAppUpdateCommand(installPath: string, args: string[]): string[] {
  return ['/bin/sh', '-ec', `
persistent="$1"
shift
bin="$1"
shift
if [ "$bin" = "/home/steam/steamcmd/steamcmd.sh" ] && [ -n "\${BSP_STEAMCMD_BIN:-}" ] && [ -x "$BSP_STEAMCMD_BIN" ]; then
  bin="$BSP_STEAMCMD_BIN"
fi
cache="$HOME/Steam/depotcache"
mkdir -p "$persistent" "$HOME/Steam"
if [ -e "$cache" ] || [ -L "$cache" ]; then
  if [ "$(readlink "$cache" || true)" != "$persistent" ]; then
    cp -an "$cache/." "$persistent/"
    mv "$cache" "$cache.bsp-original-$$"
  fi
fi
if [ ! -L "$cache" ]; then
  ln -s "$persistent" "$cache"
fi
exec "$bin" "$@"
`, 'bsp-steamcmd', `${installPath}/.bsp-steamcmd/depotcache`, `${STEAMCMD_IMAGE_DIR}/steamcmd.sh`, ...args]
}

/**
 * 隔离式挂载 SteamCMD 运行态持久化缓存：
 * 仅持久化 steamcmd（随镜像 manifest 指纹自动刷新）、appcache 与匿名态 config；
 * logs 留在容器本地临时层，depotcache 仍由内层脚本或容器本地按任务隔离。
 * 缓存目录不可写时静默降级直连执行，绝不阻断安装。
 */
export function wrapSteamcmdRuntimeCacheCommand(
  cmd: string[],
  options: { shareConfig: boolean, imageSteamcmdDir?: string, cacheMountPath?: string },
): string[] {
  const imageSteamcmdDir = options.imageSteamcmdDir ?? STEAMCMD_IMAGE_DIR
  const cacheMountPath = options.cacheMountPath ?? STEAMCMD_CACHE_CONTAINER_MOUNT
  return ['/bin/sh', '-ec', `
cache_root="$1"
image_steamcmd="$2"
share_config="$3"
shift 3
if [ -d "$cache_root" ] && [ -w "$cache_root" ]; then
  home_dir="\${HOME:-/home/steam}"
  steam_dir="$home_dir/Steam"
  mkdir -p "$steam_dir" "$steam_dir/logs"
  cached_steamcmd="$cache_root/steamcmd"
  image_manifest="$image_steamcmd/package/steam_cmd_steamrt64.manifest"
  version_file="$cached_steamcmd/.bsp-image-manifest"
  current_sig=""
  if [ -f "$image_manifest" ]; then
    current_sig="$(cksum "$image_manifest" 2>/dev/null || wc -c < "$image_manifest" 2>/dev/null || true)"
  fi
  cached_sig="$(cat "$version_file" 2>/dev/null || true)"
  if [ ! -x "$cached_steamcmd/steamcmd.sh" ] || { [ -n "$current_sig" ] && [ "$current_sig" != "$cached_sig" ]; }; then
    tmp_dir="$cache_root/steamcmd.tmp.$$"
    rm -rf "$tmp_dir"
    mkdir -p "$tmp_dir"
    if cp -a "$image_steamcmd/." "$tmp_dir/"; then
      if [ -d "$cached_steamcmd" ]; then
        rm -rf "$cached_steamcmd.old.$$"
        mv "$cached_steamcmd" "$cached_steamcmd.old.$$" 2>/dev/null || rm -rf "$cached_steamcmd"
        mv "$tmp_dir" "$cached_steamcmd"
        rm -rf "$cached_steamcmd.old.$$"
      else
        mv "$tmp_dir" "$cached_steamcmd"
      fi
      if [ -n "$current_sig" ]; then
        printf '%s' "$current_sig" > "$version_file"
      fi
    else
      rm -rf "$tmp_dir"
    fi
  fi
  if [ -x "$cached_steamcmd/steamcmd.sh" ]; then
    export BSP_STEAMCMD_BIN="$cached_steamcmd/steamcmd.sh"
    if [ "$1" = "$image_steamcmd/steamcmd.sh" ]; then
      shift
      set -- "$BSP_STEAMCMD_BIN" "$@"
    fi
  fi
  link_cache_dir() {
    target="$1"
    dest="$2"
    mkdir -p "$target"
    if [ -L "$dest" ]; then
      if [ "$(readlink "$dest" || true)" != "$target" ]; then
        rm -f "$dest"
      fi
    elif [ -e "$dest" ]; then
      cp -an "$dest/." "$target/" 2>/dev/null || true
      rm -rf "$dest"
    fi
    if [ ! -e "$dest" ] && [ ! -L "$dest" ]; then
      ln -s "$target" "$dest"
    fi
  }
  link_cache_dir "$cache_root/appcache" "$steam_dir/appcache"
  if [ "$share_config" = "1" ]; then
    link_cache_dir "$cache_root/config-anon" "$steam_dir/config"
  fi
fi
exec "$@"
`, 'bsp-steamcmd-cache', cacheMountPath, imageSteamcmdDir, options.shareConfig ? '1' : '0', ...cmd]
}
