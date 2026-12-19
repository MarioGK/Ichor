#!/bin/sh
# Last-resort launcher for a private container. Only an explicit sign-in can
# download Claude Code. Keep the public image free of the vendor binary.
set -eu
umask 077
version='@VERSION@'
digest='@DIGEST@'
cache="/data/provider-clis/claude-$version"
binary="$cache/claude"
if [ ! -x "$binary" ]; then
    [ "$#" = 3 ] && [ "$1" = auth ] && [ "$2" = login ] && [ "$3" = --claudeai ] || exit 1
    mkdir -p "$cache"
    tmp=$(mktemp "$cache/.install.XXXXXXXX")
    trap 'rm -f -- "$tmp"' EXIT
    curl --disable --proto '=https' --proto-redir '=https' -fsSL --max-time 180 --max-filesize 536870912 \
        "https://downloads.claude.ai/claude-code-releases/$version/linux-x64/claude" -o "$tmp"
    printf '%s  %s\n' "$digest" "$tmp" | sha256sum --check --status
    chmod 700 "$tmp"
    mv -fT "$tmp" "$binary"
fi
exec "$binary" "$@"
