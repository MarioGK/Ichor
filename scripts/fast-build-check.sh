#!/usr/bin/env bash
# Fast static validation for docker/noe-brain.Containerfile.
# Ensures layer-cached restore paths, non-root runtime user, healthcheck,
# ReadyToRun publish settings, and ENTRYPOINT CLI flags stay in sync with the repo.

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
CONTAINERFILE="${REPO_ROOT}/docker/noe-brain.Containerfile"
UP_COMMANDS_CS="${REPO_ROOT}/src/Noe.Host/Cli/Core/UpDownStatusCommands.cs"

failures=0

pass() {
  printf '[PASS] %s\n' "$1"
}

fail() {
  printf '[FAIL] %s\n' "$1" >&2
  failures=$((failures + 1))
}

require_pattern() {
  local label="$1"
  local pattern="$2"
  local file="$3"
  if grep -Eq -- "${pattern}" "${file}"; then
    pass "${label}"
  else
    fail "${label} (missing pattern: ${pattern})"
  fi
}

if [[ ! -f "${CONTAINERFILE}" ]]; then
  fail "Containerfile exists: docker/noe-brain.Containerfile not found"
  exit 1
fi
pass "Containerfile exists: docker/noe-brain.Containerfile"

# 1. Build args and multi-stage settings
require_pattern "SDK_IMAGE build arg declared" '^ARG SDK_IMAGE=' "${CONTAINERFILE}"
require_pattern "RUNTIME_IMAGE build arg declared" '^ARG RUNTIME_IMAGE=' "${CONTAINERFILE}"
require_pattern "NOE_BUILD_VERSION build arg declared" '^ARG NOE_BUILD_VERSION=' "${CONTAINERFILE}"
require_pattern "NOE_BUILD_VERSION exported to runtime ENV" '^ENV NOE_BUILD_VERSION=\$\{NOE_BUILD_VERSION\}' "${CONTAINERFILE}"
require_pattern "ASPNETCORE_URLS set to http://0.0.0.0:8080" '^ENV ASPNETCORE_URLS=http://0\.0\.0\.0:8080$' "${CONTAINERFILE}"
require_pattern "NOE_DATA_DIR set to /data" '^ENV NOE_DATA_DIR=/data$' "${CONTAINERFILE}"

# 2. Restore / Publish layer hygiene
require_pattern "Restore layer runs dotnet restore for linux-x64" 'dotnet restore src/Noe\.Host/Noe\.Host\.csproj -r linux-x64' "${CONTAINERFILE}"
require_pattern "Publish uses --no-restore" '--no-restore' "${CONTAINERFILE}"
require_pattern "Publish uses --no-self-contained" '--no-self-contained' "${CONTAINERFILE}"
require_pattern "Publish enables PublishReadyToRun=true" 'PublishReadyToRun=true' "${CONTAINERFILE}"
require_pattern "Publish stamps the host with NOE_BUILD_VERSION" 'NoeBuildVersion="\$\{NOE_BUILD_VERSION\}"' "${CONTAINERFILE}"
if sed -n '/^FROM base AS runtime$/,$p' "${CONTAINERFILE}" | grep -Eq '^(RUN|USER|WORKDIR|ENTRYPOINT|HEALTHCHECK|VOLUME|EXPOSE|STOPSIGNAL) '; then
  fail "Runtime stage must only add /app and the version: scripts/push-image.py replaces it in CI"
else
  pass "Runtime stage only adds the application and its version to the base"
fi

restore_line="$(grep -nE 'dotnet restore src/Noe\.Host/Noe\.Host\.csproj' "${CONTAINERFILE}" | head -n 1 | cut -d: -f1 || true)"
copy_src_line="$(grep -nE '^COPY src/ \./src/$' "${CONTAINERFILE}" | head -n 1 | cut -d: -f1 || true)"
if [[ -n "${restore_line}" && -n "${copy_src_line}" && "${restore_line}" -lt "${copy_src_line}" ]]; then
  pass "Restore layer precedes full COPY src/ (line ${restore_line} < line ${copy_src_line})"
else
  fail "Restore layer must precede 'COPY src/ ./src/' for incremental caching"
fi

# 3. Runtime stage hardening & healthcheck
require_pattern "Runtime runs as USER 1654:1654" '^USER 1654:1654$' "${CONTAINERFILE}"
require_pattern "Runtime WORKDIR /app" '^WORKDIR /app$' "${CONTAINERFILE}"
require_pattern "Runtime EXPOSE 8080" '^EXPOSE 8080$' "${CONTAINERFILE}"
require_pattern "HEALTHCHECK instruction present" '^HEALTHCHECK ' "${CONTAINERFILE}"
require_pattern "HEALTHCHECK probes /_noe/livez on 127.0.0.1:8080" '^[[:space:]]*CMD[[:space:]]+curl[[:space:]].*http://127\.0\.0\.1:8080/_noe/livez' "${CONTAINERFILE}"
require_pattern "Image contains docker/brain-entrypoint.sh" '^COPY --chmod=0755 docker/brain-entrypoint\.sh /app/entrypoint\.sh$' "${CONTAINERFILE}"
require_pattern "Entrypoint sources /secrets/noe-brain.env" '^[[:space:]]*\. /secrets/noe-brain\.env$' "${REPO_ROOT}/docker/brain-entrypoint.sh"
# shellcheck disable=SC2016
require_pattern "Entrypoint invokes noe up" '^exec "\$app/noe" up --bind 0\.0\.0\.0 --port 8080 --data-dir /data' "${REPO_ROOT}/docker/brain-entrypoint.sh"
require_pattern "ENTRYPOINT runs /app/entrypoint.sh" '^ENTRYPOINT \["/app/entrypoint\.sh"\]$' "${CONTAINERFILE}"

# 4. Verify every file copied in the restore layer exists in the repo, and every
#    src/**/*.csproj is covered by the restore layer.
declare -A copied_csprojs=()
copied_descriptor_count=0
copied_csproj_count=0
missing_files=0

while IFS= read -r line; do
  # Only inspect COPY instructions before `COPY src/ ./src/`
  if [[ "${line}" == "COPY src/ ./src/" ]]; then
    break
  fi
  [[ "${line}" =~ ^COPY[[:space:]] ]] || continue

  # Tokenize COPY arguments; last token is the destination directory.
  read -r -a tokens <<< "${line}"
  token_count="${#tokens[@]}"
  if (( token_count < 3 )); then
    continue
  fi

  for (( i = 1; i < token_count - 1; i++ )); do
    src_path="${tokens[i]}"
    # Skip COPY flags such as --from=... or --chown=...
    [[ "${src_path}" == --* ]] && continue

    copied_descriptor_count=$((copied_descriptor_count + 1))
    if [[ ! -f "${REPO_ROOT}/${src_path}" ]]; then
      fail "Restore-layer COPY source missing in repo: ${src_path}"
      missing_files=$((missing_files + 1))
    fi

    if [[ "${src_path}" == *.csproj ]]; then
      copied_csprojs["${src_path}"]=1
      copied_csproj_count=$((copied_csproj_count + 1))
    fi
  done
done < "${CONTAINERFILE}"

if (( copied_csproj_count == 0 )); then
  fail "No .csproj files found in restore layer COPY statements"
elif (( missing_files == 0 )); then
  pass "All ${copied_descriptor_count} restore-layer COPY sources (${copied_csproj_count} .csproj files) exist in repo"
fi

# Verify no src/**/*.csproj was omitted from the restore layer.
missing_from_containerfile=0
while IFS= read -r repo_csproj; do
  rel_path="${repo_csproj#"${REPO_ROOT}/"}"
  if [[ -z "${copied_csprojs["${rel_path}"]:-}" ]]; then
    fail "Repo project missing from restore layer: ${rel_path}"
    missing_from_containerfile=$((missing_from_containerfile + 1))
  fi
done < <(find "${REPO_ROOT}/src" -type f -name '*.csproj' | sort)

if (( missing_from_containerfile == 0 )); then
  pass "Every src/**/*.csproj in repo is copied in the restore layer"
fi

# 5. Cross-check ENTRYPOINT flags against src/Noe.Host/Cli/Core/UpDownStatusCommands.cs
if [[ -f "${UP_COMMANDS_CS}" ]]; then
  for flag in bind port data-dir; do
    if grep -qF "\"${flag}=\"" "${UP_COMMANDS_CS}"; then
      pass "CLI flag --${flag} verified in UpDownStatusCommands.cs"
    else
      fail "CLI flag --${flag} not found in ${UP_COMMANDS_CS}"
    fi
  done
else
  fail "Unable to verify CLI flags: missing ${UP_COMMANDS_CS}"
fi

if (( failures > 0 )); then
  printf '\nfast-build-check FAILED with %d error(s).\n' "${failures}" >&2
  exit 1
fi

printf '\nfast-build-check PASSED (all checks green).\n'
