/**
 * Joins that understand code. Git compares lines, so two sides that change neighbouring lines clash, and an agent spent 2 to 17 minutes on
 * each. Mergiraf (free, https://mergiraf.org) compares the structure of the code and runs on the server itself. Replayed with 34 real joins
 * of 25 December 2026: 12 needed no agent any more, and 9 more had one file left.
 * It is set up only in Ichor's own copies of a repository. Where it cannot be had, Git does what it did before.
 */
const KINDS = "ts tsx mts cts js jsx mjs cjs json html xml yml yaml toml cs java kt go rs py php rb dart scala c h cc cpp hpp lua ex exs sol nix properties".split(" ")

/** Bash, run in a copy whose folder is in $d. Never fails and never waits: the tool is fetched beside the work, once. */
export const STRUCTURE = `structure() {
  local at="$HOME/ichor/bin/mergiraf" c
  c=$(git -C "$d" rev-parse --absolute-git-dir 2>/dev/null) || return 0
  if [ ! -x "$at/bin/mergiraf" ]; then
    if [ -z "\${ICHOR_TEST:-}" ] && command -v nix >/dev/null 2>&1 && [ -z "$(find "$HOME/ichor/bin/fetching" -mmin -60 2>/dev/null)" ]; then
      mkdir -p "$HOME/ichor/bin"; : > "$HOME/ichor/bin/fetching"
      ( setsid timeout 600 nix --extra-experimental-features 'nix-command flakes' build --out-link "$at" nixpkgs#mergiraf </dev/null >/dev/null 2>&1 9>&- & )
    fi
    # A driver that is gone would make every join fail.
    [ ! -e "$c/ichor-structure" ] || { git -C "$d" config --unset merge.mergiraf.driver; rm -f "$c/ichor-structure" "$c/info/attributes"; }
    return 0
  fi
  [ ! -e "$c/ichor-structure" ] || return 0
  [ ! -s "$c/info/attributes" ] || return 0
  git -C "$d" config merge.mergiraf.driver "$at/bin/mergiraf merge --git -t 8000 %O %A %B -s %S -x %X -y %Y -p %P -l %L" || return 0
  mkdir -p "$c/info"; printf '*.%s merge=mergiraf\\n' ${KINDS.join(" ")} > "$c/info/attributes"
  : > "$c/ichor-structure"
}
structure || true`
