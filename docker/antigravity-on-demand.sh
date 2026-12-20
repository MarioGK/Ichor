#!/bin/sh
# Install a pinned Google Antigravity CLI on explicit workspace sign-in.
# Release metadata comes from Google's CLI installer platform manifests.
set -eu
umask 077

version=1.6.1-5833254750781440
case "$(uname -m)" in
    x86_64)
        artifact=linux-x64/cli_linux_x64.tar.gz
        digest=30b9f46b8d3574f6b264ea4599d98ef026e32b46e0bcb1605221d8e2796968adf7ab5e5fafefde73719bca5fc3cc481fdc2716061d0463c76961533e3ebcf2c0
        binary_digest=d39b7e9a7f31e1c8f7cee3ad4774dce578a9a377c413c6fd31c95fe104908ac00a8e8a28b5f981ad6ca5cbceab91ebdd74efd2fc43aad92fa42c828c6dd7a2b5
        ;;
    aarch64)
        artifact=linux-arm/cli_linux_arm64.tar.gz
        digest=285b61051acd1d6ff45caf837e7ec8c967fd19ebaae3f9f497f1e1518d90c7eed0cff59a5d210d59f52488655868e405f4fef4cd3d9c9908cd7288edf75cd474
        binary_digest=457abf920841bebf26443c032c9c7775f97de15ef6c1e0ff6b0784d73fcf1907383ecf37e093796001cb1a74c1af8f07fbd7ddf4b8066244a87bba57c40e0a09
        ;;
    *) exit 1 ;;
esac

cache="/data/provider-clis/agy-$version"
binary="$cache/agy"
if [ ! -x "$binary" ] || ! printf '%s  %s\n' "$binary_digest" "$binary" | sha512sum --check --status; then
    [ "$#" = 2 ] && [ "$1" = login ] && [ "$2" = --no-browser ] || exit 1
    mkdir -p "$cache"
    staging=$(mktemp -d "$cache/.install.XXXXXXXX")
    trap 'rm -rf -- "$staging"' EXIT
    curl --disable --proto '=https' --proto-redir '=https' -fsSL --max-time 90 --max-filesize 536870912 \
        "https://storage.googleapis.com/antigravity-public/antigravity-cli/$version/$artifact" -o "$staging/cli.tar.gz"
    printf '%s  %s\n' "$digest" "$staging/cli.tar.gz" | sha512sum --check --status
    tar -xOzf "$staging/cli.tar.gz" antigravity > "$staging/agy"
    printf '%s  %s\n' "$binary_digest" "$staging/agy" | sha512sum --check --status
    chmod 700 "$staging/agy"
    mv -fT "$staging/agy" "$binary"
    rm -rf -- "$staging"
    trap - EXIT
fi
export AGY_CLI_DISABLE_AUTO_UPDATE=1
exec "$binary" "$@"
