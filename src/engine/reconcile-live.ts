/** A deployment can finish after the watcher times out, or before the push receipt is saved. */
import { git } from "../git.ts"
import { probe } from "../going.ts"
import { all, get, manualOnly } from "../store.ts"
import { clearQuestHelp } from "../stuck.ts"
import { trying } from "../tryout.ts"
import type { Project, Tried } from "../types.ts"
import { fresh, hasLiveAgent, tasksOf, type Kept } from "./kept.ts"
import { goingState } from "./live.ts"
import { currentTarget } from "./release-version.ts"
import { move, writeQuest } from "./record.ts"

const next = new Map<string, number>()
const full = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

export function timedOut(q: Kept) {
  if (q.help?.case || q.help?.pending || q.questions?.some(x => x.state === "open")) return false
  if (manualOnly || q.state !== "stuck" || !q.pushed || !q.commit || q.broke || q.backWanted || q.undo || q.reviewOnly || q.joined || q.resuming) return false
  const last = q.events?.findLast(e => e.what === "stuck")
  return last?.cause === "live" && !!last.why?.startsWith("It is on ") && last.why.includes("after 30 minutes")
}

export function lateMates(p: Project, commit: string) {
  return (all("quest") as Kept[]).filter(q => q.project === p.id && q.commit === commit && !p.backCheck?.quests.includes(q.n) && timedOut(q))
}

function candidate(q: Kept) {
  if (q.state !== "stuck" || q.broke || q.backWanted || q.undo || q.reviewOnly || q.joined || !q.commit || !full.test(q.commit)) return
  // Recorded failures have their own authorization and release checks.
  if (q.resuming || q.events?.findLast(e => e.what === "stuck")?.cause) return
  if (q.help?.case || q.help?.pending || q.questions?.some(x => x.state === "open")) return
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
  if (!checked.ready || !checked.ok || checked.lost) return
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

// The owner approved rechecking this shared release even with a page warning.
// Never infer that approval from workspace-local quest numbers alone.
const shared = "f8ee2915c615a4d510e4538e3a44bc2c80594240bb29b2c74a705528baa98ea8"

function priorCandidate(q: Kept, project: string, checked: number) {
  if (q.project !== project || q.state !== "stuck" || !q.pushed || !q.commit || !full.test(q.commit)) return false
  if (q.reviewOnly || q.joined || q.help?.case || q.help?.pending || q.backWanted || q.undo || q.resuming || q.questions?.some(x => x.state === "open")) return false
  const failure = q.events?.findLast(e => e.what === "stuck")
  if (failure?.cause !== "live" || failure.at < q.pushed || failure.at > checked) return false
  const approved = q.commit === shared && (q.n === 23 || q.n === 31)
  if (!approved && (manualOnly || q.broke || !q.why?.includes("after 30 minutes"))) return false
  return !hasLiveAgent(q, tasksOf(q))
}

/** A later verified Ichor deployment can settle an earlier timeout without publishing anything again. */
export async function recoverIncluded(p: Project, release: string, tried: Tried, run = git) {
  if (!trying.own(p) || tried.how !== "browser" || !tried.checks.every(c => c.ok)) return
  if (!["page", "signin"].every(what => tried.checks.some(c => c.what === what))) return
  const pending = all("quest").filter(q => priorCandidate(q, p.id, tried.at))
  if (!pending.length || !full.test(release)) return
  const commits = [...new Set(pending.map(q => q.commit!))]
  const result = await run(p, `git merge-base --is-ancestor "$RELEASE" "origin/$MAIN" || exit 1
while read -r old; do
  if git merge-base --is-ancestor "$old" "$RELEASE"; then echo "@included $old"; fi
done <<< "$PREVIOUS"`, { RELEASE: release, PREVIOUS: commits.join("\n") })
  const project = currentTarget(p)
  if (!result.ready || !result.ok || result.lost || !project) return
  const included = new Set(result.out.split("\n"))
  const recovered: Kept[] = []
  for (const old of pending) {
    const q = fresh(old)
    if (!q || q !== old || project.backCheck?.quests.includes(q.n) || !included.has(`@included ${q.commit}`) || !priorCandidate(q, p.id, tried.at)) continue
    clearQuestHelp(q.id)
    goingState.delete(q.id)
    // Keep the original push, proof and history for the normal page and delivery steps.
    recovered.push(writeQuest(q, { state: "going", recoveredRelease: q.commit, why: undefined, broke: undefined, help: undefined, ended: undefined, stepFails: undefined },
      { what: "resumed", why: `Verified in live release ${release}.` }))
  }
  return recovered
}
