/**
 * Detects when a Leader's plan names files that exist only on another open quest's branch
 * (not on main and not on this quest's own branch when keeping finished work), and decides
 * whether this quest can wait for those quests or must plan without them (Start anyway / cycle).
 */
import { git } from "./git.ts"
import { cleanPath } from "./leaders.ts"
import type { Project, Quest } from "./types.ts"

export type AbsentHit = { quest: number; files: string[] }

export type CycleQuest = Pick<
  Quest,
  "n" | "title" | "goal" | "words" | "whole" | "after" | "behind" | "state" | "pushed" | "anyway"
>

/** Open quests in a workspace: same rule as buildOnBlockers (delivered, stopped, and pushed-stuck are done). */
export const isOpenQuest = (q: Pick<Quest, "state" | "pushed">): boolean =>
  q.state !== "delivered" && q.state !== "stopped" && !(q.state === "stuck" && !!q.pushed)

/**
 * Extracts quest number N from a quest or task ref (origin/ichor/qN, origin/ichor/qN-*,
 * refs/remotes/origin/ichor/qN, etc.). Ensures q3 never matches q36.
 */
export function branchQuestNumber(ref: string): number | undefined {
  const s = ref.trim()
    .replace(/^refs\/remotes\/origin\//, "")
    .replace(/^refs\/heads\//, "")
    .replace(/^origin\//, "")
  const m = /^ichor\/q([1-9]\d*)(?:$|[-/])/.exec(s)
  if (!m) return undefined
  const n = Number(m[1])
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}

/** Collects cleaned, unique, safe paths from `files` only (excluding scouts; never reading brief text). */
export function planPaths(tasks: readonly { role?: string; files?: readonly string[] }[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const t of tasks) {
    if (t.role === "scout") continue
    for (const raw of t.files ?? []) {
      if (typeof raw !== "string" || /[\0\r\n]/.test(raw)) continue
      const p = cleanPath(raw)
      if (!p || p === "." || p === ".." || p.startsWith("../") || p.endsWith("/..") || p.includes("/../")) continue
      if (seen.has(p)) continue
      seen.add(p)
      out.push(p)
    }
  }
  return out
}

/** Parses `waits` quest numbers from a Leader's JSON answer, keeping only open quests in the same workspace. */
export function readWaits(raw: unknown, selfN: number, open: ReadonlySet<number>): number[] {
  if (!Array.isArray(raw)) return []
  const out = new Set<number>()
  for (const v of raw.slice(0, 50)) {
    const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN
    if (Number.isInteger(n) && n > 0 && n !== selfN && open.has(n)) out.add(n)
  }
  return [...out].sort((a, b) => a - b)
}

/**
 * Single git script run under flock via `git()`:
 * - Checks which paths in $PATHS are missing from origin/$MAIN (and origin/$OWN when keeping finished work).
 * - For only those missing paths, checks origin/ichor/qN and origin/ichor/qN-* for each N in $OPEN.
 * - Batch-checks exact ref:path objects, so folders and their children are independent.
 * - Only paths absent at that ref's merge base with main are new.
 * - All paths and quest numbers arrive strictly through environment variables.
 */
export const ABSENT_SCRIPT = `paths=()
while IFS= read -r p; do
  if [ -n "$p" ]; then paths+=("$p"); fi
done <<< "\${PATHS:-}"
[ \${#paths[@]} -gt 0 ] || exit 0

# Batch one stage at a time. Only numeric path indexes are split on spaces.
# Check the tree itself too: cat-file reports an unknown ref as a missing path.
lookup() {
  local want=$1 i j kind input types
  local queries=()
  matches=()
  for i in "\${!trees[@]}"; do
    queries+=("\${trees[i]}^{tree}")
    for j in \${candidates[i]}; do queries+=("\${trees[i]}:\${paths[j]}"); done
  done
  printf -v input '%s\\n' "\${queries[@]}"
  types=$(git cat-file --batch-check='%(objecttype)' <<< "\${input%$'\\n'}") || exit 1
  {
    for i in "\${!trees[@]}"; do
      IFS= read -r kind && [ "$kind" = tree ] || exit 1
      matches[i]=""
      for j in \${candidates[i]}; do
        IFS= read -r kind || exit 1
        case "$kind" in
          blob|tree|commit) kind=present ;;
          "\${trees[i]}:\${paths[j]} missing") kind=missing ;;
          *) exit 1 ;;
        esac
        if [ "$kind" = "$want" ]; then matches[i]+=" $j"; fi
      done
    done
    if IFS= read -r kind; then exit 1; fi
  } <<< "$types"
}

trees=("origin/$MAIN")
candidates=("\${!paths[*]}")
lookup missing
missing=\${matches[0]}
[ -n "$missing" ] || exit 0
if [ -n "\${OWN:-}" ]; then
  if own=$(git rev-parse -q --verify "refs/remotes/origin/$OWN"); then
    trees=("$own")
    candidates=("$missing")
    lookup missing
    missing=\${matches[0]}
  else
    [ "$?" -eq 1 ] || exit 1
  fi
fi
[ -n "$missing" ] || exit 0
for j in $missing; do printf '@missing %s\\n' "\${paths[j]}"; done

# Ask Git for the same patterns in one scan, then replay in OPEN order.
patterns=()
for n in \${OPEN:-}; do
  patterns+=("refs/remotes/origin/ichor/q$n" "refs/remotes/origin/ichor/q$n-*")
done
[ \${#patterns[@]} -gt 0 ] || exit 0
listing=$(git for-each-ref --format='%(refname) %(objectname)' "\${patterns[@]}") || exit 1
[ -n "$listing" ] || exit 0
refs=()
trees=()
candidates=()
by_quest=()
while read -r ref tip; do
  [[ "$ref" =~ ^refs/remotes/origin/ichor/q([0-9]+) ]] || exit 1
  n=\${BASH_REMATCH[1]}
  by_quest[n]+=" \${#refs[@]}"
  refs+=("$ref")
  trees+=("$tip")
  candidates+=("$missing")
done <<< "$listing"
lookup present

# Only refs containing a planned path need a merge base. Exit 1 means
# unrelated histories; any other failure invalidates the whole scan.
candidates=("\${matches[@]}")
previous=""
for i in "\${!trees[@]}"; do
  tip=\${trees[i]}
  unset 'trees[i]'
  [ -n "\${candidates[i]}" ] || continue
  # A quest and its last task often point to the same commit.
  if [ "$tip" != "$previous" ]; then
    if base=$(git merge-base "origin/$MAIN" "$tip"); then
      [ -n "$base" ] || exit 1
    else
      [ "$?" -eq 1 ] || exit 1
      base=""
    fi
    previous=$tip
  fi
  if [ -n "$base" ]; then trees[i]=$base; fi
done
if [ \${#trees[@]} -gt 0 ]; then lookup missing; fi
for n in \${OPEN:-}; do
  for i in \${by_quest[n]:-}; do
    [ -n "\${candidates[i]}" ] || continue
    if [ -z "\${trees[i]:-}" ]; then
      printf '@warn No merge base for origin/%s and %s\\n' "$MAIN" "\${refs[i]}"
    elif [ -n "\${matches[i]}" ]; then
      printf '@hit %s %s\\n' "$n" "\${refs[i]}"
      for j in \${matches[i]}; do printf '@exact %s\\n' "\${paths[j]}"; done
    fi
  done
done
`

/** Parses output of ABSENT_SCRIPT into sorted quest hits with deduplicated matched file/folder paths. */
export function parseAbsentOutput(
  out: string,
  open: ReadonlySet<number>,
  fallbackMissing?: readonly string[],
): AbsentHit[] {
  const missing: string[] = []
  const byQuest = new Map<number, Set<string>>()
  let curQuest: number | undefined

  for (const rawLine of out.split(/\r?\n/)) {
    if (rawLine.startsWith("@missing ")) {
      const m = rawLine.slice(9)
      if (m && !missing.includes(m)) missing.push(m)
      continue
    }
    if (rawLine.startsWith("@hit ")) {
      const rest = rawLine.slice(5)
      const sp = rest.indexOf(" ")
      if (sp <= 0) { curQuest = undefined; continue }
      const nStr = rest.slice(0, sp)
      const ref = rest.slice(sp + 1).trim()
      const bn = branchQuestNumber(ref)
      curQuest = bn !== undefined && String(bn) === nStr && open.has(bn) ? bn : undefined
      continue
    }
    const exact = rawLine.startsWith("@exact ")
    if ((exact || rawLine.startsWith("@path ")) && curQuest !== undefined) {
      const line = rawLine.slice(exact ? 7 : 6)
      if (!line) continue
      const targets = missing.length ? missing : (fallbackMissing ?? [])
      const set = byQuest.get(curQuest) ?? new Set<string>()
      if (targets.length) {
        for (const m of targets) {
          if (line === m || (!exact && line.startsWith(`${m}/`))) set.add(m)
        }
      } else {
        set.add(line)
      }
      if (set.size) byQuest.set(curQuest, set)
    }
  }

  return [...byQuest.entries()]
    .filter(([, files]) => files.size > 0)
    .sort((a, b) => a[0] - b[0])
    .map(([quest, files]) => ({ quest, files: [...files] }))
}

/**
 * True if waiting on `target` would form a cycle because `target` already waits for `q.n`
 * directly or transitively (via `after`, `behind`, or words via `buildsOn`).
 */
export function wouldCycle(
  q: Pick<Quest, "n">,
  target: number,
  quests: readonly CycleQuest[],
  buildsOn: (q: Pick<Quest, "n" | "title" | "goal" | "words" | "whole">) => number[],
): boolean {
  if (target === q.n) return true
  const byN = new Map<number, CycleQuest>()
  for (const o of quests) if (isOpenQuest(o)) byN.set(o.n, o)
  const seen = new Set<number>([target])
  const queue: number[] = [target]
  while (queue.length) {
    const cur = queue.shift()!
    const o = byN.get(cur)
    if (!o || o.anyway) continue
    const deps = [...(o.after ?? []), ...(o.behind ?? []), ...buildsOn(o)]
    for (const d of deps) {
      if (!Number.isInteger(d) || d <= 0 || d === cur) continue
      if (d === q.n) return true
      if (!seen.has(d) && byN.has(d)) {
        seen.add(d)
        queue.push(d)
      }
    }
  }
  return false
}

/** Splits hits into quests that `q` can wait for vs quests it cannot wait for (`anyway` or cycle). */
export function splitWaitable(
  q: Pick<Quest, "n" | "anyway">,
  hits: readonly AbsentHit[],
  quests: readonly CycleQuest[],
  buildsOn: (q: Pick<Quest, "n" | "title" | "goal" | "words" | "whole">) => number[],
): { wait: number[]; cannot: AbsentHit[] } {
  if (q.anyway) return { wait: [], cannot: [...hits] }
  const wait = new Set<number>()
  const cannot: AbsentHit[] = []
  for (const h of hits) {
    if (wouldCycle(q, h.quest, quests, buildsOn)) cannot.push(h)
    else wait.add(h.quest)
  }
  return { wait: [...wait].sort((a, b) => a - b), cannot }
}

/** The single message sent to the same Leader thread when waiting on those open quest(s) is not possible. */
export function absentPrompt(hits: readonly AbsentHit[]): string {
  const withFiles = hits.filter(h => h.files.length > 0)
  let head: string
  if (hits.length === 1) {
    const h = hits[0]!
    head = h.files.length
      ? `These files are only in quest ${h.quest}, which is not live and is not waited for: ${h.files.join(", ")}.`
      : `Quest ${h.quest} is not live and is not waited for.`
  } else if (withFiles.length) {
    const lines = hits.map(h => h.files.length ? `- quest ${h.quest}: ${h.files.join(", ")}` : `- quest ${h.quest}`)
    head = `These files are only in open quests that are not live and are not waited for:\n${lines.join("\n")}`
  } else {
    const nums = hits.map(h => h.quest)
    head = `Quests ${nums.slice(0, -1).join(", ")} and ${nums.at(-1)} are not live and are not waited for.`
  }
  return `${head}\n\nPlan without them or make them new under this quest, and send the whole plan again in the same JSON block as before.`
}

/** Runs one `git()` call to check whether any planned file exists only on another open quest's branch. */
export async function findAbsentFiles(
  p: Project,
  q: Pick<Quest, "n" | "project">,
  paths: readonly string[],
  openNums: readonly number[],
  opts: { keepBranch?: boolean; repo?: string } = {},
): Promise<{ wait: string } | { hits: AbsentHit[]; warn?: string }> {
  const validOpen = [...new Set(openNums.filter(n => Number.isInteger(n) && n > 0 && n !== q.n))].sort((a, b) => a - b)
  if (!paths.length || !validOpen.length) return { hits: [] }
  const env: Record<string, string> = {
    PATHS: paths.join("\n"),
    OPEN: validOpen.join(" "),
    ...(opts.keepBranch && { OWN: `ichor/q${q.n}` }),
  }
  const res = await git(p, ABSENT_SCRIPT, env, false, opts.repo)
  if (!res.ready) return { wait: `Git waits: ${res.err}` }
  if (!res.ok) {
    // @missing marks the end of the base lookup. Git output can contain private paths and credentials.
    const stage = /^@missing /m.test(res.out) ? "open quest branch scan" : "base branch lookup"
    const context = `paths=${paths.length}, openQuests=${validOpen.length}, keepBranch=${!!opts.keepBranch}`
    const reason = res.err === "It took too long." ? "timeout" : res.err.trim() ? "stderr withheld" : "no stderr"
    const warn = `Absent-file check failed for quest ${q.n}: ${stage} (${context}), ${reason}`
    console.warn(warn)
    return { hits: [], warn }
  }
  const hits = parseAbsentOutput(res.out, new Set(validOpen))
  const warnings = res.out.split(/\r?\n/).filter(line => line.startsWith("@warn "))
  if (!warnings.length) return { hits }
  const warn = `Absent-file check incomplete for quest ${q.n}: ${warnings.map(line => line.slice(6)).join("; ")}`
  console.warn(warn)
  return { hits, warn }
}
