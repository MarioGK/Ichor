import type { Outcome } from "./adaptive-route.ts"
import { flashWork } from "./flash-work.ts"
import { inferCause } from "./history.ts"
import { duration, taskHistory } from "./model-attempts.ts"
import { isWork, taskEvents, work } from "./model-history.ts"
import type { AgentRun, GodTurn, Quest, QuestState, Task } from "./types.ts"

const excused = /\b(?:limit|capacity|overload\w*|quota|server|provider|archived|stopped|paused|cancel\w*|restart\w*)\b/i

export function turnOutcome(r: AgentRun | GodTurn): Outcome[] {
  if (r.ended === undefined || (r.state !== "done" && r.state !== "failed")) return []
  if (r.state === "failed" && excused.test(r.why ?? "")) return []
  return [{ model: r.model, at: r.ended, good: r.state === "done", ms: r.ended - r.started }]
}

export function leaderOutcomes(q: Quest): Outcome[] {
  const runs = (q.agents ?? []).filter(a => a.role === "leader").sort((a, b) => a.started - b.started)
  return runs.flatMap((run, i) => {
    const next = runs[i + 1]?.started ?? Infinity
    const lost = q.events?.find(e => e.what === "lost" && e.who === "leader" && e.at >= run.started && e.at < next)
    if (!lost) return turnOutcome(run)
    const cause = inferCause(lost)
    return run.ended !== undefined && (cause === "answer" || cause === "fault") ? [{ model: run.model, at: run.ended, good: false }] : []
  })
}

const accepted = new Set<QuestState>(["pushing", "push?", "going", "delivered"])

function builds(q: Quest, tasks: Iterable<Task>, routine: boolean): Outcome[] {
  const events = taskEvents(q), outcomes: Outcome[] = []
  const claims: { n: number; model: string; at: number; ms?: number; counts: boolean }[] = []
  for (const t of tasks) {
    if (!isWork(t) || ("merge" in t && t.merge)) continue
    const counts = flashWork(t, q) === routine
    const { attempts } = taskHistory(t, events)
    for (const [i, a] of attempts.entries()) {
      if (!a.model || a.ended === undefined) continue
      if (a.outcome === "fault" && counts) outcomes.push({ model: a.model, at: a.ended, good: false })
      if (a.outcome === "done" && t.state === "done" && i === attempts.length - 1) claims.push({ n: t.n, model: a.model, at: a.ended, ms: duration(a), counts })
    }
  }
  const backs = events.filter(e => e.what === "back" && inferCause(e) !== "merge").map(e => e.at).sort((a, b) => a - b)
  const taken = q.undo && q.undo.state !== "looking" && q.undo.state !== "asks"
  for (const claim of claims) {
    const back = backs.findIndex(at => at >= claim.at)
    if (back < 0) {
      if (claim.counts && !taken && accepted.has(q.state)) outcomes.push({ model: claim.model, at: claim.at, good: true, ms: claim.ms })
      continue
    }
    const since = claims.filter(c => c.at <= backs[back]! && c.at > (backs[back - 1] ?? -Infinity))
    if (claim.counts && since.length === 1) outcomes.push({ model: claim.model, at: claim.at, good: false })
  }
  return outcomes
}

export function buildOutcomes(quests: readonly Quest[], tasks: readonly Task[], routine: boolean): Outcome[] {
  const byId = new Map(quests.map(q => [q.id, q]))
  return [...work(byId, tasks)].flatMap(([id, group]) => builds(byId.get(id)!, group.values(), routine))
}
