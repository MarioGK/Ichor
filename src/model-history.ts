/** Pure per-model task history from stored quests and tasks. Runs in the browser and on the server. */
import { inferCause, type Cause } from "./history.ts"
import { splitModel } from "./model-words.ts"
import type { Happened, Quest, Task } from "./types.ts"

export const MIN_TASKS = 10

export type ModelStats = {
  model: string
  tasks: number
  firstTry: number
  medianMinutes: number
  enough: boolean
}

const EXCUSED = new Set<Cause>(["limit", "server", "merge"])

const baseModel = (value: string | undefined): string => value ? splitModel(value).key : ""

function median(values: number[]): number {
  if (!values.length) return 0
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
}

type Attempt = {
  model: string
  started?: number
  ended?: number
  outcome?: "done" | "fault" | "excused"
}

type Bucket = {
  tasks: number
  firstTry: number
  minutes: number[]
}

function taskEvents(events: readonly Happened[], n: number): Happened[] {
  return events
    .filter(e => {
      if (e.n !== n) return false
      if (e.what === "begun" || e.what === "check" || e.what === "done") return true
      if (e.what === "again") return !e.who || e.who === "task" || e.who === "check"
      if (e.what === "lost") return e.who === "task" || e.who === "check"
      return false
    })
    .sort((a, b) => a.at - b.at)
}

function recordBucket(buckets: Map<string, Bucket>, model: string, firstTry: boolean, minutes: number) {
  let b = buckets.get(model)
  if (!b) {
    b = { tasks: 0, firstTry: 0, minutes: [] }
    buckets.set(model, b)
  }
  b.tasks++
  if (firstTry) b.firstTry++
  b.minutes.push(minutes)
}

function collectTask(t: Task, qEvents: readonly Happened[], buckets: Map<string, Bucket>) {
  const role = t.role ?? "builder"
  if (role !== "builder" && role !== "repair") return
  if (t.state !== "done" && t.state !== "stuck") return

  const events = taskEvents(qEvents, t.n)
  const hasBegun = events.some(e => e.what === "begun")
  if (!hasBegun) {
    // Legacy or partial-event task without `begun`: use actual run document (never planned `t.model`).
    const run = t.run
    const model = baseModel(run?.model)
    if (!model || !run || run.ended === undefined || run.ended < run.started) return
    const firstTry = t.state === "done" && (t.tries ?? 1) <= 1
    recordBucket(buckets, model, firstTry, (run.ended - run.started) / 60_000)
    return
  }

  const attempts: Attempt[] = []
  let open: Attempt | null = null
  let inCheck = false

  for (const e of events) {
    if (e.what === "begun") {
      open = { model: baseModel(e.model), started: e.at }
      inCheck = false
    } else if (e.what === "check") {
      inCheck = true
      if (open && open.ended === undefined) open.ended = e.at
    } else if (e.what === "done") {
      inCheck = false
      if (open) {
        if (!open.model && t.run?.model) open.model = baseModel(t.run.model)
        if (open.ended === undefined) open.ended = e.at
        open.outcome = "done"
        attempts.push(open)
        open = null
      }
    } else if (e.what === "again") {
      const cause = inferCause(e)
      const excused = EXCUSED.has(cause)
      if (open) {
        if (!open.model && !inCheck) open.model = baseModel(e.model)
        if (open.ended === undefined) open.ended = e.at
        open.outcome = excused ? "excused" : "fault"
        attempts.push(open)
        open = null
      } else {
        attempts.push({ model: baseModel(e.model), outcome: excused ? "excused" : "fault" })
      }
      inCheck = false
    } else if (e.what === "lost") {
      if (e.who === "check") {
        // A lost helper check does not end or blame the builder attempt.
        inCheck = false
        continue
      }
      const cause = inferCause(e)
      const excused = EXCUSED.has(cause)
      if (open) {
        if (!open.model) open.model = baseModel(e.model)
        if (open.ended === undefined) open.ended = e.at
        open.outcome = excused ? "excused" : "fault"
        attempts.push(open)
        open = null
      }
      inCheck = false
    }
  }

  // Group non-excused attempts on this task by the actual model that ran.
  const byModel = new Map<string, Attempt[]>()
  for (const a of attempts) {
    if (a.outcome === "excused" || !a.outcome || !a.model) continue
    const list = byModel.get(a.model)
    if (list) list.push(a)
    else byModel.set(a.model, [a])
  }

  for (const [model, list] of byModel) {
    // Only count models whose attempts on this task have real start/end times.
    let totalMs = 0
    let hasTimes = true
    let hadFault = false
    let hadDone = false
    for (const a of list) {
      if (a.started === undefined || a.ended === undefined || a.ended < a.started) {
        hasTimes = false
        break
      }
      totalMs += a.ended - a.started
      if (a.outcome === "fault") hadFault = true
      if (a.outcome === "done") hadDone = true
    }
    if (!hasTimes) continue
    // A model passed at the first try when it finished cleanly with no fault retry of its own.
    recordBucket(buckets, model, hadDone && !hadFault, totalMs / 60_000)
  }
}

/** Aggregates finished builder and repair task outcomes per base model (without level). */
export function modelHistory(
  quests: readonly Quest[],
  tasks: readonly Task[],
  project?: string,
): Record<string, ModelStats> {
  const byQuest = new Map<string, Quest>()
  for (const q of quests) {
    if (!project || q.project === project) byQuest.set(q.id, q)
  }

  const buckets = new Map<string, Bucket>()
  for (const t of tasks) {
    const q = byQuest.get(t.quest)
    if (!q) continue
    collectTask(t, q.events ?? [], buckets)
  }

  const out: Record<string, ModelStats> = {}
  for (const [model, b] of buckets) {
    out[model] = {
      model,
      tasks: b.tasks,
      firstTry: b.firstTry,
      medianMinutes: median(b.minutes),
      enough: b.tasks >= MIN_TASKS,
    }
  }
  return out
}

function aboutMinutes(m: number): string {
  if (m < 0.05) return "under a minute"
  if (m < 0.75) {
    const sec = Math.max(1, Math.round(m * 60))
    return sec === 1 ? "1 second" : `${sec} seconds`
  }
  const rounded = Math.max(1, Math.round(m))
  return rounded === 1 ? "1 minute" : `${rounded} minutes`
}

/** Plain summary sentence for a model's workspace history, or undefined with fewer than 10 tasks. */
export function historyLine(h: ModelStats | undefined): string | undefined {
  if (!h || !h.enough || h.tasks < MIN_TASKS) return undefined
  return `In this workspace ${h.firstTry} of ${h.tasks} tasks passed at the first try, about ${aboutMinutes(h.medianMinutes)} each.`
}
