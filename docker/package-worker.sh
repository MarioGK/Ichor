#!/bin/sh
# Packs what connected servers need to run work: the portable worker program, and the files that Noe uses to
# start more servers on Agent 37. Run from the repository root. The image build and CI both use it.
#
#   sh docker/package-worker.sh BUILD_OUTPUT OUTPUT_DIR
#
# BUILD_OUTPUT is the build output of Noe.Host, artifacts/bin/Noe.Host/release_linux-x64. Its assemblies are not
# precompiled for Linux yet, that happens when the host is published. So the same files run on Linux and macOS,
# and nothing compiles a second time. There is no dependency manifest, so the runtime uses the files that are present.
set -eu
program=$1
output=$2
[ -f "$program/noe.dll" ]

mkdir -p "$output"
output=$(cd "$output" && pwd)
gzip=gzip
if command -v pigz >/dev/null; then gzip=pigz; fi
(cd "$program" && find . -maxdepth 1 -type f \( -name '*.dll' -o -name '*.runtimeconfig.json' \) -print0 \
    | sort -z | tar --null --owner=0 --group=0 --mode=a+rX --mtime=@0 -T - -cf - | "$gzip" -n -3 > "$output/noe-worker.tar.gz")
[ -s "$output/noe-worker.tar.gz" ]

# The same CLI versions as in the coordinator image. Agent 37 servers are private, so Claude Code is included.
sed -n 's/^ARG \(CODEX_VERSION\|CODEX_SHA256\|CLAUDE_CODE_VERSION\|CLAUDE_CODE_SHA256\)=\(..*\)$/\1=\2/p' \
    docker/noe-brain.Containerfile > "$output/provider-clis.env"
echo INSTALL_CLAUDE_CODE=1 >> "$output/provider-clis.env"
[ "$(wc -l < "$output/provider-clis.env")" -eq 5 ]
cp docker/install-provider-clis.sh "$output/"
cp docker/noe-worker.Containerfile "$output/Dockerfile"
