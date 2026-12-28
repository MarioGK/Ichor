/** Looks what taking a live quest back would do. It only reads: it never commits, never pushes and leaves the clone clean. */
import { undoRange } from "./shapes.ts"
import { git } from "./git.ts"
import type { Project, UndoFound } from "./types.ts"
import { undoPreview } from "./undo-preview.ts"
import { undoTouches, type UndoFile } from "./undo-data.ts"

export type UndoQuest = {
  n: number; title: string; base?: string; tip?: string; commit?: string
  built?: string; customers?: string; delivered?: boolean; privateSource?: boolean
}
export type UndoRange = { base: string; tip: string }
/** taken: it was taken back since then; it is handed over only so that its commits are known, is never named and covers no file. */
export type UndoLater = UndoQuest & { earlier?: UndoRange[]; builds?: boolean; taken?: boolean }
/** One that went live together with it and stays. `tip`: its own last commit, or the joined one when that is not known. */
export type UndoKeep = { base?: string; tip?: string; joined: boolean }
export type UndoLook = { wait: string } | { taken: string } | { found: UndoFound; from?: string; tip?: string }

const NEWER = 5
/** A value of the environment must stay small, so only the newest later quests are compared by their files. */
const COMPARED = 800
const FILES = 200
const FILE_BYTES = 16 * 1024
const ALL_BYTES = 256 * 1024
const OUTSIDE = "A change made outside of a quest"

const rev = (x: string | undefined) => {
  const s = x?.trim() ?? ""
  return /^[0-9a-f]{7,64}$/i.test(s) ? s : ""
}

/** Keep only complete ranges. A tip alone could include unrelated work on main. */
export function rememberRange(q: UndoLater): UndoRange[] | undefined {
  const base = rev(q.base), tip = rev(q.tip)
  if (!base || !tip || base === tip || q.earlier?.some(r => r.base === base && r.tip === tip)) return q.earlier
  return [...(q.earlier ?? []), { base, tip }]
}

// Only Git's object names and numbers come in; only object names, numbers, words and base64 go out, so that
// no file name and no line of a diff can look like an answer of the script.
const LOOK = `export GIT_LITERAL_PATHSPECS=1
git clean -fdq 2>/dev/null || true
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

resolve() {
  [ -n "$1" ] || return 0
  git cat-file -e "$1^{commit}" 2>/dev/null || git fetch -q origin "$1" 2>/dev/null || true
  git rev-parse -q --verify "$1^{commit}" 2>/dev/null || true
}

main_sha=$(git rev-parse -q --verify "refs/remotes/origin/$MAIN" 2>/dev/null || true)
if [ -z "$main_sha" ]; then echo "@nomain"; exit 0; fi
echo "@main $main_sha"

base_sha=$(resolve "$BASE")
tip_sha=$(resolve "$TIP")
if [ -z "$base_sha" ] || [ -z "$tip_sha" ]; then echo "@unknown"; exit 0; fi
if ! git merge-base --is-ancestor "$tip_sha" "$main_sha" 2>/dev/null; then echo "@unknown"; exit 0; fi
from_sha=$(git merge-base "$base_sha" "$tip_sha" 2>/dev/null || true)
if [ -z "$from_sha" ]; then echo "@unknown"; exit 0; fi

# Before anything can say "clash": it may have been taken back already, for example right before a restart.
taken=$(git log -E --grep="^Ichor-Takes-Back: $tip_sha$" --format=%H -n 1 "$from_sha..$main_sha")
if [ -n "$taken" ]; then echo "@taken $taken"; exit 0; fi

commit_sha=$(resolve "$COMMIT")
if [ -z "$commit_sha" ]; then echo "@unknown"; exit 0; fi
echo "@range $from_sha $tip_sha"
if git merge-base --is-ancestor "$tip_sha" "$commit_sha" && git merge-base --is-ancestor "$commit_sha" "$main_sha"; then echo "@landed"; fi

# The same reverse apply as taking it back, on a detached main, thrown away again.
git checkout -q --detach "$main_sha"
git reset -q --hard "$main_sha"
git clean -fdq
${undoRange("tip_sha")}
git diff --binary --no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/ "$patch_from" "$patch_tip" > "$tmp/patch"
can=yes
left=
if [ ! -s "$tmp/patch" ]; then
  can=unknown
elif ! git apply -R --index --3way "$tmp/patch" >/dev/null 2>&1 || [ -n "$(git ls-files -u)" ]; then
  can=clash
elif git diff --cached --quiet; then
  can=unknown
else
  left=$(git write-tree)
fi
git reset -q --hard "$main_sha"
git clean -fdq

# Both names of a renamed file count.
declare -A mine covered
git diff --name-only --no-renames -z "$from_sha" "$tip_sha" > "$tmp/mine"
if [ "$patch_tip" != "$tip_sha" ]; then git diff --name-only --no-renames -z "$patch_from" "$patch_tip" >> "$tmp/mine"; fi
while IFS= read -r -d '' f; do mine["$f"]=1; done < "$tmp/mine"

# Two that went together may have made the very same change, and taking one out would take it from the other too.
# So the change of each that stays is put on what would be left: it must add nothing to the files that both changed.
if [ "$can" = yes ] && [ -n "$KEEP" ]; then
  known=" $tip_sha "
  while read -r base tip joined; do
    t=$(resolve "$tip")
    if [ -n "$t" ]; then known="$known$t "; fi
  done <<< "$KEEP"
  while read -r base tip joined; do
    b=$(resolve "$base")
    t=$(resolve "$tip")
    if [ -z "$b" ] || [ -z "$t" ]; then can=clash; continue; fi
    # A lead whose own version is not known: it stands before the joins of the others.
    if [ "$joined" = 1 ]; then
      while p=$(git rev-parse -q --verify "$t^2") && [[ $known == *" $p "* ]]; do t=$(git rev-parse "$t^1"); done
    fi
    f0=$(git merge-base "$b" "$t" 2>/dev/null || true)
    if [ -z "$f0" ]; then can=clash; continue; fi
    # Git 2.39 infers the merge base from the parents. Use only the companion's base, never main (which includes its tip).
    candidate=$(git commit-tree "$left" -p "$f0" -m left)
    # The first is the tree that comes out, the others are the files that did not fit.
    merged=()
    while IFS= read -r -d '' x; do merged+=("$x"); done < <(git merge-tree --write-tree --no-messages --name-only -z "$candidate" "$t")
    if [ -z "\${merged[0]:-}" ]; then can=clash; continue; fi
    while IFS= read -r -d '' f; do
      [ -n "\${mine["$f"]:-}" ] || continue
      # The executable bit can change even when the blob is identical.
      if ! git diff --quiet --no-ext-diff --no-textconv "$left" "\${merged[0]}" -- "$f"; then can=clash; fi
      for x in "\${merged[@]:1}"; do
        if [ "$x" = "$f" ]; then can=clash; fi
      done
    done < <(git diff --name-only --no-renames -z "$f0" "$t")
  done <<< "$KEEP"
fi
echo "@can $can"

: > "$tmp/known"
: > "$tmp/covered"
: > "$tmp/touched"
while read -r i base tip gone; do
  [ -n "$i" ] || continue
  b=$(resolve "$base")
  t=$(resolve "$tip")
  if [ -z "$b" ] || [ -z "$t" ]; then echo "@missing"; continue; fi
  git rev-list "$b..$t" >> "$tmp/known"
  if [ "$gone" = 1 ]; then continue; fi
  f0=$(git merge-base "$b" "$t" 2>/dev/null || true)
  if [ -z "$f0" ]; then echo "@missing"; continue; fi
  git diff --name-only --no-renames -z "$f0" "$t" > "$tmp/later"
  shared=""
  while IFS= read -r -d '' f; do
    if [ -n "\${mine["$f"]:-}" ]; then covered["$f"]=1; shared=1; fi
  done < "$tmp/later"
  if [ -n "$shared" ]; then
    echo "@later $i"
  elif [ "$can" = yes ] && [ -s "$tmp/later" ] && [ "$(wc -c < "$tmp/later")" -le "$MAX_FILE" ] &&
       git merge-base --is-ancestor "$commit_sha" "$t" && git merge-base --is-ancestor "$t" "$main_sha"; then
    # Only promise work whose entire changed set still matches its delivered tree after the reverse apply.
    mapfile -d '' -t paths < "$tmp/later"
    if [ "\${#paths[@]}" -le "$MAX_FILES" ] && git diff --quiet --no-ext-diff --no-textconv "$t" "$left" -- "\${paths[@]}"; then
      echo "@retained $i"
    fi
  fi
done <<< "$LATER
$EARLIER"

# A file of no later quest must be as it went live. In a shared one, every commit since must be a known one.
outside=
while IFS= read -r -d '' f; do
  if [ -n "\${covered["$f"]:-}" ]; then
    printf '%s\\0' "$f" >> "$tmp/covered"
  elif ! git diff --quiet --no-ext-diff --no-textconv "$commit_sha" "$main_sha" -- "$f"; then
    outside=1
  fi
done < "$tmp/mine"
if [ -z "$outside" ] && [ -s "$tmp/covered" ]; then
  xargs -0 -n 200 git rev-list --no-merges --full-history -E --invert-grep --grep="^Ichor-Takes-Back: " "$commit_sha..$main_sha" -- < "$tmp/covered" > "$tmp/touched"
  if grep -qvxFf "$tmp/known" "$tmp/touched"; then outside=1; fi
fi
if [ -n "$outside" ]; then echo "@outside"; fi

# What it changed, one file at a time: names and diff as base64, never more than the limits.
git diff --name-status -M -z "$from_sha" "$tip_sha" > "$tmp/status"
files=0
total=0
while IFS= read -r -d '' status; do
  old=""
  case "$status" in
    R*|C*) IFS= read -r -d '' old; IFS= read -r -d '' path ;;
    *) IFS= read -r -d '' path ;;
  esac
  files=$((files + 1))
  if [ "$files" -gt "$MAX_FILES" ] || [ "$total" -ge "$MAX_ALL" ]; then echo "@left"; break; fi
  paths=("$path")
  if [ -n "$old" ]; then paths=("$old" "$path"); fi
  binary=0
  case "$(git diff --numstat -M "$from_sha" "$tip_sha" -- "\${paths[@]}" | head -n 1)" in "-"*) binary=1 ;; esac
  if git diff --no-color --no-ext-diff --no-textconv -M "$from_sha" "$tip_sha" -- "\${paths[@]}" > "$tmp/diff"; then :; else echo "@left"; continue; fi
  size=$(wc -c < "$tmp/diff")
  room=$((MAX_ALL - total))
  if [ "$room" -gt "$MAX_FILE" ]; then room=$MAX_FILE; fi
  cut=0
  if [ "$size" -gt "$room" ]; then cut=1; size=$room; fi
  total=$((total + size))
  p64=$(printf '%s' "$path" | base64 | tr -d '\\n')
  o64=$(printf '%s' "$old" | base64 | tr -d '\\n')
  d64=$(head -c "$room" "$tmp/diff" | base64 | tr -d '\\n')
  echo "@file $binary $cut p$p64 o$o64 d$d64"
done < "$tmp/status"
echo "@done"
`

const text = (x: string) => Buffer.from(x, "base64").toString("utf8")

/** The added and removed lines of one file's diff, without their + or -. */
function changed(diff: string): string[] {
  const lines: string[] = []
  let inside = false
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) inside = false
    else if (line.startsWith("@@")) inside = true
    else if (inside && (line.startsWith("+") || line.startsWith("-"))) lines.push(line.slice(1))
  }
  return lines
}

const unknown = (main: string): UndoLook => ({ found: { main, can: "unknown", newer: [], data: "unsure", payments: "unsure", preview: { removes: [], stays: [], risks: [], incomplete: true } } })

export async function lookUndo(p: Project, q: UndoQuest, later: readonly UndoLater[], keep: readonly UndoKeep[] = [], disposable = false, repo?: string): Promise<UndoLook> {
  const base = rev(q.base), tip = rev(q.tip), commit = rev(q.commit)
  const compared = later
    .map((x, i) => ({ i, base: rev(x.base), tip: rev(x.tip), taken: x.taken ? 1 : 0 }))
    .filter(x => x.base && x.tip)
    .slice(-COMPARED)

  // Keep a separate bounded value so repairs never displace a current file comparison.
  const repairs = later.flatMap(x => x.earlier ?? [])
  const earlier = repairs
    .map(x => ({ base: rev(x.base), tip: rev(x.tip) }))
    .filter(x => x.base && x.tip)
    .slice(-COMPARED)

  const g = await git(p, LOOK, {
    BASE: base,
    TIP: tip,
    COMMIT: commit,
    LATER: compared.map(x => `${x.i} ${x.base} ${x.tip} ${x.taken}`).join("\n"),
    EARLIER: earlier.map(x => `0 ${x.base} ${x.tip} 1`).join("\n"),
    KEEP: keep.map(x => `${rev(x.base) || "-"} ${rev(x.tip) || "-"} ${x.joined ? 1 : 0}`).join("\n"),
    MAX_FILES: `${FILES}`,
    MAX_FILE: `${FILE_BYTES}`,
    MAX_ALL: `${ALL_BYTES}`,
  }, disposable, repo)
  if (!g.ready) return { wait: g.err || "Git is not ready." }

  const main = /^@main ([0-9a-f]{40,64})$/m.exec(g.out)?.[1]
  if (!g.ok || !main) return { wait: g.err || "Git is not ready." }
  const taken = /^@taken ([0-9a-f]{40,64})$/m.exec(g.out)?.[1]
  if (taken) return { taken }
  if (/^@unknown$/m.test(g.out)) return unknown(main)
  const range = /^@range ([0-9a-f]{40,64}) ([0-9a-f]{40,64})$/m.exec(g.out)
  const can = /^@can (yes|clash|unknown)$/m.exec(g.out)?.[1] as UndoFound["can"] | undefined
  if (!range || !can || !/^@done$/m.test(g.out)) return { wait: g.err || "Git is not ready." }

  const shares = new Set([...g.out.matchAll(/^@later (\d+)$/gm)].map(m => Number(m[1])))
  const newer: UndoFound["newer"] = later
    .filter((x, i) => !x.taken && (x.builds || shares.has(i)))
    .sort((a, b) => a.n - b.n)
    .map(x => ({ n: x.n, title: x.title }))
  if (/^@outside$/m.test(g.out)) newer.push({ title: OUTSIDE })

  let whole = !/^@left$/m.test(g.out)
  const files: UndoFile[] = []
  for (const m of g.out.matchAll(/^@file ([01]) ([01]) p([A-Za-z0-9+/=]*) o([A-Za-z0-9+/=]*) d([A-Za-z0-9+/=]*)$/gm)) {
    const binary = m[1] === "1", cut = m[2] === "1", old = text(m[4]!)
    if (cut) whole = false
    files.push({ path: text(m[3]!), ...(old ? { old } : {}), ...(binary && { binary }), ...(cut && { cut }), lines: changed(text(m[5]!)) })
  }

  const found: UndoFound = {
    main,
    can,
    // A change made outside of a quest has no number and comes last; it must not fall off the list unseen.
    newer: newer.length > NEWER && !newer.at(-1)!.n ? [...newer.slice(0, NEWER - 1), newer.at(-1)!] : newer.slice(0, NEWER),
    ...(newer.length > NEWER && { more: newer.length - NEWER }),
    ...undoTouches(files, whole),
  }
  const retained = new Set([...g.out.matchAll(/^@retained (\d+)$/gm)].map(m => Number(m[1])))
  const complete = whole && !/^@missing$/m.test(g.out) && compared.length === later.length && earlier.length === repairs.length
  found.preview = undoPreview(q, later, found, retained, /^@landed$/m.test(g.out), complete, NEWER)
  return {
    found,
    from: range[1]!,
    tip: range[2]!,
  }
}
