/**
 * Tested once, together: which part or quest a failure belongs to, and the Git step that joins several finished quests. No store, no engine.
 */
import { CHECK_TARGETS, readChecks } from "./merged-checks.ts"
import { failedLines } from "./proving.ts"

export type Owner = { n: number; files: readonly string[] }

/** How well a line of an output names one of these files: the length of the longest path or file name in it, or 0. */
function names(line: string, files: readonly string[]): number {
  let best = 0
  for (const f of files) {
    const base = f.slice(f.lastIndexOf("/") + 1)
    if (line.includes(f)) best = Math.max(best, f.length + 1_000)
    else if (base.length > 5) {
      const i = line.indexOf(base)
      if (i >= 0 && !/[\w.-]/.test(line[i - 1] ?? " ") && !/\w/.test(line[i + base.length] ?? " ")) best = Math.max(best, base.length)
    }
  }
  return best
}

/** The one whose files a text names best. */
export function bestOwner(text: string, owners: readonly Owner[]): Owner | undefined {
  let who: Owner | undefined, best = 0
  for (const o of owners) {
    const hit = Math.max(0, ...text.split("\n").map(l => names(l, o.files)))
    if (hit > best) { best = hit; who = o }
  }
  return who
}

/** The lines that say what failed, given to the one whose files they name. What names nobody stands under 0. */
export function blame(output: string, owners: readonly Owner[], most = 6_000): Map<number, string[]> {
  const out = new Map<number, string[]>()
  for (const line of failedLines(output, most).split("\n").filter(l => l.trim())) {
    let who = 0, best = 0
    for (const o of owners) {
      const hit = names(line, o.files)
      if (hit > best) { best = hit; who = o.n }
    }
    const list = out.get(who)
    if (list) list.push(line)
    else out.set(who, [line])
  }
  return out
}

/** Splits those that failed together in two: the ones that seem to have done it, and the others. Without a hint it is cut in the middle. */
export function halves<T>(all: readonly T[], suspects: readonly T[]): [likely: T[], others: T[]] {
  if (suspects.length && suspects.length < all.length) return [all.filter(x => suspects.includes(x)), all.filter(x => !suspects.includes(x))]
  const half = Math.ceil(all.length / 2)
  return [all.slice(half), all.slice(0, half)]
}

const PROOF_PARTS = `# Another release can include individual tasks while this quest still has work left.
for part in \${PROOF_PARTS:-}; do
  if git merge-base --is-ancestor "$part" "$comparison"; then
    echo "@included $part"
  elif [ "$?" = 1 ] && git merge-base --is-ancestor "$part" "$head"; then
    # Only a unique fork can prove the whole task range is absent from main.
    fork=$(git merge-base --all "$part" "$comparison") || continue
    [[ "$fork" =~ ^[0-9a-f]{40,64}$ ]] && echo "@fork $part $fork"
  fi
done`

/**
 * Joins the commits of LIST ("number commit [release base]" on each line) on top of the newest main. One that is on main already is @there, one that
 * clashes with main is @clash with its files, and one that only clashes with another of the list waits for the next time (@later).
 */
export const JOIN_ALL = `git checkout -q -B together "origin/$MAIN"
while read -r n c release base; do
  [ -n "$n" ] || continue
  git cat-file -e "$c^{commit}" 2>/dev/null || git fetch -q origin "$c" 2>/dev/null || true
  if git merge-base --is-ancestor "$c" "origin/$MAIN"; then
    echo "@there $n"
    if [ -n "$release" ] && git merge-base --is-ancestor "$release" "origin/$MAIN" &&
       git merge-base --is-ancestor "$c" "$release" && git merge-base --is-ancestor "$base" "$release"; then
      echo "@released $n"
    fi
    continue
  fi
  git diff --name-only "origin/$MAIN...$c" | head -400 | sed "s/^/@file $n /"
  if git merge -q --no-edit -m "Quest $n" "$c" >/dev/null 2>&1; then
    git merge-base --is-ancestor "origin/$MAIN" "$c" || echo @newer
    echo "@in $n"; continue
  fi
  clash=$(git diff --name-only --diff-filter=U)
  git merge --abort 2>/dev/null || git reset -q --hard
  if git merge-tree --write-tree "origin/$MAIN" "$c" >/dev/null 2>&1; then echo "@later $n"
  else echo "@clash $n"; printf '%s\\n' "$clash" | sed "s/^/@with $n /"; fi
done <<< "$LIST"
comparison=$(git rev-parse "origin/$MAIN")
head=$(git rev-parse HEAD)
${PROOF_PARTS}
ref=""
if [ "$head" != "$(git rev-parse "origin/$MAIN")" ] && ! grep -Eq "^[0-9]+ $head( |$)" <<< "$LIST"; then
  ref="ichor/q$LEAD-together-\${head:0:8}"
  git push -q -f origin "$head:refs/heads/$ref"
fi
for f in deploy/starts.ts scripts/starts.sh; do if git cat-file -e "HEAD:$f" 2>/dev/null; then echo "@starts $f"; break; fi; done
${CHECK_TARGETS}
echo "@main $comparison"
echo "@head $head $(git rev-parse "HEAD^{tree}") $ref"
printf '@subj %s\\n' "$(git log -1 --format='%s' "origin/$MAIN" 2>/dev/null | head -n 1)"`

/** The same words about one quest as it is, without joining anything. Its old code is where it began. */
export const OWN = `git cat-file -e "$COMMIT^{commit}" 2>/dev/null || git fetch -q origin "$COMMIT"
for f in deploy/starts.ts scripts/starts.sh; do
  if git cat-file -e "$COMMIT:$f" 2>/dev/null; then echo "@starts $f"; break; fi
  # A quest from before there was a start test. The whole check is still not its business: it runs when it is live.
  if git cat-file -e "origin/$MAIN:$f" 2>/dev/null; then echo "@older"; break; fi
done
echo "@in $N"
comparison=$(git merge-base "origin/$MAIN" "$COMMIT")
head=$COMMIT
${PROOF_PARTS}
echo "@main $comparison"
echo "@head $COMMIT $(git rev-parse "$COMMIT^{tree}") "`

export type Joined = { forks?: ReadonlyMap<string, string>; included?: ReadonlySet<string>; newer?: boolean; checks?: string[]; checkScript?: string; head: string; /** What Git said, to go on with it after a restart. */ said?: string; main: string; /** The command that says whether this version starts, when the repository has one. */ starts?: string; /** Main has a start test, and this version is from before it. */ older?: boolean; tree: string; ref?: string; subject: string; in: number[]; there: number[]; released?: number[]; later: number[]; clash: Map<number, string[]>; files: Map<number, string[]> }

export function readJoin(out: string): Joined | undefined {
  const head = /^@head ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ?(\S*)$/m.exec(out)
  if (!head) return
  const nums = (tag: string) => [...out.matchAll(new RegExp(`^@${tag} (\\d+)$`, "gm"))].map(m => Number(m[1]))
  const lists = (tag: string) => {
    const map = new Map<number, string[]>()
    for (const m of out.matchAll(new RegExp(`^@${tag} (\\d+) (.+)$`, "gm"))) map.set(Number(m[1]), [...(map.get(Number(m[1])) ?? []), m[2]!.trim()])
    return map
  }
  const clash = lists("with")
  const starts = /^@starts (\S+)$/m.exec(out)?.[1]
  for (const n of nums("clash")) if (!clash.has(n)) clash.set(n, [])
  const included = new Set([...out.matchAll(/^@included ([0-9a-f]{40,64})$/gm)].map(m => m[1]!))
  const forks = new Map([...out.matchAll(/^@fork ([0-9a-f]{40,64}) ([0-9a-f]{40,64})$/gm)].map(m => [m[1]!, m[2]!] as const))
  return { forks, included, newer: /^@newer$/m.test(out), ...readChecks(out), head: head[1]!, main: /^@main (\S+)$/m.exec(out)?.[1] ?? "", ...(/^@older$/m.test(out) && { older: true }), ...(starts && { starts: `${starts.endsWith(".ts") ? "bun" : "bash"} ${starts}` }), tree: head[2]!, ...(head[3] && { ref: head[3] }), subject: /^@subj (.*)$/m.exec(out)?.[1]?.trim() ?? "", in: nums("in"), there: nums("there"), released: nums("released"), later: nums("later"), clash, files: lists("file") }
}
