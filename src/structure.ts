/**
 * Joins that understand code. Git compares lines, so two sides that change neighbouring lines clash, and an agent spent 2 to 17 minutes on
 * each. Mergiraf (free, https://mergiraf.org) compares the structure of the code and runs on the server itself. Replayed with 34 real joins
 * of 25 December 2026: 12 needed no agent any more, and 9 more had one file left.
 * It is set up only in Ichor's own copies of a repository. Where it cannot be had, Git does what it did before.
 */
const KINDS = "ts tsx mts cts js jsx mjs cjs json html xml yml yaml toml cs java kt go rs py php rb dart scala c h cc cpp hpp lua ex exs sol nix properties css".split(" ")

/**
 * What is left when both sides only added something at the same place, such as two new trials at the end of one list: both stay, first this side,
 * then the other. Only when that is true for every open place of the file, when the brackets of each side close again, and when neither side added the same thing.
 * On 25 December quest 42 was passed and had to be joined by an agent five times for such a place.
 */
export const BOTH = String.raw`
function even(t,   i, c, n, k) { n = split(t, k, ""); for (i = 1; i <= n; i++) { c = k[i]
  if (c == "(") r++; else if (c == ")") r--; else if (c == "{") u++; else if (c == "}") u--; else if (c == "[") q++; else if (c == "]") q--
  if (r < 0 || u < 0 || q < 0) return 0 } return 1 }
function level(from, to, L,   i) { r = u = q = 0; for (i = from; i <= to; i++) if (!even(L[i])) return 0; return r == 0 && u == 0 && q == 0 }
function dent(l) { match(l, /^[ \t]*/); return RLENGTH }
function edge(n, L,   i, m) { m = 9999; for (i = 1; i <= n; i++) if (L[i] ~ /[^ \t]/ && dent(L[i]) < m) m = dent(L[i]); return m }
function shut(   i, l, m, seen) {
  if (based || !na || !nb || !level(1, na, A) || !level(1, nb, B)) exit bad = 1
  # The same thing added twice, such as one import. Lines further in may be alike, as in two trials.
  m = edge(na, A); for (i = 1; i <= na; i++) if (dent(A[i]) == m && A[i] ~ /[A-Za-z0-9].*[A-Za-z0-9]/) { l = A[i]; gsub(/[ \t]/, "", l); seen[l] = 1 }
  m = edge(nb, B); for (i = 1; i <= nb; i++) if (dent(B[i]) == m) { l = B[i]; gsub(/[ \t]/, "", l); if (l in seen) exit bad = 1 }
  last = ""; for (i = 1; i <= na; i++) { out[++no] = A[i]; if (A[i] ~ /[^ \t]/) last = A[i] }
  for (i = 1; i <= nb; i++) out[++no] = B[i]
  after = last; places++
}
/^<<<<<<< / { side = 1; na = nb = based = 0; next }
side == 1 && /^\|\|\|\|\|\|\|/ { side = 2; next }
side == 2 && /^=======$/ { side = 3; next }
side == 1 && /^=======$/ { exit bad = 1 }
side == 3 && /^>>>>>>> / { side = 0; shut(); next }
side == 1 { A[++na] = $0; next }
side == 2 { if ($0 ~ /[^ \t]/) based = 1; next }
side == 3 { B[++nb] = $0; next }
{
  # The end of a list or an object: without a comma between them the two would run into each other.
  if (after != "" && $0 ~ /[^ \t]/) { if ($0 ~ /^[ \t]*[])]/ && after !~ /,[ \t]*$/) exit bad = 1; if ($0 ~ /^[ \t]*}/ && after ~ /^[ \t]*["A-Za-z_0-9]+"?:[ \t]/ && after !~ /[,;][ \t]*$/) exit bad = 1; after = "" }
  out[++no] = $0
}
END { if (bad || side || !places) exit 1; for (i = 1; i <= no; i++) print out[i] }
`
const JOIN = `at="$HOME/ichor/bin/mergiraf/bin/mergiraf"
"$at" merge --git -t 8000 "$1" "$2" "$3" -s "$4" -x "$5" -y "$6" -p "$7" -l "$8"; code=$?
[ "$code" -ne 0 ] || exit 0
if awk -f "$(dirname "$0")/ichor-both.awk" "$2" > "$2.both" 2>/dev/null; then cat "$2.both" > "$2"; code=0; fi
rm -f "$2.both"; exit "$code"
`
/** Copies that were set up by an older version are set up again. */
const VERSION = Bun.hash(BOTH + JOIN).toString(36)
const packed = (text: string) => Buffer.from(text).toString("base64")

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
    [ ! -e "$c/ichor-structure" ] || { git -C "$d" config --unset merge.mergiraf.driver; rm -f "$c/ichor-structure" "$c/info/attributes" "$c/ichor-join.sh" "$c/ichor-both.awk"; }
    return 0
  fi
  [ "$(cat "$c/ichor-structure" 2>/dev/null)" != ${VERSION} ] || return 0
  [ -e "$c/ichor-structure" ] || [ ! -s "$c/info/attributes" ] || return 0
  printf %s ${packed(BOTH)} | base64 -d > "$c/ichor-both.awk" && printf %s ${packed(JOIN)} | base64 -d > "$c/ichor-join.sh" || return 0
  git -C "$d" config merge.mergiraf.driver "bash '$c/ichor-join.sh' %O %A %B %S %X %Y %P %L" || return 0
  mkdir -p "$c/info"; printf '*.%s merge=mergiraf\\n' ${KINDS.join(" ")} > "$c/info/attributes"
  echo ${VERSION} > "$c/ichor-structure"
}
structure || true`
