#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
    echo 'Usage: scripts/live-test-model.sh PROVIDER MODEL' >&2
    exit 2
fi

provider=$1
model=$2
case "$provider:$model" in
    codex:gpt-6-luna|codex:gpt-5.4-mini|codex:gpt-5.3-codex-spark)
        ;;
    claude:haiku|claude:claude-haiku-4-5|claude:claude-haiku-4-5-20251001|claude:claude-haiku-5-5)
        ;;
    antigravity:gemini-2.5-flash|antigravity:gemini-3-flash|antigravity:gemini-3-flash-preview)
        ;;
    opencode:opencode/deepseek-v4.1-flash-free|opencode:opencode/mimo-v2.6-flash-free|opencode:openai/gpt-5.4-mini|opencode:anthropic/claude-haiku-4-5|opencode:anthropic/claude-haiku-5-5|opencode:google/gemini-2.5-flash|opencode:google/gemini-3-flash-preview)
        ;;
    *)
        echo 'Live model test blocked. Select an explicit low-tier provider and model from docs/live-model-testing.md.' >&2
        exit 1
        ;;
esac

printf '%s\n' "$model"
