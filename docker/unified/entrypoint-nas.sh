#!/bin/sh
set -eu

if [ "${BSP_RUNTIME_MODE:-}" = "embedded" ]; then
  DATA_ROOT="${BSP_DATA_ROOT:-/data}"
  STEAMCMD_ROOT="${BSP_STEAMCMD_ROOT:-${DATA_ROOT}/steamcmd}"
  export HOME="${STEAMCMD_ROOT}/home"

  mkdir -p \
    "${DATA_ROOT}/panel" \
    "${DATA_ROOT}/panel/runtime" \
    "${DATA_ROOT}/panel/tmp" \
    "${DATA_ROOT}/instances" \
    "${DATA_ROOT}/backups" \
    "${DATA_ROOT}/logs" \
    "${STEAMCMD_ROOT}/home" \
    "${STEAMCMD_ROOT}/runtime"

  # 仅在以 root 启动且配置了非 0 PUID/PGID 时做轻量权限对齐并降权；
  # 不对 instances/backups 做递归 chown，避免数万 Mod 小文件拖慢 NAS 启动。
  if [ "$(id -u)" = "0" ] && [ -n "${PUID:-}" ] && [ -n "${PGID:-}" ] && [ "${PUID}" != "0" ]; then
    for dir in "${DATA_ROOT}/panel" "${DATA_ROOT}/panel/runtime" "${DATA_ROOT}/panel/tmp" "${DATA_ROOT}/logs" "${STEAMCMD_ROOT}" "${STEAMCMD_ROOT}/home" "${STEAMCMD_ROOT}/runtime"; do
      current_uid="$(stat -c '%u' "${dir}" 2>/dev/null || echo 0)"
      current_gid="$(stat -c '%g' "${dir}" 2>/dev/null || echo 0)"
      if [ "${current_uid}" != "${PUID}" ] || [ "${current_gid}" != "${PGID}" ]; then
        chown -R "${PUID}:${PGID}" "${dir}"
      fi
    done

    for dir in "${DATA_ROOT}" "${DATA_ROOT}/instances" "${DATA_ROOT}/backups"; do
      current_uid="$(stat -c '%u' "${dir}" 2>/dev/null || echo 0)"
      current_gid="$(stat -c '%g' "${dir}" 2>/dev/null || echo 0)"
      if [ "${current_uid}" != "${PUID}" ] || [ "${current_gid}" != "${PGID}" ]; then
        chown "${PUID}:${PGID}" "${dir}" 2>/dev/null || true
      fi
    done

    exec setpriv --reuid="${PUID}" --regid="${PGID}" --clear-groups -- "$@"
  fi
fi

exec "$@"
