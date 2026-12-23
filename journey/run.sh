#!/usr/bin/env bash
# Runs the journey, all parts at the same time: `journey/run.sh`, or only some: `journey/run.sh bots missions`.
# Blood stops a test after 30 seconds unless it is told otherwise, and the journey takes minutes.
set -euo pipefail
cd "$(dirname "$0")/.."
export BLOOD_TEST_TIMEOUT_MS="${BLOOD_TEST_TIMEOUT_MS:-900000}"
# NixOS keeps the headers of C outside the usual folders.
if [[ -z ${BLOOD_CC:-} && -e /etc/NIXOS ]]; then BLOOD_CC=$(scripts/nix-cc.sh); export BLOOD_CC; fi
# Some machines reach Claude Code through a gateway with a key of their own.
keys="$HOME/.config/homelab/agents.env"
if [[ -z ${ANTHROPIC_AUTH_TOKEN:-} && -r $keys ]]; then
    ANTHROPIC_AUTH_TOKEN=$(sed -En 's/^(export[[:space:]]+)?CLIPROXYAPI_API_KEY=//p' "$keys")
    ANTHROPIC_BASE_URL=${NOE_CLAUDE_GATEWAY:-https://alpha.tail057f.ts.net:8317}
    export ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL
fi
NOE_JOURNEY=$(IFS=,; echo "$*")
export NOE_JOURNEY
exec blood test journey --show-output
