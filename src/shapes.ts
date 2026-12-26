/**
 * When a file of Ichor was split (deploy/moves), a branch that still has the old file joins through deploy/moves/join.ts, which brings it
 * into the new shape first. This is where Ichor's own joining learns of it. While both sides have the same shape it is Git and nothing
 * else, and it only looks at Ichor's own repository.
 */
import { repoOf } from "./github.ts"
import type { Project } from "./types.ts"

const isOwn = (p: Pick<Project, "url">) => { const own = process.env.ICHOR_REPO ?? "https://github.com/MarioGK/Ichor"; return p.url === own || !!repoOf(own) && repoOf(p.url) === repoOf(own) }
/** The workspaces whose main branch has a split, as its last Git step saw it. */
const split = new Set<string>()

/**
 * Bash, run in a copy after the fetch. `git merge` and `git merge-tree --write-tree` of two versions of different shape go through the
 * script, of whichever side has the split; everything else is Git itself. What a look gave is kept, because the same is asked often.
 */
const SHAPES = `[ -z "$(git ls-tree --name-only "origin/$MAIN" deploy/moves/ 2>/dev/null | grep '\.done$' || true)" ] || echo @split
exec 8>&2
ichor_shape() { command git ls-tree --name-only "$1" deploy/moves/ 2>/dev/null | grep '\.done$' | sort || true; }
# A script that cannot run is no clash: the step ends here with an error, so the quest waits and tries it again, and its branch stays as it is.
ichor_join() {
  local rc=0 said at="$HOME/ichor/bin/moves/$(command git rev-parse "$1:deploy/moves")"; shift
  if [ ! -e "$at/deploy/moves/join.ts" ]; then
    said=$(mktemp -d "$at.XXXXXX" 2>/dev/null) || { mkdir -p "$HOME/ichor/bin/moves"; said=$(mktemp -d "$at.XXXXXX"); }
    command git archive "$ichor_from" deploy/moves | tar x -C "$said"
    mv -T "$said" "$at" 2>/dev/null || rm -rf "$said"
  fi
  said=$(bun "$at/deploy/moves/join.ts" "$@" 2>&1) || rc=$?
  if [ "$rc" -gt 1 ] || { [ "$rc" -eq 1 ] && ! grep -q '^CONFLICT in ' <<< "$said"; }; then
    echo "Joining across a split file did not work: $(tail -n 3 <<< "$said" | tr '\n' ' ' | cut -c1-300)" >&8
    exit 70
  fi
  if [ "$1" = --undo-range ]; then
    [[ "$said" =~ ^[0-9a-f]{40,64}[[:space:]][0-9a-f]{40,64}$ ]] || exit 70
    read -r patch_from patch_tip <<< "$said"
  fi
  return "$rc"
}
# Whether two versions have another shape, and in ichor_from the one with a split that the other lacks: only there is its script sure to be.
ichor_other() {
  local a b; a=$(ichor_shape "$1"); b=$(ichor_shape "$2")
  [ "$a" != "$b" ] || return 1
  ichor_from="$2"; [ -n "$(comm -13 <(printf '%s\n' "$a") <(printf '%s\n' "$b") | grep . || true)" ] || ichor_from="$1"
}
git() {
  local a b m="" i rc=0 seen ichor_from
  if [ "\${1:-}" = merge ] && [ $# -gt 1 ] && [[ "\${!#}" != -* ]]; then
    b="\${!#}"
    ichor_other HEAD "$b" || { command git "$@"; return; }
    for ((i = 1; i < $#; i++)); do [ "\${!i}" != -m ] || { i=$((i + 1)); m="\${!i}"; }; done
    ichor_join "$ichor_from" "$b" \${m:+-m "$m"}
    return
  fi
  if [ "\${1:-}" = merge-tree ] && [ "\${2:-}" = --write-tree ] && [ $# -eq 4 ]; then
    a=$(command git rev-parse -q --verify "$3^{commit}") && b=$(command git rev-parse -q --verify "$4^{commit}") || { command git "$@"; return; }
    ichor_other "$a" "$b" || { command git "$@"; return; }
    seen="$HOME/ichor/bin/moves/seen/$(command git rev-parse "$ichor_from:deploy/moves")/$a-$b"
    if [ ! -e "$seen" ]; then ichor_join "$ichor_from" --look "$a" "$b" || rc=$?; mkdir -p "\${seen%/*}"; echo "$rc" > "$seen"; fi
    return "$(cat "$seen")"
  fi
  command git "$@"
}
`

/** What Git steps of this workspace begin with. */
export const shapes = (p: Pick<Project, "url">) => isOwn(p) ? SHAPES : ""

/** Takes the word about a split out of what a step printed, and remembers it. */
export function heardShape(p: Pick<Project, "id" | "url">, out: string): string {
  if (!isOwn(p) || !/^@ready$/m.test(out)) return out
  if (!/^@split$/m.test(out)) { split.delete(p.id); return out }
  split.add(p.id)
  return out.replace(/^@split\n/m, "")
}

/** An agent that is asked to join by hand hears which command does it while a split is on its way. Otherwise the message stays as it is. */
export function tellShape(text: string, p?: Pick<Project, "id">): string {
  if (!(p ? split.has(p.id) : split.size) || !/\b[Mm]erge origin\//.test(text)) return text
  return `${text}

A large file was split on the main branch. If your branch still has the old file, use this instead of git merge, for origin/main or the branch of the quest: git fetch origin && m=$(mktemp -d) && git archive origin/main deploy/moves | tar x -C "$m" && bun "$m/deploy/moves/join.ts" origin/BRANCH
It ends as git merge does: solve what clashes and commit. Never bring back code into the old file.`
}

// Both preview and confirmation reverse exactly the same patch, keeping the original IDs for history.
export const undoRange = (tip: "tip_sha" | "commit_sha") => `patch_from="$from_sha"
patch_tip="$${tip}"
if declare -F ichor_shape >/dev/null && [ "$(ichor_shape "$patch_tip")" != "$(ichor_shape HEAD)" ] &&
    [ "$(ichor_shape "$patch_from")" = "$(ichor_shape "$patch_tip")" ]; then
  ichor_from=HEAD
  ichor_join HEAD --undo-range HEAD "$patch_from" "$patch_tip"
fi`
