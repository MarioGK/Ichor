#!/usr/bin/env bash
# Installs `ichor`, the command line of Ichor, for this person: ichor.sh [--version SHA] [--to FOLDER]
# It needs only curl. It runs no service and no work.
set -euo pipefail
umask 077
repo=https://github.com/MarioGK/Ichor/releases
to="$HOME/.local/bin"
version=''
while (( $# )); do
    case $1 in
        --version) version=${2:?} ;;
        --to) to=${2:?} ;;
        *) echo 'Use [--version SHA] [--to FOLDER].' >&2; exit 1 ;;
    esac
    shift 2
done
case "$(uname -sm)" in
    'Linux x86_64') platform=linux-x86_64 ;;
    'Linux aarch64') platform=linux-arm64 ;;
    'Darwin arm64') platform=macos-arm64 ;;
    *) echo 'There is no ichor for this platform yet.' >&2; exit 1 ;;
esac
fetch() { curl -q --proto '=https' -fsSL --max-time 120 --retry 2 "$@"; }
if [[ -z $version ]]; then
    tag=$(fetch "$repo/latest" -o /dev/null -w '%{url_effective}')
    version=${tag##*/agent-}
fi
[[ $version =~ ^[a-f0-9]{64}$ ]] || { echo 'There is no release with this version.' >&2; exit 1; }
name=ichor-$platform
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
fetch "$repo/download/agent-$version/SHA256SUMS" > "$tmp/sums"
fetch "$repo/download/agent-$version/$name" > "$tmp/$name"
awk -v name="$name" '$2 == name { print $1 "  " name }' "$tmp/sums" > "$tmp/sum"
[[ -s $tmp/sum ]] || { echo "This release has no $name." >&2; exit 1; }
if command -v sha256sum >/dev/null; then (cd "$tmp" && sha256sum -c sum); else (cd "$tmp" && shasum -a 256 -c sum); fi
mkdir -p "$to"
install -m 755 "$tmp/$name" "$to/ichor"
echo "Installed $to/ichor. Sign in with: ichor login https://the-address-of-your-ichor"
