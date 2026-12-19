#!/usr/bin/env bash
# End-to-End Full-Stack Benchmark Suite runner for Noe.
# Covers Database -> Real-Time SignalR Broker -> Blazor UI & Refresh -> Agent & Provider Communication.

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
BENCH_PROJECT="${REPO_ROOT}/tests/Noe.Benchmarks/Noe.Benchmarks.csproj"
ARTIFACTS_DIR="${REPO_ROOT}/BenchmarkDotNet.Artifacts/fullstack"

FILTER='*FullStackPerformanceBenchmarks*'
FULL_PRECISION=0
CLEAN_ARTIFACTS=0
SKIP_BUILD=0
EXTRA_ARGS=()

usage() {
  cat <<'EOF'
Usage: scripts/run-benchmarks.sh [options] [-- <extra BenchmarkDotNet args>]

Options:
  --all               Run full-precision BenchmarkDotNet job (instead of fast --inProcess short pass)
  --filter <pattern>  Override BenchmarkDotNet --filter (default: '*FullStackPerformanceBenchmarks*')
  --clean             Remove temporary BenchmarkDotNet artifacts after summarizing results
  --no-build          Skip `dotnet build -c Release` and pass `--no-build` to `dotnet run`
  -h, --help          Show this help message

Examples:
  ./scripts/run-benchmarks.sh
  ./scripts/run-benchmarks.sh --all --clean
  ./scripts/run-benchmarks.sh --filter '*DbLayerBenchmarks*'
EOF
}

while (( $# > 0 )); do
  case "$1" in
    --all)
      FULL_PRECISION=1
      shift
      ;;
    --filter)
      if (( $# < 2 )); then
        printf '[ERROR] --filter requires a pattern argument.\n' >&2
        exit 2
      fi
      FILTER="$2"
      shift 2
      ;;
    --clean)
      CLEAN_ARTIFACTS=1
      shift
      ;;
    --no-build)
      SKIP_BUILD=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      EXTRA_ARGS+=("$@")
      break
      ;;
    *)
      printf '[ERROR] Unknown option: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ ! -f "${BENCH_PROJECT}" ]]; then
  printf '[ERROR] Benchmark project not found: %s\n' "${BENCH_PROJECT}" >&2
  exit 1
fi

start_epoch="$(date +%s)"
mode_label="fast (--job short --warmupCount 1 --iterationCount 3 --launchCount 1 --inProcess)"
if (( FULL_PRECISION == 1 )); then
  mode_label="full precision"
fi

printf '==> Noe Full-Stack Benchmark Suite\n'
printf '    Project : %s\n' "${BENCH_PROJECT}"
printf '    Filter  : %s\n' "${FILTER}"
printf '    Mode    : %s\n' "${mode_label}"

if (( SKIP_BUILD == 0 )); then
  printf '\n==> Building Noe.Benchmarks (Release)...\n'
  dotnet build "${BENCH_PROJECT}" -c Release --nologo
fi

mkdir -p "${ARTIFACTS_DIR}"

bdn_args=(
  --filter "${FILTER}"
  --artifacts "${ARTIFACTS_DIR}"
)

if (( FULL_PRECISION == 0 )); then
  bdn_args+=(
    --job short
    --warmupCount 1
    --iterationCount 3
    --launchCount 1
    --inProcess
  )
fi

if (( ${#EXTRA_ARGS[@]} > 0 )); then
  bdn_args+=("${EXTRA_ARGS[@]}")
fi

printf '\n==> Running benchmarks...\n'
run_status=0
dotnet run --project "${BENCH_PROJECT}" -c Release --no-build -- "${bdn_args[@]}" || run_status=$?

end_epoch="$(date +%s)"
elapsed_seconds=$((end_epoch - start_epoch))

printf '\n==> Summary (%ss)\n' "${elapsed_seconds}"

shopt -s nullglob
report_files=("${ARTIFACTS_DIR}"/results/*-report-github.md)
shopt -u nullglob

if (( ${#report_files[@]} > 0 )); then
  for report in "${report_files[@]}"; do
    report_name="$(basename -- "${report}" -report-github.md)"
    printf '\n--- %s ---\n' "${report_name}"
    awk '/^\|/ { print }' "${report}"
  done
else
  printf 'No markdown summary reports found under %s/results\n' "${ARTIFACTS_DIR}"
fi

if (( CLEAN_ARTIFACTS == 1 )); then
  printf '\n==> Cleaning temporary benchmark artifacts...\n'
  rm -rf "${ARTIFACTS_DIR}"
  rmdir "${REPO_ROOT}/BenchmarkDotNet.Artifacts" 2>/dev/null || true
  rm -rf "${REPO_ROOT}/tests/Noe.Benchmarks/BenchmarkDotNet.Artifacts"
  printf 'Cleaned temporary benchmark artifacts.\n'
else
  printf '\nArtifacts retained at: %s\n' "${ARTIFACTS_DIR}"
fi

exit "${run_status}"
