/** A deployment can finish after the watcher times out, or before the push receipt is saved. */
import { git } from "../git.ts"
import { probe } from "../going.ts"
import { all, get, manualOnly } from "../store.ts"
import { clearQuestHelp } from "../stuck.ts"
import type { Project } from "../types.ts"
import { fresh, tasksOf, type Kept } from "./kept.ts"
import { goingState } from "./live.ts"
import { move } from "./record.ts"

const next = new Map<string, number>()
const full = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

export function timedOut(q: Kept) {
  if (manualOnly || q.state !== "stuck" || !q.pushed || !q.commit || q.broke || q.backWanted || q.undo || q.reviewOnly || q.joined || q.resuming) return false
  const last = q.events?.findLast(e => e.what === "stuck")
  return last?.cause === "live" && !!last.why?.startsWith("It is on ") && last.why.includes("after 30 minutes")
}

export function lateMates(p: Project, commit: string) {
  return (all("quest") as Kept[]).filter(q => q.project === p.id && q.commit === commit && timedOut(q))
}

export async function onMain(p: Project, want: string, running: string, run = git) {
  const g = await run(p, `c=$(git rev-parse -q --verify "$RUN^{commit}" 2>/dev/null) || { echo @unknown; exit 0; }
if git merge-base --is-ancestor "$COMMIT" "$c" && git merge-base --is-ancestor "$c" "origin/$MAIN"; then echo @live
elif git merge-base --is-ancestor "$c" "$COMMIT"; then echo @older
else echo @not; fi`,
    { RUN: running, COMMIT: want })
  if (!g.ready || !g.ok) return
  if (/^@live$/m.test(g.out)) return "live"
  if (/^@older$/m.test(g.out)) return "older"
}

function candidate(q: Kept) {
  // Timed-out releases share a page check before any member resumes.
  if (q.resuming || timedOut(q)) return
  if (q.state !== "stuck" || q.broke || q.backWanted || q.undo || q.reviewOnly || q.joined || !q.commit || !full.test(q.commit)) return
  if (q.pushed !== undefined) return [q.commit]
  // Without a push receipt, never accept a branch's starting point or an unfinished repair.
  const tasks = tasksOf(q)
  if (!tasks.every(t => t.state === "done") || !tasks.some(t => t.commit && t.commit !== t.base)) return
  const tips = tasks.flatMap(t => t.commit ? [t.commit] : [])
  if (tips.every(c => full.test(c))) return [q.commit, ...tips]
}

export async function reconcileLive(p: Project, run = git) {
  if (!p.live || p.archived || (next.get(p.id) ?? 0) > Date.now()) return
  next.set(p.id, Date.now() + 60_000)
  const pending = all("quest").flatMap(q => {
    const commits = q.project === p.id && candidate(q)
    return commits ? [{ q, commits }] : []
  })
  if (!pending.length) return
  const result = await probe.running(p.live)
  if (!("commit" in result)) return
  const running = result.commit.trim().toLowerCase()
  if (!/^[a-f0-9]{7,64}$/.test(running)) return
  const commits = [...new Set(pending.flatMap(item => item.commits))]
  const checked = await run(p, `live=$(git rev-parse -q --verify "$RUN^{commit}") || exit 0
git merge-base --is-ancestor "$live" "origin/$MAIN" || exit 0
for c in $COMMITS; do
  if git merge-base --is-ancestor "$c" "$live"; then echo "@live $c"; fi
done`, { RUN: running, COMMITS: commits.join(" ") })
  if (!checked.ready || !checked.ok) return
  const current = get("project", p.id)
  if (!current || current.archived || current.live !== p.live || current.branch !== p.branch || current.url !== p.url) return
  const found = new Set(checked.out.split("\n"))
  for (const { q: old, commits } of pending) {
    const q = fresh(old)
    if (!q || q.outcomeId !== old.outcomeId || candidate(q)?.join(" ") !== commits.join(" ")) continue
    if (!commits.every(c => found.has(`@live ${c}`))) continue
    // Resume the normal live page and proof checks. Never push again or skip a broken page.
    clearQuestHelp(q.id)
    goingState.delete(q.id)
    move(q, { state: "going", recoveredRelease: q.commit, pushed: q.pushed ?? Date.now(), help: undefined, why: undefined, stepFails: undefined },
      { what: "resumed", why: `The running release ${running} contains this quest.` })
  }
}
