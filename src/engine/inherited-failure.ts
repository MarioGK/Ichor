/** A check can fail only because the quest began on a broken main that has moved on since. When the same complete compiler errors
 * fail on that old main too, in files that main changed and the quest did not, exactly that main is joined once and every check runs
 * again. A separate conflict probe can only ask for repair. A join is never proof: the joined commit is a new, unproven candidate. */
import { isDeepStrictEqual } from "node:util"
import { git } from "../git.ts"
import { sameGitObjectFormat } from "../git-object-format.ts"
import { pendingRefinement } from "../god/pending-refinement.ts"
import { isInconclusiveRun } from "../proof-evidence.ts"
import { needsNativeRelease } from "../release-checks.ts"
import { isMultiRepoQuest, projectReposDigest } from "../repos.ts"
import { confirmWrite, get } from "../store.ts"
import type { Project, Proof, ProofRun } from "../types.ts"
import { compileConflict, conflictProbe } from "./compile-conflict.ts"
import { branchOf, clean, fresh, parseFiles, tasksOf, type Kept, type KeptTask } from "./kept.ts"
import { proofLogs } from "./proof-progress.ts"
import { closeWait, writeQuest } from "./record.ts"
import { repair } from "./repair.ts"
import { mainFrom } from "./say.ts"
import { clashWhy } from "./turn.ts"

/** Tips of one quest that may be handled like this in its whole life. Each tip gets one attempt. */
export const MAIN_REFRESHES = 2

/** Written before the branch moves. `joined` is the only commit that counts as this join afterwards. Without it main clashed. */
export type MainRefresh = { commit: string; main: string; joined?: string; at: number; failed: { id: string; now?: string; before?: string }[] }

const CUT = /^\.\.\. \(\d+ characters left out\) \.\.\.$/m
const ERROR = /\berror [A-Z]+\d+\b/
const PLACED = /^(?:\d+>)?([^\t]+?)(\(\d+,\d+\)): (error [A-Z]+\d+: .*?)(?: \[[^\]]+\])?$/
const TOTAL = /^\s*(?:Build failed with )?(\d+) error\(s\)|^\s*Found (\d+) errors?\b/i

/** Every compiler error of a log and the file it names. Undefined unless the log is whole, each error has its place, and the one
 * total that the compiler printed says the same number. */
export function diagnostics(log: string | undefined): Map<string, string> | undefined {
  if (!log || CUT.test(log)) return
  const lines = log.replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/).filter(l => !l.startsWith("$ "))
  const totals = lines.flatMap(l => { const m = TOTAL.exec(l); return m ? [Number(m[1] ?? m[2])] : [] })
  const raw = [...new Set(lines.filter(l => ERROR.test(l)).map(l => l.trim()))]
  // A shared run repeats its first errors shortened. The whole line stands there too, or the total does not fit.
  const errors = raw.filter(l => !raw.some(o => o !== l && o.includes(l)))
  if (totals.length !== 1 || !errors.length || totals[0] !== errors.length) return
  const found = new Map<string, string>()
  for (const line of errors) {
    const m = PLACED.exec(line)
    if (!m) return
    const path = m[1]!.replaceAll("\\", "/"), key = `${path.slice(path.lastIndexOf("/") + 1)}${m[2]}: ${m[3]}`
    if ((found.get(key) ?? path) !== path) return // Two files of the same name: nobody can say which is which.
    found.set(key, path)
  }
  return found
}

// Both scripts run after git() has fetched, under the lock of the repository. The same commits and DATE always make the same join.
const MAKE = `make() {
  GIT_AUTHOR_DATE="$DATE" GIT_COMMITTER_DATE="$DATE" git commit-tree "$1" -p "$COMMIT" -p "$2" -m "Merge $MAIN into $B"
}
`
const REFS = `tip=$(git rev-parse --verify "origin/$B^{commit}")
main=$(git rev-parse --verify "origin/$MAIN^{commit}")
`
const CHECK = `${REFS}no() { echo "@no $1"; exit 0; }
[ "$tip" = "$COMMIT" ] || no tip
[ "$main" != "$BEFORE" ] || no same
[ "$(git merge-base --all "$main" "$COMMIT")" = "$BEFORE" ] || no base
`
// Paths of a workshop are absolute. The longest end of one that exists in the commit is the file.
const PROBE = `${CHECK}${MAKE}at() {
  local f=$2
  while ! git cat-file -e "$1:$f" 2>/dev/null; do
    case "$f" in */*) f=\${f#*/} ;; *) return 1 ;; esac
  done
  printf '%s' "$f"
}
while IFS=$'\\t' read -r new old; do
  f=$(at "$COMMIT" "$new") && [ "$f" = "$(at "$BEFORE" "$old")" ] || no file
  git diff --quiet "$BEFORE" "$COMMIT" -- ":(literal)$f" || no own
  code=0
  git diff --quiet "$BEFORE" "$main" -- ":(literal)$f" || code=$?
  [ "$code" = 1 ] || no unchanged
done <<< "$PAIRS"
code=0
tree=$(git -c core.quotePath=false merge-tree --write-tree --name-only --no-messages "$main" "$COMMIT") || code=$?
if [ "$code" = 1 ]; then
  printf '%s\\n' "$tree" | tail -n +2 | sed 's/^/@file /'
  printf '@subj %s\\n@conflict %s\\n' "$(git log -1 --format=%s "$main")" "$main"
  exit 0
fi
[ "$code" = 0 ]
echo "@join $main $(make "$tree" "$main")"`

// The lease refuses a branch that somebody moved after the fetch. A branch that merely went on is never taken for this join.
const JOIN = `${REFS}${MAKE}[ "$tip" != "$JOINED" ] || { echo @joined; exit 0; }
[ "$tip" = "$COMMIT" ] && [ "$main" = "$ONTO" ] || { echo @raced; exit 0; }
[ "$(make "$(git merge-tree --write-tree "$ONTO" "$COMMIT")" "$ONTO")" = "$JOINED" ] || { echo @raced; exit 0; }
git merge-base --is-ancestor "$COMMIT" "$JOINED"
git push -q --force-with-lease="refs/heads/$B:$COMMIT" origin "$JOINED:refs/heads/$B"
echo @joined`

const plain = (p: Project, q: Kept) => !q.wait?.owner && !q.small && !q.reviewOnly && !q.clash && !q.turn && !q.ride && !q.unjoin && !q.resuming && !q.judge &&
  !q.short && !q.passed && !q.landing && !q.voiceHold && !q.voiceLaunch && !isMultiRepoQuest(p, tasksOf(q), q) && !pendingRefinement(p, q)

/** The errors of each failed check, when the old main ended with the very same ones. */
async function inherited(p: Project, commit: string, proofs: Proof[]) {
  const bad = proofs.filter(pr => pr.state === "bad"), logOf = proofLogs(p.id)
  const before = bad[0]?.before?.commit, pairs = new Set<string>()
  if (!sameGitObjectFormat(commit, before)) return
  for (const pr of bad) {
    const expected = pr.what.exit ?? 0
    const failed = (run: ProofRun | undefined, at: string) => !!run && run.commit === at && run.requested === at && run.code !== expected && !isInconclusiveRun(run, expected)
    if (!pr.what.before || !failed(pr.now, commit) || !failed(pr.before, before!) || pr.before!.from !== commit) return
    const now = diagnostics(await logOf(pr.now)), old = diagnostics(await logOf(pr.before))
    if (!now || !old || now.size !== old.size) return
    for (const [key, path] of now) {
      const same = old.get(key)
      if (!same) return
      pairs.add(`${path}\t${same}`)
    }
  }
  return { bad, before: before!, pairs: [...pairs].join("\n") }
}

/** True when nothing is left to do for this failure: main was joined, or somebody changed the quest meanwhile. False: repair it as always. */
export async function joinMainAfterInherited(p: Project, q: Kept, proofs: Proof[], current: () => boolean): Promise<boolean> {
  const commit = q.commit, B = branchOf(q)
  if (!commit || !Number.isSafeInteger(q.n) || q.n < 1 || B === p.branch || !plain(p, q)) return false
  const repos = projectReposDigest(p)
  let kept = q.mainRefresh ?? []
  const open = () => {
    const now = fresh(q), project = get("project", p.id)
    return !!now && !!project && !project.archived && now.project === p.id && branchOf(now) === B &&
      projectReposDigest(project) === repos && project.rule === p.rule && isDeepStrictEqual(project.servers, p.servers) &&
      isDeepStrictEqual(now.mainRefresh ?? [], kept) &&
      now.state === "judging" && now.commit === commit && now.reviewTask === q.reviewTask && plain(project, now) && current()
  }
  if (!open()) return true
  let mine = kept.find(x => x.commit === commit)
  if (!mine) {
    if (kept.length >= MAIN_REFRESHES) return false
    const same = await inherited(p, commit, proofs)
    if (!open()) return true
    if (!same && !needsNativeRelease(p)) return false
    // A previous repair of another version may have finished. Never reassign an active merge,
    // the same unresolved conflict, or a second conflict after this option has already been used.
    const available = () => {
      const now = fresh(q)!
      return now.merges === q.merges && !kept.some(r => !r.joined) && !(tasksOf(now) as KeptTask[]).some(t =>
        t.merge && (t.state !== "done" || !t.commit || t.commit === commit || t.base === commit))
    }
    if (!same && (tasksOf(q) as KeptTask[]).some(t => t.merge && t.state !== "done")) return true
    const conflict = !same && available() ? await compileConflict(p, commit, proofs) : undefined
    const currentProbe = () => open() && (!conflict || available())
    if (!currentProbe()) return true
    const found = same ?? conflict
    if (!found) return false
    const at = Date.now()
    const args = { B, COMMIT: commit, BEFORE: found.before }
    const probe = same
      ? await git(p, PROBE, { ...args, PAIRS: same.pairs, DATE: dateOf(at) }, false, undefined, currentProbe)
      : await git(p, CHECK + conflictProbe, { ...args, ...conflict!.env }, false, undefined, currentProbe)
    if (!currentProbe()) return true
    const join = /^@join ([0-9a-f]+) ([0-9a-f]+)$/m.exec(probe.out), clash = /^@conflict ([0-9a-f]+)$/m.exec(probe.out)
    if (conflict && (!clash || join || !parseFiles(probe.out).includes(conflict.env.OLD_SOURCE))) return false
    const main = join?.[1] ?? clash?.[1]
    if (!probe.ready || !probe.ok || !sameGitObjectFormat(commit, main, join?.[2] ?? main)) return false
    mine = { commit, main: main!, ...(join && { joined: join[2]! }), at, failed: found.bad.map(pr => ({ id: pr.id, now: pr.now!.out, before: pr.before?.out })) }
    // Counted before the branch moves, so that a restart can neither join without end nor mistake another push for this one.
    kept = [...kept, mine]
    const now = writeQuest(fresh(q)!, { proofs, mainRefresh: kept })
    if (clash) {
      const subject = clean(/^@subj (.*)$/m.exec(probe.out)?.[1] ?? "", 180)
      repair(now, [clashWhy(p, B)], undefined, true, { files: parseFiles(probe.out), from: mainFrom(now), other: now.moved?.by ?? (subject ? `main: ${subject}` : undefined) })
      return true
    }
  }
  if (!mine.joined || !sameGitObjectFormat(commit, mine.main, mine.joined)) return false
  // A restart must be able to identify the exact join even if Git never sends its answer.
  await confirmWrite("quest", q.id)
  if (!open()) return true
  const env = { B, COMMIT: commit, ONTO: mine.main, JOINED: mine.joined, DATE: dateOf(mine.at) }
  let push = await git(p, JOIN, env, false, undefined, open)
  // The answer to a push can be lost. Asking again finds this join on the branch, or pushes it under the same lease.
  if (open() && (!push.ready || !push.ok)) push = await git(p, JOIN, env, false, undefined, open)
  // A pause writes nothing. When it goes on, the saved join is looked for before anything else.
  if (!open()) return true
  if (!push.ready || !push.ok || !/^@joined$/m.test(push.out)) return false
  const now = fresh(q)!
  writeQuest(now, {
    commit: mine.joined, provedCommit: undefined, tested: undefined, trying: undefined, reviewCheckpoint: undefined, sharedProgress: undefined,
    joinedMain: true, why: undefined, ...(now.moved?.at === q.moved?.at && { moved: undefined }),
  }, ...closeWait(now), { what: "step", step: "join", why: "The build already failed the same way before this quest. The newest main was joined and every check runs again." })
  return true
}

const dateOf = (at: number) => `@${Math.floor(at / 1000)} +0000`
