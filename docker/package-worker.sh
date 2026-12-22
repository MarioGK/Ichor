#!/bin/sh
# Builds what connected servers need to run work: the portable worker program, and the files that Noe uses to
# start more servers on Agent 37. Run from the repository root. The image build and CI both use it.
#
#   sh docker/package-worker.sh VERSION OUTPUT_DIR
#
# The program is portable because the servers are Linux and macOS, and precompiled Linux files do not load on
# macOS. It has no dependency manifest, so the runtime uses the files that are present.
set -eu
version=$1
output=$2
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

dotnet publish src/Noe.Host/Noe.Host.csproj -c Release --no-restore --no-self-contained \
    -p:UseAppHost=false -p:PublishReadyToRun=false -p:CompressionEnabled=false \
    -p:NoeBuildVersion="$version" -p:DebugType=None -p:DebugSymbols=false -o "$work/publish"

mkdir -p "$output"
output=$(cd "$output" && pwd)
(cd "$work/publish" && find . -maxdepth 1 -type f \( -name '*.dll' -o -name '*.runtimeconfig.json' \) -print0 \
    | sort -z | tar --null --owner=0 --group=0 -T - -czf "$output/noe-worker.tar.gz")

# The same CLI versions as in the coordinator image. Agent 37 servers are private, so Claude Code is included.
sed -n 's/^ARG \(CODEX_VERSION\|CODEX_SHA256\|CLAUDE_CODE_VERSION\|CLAUDE_CODE_SHA256\)=\(..*\)$/\1=\2/p' \
    docker/noe-brain.Containerfile > "$output/provider-clis.env"
echo INSTALL_CLAUDE_CODE=1 >> "$output/provider-clis.env"
[ "$(wc -l < "$output/provider-clis.env")" -eq 5 ]
cp docker/install-provider-clis.sh "$output/"
cp docker/noe-worker.Containerfile "$output/Dockerfile"
