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

    # 若容器自身已由 Compose 授予 NET_ADMIN（如开启 EasyTier TUN 增强模式），
    # 通过 ambient caps 保留给降权后的非 root 进程；未配置时保持原样零特权降权。
    SETPRIV_CAPS=""
    if [ -r /proc/self/status ]; then
      cap_prm_hex="$(awk '/^CapPrm:/ { print $2 }' /proc/self/status 2>/dev/null || echo 0)"
      if node -e "const v = BigInt('0x' + (process.argv[1] || '0')); process.exit((v & (1n << 12n)) !== 0n ? 0 : 1)" "${cap_prm_hex}" 2>/dev/null; then
        SETPRIV_CAPS="--inh-caps=+net_admin --ambient-caps=+net_admin"
      fi
    fi

    # shellcheck disable=SC2086
    exec setpriv --reuid="${PUID}" --regid="${PGID}" --clear-groups ${SETPRIV_CAPS} -- "$@"
  fi
fi

exec "$@"
