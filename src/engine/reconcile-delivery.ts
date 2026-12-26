/** Recover lost push acknowledgements and late deployments without pushing again. */
import { inferStuckCause } from "../status.ts"
import { get } from "../store.ts"
import { clearQuestHelp } from "../stuck.ts"
import { fresh, type Kept } from "./kept.ts"
import { deliver } from "./land.ts"
import { afterLive, goingState, liveAncestry, releaseProbe } from "./live.ts"
import { writeQuest } from "./record.ts"

const next = new Map<string, number>()

function candidate(q: Kept) {
  if (q.state !== "stuck" || !q.commit || q.broke || q.backWanted || q.undo || q.reviewOnly || q.resuming) return false
  const cause = inferStuckCause(q)
  return cause === "send" || (q.pushed !== undefined && (cause === "live" || cause === "error"))
}

export function deliveryDue(q: Kept) {
  if (!candidate(q) || (next.get(q.id) ?? 0) > Date.now()) return false
  next.set(q.id, Date.now() + 60_000)
  return true
}

export async function reconcileDelivery(q: Kept) {
  const p = get("project", q.project)
  if (!p || p.archived || !candidate(q) || !q.commit) return
  if (p.live) {
    const res = await releaseProbe(p.id, q.commit, p.live)
    if (!("commit" in res)) return
    const running = res.commit.trim().toLowerCase()
    if (!/^[a-f0-9]{7,64}$/.test(running)) return
    if (q.pushed === undefined || !q.commit.toLowerCase().startsWith(running)) {
      if (!await liveAncestry(p, q.commit, running)) return
    }
  } else if (inferStuckCause(q) !== "send" || !await liveAncestry(p, q.commit, q.commit)) return

  const now = fresh(q), project = get("project", p.id)
  if (!now || !candidate(now) || now.commit !== q.commit || now.pushed !== q.pushed || now.outcomeId !== q.outcomeId ||
      !project || project.archived || project.live !== p.live || project.url !== p.url || project.branch !== p.branch) return
  next.delete(q.id)
  goingState.delete(q.id)
  clearQuestHelp(q.id)
  const resumed = writeQuest(now, { state: "going", pushed: now.pushed ?? Date.now(), why: undefined,
    help: undefined, advice: undefined, godNote: undefined, stepFails: undefined }, { what: "resumed" })
  if (project.live) await afterLive(project, resumed, true)
  else deliver(project, resumed)
}
