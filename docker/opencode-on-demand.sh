#!/bin/sh
# Install the official OpenCode CLI on first use of models, account import, or chat.
# Archive digests: https://github.com/anomalyco/opencode/releases/tag/v2.6.6
set -eu
umask 077

version=2.6.6
case "$(uname -m)" in
    x86_64)
        asset=opencode-linux-x64-baseline.tar.gz
        archive_digest=66c939505a2f03124afbe472501be419ab12c41458563ae09932c8bc6aa5072e
        binary_digest=5328c4344c275168580a3c44657079ecfa4edd5d63602cf98acd3aec76463134
        ;;
    aarch64)
        asset=opencode-linux-arm64.tar.gz
        archive_digest=503b9673ef2d38ff0ac9253388b9eb51a239d7d11af2fc8388d9872e0a67bba2
        binary_digest=d5eb9afd279ce040003a899e31dbd872a8cd8c48af4310d259f771623f461712
        ;;
    *) printf '%s\n' 'OpenCode supports Linux x86-64 and ARM64.' >&2; exit 1 ;;
esac

cache="/data/provider-clis/opencode-$version"
binary="$cache/opencode"
verify() {
    printf '%s  %s\n' "$1" "$2" | sha256sum --check --status
}

if [ ! -x "$binary" ] || ! verify "$binary_digest" "$binary"; then
    case "${1-}:${2-}:${3-}" in
        auth:login:*|auth:import:*|--standalone:auth:login|--standalone:auth:import|--standalone:models:*|--standalone:run:*) ;;
        *) printf '%s\n' 'Connect an OpenCode account in Noe to install the CLI.' >&2; exit 1 ;;
    esac
    mkdir -p "$cache"
    staging=$(mktemp -d "$cache/.install.XXXXXXXX")
    trap 'rm -rf -- "$staging"' EXIT
    curl --disable --proto '=https' --proto-redir '=https' -fsSL --retry 2 --max-time 90 --max-filesize 268435456 \
        "https://github.com/anomalyco/opencode/releases/download/v$version/$asset" -o "$staging/cli.tar.gz"
    verify "$archive_digest" "$staging/cli.tar.gz"
    tar -xOzf "$staging/cli.tar.gz" opencode > "$staging/opencode"
    verify "$binary_digest" "$staging/opencode"
    chmod 700 "$staging/opencode"
    mv -fT "$staging/opencode" "$binary"
    rm -rf -- "$staging"
    trap - EXIT
fi

export OPENCODE_DISABLE_AUTOUPDATE=1
exec "$binary" "$@"
