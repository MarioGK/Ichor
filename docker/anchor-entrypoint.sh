#!/usr/bin/env bash
# Optional NetBird bootstrap entrypoint for the Noe anchor container (non-root UID 10001).
#
# Behavior:
# - When neither NB_SETUP_KEY / NB_SETUP_KEY_FILE nor a persisted NetBird identity
#   ($NOE_NETBIRD_STATE_DIR/config.json) is present, skips NetBird completely.
# - Otherwise, starts the unmodified BSD-3-Clause `netbird` client daemon with state
#   persisted under $NOE_HOME/.noe/netbird (0700), enrolls using a temporary 0600
#   setup-key file when NB_SETUP_KEY is set, deletes the temp file and unsets the
#   env var immediately after enrollment, and hands off PID 1 via `exec noe`.
#
# Note: Non-root containers without NET_ADMIN or writable /dev/net/tun automatically
# fall back to NetBird userspace netstack mode (NB_USE_NETSTACK_MODE=true).

set -Eeuo pipefail

export NOE_HOME="${NOE_DATA_DIR:-${NOE_HOME:-/data}}"
NOE_NETBIRD_STATE_DIR="${NOE_NETBIRD_STATE_DIR:-${NOE_HOME}/.noe/netbird}"
NOE_NETBIRD_WAIT_SECONDS="${NOE_NETBIRD_WAIT_SECONDS:-10}"
TEMP_KEY_FILE=""

log() {
  local level="$1"
  shift
  printf '[noe-anchor-entrypoint] %s [%s] %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "${level}" "$*" >&2
}

cleanup_temp_key() {
  if [[ -n "${TEMP_KEY_FILE}" && -e "${TEMP_KEY_FILE}" ]]; then
    rm -f "${TEMP_KEY_FILE}"
    TEMP_KEY_FILE=""
  fi
}

trap cleanup_temp_key EXIT

wait_for_socket() {
  local sock="$1"
  local elapsed=0
  while (( elapsed < NOE_NETBIRD_WAIT_SECONDS )); do
    if [[ -S "${sock}" ]]; then
      return 0
    fi
    sleep 1
    elapsed=$((elapsed + 1))
  done
  return 1
}

maybe_start_netbird() {
  local nb_config="${NOE_NETBIRD_STATE_DIR}/config.json"
  local nb_sock="${NOE_NETBIRD_STATE_DIR}/netbird.sock"
  local nb_log="${NOE_NETBIRD_STATE_DIR}/netbird.log"
  local nb_daemon_addr="unix://${nb_sock}"
  local has_identity=0

  if [[ -s "${nb_config}" ]]; then
    has_identity=1
  fi

  if (( has_identity == 0 )) && [[ -z "${NB_SETUP_KEY:-}" ]] && [[ -z "${NB_SETUP_KEY_FILE:-}" ]]; then
    return 0
  fi

  if ! command -v netbird >/dev/null 2>&1; then
    log "WARN" "netbird binary not found; starting Noe without NetBird"
    return 0
  fi

  mkdir -p "${NOE_NETBIRD_STATE_DIR}" "${NOE_HOME}/.noe/logs"
  chmod 0700 "${NOE_NETBIRD_STATE_DIR}"

  local setup_key_file=""
  if [[ -n "${NB_SETUP_KEY_FILE:-}" && -r "${NB_SETUP_KEY_FILE}" ]]; then
    setup_key_file="${NB_SETUP_KEY_FILE}"
  elif [[ -n "${NB_SETUP_KEY:-}" ]]; then
    TEMP_KEY_FILE="$(mktemp "${NOE_NETBIRD_STATE_DIR}/.setup-key.XXXXXX")"
    chmod 0600 "${TEMP_KEY_FILE}"
    printf '%s' "${NB_SETUP_KEY}" > "${TEMP_KEY_FILE}"
    setup_key_file="${TEMP_KEY_FILE}"
  fi

  if [[ -z "${NB_USE_NETSTACK_MODE:-}" ]] && [[ ! -c /dev/net/tun || ! -w /dev/net/tun ]]; then
    log "INFO" "/dev/net/tun unavailable to non-root user; enabling NB_USE_NETSTACK_MODE=true"
    export NB_USE_NETSTACK_MODE="true"
  fi

  export NB_CONFIG="${nb_config}"
  export NB_DAEMON_ADDR="${nb_daemon_addr}"
  export NB_LOG_FILE="${nb_log}"

  rm -f "${nb_sock}"
  netbird service run \
    --daemon-addr "${nb_daemon_addr}" \
    --config "${nb_config}" \
    --log-file "${nb_log}" \
    >> "${NOE_HOME}/.noe/logs/netbird-service.log" 2>&1 &

  if ! wait_for_socket "${nb_sock}"; then
    log "WARN" "NetBird daemon socket not ready within ${NOE_NETBIRD_WAIT_SECONDS}s; continuing to start Noe"
    cleanup_temp_key
    unset NB_SETUP_KEY
    return 0
  fi

  if (( has_identity == 1 )); then
    log "INFO" "Reconnecting persisted NetBird identity from ${nb_config}"
    if ! netbird up --daemon-addr "${nb_daemon_addr}" --config "${nb_config}" \
      >> "${NOE_HOME}/.noe/logs/netbird-up.log" 2>&1; then
      log "WARN" "netbird up failed while reconnecting; see ${NOE_HOME}/.noe/logs/netbird-up.log"
    fi
  elif [[ -n "${setup_key_file}" ]]; then
    log "INFO" "Enrolling NetBird identity persisted at ${nb_config}"
    local up_args=(
      --daemon-addr "${nb_daemon_addr}"
      --config "${nb_config}"
      --setup-key-file "${setup_key_file}"
    )
    if [[ -n "${NB_MANAGEMENT_URL:-}" ]]; then
      up_args+=(--management-url "${NB_MANAGEMENT_URL}")
    fi
    if [[ -n "${NB_HOSTNAME:-}" ]]; then
      up_args+=(--hostname "${NB_HOSTNAME}")
    fi
    if ! netbird up "${up_args[@]}" >> "${NOE_HOME}/.noe/logs/netbird-up.log" 2>&1; then
      log "WARN" "netbird up failed during enrollment; see ${NOE_HOME}/.noe/logs/netbird-up.log"
    fi
  fi

  cleanup_temp_key
  unset NB_SETUP_KEY
}

maybe_start_netbird
cleanup_temp_key
trap - EXIT

unset NB_SETUP_KEY
case "${1:-}" in
  ""|-*) exec noe up --foreground "$@" ;;
  *)     exec noe "$@" ;;
esac
