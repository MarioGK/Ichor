import { asOf, estimateOwn, estimateWithBehind, lastHappened, type AsOfResult, type Forecast, type FullEstimate } from "../eta.ts"
import type { Happened, Quest, Task } from "../types.ts"

const join = "Takes longer: other work had to be joined"

function qualifies(before: number, after: number) {
  const jump = after - before
  return before > 0 && Number.isFinite(after) && jump >= 10 * 60_000 && jump >= 0.2 * before
}

function matchesRun(e: Happened, run: Pick<Happened, "server" | "model">) {
  return (!e.server || e.server === run.server) && (!e.model || e.model === run.model)
}

function repairReason(e: Happened, before: AsOfResult, q: Quest): string | undefined {
  const prior = before.quest
  if (e.n !== prior.round || q.state !== "working" || before.plannedAt === undefined) return
  if (e.cause === "merge") {
    if ((e.repairSource === undefined || e.repairSource === "merge") && q.round === e.n && !e.who) return join
    return
  }
  if (e.cause !== "fault" || e.from !== undefined) return
  if (e.repairSource === "live") {
    if (prior.state === "pushing" && q.round === e.n && !e.who && !e.server && !e.model) return "Takes longer: live verification failed"
    return
  }
  if (e.repairSource === "check") {
    // A landing check can send work back without spending a review round.
    if (e.who && e.who !== "check") return
    if (e.server || e.model || (prior.judge && !prior.judge.ended)) return
    if (q.round === e.n + 1 || (q.round === e.n && (prior.state === "pushing" || prior.state === "push?"))) {
      return "Takes longer: a check failed"
    }
    return
  }
  if (e.repairSource !== undefined && e.repairSource !== "judge") return
  if (q.round !== e.n + 1 || (e.who && e.who !== "judge") || prior.state !== "judging") return
  const history = prior.events ?? []
  const review = history.findLast(x => x.what !== "step")
  if (review?.what !== "judge" || review.n !== e.n || !matchesRun(e, review)) return
  if (review.who && review.who !== "judge") return
  const previous = history.findLast(x => x !== review && x.what !== "step")
  if (previous?.what === "judge" || before.openRuns.some(run => run.who !== "judge")) return
  // Before sources were recorded, only the review return carried the reviewer's identity.
  if (!e.repairSource && (!e.server || !e.model)) return
  return "Takes longer: the Angel requested a fix"
}

function reason(e: Happened, before: AsOfResult, q: Quest): string | undefined {
  if (e.what === "back") return repairReason(e, before, q)
  if (e.repairSource !== undefined) return
  if (e.what === "planned" && before.plannedAt !== undefined && before.quest.state === "planning") return "Takes longer: a new plan was needed"
  if (e.what !== "lost" && e.what !== "again") return
  const run = before.openRuns.find(r => r.who === (e.who ?? "task") && r.n === e.n)
  if (!run || !matchesRun(e, run)) return
  if (e.cause === "merge" && e.what === "again") return join
  if (e.from !== undefined) return
  if (e.cause === "server") return "Takes longer: a server stopped answering"
  if (e.cause === "limit") return "Takes longer: a model reached its limit"
}

export function delayEvidence(
  q: Quest, tasks: Task[], forecast: Forecast, est: FullEstimate, now: number, issued: number,
): { longer: string; reasonAt?: number; reasonBound?: "middleMin" | "upperMin" } | undefined {
  // Measure the current dependency's contribution with the same queue and clock on both sides.
  if (est.waitsForMs !== undefined && est.waitsForQuestN !== undefined) {
    const own = estimateWithBehind({ ...q, anyway: true }, tasks, forecast, now, est.way)
    if (!own.blockedUnknown && qualifies(own.middleMs, own.middleMs + est.waitsForMs)
      && qualifies(own.middleMs, est.middleMs)) return { longer: "Takes longer: it waits for another quest" }
    return
  }

  // Never look past a later transition, even if its cause is unknown or its movement is small.
  const at = lastHappened(q, tasks, now)
  if (at <= q.at || at > issued) return
  const changes = q.events?.filter(e => e.at === at && e.what !== "step")
  if (changes?.length !== 1) return
  const event = changes[0]!
  if (!["back", "again", "lost", "planned"].includes(event.what)) return
  const before = asOf(q, tasks, at - 1)
  const label = reason(event, before, q)
  if (!label) return
  const after = asOf(q, tasks, at)
  if (after.quest.state !== q.state || after.stage !== est.stage) return
  if (event.what !== "back" && after.quest.round !== q.round) return

  // Hold time and the model fixed. If either side has only a bound, compare both upper bounds.
  const estimate = (s: AsOfResult) => estimateOwn(s.quest, s.tasks, forecast, at, est.way, s.lastBackCause)
  const a = estimate(before)
  const b = estimate(after)
  const key = a.atMostOnly || b.atMostOnly ? "highMs" : "middleMs"
  if (qualifies(a[key], b[key]) && est[key] + Math.max(0, now - at) > a[key]) {
    return { longer: label, reasonAt: at, reasonBound: key === "highMs" ? "upperMin" : "middleMin" }
  }
}

export function detectLonger(...args: Parameters<typeof delayEvidence>): string | undefined {
  return delayEvidence(...args)?.longer
}
