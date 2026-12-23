#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
    echo 'Usage: scripts/live-test-model.sh PROVIDER MODEL' >&2
    exit 2
fi

provider=$1
model=$2
case "$provider:$model" in
    codex:gpt-6-luna)
        ;;
    claude:haiku|claude:claude-haiku-5-5)
        ;;
    antigravity:gemini-helium-low)
        ;;
    opencode:opencode-go/gpt-6-luna)
        ;;
    *)
        echo 'Live model test blocked. Select an explicit low-tier provider and model from AGENTS.md.' >&2
        exit 1
        ;;
esac

printf '%s\n' "$model"
