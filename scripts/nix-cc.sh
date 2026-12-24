#!/usr/bin/env bash
# On NixOS, Blood refuses the system headers of packages with C code ("outside package root"). This makes a folder that
# looks like a normal compiler and prints its path: `BLOOD_CC="$(scripts/nix-cc.sh)" blood build agent.main`.
set -euo pipefail
root="${XDG_CACHE_HOME:-$HOME/.cache}/ichor/cc"
mkdir -p "$root/bin" "$root/lib" "$root/lib64"
clang="$(command -v clang)"
paths="$(echo | "$clang" -E -Wp,-v - 2>&1 | sed -n 's/^ \(\/.*\)$/\1/p')"
glibc="$(grep glibc <<<"$paths" | head -1)"
resource="$(readlink -f "$("$clang" -print-resource-dir)/include")"
linux="$(dirname "$(readlink -f "$glibc/linux/version.h" 2>/dev/null || echo "$glibc/linux/x")")"
ln -sfn "$glibc" "$root/include"
ln -sfn "$(dirname "$(dirname "$resource")")" "$root/lib/clang"
ln -sfn "$(dirname "$linux")" "$root/lib64/clang"
# Several runs can start at the same moment, so the program is never half written, and one that is right stays.
want="$(printf '#!%s\nexec %s "$@"' "$(command -v bash)" "$clang")"
if [[ ! -x $root/bin/clang || "$(cat "$root/bin/clang")" != "$want" ]]; then
    part="$(mktemp "$root/bin/part.XXXXXX")"
    printf '%s\n' "$want" > "$part"
    chmod 755 "$part"
    mv -f "$part" "$root/bin/clang"
fi
echo "$root/bin/clang"
