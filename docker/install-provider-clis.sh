#!/bin/sh
# Install pinned, digest-verified provider CLIs for the noe-brain image (linux-x64 only).
#
#   OpenAI Codex CLI (Apache-2.0): always installed from the official GitHub release
#     (openai/codex, static musl build). Supports `codex login --device-auth`.
#   Claude Code CLI (proprietary, "All rights reserved"): installed ONLY when
#     INSTALL_CLAUDE_CODE=1. Leave it off for any image pushed to a shared or public
#     registry; mount a host-installed binary at /opt/noe/host-clis/bin/claude instead.
#
# Every artifact is checked against a pinned SHA-256 before it is unpacked or installed.
# Nothing is signed in and no credentials are read or written: the probes below run
# against a throwaway, empty home that is deleted afterwards.
#
# Inputs (environment):
#   DEST                  install directory (default /opt/noe/provider-clis/bin)
#   CODEX_VERSION         e.g. 0.179.0 (release tag rust-v<version>)
#   CODEX_SHA256          sha256 of codex-x86_64-unknown-linux-musl.tar.gz
#   INSTALL_CLAUDE_CODE   1 to install Claude Code, anything else to skip (default 0)
#   CLAUDE_CODE_VERSION   e.g. 2.1.352
#   CLAUDE_CODE_SHA256    sha256 of linux-x64/claude from the official release manifest
#
# Refreshing pins:
#   gh api repos/openai/codex/releases/tags/rust-v<V> \
#     --jq '.assets[]|select(.name=="codex-x86_64-unknown-linux-musl.tar.gz").digest'
#   curl -fsS https://downloads.claude.ai/claude-code-releases/<V>/manifest.json \
#     | jq -r '.platforms["linux-x64"].checksum'

set -eu

DEST="${DEST:-/opt/noe/provider-clis/bin}"
INSTALL_CLAUDE_CODE="${INSTALL_CLAUDE_CODE:-0}"

die() { printf 'install-provider-clis: %s\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = "Linux" ] || die "Linux only"
case "$(uname -m)" in
    x86_64|amd64) ;;
    *) die "linux-x64 only (got $(uname -m))" ;;
esac

: "${CODEX_VERSION:?CODEX_VERSION is required}"
: "${CODEX_SHA256:?CODEX_SHA256 is required}"
for tool in curl sha256sum tar install mktemp timeout; do
    command -v "$tool" >/dev/null 2>&1 || die "missing tool: $tool"
done

is_sha256() { printf '%s' "$1" | grep -Eq '^[0-9a-f]{64}$'; }
is_version() { printf '%s' "$1" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; }

is_version "$CODEX_VERSION" || die "CODEX_VERSION must be X.Y.Z"
is_sha256 "$CODEX_SHA256" || die "CODEX_SHA256 must be 64 lowercase hex chars"

# Work and probe homes live outside /tmp: Codex refuses to create helper aliases under it.
work="$(mktemp -d /var/tmp/noe-provider-clis.XXXXXX)"
trap 'rm -rf "$work"' EXIT INT TERM

fetch() { # url out
    curl --proto '=https' --tlsv1.2 -fsSL --retry 3 --retry-delay 2 -o "$2" "$1"
}

verify() { # file sha256
    printf '%s  %s\n' "$2" "$1" | sha256sum -c - >/dev/null \
        || die "checksum mismatch for $(basename "$1") (expected $2)"
}

install -d -m 0755 "$DEST"

# --- OpenAI Codex CLI -------------------------------------------------------
codex_asset="codex-x86_64-unknown-linux-musl"
codex_url="https://github.com/openai/codex/releases/download/rust-v${CODEX_VERSION}/${codex_asset}.tar.gz"
mkdir "$work/codex"
fetch "$codex_url" "$work/codex.tar.gz"
verify "$work/codex.tar.gz" "$CODEX_SHA256"
# The archive holds exactly one regular file; refuse anything else.
listing="$(tar -tzf "$work/codex.tar.gz")"
[ "$listing" = "$codex_asset" ] || die "unexpected codex archive contents: $listing"
tar -xzf "$work/codex.tar.gz" -C "$work/codex" --no-same-owner --no-same-permissions "$codex_asset"
install -m 0755 "$work/codex/$codex_asset" "$DEST/codex"

# --- Claude Code CLI (opt-in) -----------------------------------------------
if [ "$INSTALL_CLAUDE_CODE" = "1" ]; then
    : "${CLAUDE_CODE_VERSION:?CLAUDE_CODE_VERSION is required when INSTALL_CLAUDE_CODE=1}"
    : "${CLAUDE_CODE_SHA256:?CLAUDE_CODE_SHA256 is required when INSTALL_CLAUDE_CODE=1}"
    is_version "$CLAUDE_CODE_VERSION" || die "CLAUDE_CODE_VERSION must be X.Y.Z"
    is_sha256 "$CLAUDE_CODE_SHA256" || die "CLAUDE_CODE_SHA256 must be 64 lowercase hex chars"
    claude_url="https://downloads.claude.ai/claude-code-releases/${CLAUDE_CODE_VERSION}/linux-x64/claude"
    fetch "$claude_url" "$work/claude"
    verify "$work/claude" "$CLAUDE_CODE_SHA256"
    install -m 0755 "$work/claude" "$DEST/claude"
fi

# --- Probes: version, login flags and the exec flags Noe Host passes ---------
probe_home="$work/home"
mkdir -p "$probe_home/codex" "$probe_home/claude"
probe() {
    env -i PATH="$DEST:/usr/bin:/bin" HOME="$probe_home" \
        CODEX_HOME="$probe_home/codex" CLAUDE_CONFIG_DIR="$probe_home/claude" \
        DISABLE_AUTOUPDATER=1 DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1 \
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 "$@"
}

got="$(probe "$DEST/codex" --version 2>/dev/null)"
[ "$got" = "codex-cli ${CODEX_VERSION}" ] || die "codex --version: expected ${CODEX_VERSION}, got '$got'"
probe "$DEST/codex" login --help 2>/dev/null | grep -q -- '--device-auth' \
    || die "codex login lacks --device-auth"
exec_help="$(probe "$DEST/codex" exec --help 2>/dev/null)"
for flag in --json --ephemeral --skip-git-repo-check --ignore-user-config --ignore-rules \
            --no-subagents --sandbox --color --cd --model --disable; do
    printf '%s' "$exec_help" | grep -q -- "$flag" || die "codex exec lacks $flag (see CodexCliModelClient)"
done
# Features NativeCliOptions.CodexDisabledFeatures turns off: unknown names are a CLI error.
features="$(probe "$DEST/codex" features list 2>/dev/null)"
for feature in shell_tool unified_exec apps plugins multi_agent image_generation browser_use \
               computer_use view_image hooks goals code_mode_host tool_suggest sleep_tool; do
    printf '%s\n' "$features" | grep -Eq "^${feature}[[:space:]]" \
        || die "codex feature '$feature' unknown (see NativeCliOptions.CodexDisabledFeatures)"
done
printf 'installed %s\n' "$got"

if [ "$INSTALL_CLAUDE_CODE" = "1" ]; then
    got="$(probe "$DEST/claude" --version 2>/dev/null)"
    [ "$got" = "${CLAUDE_CODE_VERSION} (Claude Code)" ] \
        || die "claude --version: expected ${CLAUDE_CODE_VERSION}, got '$got'"
    probe "$DEST/claude" auth login --help >/dev/null 2>&1 || die "claude lacks 'auth login'"
    # Unknown options fail fast at parse time; an empty home then fails on auth, never on flags.
    out="$(printf 'x' | probe timeout 60 "$DEST/claude" -p --output-format stream-json --verbose \
        --include-partial-messages --input-format text --model sonnet \
        --system-prompt-file /dev/null --tools "" --strict-mcp-config --mcp-config '{"mcpServers":{}}' \
        --safe-mode --disable-slash-commands --no-session-persistence --permission-mode dontAsk \
        --effort low 2>&1 || true)"
    if printf '%s' "$out" | grep -q 'unknown option'; then
        die "claude rejected a flag ClaudeCodeCliModelClient passes: $(printf '%s' "$out" | grep 'unknown option')"
    fi
    printf 'installed claude %s\n' "$got"
else
    printf 'skipped claude (INSTALL_CLAUDE_CODE!=1; mount a host binary at /opt/noe/host-clis/bin/claude)\n'
fi
