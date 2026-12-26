/**
 * When a file of Ichor was split (deploy/moves), quests that still have the old file join through deploy/moves/join.ts, which brings them
 * into the new shape first. This is where Ichor's own joining learns of it. While nothing is split it does nothing at all, and it only
 * looks at Ichor's own repository. The script always comes from the main branch, never from a quest.
 */
import { repoOf } from "./github.ts"
import type { Project } from "./types.ts"

const isOwn = (p: Pick<Project, "url">) => { const own = process.env.ICHOR_REPO ?? "https://github.com/MarioGK/Ichor"; return p.url === own || !!repoOf(own) && repoOf(p.url) === repoOf(own) }
/** The workspaces whose main branch has a split, as its last Git step saw it. */
const split = new Set<string>()

/**
 * Bash, run in a copy after the fetch. With a split on main, `git merge` and `git merge-tree --write-tree` of two versions of different
 * shape go through the script; everything else is Git itself. A look only says 0 or 1. What a look or a new shape gave is kept, because the same is asked often.
 */
const SHAPES = `ichor_split=$(git ls-tree --name-only "origin/$MAIN" deploy/moves/ 2>/dev/null | grep '\\.done$' || true)
if [ -n "$ichor_split" ]; then
  echo @split
  ichor_moves="$HOME/ichor/bin/moves/$(git rev-parse "origin/$MAIN:deploy/moves")"
  if [ ! -e "$ichor_moves/deploy/moves/join.ts" ]; then
    mkdir -p "$ichor_moves.$$" && git archive "origin/$MAIN" deploy/moves | tar x -C "$ichor_moves.$$"
    mv -T "$ichor_moves.$$" "$ichor_moves" 2>/dev/null || rm -rf "$ichor_moves.$$"
  fi
  mkdir -p "$ichor_moves/seen"; exec 8>&2
  ichor_shape() { command git ls-tree --name-only "$1" deploy/moves/ 2>/dev/null | grep '\\.done$' || true; }
  # A script that cannot run is no clash: the step ends here with an error, so the quest waits and tries it again, and its branch stays as it is.
  ichor_join() {
    local rc=0 said
    said=$(bun "$ichor_moves/deploy/moves/join.ts" "$@" 2>&1) || rc=$?
    if [ "$rc" -gt 1 ] || { [ "$rc" -eq 1 ] && ! grep -q '^CONFLICT in ' <<< "$said"; }; then
      echo "Joining across a split file did not work: $(tail -n 3 <<< "$said" | tr '\n' ' ' | cut -c1-300)" >&8
      exit 70
    fi
    return "$rc"
  }
  git() {
    local a b m="" i rc=0 seen
    if [ "\${1:-}" = merge ] && [ $# -gt 1 ] && [[ "\${!#}" != -* ]]; then
      b="\${!#}"
      [ "$(ichor_shape HEAD)" != "$(ichor_shape "$b")" ] || { command git "$@"; return; }
      for ((i = 1; i < $#; i++)); do [ "\${!i}" != -m ] || { i=$((i + 1)); m="\${!i}"; }; done
      ichor_join "$b" \${m:+-m "$m"}
      return
    fi
    if [ "\${1:-}" = merge-tree ] && [ "\${2:-}" = --write-tree ] && [ $# -eq 4 ]; then
      a=$(command git rev-parse -q --verify "$3^{commit}") && b=$(command git rev-parse -q --verify "$4^{commit}") || { command git "$@"; return; }
      [ "$(ichor_shape "$a")" != "$(ichor_shape "$b")" ] || { command git "$@"; return; }
      seen="$ichor_moves/seen/$a-$b"
      if [ ! -e "$seen" ]; then ichor_join --look "$a" "$b" || rc=$?; echo "$rc" > "$seen"; fi
      return "$(cat "$seen")"
    fi
    command git "$@"
  }
fi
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
