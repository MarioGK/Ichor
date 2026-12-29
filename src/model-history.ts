/** Pure per-model task history from stored quests and tasks. Runs in the browser and on the server. */
import { inferCause } from "./history.ts"
import { duration, taskHistory } from "./model-attempts.ts"
import { splitModel } from "./model-words.ts"
import type { Quest, Task } from "./types.ts"

export const MIN_TASKS = 10

export type ModelStats = {
  model: string
  tasks: number
  firstTry: number
  medianMinutes: number
  enough: boolean
}

function median(values: number[]): number {
  if (!values.length) return 0
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
}

export type ModelRow = {
  model: string
  finished: number
  started: number
  firstTry: number
  repaired: number
  repairTasks: number
  measuredMs: number
  timedAttempts: number
  attempts: number
}

export type EverydaySample = {
  quest: string
  model: string
  firstMs: number
  totalMs: number
  complete: boolean
}

export type ModelReport = {
  questCount: number
  taskCount: number
  unknownFinished: number
  rows: ModelRow[]
  samples: EverydaySample[]
}

function delivery(q: Quest) {
  if (q.ended !== undefined && Number.isFinite(q.ended)) return q.ended
  return q.events?.findLast(e => e.what === "delivered" && Number.isFinite(e.at))?.at ?? -Infinity
}

// Leaving the fast lane discards its tasks and starts numbering again.
export function taskEvents(q: Quest) {
  const events = q.events ?? []
  const reset = events.findLastIndex(e => e.what === "large")
  return reset < 0 ? events : events.slice(reset + 1)
}

type StoredTask = Task & { conflictingRuns?: boolean }

export function work(quests: ReadonlyMap<string, Quest>, tasks: readonly Task[]) {
  const byQuest = new Map<string, Map<number, StoredTask>>()
  for (const t of tasks) {
    if (!quests.has(t.quest)) continue
    let group = byQuest.get(t.quest)
    if (!group) byQuest.set(t.quest, group = new Map())
    const prior = group.get(t.n)
    if (!prior || (prior.state !== "done" && t.state === "done")) group.set(t.n, t)
    else if (prior.state === "done" && t.state === "done" && t.run && !prior.conflictingRuns) {
      if (!prior.run) group.set(t.n, t)
      else if (splitModel(prior.run.model).key !== splitModel(t.run.model).key || prior.run.started !== t.run.started
        || (prior.run.ended !== undefined && t.run.ended !== undefined && prior.run.ended !== t.run.ended)) {
        group.set(t.n, { ...prior, conflictingRuns: true })
      } else if (prior.run.ended === undefined) group.set(t.n, t)
    }
  }
  return byQuest
}

export const isWork = (t: Task) => !t.role || t.role === "builder" || t.role === "repair"

type History = ReturnType<typeof taskHistory>

function record(rows: Map<string, ModelRow>, h: History, repair: boolean) {
  function row(model: string) {
    let r = rows.get(model)
    if (!r) {
      r = { model, finished: 0, started: 0, firstTry: 0, repaired: 0, repairTasks: 0, measuredMs: 0, timedAttempts: 0, attempts: 0 }
      rows.set(model, r)
    }
    return r
  }
  for (const a of h.attempts) {
    if (!a.model) continue
    const r = row(a.model)
    r.attempts++
    const ms = duration(a)
    if (ms !== undefined) {
      r.timedAttempts++
      r.measuredMs += ms
    }
  }
  if (h.finished) {
    const r = row(h.finished)
    r.finished++
    if (repair) r.repairTasks++
  }
  if (h.quality) {
    const r = row(h.quality.model)
    r.started++
    if (h.quality.outcome === "done") r.firstTry++
    else r.repaired++
  }
}

function everyday(q: Quest, tasks: Task[], histories: Map<number, History>): EverydaySample | undefined {
  const events = q.events ?? []
  if (!q.small || q.large || events.some(e => e.what === "large")) return
  const builders = tasks.filter(t => isWork(t) && t.role !== "repair")
  if (builders.length !== 1) return
  const builder = histories.get(builders[0]!.n)
  if (!builder) return
  const initial = builder.missing ? undefined : builder.attempts[0]
  const backs = events.filter(e => e.what === "back").length
  const repairs = Math.max(backs, q.round - 1, q.found?.length ?? 0)
  const interrupted = !!q.merges || events.some(e =>
    (e.what === "lost" || e.what === "again" || e.what === "back")
    && ["merge", "server", "limit"].includes(inferCause(e)))
  const missingTask = events.some(e => (e.what === "begun" || e.what === "done") && e.n !== undefined
    && !tasks.some(t => t.n === e.n))
  const all = [...histories.values()]
  const missing = missingTask || histories.size !== tasks.filter(isWork).length || histories.size - 1 < repairs
    || all.some(h => h.missing || !h.attempts.length)
  const complete = !interrupted && !missing && all.every(h => h.complete)
  // Missing times must never become zero-length turns in a comparison.
  const firstMs = initial ? duration(initial) : undefined
  const totalMs = missing ? NaN : all.flatMap(h => h.attempts).reduce((sum, a) => sum + (duration(a) ?? NaN), 0)
  return { quest: q.id, model: initial?.model ?? "", firstMs: firstMs ?? NaN, totalMs, complete }
}

export function recentModelHistory(quests: readonly Quest[], tasks: readonly Task[], project: string): ModelReport {
  const delivered = quests.filter(q => q.project === project && q.state === "delivered")
    .sort((a, b) => delivery(b) - delivery(a) || b.n - a.n || a.id.localeCompare(b.id))
  const window = new Map<string, Quest>()
  for (const q of delivered) {
    if (!window.has(q.id)) window.set(q.id, q)
    if (window.size === 50) break
  }
  const byQuest = work(window, tasks)
  const rows = new Map<string, ModelRow>()
  const report: ModelReport = { questCount: window.size, taskCount: 0, unknownFinished: 0, rows: [], samples: [] }
  for (const q of window.values()) {
    const mine = [...(byQuest.get(q.id)?.values() ?? [])]
    const histories = new Map<number, History>()
    const events = taskEvents(q)
    for (const t of mine) {
      if (!isWork(t) || t.state !== "done") continue
      const h = taskHistory(t, events)
      histories.set(t.n, h)
      report.taskCount++
      if (!h.finished) report.unknownFinished++
      record(rows, h, t.role === "repair")
    }
    const sample = everyday(q, mine, histories)
    if (sample) report.samples.push(sample)
  }
  report.rows = [...rows.values()].sort((a, b) => b.finished - a.finished || a.model.localeCompare(b.model))
  return report
}

/** Existing workspace sentences use the originating model's own non-excused minutes. */
export function modelHistory(
  quests: readonly Quest[],
  tasks: readonly Task[],
  project?: string,
): Record<string, ModelStats> {
  const byQuest = new Map(quests.filter(q => !project || q.project === project).map(q => [q.id, q]))
  const buckets = new Map<string, { tasks: number; firstTry: number; minutes: number[] }>()
  for (const [id, group] of work(byQuest, tasks)) {
    const events = taskEvents(byQuest.get(id)!)
    for (const t of group.values()) {
      if (!isWork(t) || (t.state !== "done" && t.state !== "stuck")) continue
      const { quality, attempts } = taskHistory(t, events)
      if (!quality) continue
      const { model } = quality
      let b = buckets.get(model)
      if (!b) buckets.set(model, b = { tasks: 0, firstTry: 0, minutes: [] })
      b.tasks++
      if (quality.outcome === "done") b.firstTry++
      const own = attempts.filter(a => a.model === model && a.outcome !== "excused")
      const ms = own.reduce((sum, a) => sum + (duration(a) ?? NaN), 0)
      if (Number.isFinite(ms)) b.minutes.push(ms / 60_000)
    }
  }

  const out: Record<string, ModelStats> = {}
  for (const [model, b] of buckets) {
    out[model] = {
      model,
      tasks: b.tasks,
      firstTry: b.firstTry,
      medianMinutes: b.minutes.length ? median(b.minutes) : NaN,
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
  if (!Number.isFinite(h.medianMinutes)) return `In this workspace ${h.firstTry} of ${h.tasks} tasks passed at the first try.`
  return `In this workspace ${h.firstTry} of ${h.tasks} tasks passed at the first try, about ${aboutMinutes(h.medianMinutes)} each.`
}
