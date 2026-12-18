#!/usr/bin/env bash
# Noe sandbox entrypoint for Agent 37 default (gVisor) and vm (KVM) golden images.
#
# Invariants (plan §10.1, §10.3, §10.7, §10.8; Astra H10, H11):
# - Baked defaults live under /opt/noe/defaults; /home/node is the mounted persistent disk.
# - NOE_BUILDER_MODE=1 (or --role builder) is strictly credential-free:
#   never joins NetBird, never generates peer identity, never unlocks vault,
#   warms/verifies /opt defaults, runs sync, and exits cleanly.
# - Guest HTTP port defaults to 18420; Agent 37 reserved ports (22022, 22023, 3737, 7681)
#   and /health are never used by Noe (health endpoints are /_noe/livez and /_noe/readyz).
# - NetBird uses exactly one non-ephemeral identity persisted at /home/node/.noe/netbird
#   with userspace netstack when /dev/net/tun is absent (gVisor) and kernel TUN on KVM.

set -Eeuo pipefail

NOE_HOME="${NOE_HOME:-/home/node}"
NOE_DEFAULTS_DIR="${NOE_DEFAULTS_DIR:-/opt/noe/defaults}"
NOE_MIGRATIONS_DIR="${NOE_MIGRATIONS_DIR:-/opt/noe/home-migrations}"
NOE_BIN="${NOE_BIN:-/opt/noe/bin/noe}"
NOE_ROLE="${NOE_ROLE:-sandbox}"
NOE_PORT="${NOE_PORT:-18420}"
NOE_RUNTIME_TYPE="${NOE_RUNTIME_TYPE:-default}"
NOE_NETBIRD_STATE_DIR="${NOE_NETBIRD_STATE_DIR:-${NOE_HOME}/.noe/netbird}"
NOE_NETBIRD_MODE="${NOE_NETBIRD_MODE:-auto}"
NOE_NETBIRD_SOCKS5_ADDR="${NOE_NETBIRD_SOCKS5_ADDR:-127.0.0.1:1080}"
NOE_ENABLE_DOCKERD="${NOE_ENABLE_DOCKERD:-auto}"
DOCKER_DATA_ROOT="${DOCKER_DATA_ROOT:-/home/node/.docker-data}"
DOCKER_CONFIG_FILE="${DOCKER_CONFIG_FILE:-/etc/docker/daemon.json}"
PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-/home/node/.caches/ms-playwright}"
NOE_PLAYWRIGHT_DEFAULTS_DIR="${NOE_PLAYWRIGHT_DEFAULTS_DIR:-${NOE_DEFAULTS_DIR}/ms-playwright}"
NOE_PLAYWRIGHT_SEED_MODE="${NOE_PLAYWRIGHT_SEED_MODE:-copy}"
NOE_SHUTDOWN_TIMEOUT_SECONDS="${NOE_SHUTDOWN_TIMEOUT_SECONDS:-25}"
NOE_DOCKERD_SHUTDOWN_TIMEOUT_SECONDS="${NOE_DOCKERD_SHUTDOWN_TIMEOUT_SECONDS:-15}"
NOE_NETBIRD_SHUTDOWN_TIMEOUT_SECONDS="${NOE_NETBIRD_SHUTDOWN_TIMEOUT_SECONDS:-10}"
NOE_NETBIRD_WAIT_SECONDS="${NOE_NETBIRD_WAIT_SECONDS:-10}"
NOE_RUN_AS_USER="${NOE_RUN_AS_USER:-node}"

NETBIRD_PID=""
DOCKERD_PID=""
NOE_PID=""
SHUTTING_DOWN=0
TEMP_KEY_FILE=""
BUILDER_TMP_DIR=""

log() {
  local level="$1"
  shift
  printf '[noe-entrypoint] %s [%s] %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "${level}" "$*" >&2
}

cleanup_temp_key() {
  if [[ -n "${TEMP_KEY_FILE}" && -e "${TEMP_KEY_FILE}" ]]; then
    rm -f "${TEMP_KEY_FILE}"
    TEMP_KEY_FILE=""
  fi
}

stop_process() {
  local name="$1"
  local pid="$2"
  local timeout_s="$3"
  local elapsed=0

  if [[ -z "${pid}" ]]; then
    return 0
  fi
  if ! kill -0 "${pid}" 2>/dev/null; then
    wait "${pid}" 2>/dev/null || true
    return 0
  fi

  log "INFO" "Sending SIGTERM to ${name} (pid=${pid})"
  kill -TERM "${pid}" 2>/dev/null || true

  while kill -0 "${pid}" 2>/dev/null; do
    if (( elapsed >= timeout_s )); then
      log "WARN" "${name} (pid=${pid}) did not exit within ${timeout_s}s; sending SIGKILL"
      kill -KILL "${pid}" 2>/dev/null || true
      break
    fi
    sleep 1
    elapsed=$((elapsed + 1))
  done

  wait "${pid}" 2>/dev/null || true
}

shutdown_children() {
  if (( SHUTTING_DOWN == 1 )); then
    return 0
  fi
  SHUTTING_DOWN=1

  stop_process "noe" "${NOE_PID}" "${NOE_SHUTDOWN_TIMEOUT_SECONDS}"
  NOE_PID=""

  stop_process "dockerd" "${DOCKERD_PID}" "${NOE_DOCKERD_SHUTDOWN_TIMEOUT_SECONDS}"
  DOCKERD_PID=""

  stop_process "netbird" "${NETBIRD_PID}" "${NOE_NETBIRD_SHUTDOWN_TIMEOUT_SECONDS}"
  NETBIRD_PID=""

  cleanup_temp_key
  sync || true
}

# shellcheck disable=SC2329 # invoked indirectly via trap
handle_signal() {
  local sig="$1"
  log "INFO" "Received ${sig}; beginning graceful shutdown"
  shutdown_children
  if [[ "${sig}" == "SIGINT" ]]; then
    exit 130
  fi
  exit 143
}

is_builder_mode() {
  if [[ "${NOE_BUILDER_MODE:-0}" == "1" || "${NOE_BUILDER_MODE:-}" == "true" ]]; then
    return 0
  fi
  if [[ "${NOE_ROLE}" == "builder" ]]; then
    return 0
  fi

  local prev=""
  local arg
  for arg in "$@"; do
    if [[ "${arg}" == "--role=builder" ]]; then
      return 0
    fi
    if [[ "${prev}" == "--role" && "${arg}" == "builder" ]]; then
      return 0
    fi
    prev="${arg}"
  done
  return 1
}

run_builder_mode() {
  log "INFO" "Running in NOE_BUILDER_MODE=1 (credential-free golden snapshot builder)"

  # Defensively clear any sensitive or enrollment environment variables.
  unset NOE_VAULT_KEY NOE_BOOTSTRAP_TOKEN NOE_ENROLLMENT_TOKEN \
    NOE_NETBIRD_SETUP_KEY NOE_NETBIRD_SETUP_KEY_FILE NB_SETUP_KEY \
    AGENT37_API_KEY AGENT37_KEY NOE_TOKEN \
    ANTHROPIC_API_KEY OPENAI_API_KEY GEMINI_API_KEY

  # Isolate temporary HOME/caches under /tmp so nothing ever touches /home/node or creates peer/provider state.
  BUILDER_TMP_DIR="$(mktemp -d /tmp/noe-builder.XXXXXX)"
  trap 'rm -rf "${BUILDER_TMP_DIR}"; BUILDER_TMP_DIR=""' EXIT

  export HOME="${BUILDER_TMP_DIR}"
  export XDG_CACHE_HOME="${BUILDER_TMP_DIR}/.cache"
  export XDG_CONFIG_HOME="${BUILDER_TMP_DIR}/.config"
  export DOTNET_CLI_HOME="${BUILDER_TMP_DIR}/.dotnet"
  export NUGET_PACKAGES="${BUILDER_TMP_DIR}/.nuget"
  export GOPATH="${BUILDER_TMP_DIR}/go"
  export GOCACHE="${BUILDER_TMP_DIR}/go-build"
  export npm_config_cache="${BUILDER_TMP_DIR}/.npm"
  export UV_CACHE_DIR="${BUILDER_TMP_DIR}/.uv"
  export PIP_CACHE_DIR="${BUILDER_TMP_DIR}/.pip"

  if [[ ! -d "${NOE_DEFAULTS_DIR}" ]]; then
    log "ERROR" "Missing baked defaults directory: ${NOE_DEFAULTS_DIR}"
    return 1
  fi
  if [[ ! -f "${NOE_DEFAULTS_DIR}/VERSION" ]]; then
    log "ERROR" "Missing defaults version stamp: ${NOE_DEFAULTS_DIR}/VERSION"
    return 1
  fi

  local defaults_version
  defaults_version="$(cat "${NOE_DEFAULTS_DIR}/VERSION")"
  log "INFO" "Verified /opt defaults (schema_version=${defaults_version}, runtime=${NOE_RUNTIME_TYPE})"

  # Warm read-only toolchain checks under /opt and /usr/local.
  local tool
  for tool in dotnet go node pnpm bun python3 uv git gh rg fd jq ttyd netbird; do
    if command -v "${tool}" >/dev/null 2>&1; then
      log "INFO" "Toolchain present: ${tool} -> $(command -v "${tool}")"
    else
      log "WARN" "Toolchain not found on PATH: ${tool}"
    fi
  done

  if command -v dotnet >/dev/null 2>&1; then
    dotnet --version >/dev/null 2>&1 || log "WARN" "dotnet --version returned non-zero in builder mode"
  fi
  if command -v go >/dev/null 2>&1; then
    go version >/dev/null 2>&1 || log "WARN" "go version returned non-zero in builder mode"
  fi
  if command -v node >/dev/null 2>&1; then
    node --version >/dev/null 2>&1 || log "WARN" "node --version returned non-zero in builder mode"
  fi

  # Optional vendor CLI presence check (never initializes provider homes).
  local cli
  for cli in claude codex opencode pi agy antigravity-acp; do
    if command -v "${cli}" >/dev/null 2>&1; then
      log "INFO" "Vendor CLI present: ${cli} -> $(command -v "${cli}")"
    fi
  done

  # Verify no NetBird identity or peer state exists inside /opt defaults.
  if [[ -e "${NOE_DEFAULTS_DIR}/netbird/config.json" ]]; then
    log "ERROR" "Builder hygiene violation: NetBird config found in ${NOE_DEFAULTS_DIR}"
    return 1
  fi

  # Verify docker daemon config on VM images points off the writable overlay.
  if command -v dockerd >/dev/null 2>&1; then
    if [[ ! -f "${DOCKER_CONFIG_FILE}" ]]; then
      log "ERROR" "dockerd installed but missing ${DOCKER_CONFIG_FILE}"
      return 1
    fi
    if command -v jq >/dev/null 2>&1; then
      local data_root
      data_root="$(jq -r '.["data-root"] // empty' "${DOCKER_CONFIG_FILE}")"
      if [[ -z "${data_root}" || "${data_root}" == "/var/lib/docker" ]]; then
        log "ERROR" "docker daemon data-root must point to persistent disk, got: '${data_root}'"
        return 1
      fi
      log "INFO" "Verified dockerd data-root=${data_root}"
    fi
  fi

  sync
  log "INFO" "Builder mode completed cleanly; zero peer identity or credentials created"
  return 0
}

validate_port() {
  if [[ ! "${NOE_PORT}" =~ ^[0-9]+$ ]]; then
    log "ERROR" "NOE_PORT must be numeric, got '${NOE_PORT}'"
    exit 1
  fi
  if (( NOE_PORT < 1 || NOE_PORT > 65535 )); then
    log "ERROR" "NOE_PORT out of range: ${NOE_PORT}"
    exit 1
  fi
  case "${NOE_PORT}" in
    22022|22023|3737|7681)
      log "ERROR" "NOE_PORT=${NOE_PORT} is reserved by Agent 37 (reserved: 22022, 22023, 3737, 7681)"
      exit 1
      ;;
  esac
}

detect_cold_wake() {
  local wake_reason="${AGENT37_WAKE_REASON:-${NOE_WAKE_REASON:-}}"
  local cold_wake=0

  if [[ "${wake_reason}" == "memory_not_restored" || "${NOE_MEMORY_NOT_RESTORED:-0}" == "1" ]]; then
    cold_wake=1
    log "INFO" "Detected memory_not_restored wake; running cold-wake cleanup"
  fi

  # Clean stale runtime sockets/pidfiles if their owning processes are absent.
  local nb_sock="${NOE_NETBIRD_STATE_DIR}/netbird.sock"
  if [[ -S "${nb_sock}" ]] && ! pgrep -x netbird >/dev/null 2>&1; then
    log "INFO" "Removing stale NetBird socket: ${nb_sock}"
    rm -f "${nb_sock}"
    cold_wake=1
  fi

  local noe_sock="${NOE_HOME}/.noe/state/noe.sock"
  if [[ -S "${noe_sock}" ]] && ! pgrep -x noe >/dev/null 2>&1; then
    log "INFO" "Removing stale Noe socket: ${noe_sock}"
    rm -f "${noe_sock}"
    cold_wake=1
  fi

  if [[ -f /var/run/docker.pid ]]; then
    local old_dpid
    old_dpid="$(cat /var/run/docker.pid 2>/dev/null || true)"
    if [[ -z "${old_dpid}" ]] || ! kill -0 "${old_dpid}" 2>/dev/null; then
      log "INFO" "Removing stale docker.pid and docker.sock"
      rm -f /var/run/docker.pid /var/run/docker.sock
      cold_wake=1
    fi
  elif [[ -S /var/run/docker.sock ]] && ! pgrep -x dockerd >/dev/null 2>&1; then
    log "INFO" "Removing orphaned docker.sock"
    rm -f /var/run/docker.sock
    cold_wake=1
  fi

  if (( cold_wake == 1 )); then
    export NOE_WAKE_MODE="cold"
    export NOE_COLD_WAKE="1"
  else
    export NOE_WAKE_MODE="${NOE_WAKE_MODE:-warm}"
    export NOE_COLD_WAKE="0"
  fi
}

ensure_node_ownership() {
  local target="$1"
  if [[ "$(id -u)" -eq 0 ]] && id node >/dev/null 2>&1; then
    chown node:node "${target}" 2>/dev/null || true
  fi
}

init_project_home() {
  local spec="$1"
  local project_id=""
  local p_uid=""
  local p_gid=""

  IFS=':' read -r project_id p_uid p_gid <<< "${spec}"
  if [[ -z "${project_id}" ]]; then
    return 0
  fi
  if [[ ! "${project_id}" =~ ^[a-zA-Z0-9._-]+$ ]]; then
    log "WARN" "Skipping invalid project ID in NOE_PROJECT_UID_HOMES: ${project_id}"
    return 0
  fi

  local project_dir="${NOE_HOME}/.noe/projects/${project_id}"
  mkdir -p \
    "${project_dir}" \
    "${project_dir}/worktrees" \
    "${project_dir}/.caches" \
    "${project_dir}/.config" \
    "${project_dir}/.local/share" \
    "${project_dir}/.providers/claude" \
    "${project_dir}/.providers/codex" \
    "${project_dir}/.providers/opencode" \
    "${project_dir}/.providers/pi" \
    "${project_dir}/.providers/antigravity"

  if [[ -d "${NOE_DEFAULTS_DIR}/project-skeleton" ]]; then
    cp -rn "${NOE_DEFAULTS_DIR}/project-skeleton/." "${project_dir}/" 2>/dev/null || true
  fi

  chmod 0700 "${project_dir}" "${project_dir}/.providers" \
    "${project_dir}/.providers/claude" \
    "${project_dir}/.providers/codex" \
    "${project_dir}/.providers/opencode" \
    "${project_dir}/.providers/pi" \
    "${project_dir}/.providers/antigravity"

  if [[ "$(id -u)" -eq 0 && -n "${p_uid}" ]]; then
    if [[ ! "${p_uid}" =~ ^[0-9]+$ ]]; then
      log "WARN" "Skipping chown for project ${project_id}: non-numeric uid '${p_uid}'"
      return 0
    fi
    if [[ -z "${p_gid}" ]]; then
      p_gid="${p_uid}"
    elif [[ ! "${p_gid}" =~ ^[0-9]+$ ]]; then
      log "WARN" "Invalid gid '${p_gid}' for project ${project_id}; defaulting to uid"
      p_gid="${p_uid}"
    fi
    chown "${p_uid}:${p_gid}" "${project_dir}" \
      "${project_dir}/worktrees" \
      "${project_dir}/.caches" \
      "${project_dir}/.config" \
      "${project_dir}/.local" \
      "${project_dir}/.local/share" \
      "${project_dir}/.providers" \
      "${project_dir}/.providers/claude" \
      "${project_dir}/.providers/codex" \
      "${project_dir}/.providers/opencode" \
      "${project_dir}/.providers/pi" \
      "${project_dir}/.providers/antigravity"
  fi
}

seed_playwright_browsers() {
  if [[ ! -d "${NOE_PLAYWRIGHT_DEFAULTS_DIR}" ]]; then
    return 0
  fi
  if [[ -z "$(ls -A "${NOE_PLAYWRIGHT_DEFAULTS_DIR}" 2>/dev/null || true)" ]]; then
    return 0
  fi

  mkdir -p "${PLAYWRIGHT_BROWSERS_PATH}"
  ensure_node_ownership "${PLAYWRIGHT_BROWSERS_PATH}"
  if [[ -n "$(ls -A "${PLAYWRIGHT_BROWSERS_PATH}" 2>/dev/null || true)" ]]; then
    return 0
  fi

  if [[ "${NOE_PLAYWRIGHT_SEED_MODE}" == "symlink" ]]; then
    log "INFO" "Symlinking Playwright browsers from ${NOE_PLAYWRIGHT_DEFAULTS_DIR} into ${PLAYWRIGHT_BROWSERS_PATH}"
    local entry
    for entry in "${NOE_PLAYWRIGHT_DEFAULTS_DIR}"/*; do
      [[ -e "${entry}" ]] || continue
      ln -snf "${entry}" "${PLAYWRIGHT_BROWSERS_PATH}/$(basename "${entry}")"
    done
    return 0
  fi

  log "INFO" "Seeding Playwright browsers into persistent disk: ${PLAYWRIGHT_BROWSERS_PATH}"
  cp -a "${NOE_PLAYWRIGHT_DEFAULTS_DIR}/." "${PLAYWRIGHT_BROWSERS_PATH}/"
}

run_home_migrations() {
  local target_version="1"
  if [[ -f "${NOE_DEFAULTS_DIR}/VERSION" ]]; then
    target_version="$(tr -d '[:space:]' < "${NOE_DEFAULTS_DIR}/VERSION")"
  fi

  local version_file="${NOE_HOME}/.noe/home-schema-version"
  local applied_file="${NOE_HOME}/.noe/applied-migrations"
  local current_version="0"
  if [[ -f "${version_file}" ]]; then
    current_version="$(tr -d '[:space:]' < "${version_file}")"
  fi
  touch "${applied_file}"
  ensure_node_ownership "${applied_file}"

  if [[ -d "${NOE_MIGRATIONS_DIR}" ]]; then
    local mig
    local mig_name
    for mig in "${NOE_MIGRATIONS_DIR}"/*.sh; do
      [[ -f "${mig}" ]] || continue
      mig_name="$(basename "${mig}")"
      if grep -Fxq "${mig_name}" "${applied_file}"; then
        continue
      fi
      log "INFO" "Applying home migration ${mig_name} (${current_version} -> ${target_version})"
      NOE_HOME="${NOE_HOME}" \
      NOE_DEFAULTS_DIR="${NOE_DEFAULTS_DIR}" \
      NOE_FROM_VERSION="${current_version}" \
      NOE_TO_VERSION="${target_version}" \
        bash "${mig}"
      printf '%s\n' "${mig_name}" >> "${applied_file}"
    done
  fi

  if [[ "${current_version}" != "${target_version}" ]]; then
    local tmp_ver
    tmp_ver="$(mktemp "${NOE_HOME}/.noe/.home-schema-version.XXXXXX")"
    printf '%s\n' "${target_version}" > "${tmp_ver}"
    mv -f "${tmp_ver}" "${version_file}"
    ensure_node_ownership "${version_file}"
    log "INFO" "Updated home schema version stamp: ${current_version} -> ${target_version}"
  fi
}

init_persistent_home() {
  mkdir -p \
    "${NOE_HOME}" \
    "${NOE_HOME}/repos" \
    "${NOE_HOME}/worktrees" \
    "${NOE_HOME}/.caches" \
    "${NOE_HOME}/.caches/dotnet" \
    "${NOE_HOME}/.caches/nuget" \
    "${NOE_HOME}/.caches/go" \
    "${NOE_HOME}/.caches/go-build" \
    "${NOE_HOME}/.caches/npm" \
    "${NOE_HOME}/.caches/pnpm" \
    "${NOE_HOME}/.caches/uv" \
    "${NOE_HOME}/.caches/pip" \
    "${NOE_HOME}/.caches/tmp" \
    "${NOE_HOME}/.noe" \
    "${NOE_HOME}/.noe/state" \
    "${NOE_HOME}/.noe/logs" \
    "${NOE_HOME}/.noe/projects" \
    "${NOE_NETBIRD_STATE_DIR}"

  chmod 0700 "${NOE_NETBIRD_STATE_DIR}" "${NOE_HOME}/.noe/projects"

  ensure_node_ownership "${NOE_HOME}"
  ensure_node_ownership "${NOE_HOME}/repos"
  ensure_node_ownership "${NOE_HOME}/worktrees"
  ensure_node_ownership "${NOE_HOME}/.caches"
  ensure_node_ownership "${NOE_HOME}/.caches/dotnet"
  ensure_node_ownership "${NOE_HOME}/.caches/nuget"
  ensure_node_ownership "${NOE_HOME}/.caches/go"
  ensure_node_ownership "${NOE_HOME}/.caches/go-build"
  ensure_node_ownership "${NOE_HOME}/.caches/npm"
  ensure_node_ownership "${NOE_HOME}/.caches/pnpm"
  ensure_node_ownership "${NOE_HOME}/.caches/uv"
  ensure_node_ownership "${NOE_HOME}/.caches/pip"
  ensure_node_ownership "${NOE_HOME}/.caches/tmp"
  ensure_node_ownership "${NOE_HOME}/.noe"
  ensure_node_ownership "${NOE_HOME}/.noe/state"
  ensure_node_ownership "${NOE_HOME}/.noe/logs"
  ensure_node_ownership "${NOE_HOME}/.noe/projects"
  ensure_node_ownership "${NOE_NETBIRD_STATE_DIR}"

  if command -v dockerd >/dev/null 2>&1; then
    mkdir -p "${DOCKER_DATA_ROOT}" "${DOCKER_DATA_ROOT}/containerd"
  fi

  # Seed credential-free home skeleton defaults without overwriting existing user state.
  if [[ -f "${NOE_DEFAULTS_DIR}/.gitconfig.template" && ! -e "${NOE_HOME}/.gitconfig" ]]; then
    cp -n "${NOE_DEFAULTS_DIR}/.gitconfig.template" "${NOE_HOME}/.gitconfig"
    ensure_node_ownership "${NOE_HOME}/.gitconfig"
  fi

  if [[ -f "${NOE_DEFAULTS_DIR}/.bashrc.noe" ]]; then
    cp -f "${NOE_DEFAULTS_DIR}/.bashrc.noe" "${NOE_HOME}/.bashrc.noe"
    ensure_node_ownership "${NOE_HOME}/.bashrc.noe"
    local bashrc="${NOE_HOME}/.bashrc"
    touch "${bashrc}"
    # shellcheck disable=SC2016 # literal ${HOME} written to .bashrc for runtime expansion
    if ! grep -Fq 'source "${HOME}/.bashrc.noe"' "${bashrc}" 2>/dev/null; then
      # shellcheck disable=SC2016 # literal ${HOME} written to .bashrc for runtime expansion
      printf '\n# Noe toolchain environment\n[ -f "${HOME}/.bashrc.noe" ] && source "${HOME}/.bashrc.noe"\n' >> "${bashrc}"
    fi
    ensure_node_ownership "${bashrc}"
  fi

  # Initialize any configured per-project UID home skeletons.
  if [[ -n "${NOE_PROJECT_UID_HOMES:-}" ]]; then
    local normalized="${NOE_PROJECT_UID_HOMES//,/ }"
    local spec
    for spec in ${normalized}; do
      init_project_home "${spec}"
    done
  fi

  seed_playwright_browsers
  run_home_migrations
}

write_boot_marker() {
  local marker="${NOE_HOME}/.noe/state/last-boot.json"
  local tmp_marker
  tmp_marker="$(mktemp "${NOE_HOME}/.noe/state/.last-boot.XXXXXX")"
  local schema_ver="0"
  if [[ -f "${NOE_HOME}/.noe/home-schema-version" ]]; then
    schema_ver="$(tr -d '[:space:]' < "${NOE_HOME}/.noe/home-schema-version")"
  fi
  local ts
  ts="$(date -u +'%Y-%m-%dT%H:%M:%SZ')"

  printf '{"timestamp":"%s","wakeMode":"%s","runtimeType":"%s","homeSchemaVersion":"%s","netbirdMode":"%s","port":%s}\n' \
    "${ts}" "${NOE_WAKE_MODE}" "${NOE_RUNTIME_TYPE}" "${schema_ver}" "${NOE_NETBIRD_MODE_ACTIVE:-disabled}" "${NOE_PORT}" \
    > "${tmp_marker}"
  mv -f "${tmp_marker}" "${marker}"
  ensure_node_ownership "${marker}"
}

start_dockerd_if_enabled() {
  if ! command -v dockerd >/dev/null 2>&1; then
    return 0
  fi
  case "${NOE_ENABLE_DOCKERD}" in
    false|0|off)
      log "INFO" "dockerd disabled via NOE_ENABLE_DOCKERD=${NOE_ENABLE_DOCKERD}"
      return 0
      ;;
    auto)
      if [[ "${NOE_RUNTIME_TYPE}" != "vm" ]]; then
        return 0
      fi
      ;;
    true|1|on)
      ;;
    *)
      log "WARN" "Unknown NOE_ENABLE_DOCKERD='${NOE_ENABLE_DOCKERD}'; skipping dockerd"
      return 0
      ;;
  esac

  if [[ "$(id -u)" -ne 0 ]]; then
    log "WARN" "Cannot start dockerd as non-root uid=$(id -u); skipping"
    return 0
  fi
  if [[ ! -f "${DOCKER_CONFIG_FILE}" ]]; then
    log "ERROR" "Missing docker daemon config: ${DOCKER_CONFIG_FILE}"
    return 1
  fi

  mkdir -p "${DOCKER_DATA_ROOT}" "${DOCKER_DATA_ROOT}/containerd" /var/run
  log "INFO" "Starting dockerd with config=${DOCKER_CONFIG_FILE} data-root=${DOCKER_DATA_ROOT}"
  dockerd --config-file "${DOCKER_CONFIG_FILE}" >> "${NOE_HOME}/.noe/logs/dockerd.log" 2>&1 &
  DOCKERD_PID=$!

  local elapsed=0
  while (( elapsed < 15 )); do
    if [[ -S /var/run/docker.sock ]]; then
      log "INFO" "dockerd ready (pid=${DOCKERD_PID})"
      return 0
    fi
    if ! kill -0 "${DOCKERD_PID}" 2>/dev/null; then
      log "WARN" "dockerd exited prematurely; see ${NOE_HOME}/.noe/logs/dockerd.log"
      DOCKERD_PID=""
      return 0
    fi
    sleep 1
    elapsed=$((elapsed + 1))
  done

  log "WARN" "dockerd socket not ready after 15s; continuing startup so livez stays responsive"
}

resolve_netbird_mode() {
  case "${NOE_NETBIRD_MODE}" in
    disabled|false|0|off)
      printf 'disabled'
      ;;
    netstack)
      printf 'netstack'
      ;;
    tun)
      printf 'tun'
      ;;
    auto)
      if [[ -c /dev/net/tun && -r /dev/net/tun && -w /dev/net/tun ]]; then
        printf 'tun'
      else
        printf 'netstack'
      fi
      ;;
    *)
      log "WARN" "Unknown NOE_NETBIRD_MODE='${NOE_NETBIRD_MODE}'; defaulting to auto"
      if [[ -c /dev/net/tun && -r /dev/net/tun && -w /dev/net/tun ]]; then
        printf 'tun'
      else
        printf 'netstack'
      fi
      ;;
  esac
}

wait_for_netbird_socket() {
  local sock_path="$1"
  local elapsed=0
  while (( elapsed < NOE_NETBIRD_WAIT_SECONDS )); do
    if [[ -S "${sock_path}" ]]; then
      return 0
    fi
    if [[ -n "${NETBIRD_PID}" ]] && ! kill -0 "${NETBIRD_PID}" 2>/dev/null; then
      return 1
    fi
    sleep 1
    elapsed=$((elapsed + 1))
  done
  return 1
}

start_netbird() {
  local mode
  mode="$(resolve_netbird_mode)"
  export NOE_NETBIRD_MODE_ACTIVE="${mode}"

  if [[ "${mode}" == "disabled" ]]; then
    log "INFO" "NetBird disabled via NOE_NETBIRD_MODE"
    return 0
  fi

  if ! command -v netbird >/dev/null 2>&1; then
    log "WARN" "netbird binary not found; continuing without mesh daemon"
    export NOE_NETBIRD_MODE_ACTIVE="unavailable"
    return 0
  fi

  local nb_config="${NOE_NETBIRD_STATE_DIR}/config.json"
  local nb_sock="${NOE_NETBIRD_STATE_DIR}/netbird.sock"
  local nb_log="${NOE_NETBIRD_STATE_DIR}/netbird.log"
  local nb_daemon_addr="unix://${nb_sock}"

  local has_identity=0
  if [[ -s "${nb_config}" ]]; then
    has_identity=1
  fi

  local setup_key_file=""
  if [[ -n "${NOE_NETBIRD_SETUP_KEY_FILE:-}" && -r "${NOE_NETBIRD_SETUP_KEY_FILE}" ]]; then
    setup_key_file="${NOE_NETBIRD_SETUP_KEY_FILE}"
  elif [[ -n "${NOE_NETBIRD_SETUP_KEY:-}" ]]; then
    TEMP_KEY_FILE="$(mktemp "${NOE_NETBIRD_STATE_DIR}/.setup-key.XXXXXX")"
    chmod 0600 "${TEMP_KEY_FILE}"
    printf '%s' "${NOE_NETBIRD_SETUP_KEY}" > "${TEMP_KEY_FILE}"
    setup_key_file="${TEMP_KEY_FILE}"
  fi

  if (( has_identity == 0 )) && [[ -z "${setup_key_file}" ]]; then
    log "INFO" "No persisted NetBird identity or setup key found; deferring enrollment (Agent 37 inbound alternate active on port ${NOE_PORT})"
    cleanup_temp_key
    export NOE_NETBIRD_MODE_ACTIVE="unconfigured"
    return 0
  fi

  export NB_CONFIG="${nb_config}"
  export NB_DAEMON_ADDR="${nb_daemon_addr}"
  export NB_LOG_FILE="${nb_log}"
  export NB_STATE_DIR="${NOE_NETBIRD_STATE_DIR}"

  if [[ "${mode}" == "netstack" ]]; then
    export NB_USE_NETSTACK_MODE="true"
    export NB_SOCKS5_LISTENER_ADDR="${NOE_NETBIRD_SOCKS5_ADDR}"
    export NOE_NETBIRD_SOCKS5_ADDR
    log "INFO" "Starting NetBird in userspace netstack mode (socks5=${NOE_NETBIRD_SOCKS5_ADDR}, state=${NOE_NETBIRD_STATE_DIR})"
  else
    export NB_USE_NETSTACK_MODE="false"
    log "INFO" "Starting NetBird in kernel TUN mode (state=${NOE_NETBIRD_STATE_DIR})"
  fi

  netbird service run \
    --config "${nb_config}" \
    --daemon-addr "${nb_daemon_addr}" \
    --log-file "${nb_log}" \
    >> "${NOE_HOME}/.noe/logs/netbird-service.log" 2>&1 &
  NETBIRD_PID=$!

  if ! wait_for_netbird_socket "${nb_sock}"; then
    log "WARN" "NetBird daemon socket not ready within ${NOE_NETBIRD_WAIT_SECONDS}s; continuing so livez stays responsive"
    cleanup_temp_key
    return 0
  fi

  if (( has_identity == 1 )); then
    log "INFO" "Reconnecting existing non-ephemeral NetBird identity from ${nb_config}"
    if ! netbird up --daemon-addr "${nb_daemon_addr}" --config "${nb_config}" >> "${NOE_HOME}/.noe/logs/netbird-up.log" 2>&1; then
      log "WARN" "netbird up returned non-zero while reconnecting; see ${NOE_HOME}/.noe/logs/netbird-up.log"
    fi
  else
    log "INFO" "Enrolling new non-ephemeral NetBird identity persisted at ${nb_config}"
    local up_args=(
      --daemon-addr "${nb_daemon_addr}"
      --config "${nb_config}"
      --setup-key-file "${setup_key_file}"
    )
    if [[ -n "${NOE_NETBIRD_MANAGEMENT_URL:-}" ]]; then
      up_args+=(--management-url "${NOE_NETBIRD_MANAGEMENT_URL}")
    fi
    if [[ -n "${NOE_NETBIRD_HOSTNAME:-}" ]]; then
      up_args+=(--hostname "${NOE_NETBIRD_HOSTNAME}")
    fi
    if ! netbird up "${up_args[@]}" >> "${NOE_HOME}/.noe/logs/netbird-up.log" 2>&1; then
      log "WARN" "netbird up returned non-zero during enrollment; see ${NOE_HOME}/.noe/logs/netbird-up.log"
    fi
  fi

  # Remove ephemeral copy of setup key from disk and env once passed to netbird.
  cleanup_temp_key
  unset NOE_NETBIRD_SETUP_KEY NB_SETUP_KEY
}

main() {
  if is_builder_mode "$@"; then
    run_builder_mode
    exit $?
  fi

  trap 'handle_signal SIGTERM' TERM
  trap 'handle_signal SIGINT' INT
  trap 'shutdown_children' EXIT

  validate_port
  detect_cold_wake
  init_persistent_home
  start_dockerd_if_enabled
  start_netbird
  write_boot_marker

  if [[ ! -x "${NOE_BIN}" ]]; then
    log "ERROR" "Noe binary not found or not executable at ${NOE_BIN}"
    exit 127
  fi

  local noe_args=("--role" "${NOE_ROLE}" "--port" "${NOE_PORT}")
  if [[ "$#" -gt 0 ]]; then
    noe_args+=("$@")
  fi

  cd "${NOE_HOME}" || exit 1
  log "INFO" "Launching ${NOE_BIN} ${noe_args[*]} (wake_mode=${NOE_WAKE_MODE}, runtime=${NOE_RUNTIME_TYPE})"

  if [[ -n "${NOE_RUN_AS_USER}" && "$(id -u)" -eq 0 && "${NOE_RUN_AS_USER}" != "root" ]]; then
    if command -v runuser >/dev/null 2>&1; then
      runuser -u "${NOE_RUN_AS_USER}" -- env HOME="${NOE_HOME}" "${NOE_BIN}" "${noe_args[@]}" &
    elif command -v su >/dev/null 2>&1; then
      su -s /bin/bash "${NOE_RUN_AS_USER}" -c 'exec "$@"' -- _ env HOME="${NOE_HOME}" "${NOE_BIN}" "${noe_args[@]}" &
    else
      log "ERROR" "Neither runuser nor su available to run as ${NOE_RUN_AS_USER}"
      exit 1
    fi
  else
    "${NOE_BIN}" "${noe_args[@]}" &
  fi
  NOE_PID=$!

  local rc=0
  while kill -0 "${NOE_PID}" 2>/dev/null; do
    wait "${NOE_PID}" || rc=$?
  done

  log "INFO" "noe exited with status ${rc}"
  NOE_PID=""
  shutdown_children
  exit "${rc}"
}

main "$@"
