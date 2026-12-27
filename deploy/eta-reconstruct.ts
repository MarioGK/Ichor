import { asOf, beginsWithPosted, etaModel, MIN_FORECAST_QUESTS, type Forecast } from "../src/eta.ts"
import { eta } from "../src/status/eta.ts"
import type { Quest, Run, Task } from "../src/types.ts"
import type { PromiseEvidence } from "./eta-evidence.ts"

// Read only the leading promise. A dependency can add a second "about" or
// "at most" to the sentence, and the numeric ETA fields include hidden bounds.
function displayed(text: string, at: number): PromiseEvidence | undefined {
  const match = /^(?:Done|Live) (?:in )?(about|at most) (\d+ min|\d+ h(?: \d+)?)(?:, at most (\d+ min|\d+ h(?: \d+)?))?/.exec(text)
  if (!match) return
  const minutes = (s: string) => {
    const [whole, unit, rest] = s.split(" ")
    return unit === "h" ? Number(whole) * 60 + Number(rest ?? 0) : Number(whole)
  }
  const high = match[1] === "at most" ? match[2] : match[3]
  return {
    kind: "reconstructed", at,
    // The status renderer defaults to Done without historical workspace settings.
    target: "unknown",
    condition: text.includes("after your Go") ? "go" : text.includes("after you decide") ? "decision" : "none",
    ...(match[1] === "about" && { midMin: minutes(match[2]!) }),
    ...(high && { highMin: minutes(high) }),
  }
}

function snapshot(q: Quest, at: number) {
  // asOf otherwise copies the last plan, files, dependencies and all builder
  // tasks. Empty input lets it reconstruct numbered tasks from events alone.
  const snap = asOf({
    id: q.id, n: q.n, project: q.project, at: q.at, events: q.events,
    title: "", goal: "", state: "posted", round: 1,
  }, [], at)
  const events = snap.quest.events!
  if (!beginsWithPosted(snap.quest) || q.small || (q.ended !== undefined && q.ended <= at)) return
  // A promotion records that this quest began in the small lane, where
  // status hides the ETA. The small flag itself is cleared on promotion.
  const promotion = q.events?.find(e => e.what === "large")?.at ?? q.large?.at
  if (promotion !== undefined && at < promotion) return
  const plan = events.findIndex(e => e.what === "planned")
  // The engine stamps ready on immediate acceptance of the first plan.
  // Never infer approval from a later Go or today's state.
  if (plan >= 0 && snap.quest.state === "working" && !(q.ready !== undefined && q.ready <= at)
    && !events.slice(plan + 1).some(e => ["go", "begun", "check", "done", "judge", "back", "planned"].includes(e.what))) {
    snap.quest.state = "asking"
  }
  if (snap.openWait.open && snap.openWait.cause === "quest") {
    // asOf recognizes "quest N". Also handle the engine's "quests N, M and K".
    const list = snap.openWait.why?.match(/\bquests?\s+(\d+(?:(?:,\s*| and )\d+)*)/i)?.[1]
    if (!list) return
    snap.quest.behind = [...new Set([...(snap.quest.behind ?? []), ...list.split(/,\s*| and /).map(Number)])]
  }
  return snap
}

function pastRun(run: Run | undefined, end: number) {
  return run && run.started <= end && (run.ended ?? end) <= end ? run : undefined
}

export type EstimationVersion = "baseline" | "corrected"
export type ReconstructOptions = {
  estimationVersion?: EstimationVersion
  at?: number
}

export function reconstruct(
  q: Quest,
  quests: readonly Quest[],
  tasks: readonly Task[],
  cutoff: number,
  options?: ReconstructOptions,
): PromiseEvidence | undefined {
  const estimationVersion: EstimationVersion = options?.estimationVersion ?? "baseline"
  const fixedAt = options?.at
  if (!Number.isFinite(cutoff) || q.at > cutoff || q.small || !beginsWithPosted(q)) return
  if (fixedAt !== undefined && (!Number.isFinite(fixedAt) || fixedAt < q.at || fixedAt > cutoff || (q.ended !== undefined && fixedAt >= q.ended))) {
    return
  }
  const workspace = quests.filter(o => o.project === q.project && o.id !== q.id && o.at <= cutoff)
  const peers = [...new Map(workspace.map(o => [o.id, o])).values()]
  const history = peers.flatMap(o => {
    const ended = o.ended
    if (o.state !== "delivered" || o.report || o.small || ended === undefined || !(o.at < ended && ended <= cutoff)) return []
    return [{
      ...o, ended, events: o.events?.filter(e => e.at <= ended),
      leader: pastRun(o.leader, ended), judge: pastRun(o.judge, ended),
      short: o.short && { ...o.short, by: pastRun(o.short.by, ended) },
      pushed: o.pushed !== undefined && o.pushed <= ended ? o.pushed : undefined,
    }]
  }).sort((a, b) => a.ended - b.ended || a.n - b.n)
  const enough = history.filter(beginsWithPosted)[MIN_FORECAST_QUESTS - 1]
  if (!enough) return
  const ends = new Map(history.map(o => [o.id, o.ended]))
  const trainingTasks = tasks.flatMap(t => {
    const end = ends.get(t.quest)
    if (end === undefined || (t.run && t.run.started > end)) return []
    return [{ ...t, run: pastRun(t.run, end), check: pastRun(t.check, end) }]
  })

  // Clock ticks change durations, but eligibility changes only on a state
  // event or a new training result. eta itself floors its clock to 30 seconds.
  const start = Math.max(q.at, enough.ended)
  if (fixedAt !== undefined && fixedAt < start) return
  let sortedMoments: number[]
  if (fixedAt !== undefined) {
    sortedMoments = [fixedAt]
  } else {
    const moments = new Set([start])
    const dependencies = q.events?.some(e => e.what === "waits" && e.cause === "quest" && e.at <= cutoff)
    for (const o of [q, ...peers]) {
      if (o === q || dependencies) {
        for (const e of o.events ?? []) if (e.at >= start && e.at <= cutoff) moments.add(e.at)
      }
      if (o.large && o.large.at >= start && o.large.at <= cutoff) moments.add(o.large.at)
      if (o.ended !== undefined && o.ended >= start && o.ended <= cutoff) moments.add(o.ended)
    }
    sortedMoments = [...moments].sort((a, b) => a - b)
  }
  let model: Forecast["model"] | undefined
  let trained = 0
  for (const at of sortedMoments) {
    if (at > cutoff || (q.ended !== undefined && at >= q.ended)) break
    const snap = snapshot(q, at)
    if (!snap) continue
    const prior = history.filter(o => o.ended <= at)
    if (!model || prior.length !== trained) {
      model = etaModel(prior, trainingTasks.filter(t => ends.get(t.quest)! <= at), q.project)
      trained = prior.length
    }
    const openQuests: Quest[] = []
    const openTasksByQuest = new Map<string, Task[]>()
    if (snap.quest.behind?.length || estimationVersion === "corrected") {
      for (const peer of peers) {
        if (peer.at > at) continue
        const blocker = snapshot(peer, at)
        if (!blocker || blocker.quest.state === "delivered" || blocker.quest.state === "stopped") continue
        openQuests.push(blocker.quest)
        openTasksByQuest.set(peer.id, blocker.tasks)
      }
    }
    const forecast: Forecast = {
      project: q.project,
      count: model.fullCount,
      chosen: "kept",
      model,
      openQuests,
      openTasksByQuest,
      estimationVersion,
    }
    const shown = eta(snap.quest, snap.tasks, { forecast }, { now: at })
    if (shown?.known) return displayed(shown.text, at)
  }
}
