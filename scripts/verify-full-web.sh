#!/usr/bin/env bash
set -euo pipefail

# Verify architectural, static, compliance, build, and test invariants of the
# Noe Blazor SSR + SignalR web platform.
#
# Usage:
#   scripts/verify-full-web.sh [--quick] [--strict-no-datastar] [--strict-pwa] [--all-tests]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

MODE="full"
STRICT_NO_DATASTAR="false"
STRICT_PWA="false"
ALL_TESTS="false"
NO_BUILD="false"

PASS_COUNT=0
FAIL_COUNT=0
SKIP_COUNT=0

usage() {
  cat <<'EOF'
Usage:
  scripts/verify-full-web.sh [OPTIONS]

Options:
  --quick                Run all static/compliance checks + solution build (skip Release build and dotnet test)
  --no-build             Run static/compliance checks only (skip dotnet build and dotnet test)
  --strict-no-datastar   Fail if any datastar, data-on:, data-bind, data-signals, or /sse/app remains in src/
  --strict-pwa           Require icon-192.png and icon-512.png to exist under src/Noe.Web/wwwroot
  --all-tests            In full mode, also run LoadTests, E2E, and SandboxSmokeTests
  -h, --help             Show this help message
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --quick)
      MODE="quick"
      shift
      ;;
    --no-build)
      NO_BUILD="true"
      shift
      ;;
    --strict-no-datastar)
      STRICT_NO_DATASTAR="true"
      shift
      ;;
    --strict-pwa)
      STRICT_PWA="true"
      shift
      ;;
    --all-tests)
      ALL_TESTS="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

log_pass() {
  PASS_COUNT=$((PASS_COUNT + 1))
  printf '[PASS] %s\n' "$1"
}

log_fail() {
  FAIL_COUNT=$((FAIL_COUNT + 1))
  printf '[FAIL] %s\n' "$1" >&2
}

log_skip() {
  SKIP_COUNT=$((SKIP_COUNT + 1))
  printf '[SKIP] %s\n' "$1"
}

require_cmd() {
  local cmd="$1"
  if ! command -v "$cmd" >/dev/null 2>&1; then
    log_fail "Required tool not found in PATH: $cmd"
    return 1
  fi
  return 0
}

# 1. Upstream CodeAlta immutability check
check_upstream_codealta() {
  if [ ! -d "src/upstream/codealta" ]; then
    log_fail "src/upstream/codealta directory is missing"
    return 1
  fi
  local dirty
  if ! dirty="$(git status --porcelain -- src/upstream/codealta)"; then
    log_fail "git status failed for src/upstream/codealta"
    return 1
  fi
  if [ -n "$dirty" ]; then
    log_fail "src/upstream/codealta has git modifications:"
    printf '%s\n' "$dirty" >&2
    return 1
  fi
  log_pass "src/upstream/codealta is clean (0 git modifications)"
}

# 2. Desktop and NeoAstra removal check
check_no_desktop_or_neoastra() {
  local ok="true"
  if [ -e "src/Noe.Desktop" ]; then
    log_fail "src/Noe.Desktop must not exist"
    ok="false"
  fi
  if [ ! -f "Directory.Packages.props" ]; then
    log_fail "Directory.Packages.props is missing"
    ok="false"
  elif grep -qi 'NeoAstra' Directory.Packages.props; then
    log_fail "NeoAstra reference found in Directory.Packages.props"
    grep -ni 'NeoAstra' Directory.Packages.props >&2 || true
    ok="false"
  fi
  if [ ! -f "Noe.slnx" ]; then
    log_fail "Noe.slnx is missing"
    ok="false"
  elif grep -qi 'NeoAstra' Noe.slnx; then
    log_fail "NeoAstra reference found in Noe.slnx"
    grep -ni 'NeoAstra' Noe.slnx >&2 || true
    ok="false"
  fi
  if [ "$ok" = "true" ]; then
    log_pass "No src/Noe.Desktop and no NeoAstra in Directory.Packages.props or Noe.slnx"
    return 0
  fi
  return 1
}

# 3. Strict post-Wave-2 Datastar removal check
check_strict_no_datastar() {
  if [ "$STRICT_NO_DATASTAR" != "true" ]; then
    log_skip "Strict no-Datastar check (pass --strict-no-datastar to enforce)"
    return 0
  fi

  local file_hits=""
  local content_hits=""
  # Match any casing of "datastar" except C# identifiers like dataStart/_singleDataStart,
  # plus Datastar HTML attributes and the legacy /sse/app endpoint.
  local pattern='([dD][aA][tT][aA][sS][tT][aA][rR]([^t]|$)|data-on:|data-bind|data-signals|/sse/app)'

  file_hits="$(find src -not -path '*/bin/*' -not -path '*/obj/*' -not -path '*/.git/*' -iname '*datastar*' | sort || true)"

  local search_rc=0
  if command -v rg >/dev/null 2>&1; then
    content_hits="$(rg -n --no-heading --glob '!**/bin/**' --glob '!**/obj/**' --glob '!**/.git/**' -e "$pattern" src)" || search_rc=$?
  else
    content_hits="$(grep -rnI --exclude-dir=bin --exclude-dir=obj --exclude-dir=.git -E "$pattern" src)" || search_rc=$?
  fi
  if [ "$search_rc" -gt 1 ]; then
    log_fail "Strict no-Datastar search failed with exit code $search_rc"
    return 1
  fi

  if [ -n "$file_hits" ] || [ -n "$content_hits" ]; then
    local file_count=0
    local line_count=0
    if [ -n "$file_hits" ]; then
      file_count="$(printf '%s\n' "$file_hits" | wc -l | tr -d ' ')"
    fi
    if [ -n "$content_hits" ]; then
      line_count="$(printf '%s\n' "$content_hits" | wc -l | tr -d ' ')"
    fi
    log_fail "Datastar remnants found in src/ ($file_count file name(s), $line_count matching line(s))"
    if [ -n "$file_hits" ]; then
      printf '  Files:\n' >&2
      printf '%s\n' "$file_hits" | head -n 20 | sed 's/^/    /' >&2
    fi
    if [ -n "$content_hits" ]; then
      printf '  Matches (first 25):\n' >&2
      printf '%s\n' "$content_hits" | head -n 25 | sed 's/^/    /' >&2
    fi
    return 1
  fi

  log_pass "Strict no-Datastar check: 0 remnants in src/"
}

# 4. JavaScript syntax validation (node --check)
check_js_syntax() {
  require_cmd node || return 1

  local js_files=()
  local file
  while IFS= read -r file; do
    [ -n "$file" ] && js_files+=("$file")
  done < <(find src/Noe.Web/wwwroot/js -type f -name '*.js' 2>/dev/null | sort)

  if [ "${#js_files[@]}" -eq 0 ]; then
    log_fail "No JavaScript files found under src/Noe.Web/wwwroot/js/"
    return 1
  fi

  if [ ! -f "src/Noe.Web/wwwroot/sw.js" ]; then
    log_fail "src/Noe.Web/wwwroot/sw.js is missing"
    return 1
  fi
  js_files+=("src/Noe.Web/wwwroot/sw.js")

  local failures=0
  for file in "${js_files[@]}"; do
    if ! node --check "$file" >/dev/null 2>&1; then
      log_fail "JS syntax check failed: $file"
      node --check "$file" >&2 || true
      failures=$((failures + 1))
    fi
  done

  if [ "$failures" -gt 0 ]; then
    return 1
  fi
  log_pass "JS syntax valid (node --check passed on ${#js_files[@]} files including sw.js)"
}

# 5. PWA manifest JSON and optional strict PNG icon check
check_pwa_manifest() {
  require_cmd python3 || return 1

  local manifest="src/Noe.Web/wwwroot/manifest.webmanifest"
  if [ ! -f "$manifest" ]; then
    log_fail "PWA manifest not found: $manifest"
    return 1
  fi

  if ! python3 - "$manifest" "src/Noe.Web/wwwroot" <<'PY'
import json
import os
import sys

manifest_path, wwwroot = sys.argv[1], sys.argv[2]
try:
    with open(manifest_path, "r", encoding="utf-8") as fh:
        data = json.load(fh)
except Exception as exc:
    print(f"Invalid JSON in {manifest_path}: {exc}", file=sys.stderr)
    sys.exit(1)

if not isinstance(data, dict):
    print(f"{manifest_path}: root must be a JSON object", file=sys.stderr)
    sys.exit(1)

for key in ("name", "start_url", "display"):
    val = data.get(key)
    if not isinstance(val, str) or not val.strip():
        print(f"{manifest_path}: missing or empty required field '{key}'", file=sys.stderr)
        sys.exit(1)

icons = data.get("icons")
if not isinstance(icons, list) or len(icons) == 0:
    print(f"{manifest_path}: 'icons' must be a non-empty array", file=sys.stderr)
    sys.exit(1)

for idx, icon in enumerate(icons):
    if not isinstance(icon, dict) or not isinstance(icon.get("src"), str) or not icon["src"].strip():
        print(f"{manifest_path}: icons[{idx}] missing valid 'src'", file=sys.stderr)
        sys.exit(1)
    src = icon["src"].split("?", 1)[0].split("#", 1)[0]
    if src.startswith("http://") or src.startswith("https://") or src.startswith("data:"):
        continue
    rel = src.lstrip("/")
    target = os.path.join(wwwroot, rel)
    if not os.path.isfile(target) or os.path.getsize(target) == 0:
        print(f"{manifest_path}: icons[{idx}].src '{icon['src']}' not found at '{target}'", file=sys.stderr)
        sys.exit(1)
PY
  then
    log_fail "PWA manifest validation failed: $manifest"
    return 1
  fi
  log_pass "PWA manifest JSON valid ($manifest)"

  if [ "$STRICT_PWA" = "true" ]; then
    local pwa_ok="true"
    local icon_name
    for icon_name in icon-192.png icon-512.png; do
      if [ -s "src/Noe.Web/wwwroot/icons/$icon_name" ] || [ -s "src/Noe.Web/wwwroot/$icon_name" ]; then
        continue
      fi
      log_fail "Missing required PWA icon (--strict-pwa): $icon_name (expected in src/Noe.Web/wwwroot/icons/ or src/Noe.Web/wwwroot/)"
      pwa_ok="false"
    done
    if [ "$pwa_ok" = "true" ]; then
      log_pass "Strict PWA icons present (icon-192.png and icon-512.png)"
    else
      return 1
    fi
  else
    log_skip "Strict PWA PNG icon check (pass --strict-pwa to require icon-192.png and icon-512.png)"
  fi
}

# 6. Compliance, closure, notices, and shellcheck gates
check_repo_scripts() {
  require_cmd python3 || return 1
  require_cmd shellcheck || return 1

  local ok="true"

  if python3 scripts/check-licenses.py; then
    log_pass "scripts/check-licenses.py"
  else
    log_fail "scripts/check-licenses.py failed"
    ok="false"
  fi

  if python3 scripts/generate-notices.py --validate --check; then
    log_pass "scripts/generate-notices.py --validate --check"
  else
    log_fail "scripts/generate-notices.py --validate --check failed"
    ok="false"
  fi

  if python3 scripts/check-closure.py --verify; then
    log_pass "scripts/check-closure.py --verify"
  else
    log_fail "scripts/check-closure.py --verify failed"
    ok="false"
  fi

  local sh_files=()
  shopt -s nullglob
  sh_files=(scripts/*.sh)
  shopt -u nullglob

  if [ "${#sh_files[@]}" -eq 0 ]; then
    log_fail "No shell scripts found matching scripts/*.sh"
    ok="false"
  elif shellcheck "${sh_files[@]}"; then
    log_pass "shellcheck scripts/*.sh (${#sh_files[@]} scripts)"
  else
    log_fail "shellcheck scripts/*.sh failed"
    ok="false"
  fi

  [ "$ok" = "true" ]
}

# 7. .NET build and (in full mode) test execution
check_dotnet() {
  if [ "$NO_BUILD" = "true" ]; then
    log_skip "dotnet build/test skipped (--no-build)"
    return 0
  fi

  require_cmd dotnet || return 1

  export DOTNET_CLI_TELEMETRY_OPTOUT=1
  export DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1
  export DOTNET_NOLOGO=1

  local build_jobs="${NOE_BUILD_JOBS:-4}"

  if [ "$MODE" = "quick" ]; then
    if dotnet build Noe.slnx "-m:$build_jobs" -nr:false --nologo -v minimal; then
      log_pass "dotnet build Noe.slnx (--quick)"
      log_skip "dotnet test suite skipped in --quick mode"
      return 0
    else
      log_fail "dotnet build Noe.slnx failed"
      return 1
    fi
  fi

  if ! dotnet build Noe.slnx -c Release "-m:$build_jobs" -nr:false --nologo -v minimal; then
    log_fail "dotnet build Noe.slnx -c Release failed"
    return 1
  fi
  log_pass "dotnet build Noe.slnx -c Release"

  local test_projects=(
    "tests/Noe.UnitTests/Noe.UnitTests.csproj"
    "tests/Noe.Web.Tests/Noe.Web.Tests.csproj"
    "tests/Noe.Events.Tests/Noe.Events.Tests.csproj"
    "tests/Noe.ReplayTests/Noe.ReplayTests.csproj"
    "tests/Noe.IntegrationTests/Noe.IntegrationTests.csproj"
    "tests/Noe.CodeAlta.Bridge.Tests/Noe.CodeAlta.Bridge.Tests.csproj"
  )

  if [ "$ALL_TESTS" = "true" ]; then
    test_projects+=(
      "tests/Noe.LoadTests/Noe.LoadTests.csproj"
      "tests/Noe.E2E/Noe.E2E.csproj"
      "tests/Noe.SandboxSmokeTests/Noe.SandboxSmokeTests.csproj"
    )
  fi

  local test_ok="true"
  local proj
  for proj in "${test_projects[@]}"; do
    if [ ! -f "$proj" ]; then
      log_fail "Test project missing: $proj"
      test_ok="false"
      continue
    fi
    if dotnet test "$proj" -c Release --no-build --nologo -v minimal; then
      log_pass "dotnet test $proj"
    else
      log_fail "dotnet test $proj failed"
      test_ok="false"
    fi
  done

  [ "$test_ok" = "true" ]
}

printf '=== Noe Web Platform Verification (mode=%s, strict-no-datastar=%s, strict-pwa=%s) ===\n' \
  "$MODE" "$STRICT_NO_DATASTAR" "$STRICT_PWA"

check_upstream_codealta || true
check_no_desktop_or_neoastra || true
check_strict_no_datastar || true
check_js_syntax || true
check_pwa_manifest || true
check_repo_scripts || true
check_dotnet || true

printf '=== Verification Summary: %d passed, %d failed, %d skipped ===\n' \
  "$PASS_COUNT" "$FAIL_COUNT" "$SKIP_COUNT"

if [ "$FAIL_COUNT" -gt 0 ]; then
  exit 1
fi
exit 0
