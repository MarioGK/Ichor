#!/usr/bin/env bash
# Runs the journey. Blood stops a test after 30 seconds unless it is told otherwise, and the journey takes minutes.
set -euo pipefail
cd "$(dirname "$0")/.."
export BLOOD_TEST_TIMEOUT_MS="${BLOOD_TEST_TIMEOUT_MS:-900000}"
exec blood test journey --show-output "$@"
