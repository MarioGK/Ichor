#!/usr/bin/env bash
# Runs the journey, all parts at the same time: `journey/run.sh`, or only some: `journey/run.sh bots missions`.
# Blood stops a test after 30 seconds unless it is told otherwise, and the journey takes minutes.
set -euo pipefail
cd "$(dirname "$0")/.."
export BLOOD_TEST_TIMEOUT_MS="${BLOOD_TEST_TIMEOUT_MS:-900000}"
# NixOS keeps the headers of C outside the usual folders.
if [[ -z ${BLOOD_CC:-} && -e /etc/NIXOS ]]; then BLOOD_CC=$(scripts/nix-cc.sh); export BLOOD_CC; fi
NOE_JOURNEY=$(IFS=,; echo "$*")
export NOE_JOURNEY
exec blood test journey --show-output
