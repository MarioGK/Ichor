#!/usr/bin/env bash
# seed.sh TREE-OR-TAR-FOLDER OUT: copies from one checked-out project only what says which packages it needs. No code, no settings, no secrets.
set -euo pipefail
from=$1 out=$2; mkdir -p "$out"
( cd "$from" && find . \( -name node_modules -o -name .git -o -name bin -o -name obj \) -prune -o -type f \( -name package.json -o -name bun.lock -o -name .npmrc.sample -o -name '*.csproj' -o -name '*.slnx' \
  -o -name '*.props' -o -name '*.targets' -o -name global.json -o -iname nuget.config -o -name packages.lock.json -o -name go.mod -o -name go.sum -o -name Cargo.toml -o -name Cargo.lock -o -name '*.tgz' \) -print0 | tar c --null -T - ) | tar x -C "$out"
# Cargo reads no list of packages without a file that could be built.
find "$out" -name Cargo.toml -printf '%h\n' | while read -r d; do mkdir -p "$d/src"; : > "$d/src/lib.rs"; echo 'fn main() {}' > "$d/src/main.rs"; done
