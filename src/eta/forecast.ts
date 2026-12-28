/** Cached workspace forecast, held upper bounds, and blocker chaining. */
import type { Cause } from "../history.ts"
import type { Quest, QuestState, Run, Task } from "../types.ts"
import { hasPendingBack, stageOfState, stepOfState } from "./as-of.ts"
import { computeTaskCritPath, estimateEta } from "./estimate.ts"
import { capacity, ownerCondition, queueSince, type Admission, type Range } from "./schedule.ts"
import { condRemaining, etaModel, tableQuantile } from "./model.ts"
import {
  beginsWithPosted,
  CLOCK_SLACK_MS,
  DEFAULT_LIVE_TABLE,
  DEFAULT_PLAN_TABLE,
  DEFAULT_SHORT_TABLE,
  hardMultOf,
  LIVE_HI_P,
  MAX_HISTORY_QUESTS,
  MIN_FORECAST_QUESTS,
  MINUTE,
  type CalibratedEstimate,
  type EtaModel,
  type EstimateEtaOpts,
  type EtaStepId,
  type Forecast,
  type FullEstimate,
  type WayId,
} from "./types.ts"

// --- Forecast caching by set of finished quests ---

type CachedModel = { count: number; model: EtaModel }
const forecastCache = new Map<string, CachedModel>()
const serverModels = new Map<string, EtaModel>()
let lastFastCall: { quests: readonly Quest[]; tasks: readonly Task[]; project: string | undefined; forecast: Forecast | undefined } | undefined

/** Registers authoritative server-computed ETA models for workspaces whose older finished quests are deferred. */
export function setServerEtaModels(models: Record<string, EtaModel> | undefined) {
  serverModels.clear()
  if (models) for (const [project, model] of Object.entries(models)) serverModels.set(project, model)
  lastFastCall = undefined
}

export function setServerEtaModel(project: string, model: EtaModel | undefined) {
  if (model) serverModels.set(project, model)
  else serverModels.delete(project)
  lastFastCall = undefined
}

function finishedFingerprint(project: string | undefined, delivered: readonly Quest[]): string {
  const parts = new Array<string>(delivered.length + 1)
  parts[0] = `${project ?? "*"}:${delivered.length}`
  for (let i = 0; i < delivered.length; i++) {
    const q = delivered[i]!
    parts[i + 1] = `${q.id}@${q.ended ?? q.at}:${q.events?.length ?? 0}`
  }
  return parts.join("|")
}

/**
 * Builds the cached workspace Forecast used by status.ts `usual()` and `eta()`.
 * Returns `undefined` when fewer than 5 delivered quests starting with "posted" exist.
 */
export function buildForecast(
  quests: readonly Quest[],
  tasks: readonly Task[],
  project?: string,
): Forecast | undefined {
  if (lastFastCall && lastFastCall.quests === quests && lastFastCall.tasks === tasks && lastFastCall.project === project) {
    return lastFastCall.forecast
  }

  const delivered: Quest[] = []
  let fullCount = 0
  const openQuests: Quest[] = []

  for (let i = 0; i < quests.length; i++) {
    const q = quests[i]!
    if (project && q.project !== project) continue
    if (q.state === "delivered") {
      if (!q.report && !q.small) {
        delivered.push(q)
        if (beginsWithPosted(q)) fullCount++
      }
    } else if (q.state !== "stopped") {
      openQuests.push(q)
    }
  }

  const serverModel = project ? serverModels.get(project) : undefined
  const useServer = !!serverModel && serverModel.fullCount >= MIN_FORECAST_QUESTS && serverModel.fullCount > fullCount

  if (!useServer && fullCount < MIN_FORECAST_QUESTS) {
    lastFastCall = { quests, tasks, project, forecast: undefined }
    return undefined
  }

  const openTasksByQuest = new Map<string, Task[]>()
  if (openQuests.length) {
    const openIds = new Set(openQuests.map(q => q.id))
    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i]!
      if (openIds.has(t.quest)) {
        const list = openTasksByQuest.get(t.quest)
        if (list) list.push(t)
        else openTasksByQuest.set(t.quest, [t])
      }
    }
  }

  let cached: CachedModel | undefined
  if (useServer) {
    cached = { count: serverModel.fullCount, model: serverModel }
  } else {
    delivered.sort((a, b) => (a.ended ?? a.at) - (b.ended ?? b.at) || a.n - b.n)
    const recent = delivered.length > MAX_HISTORY_QUESTS
      ? delivered.slice(delivered.length - MAX_HISTORY_QUESTS)
      : delivered

    const key = finishedFingerprint(project, recent)
    cached = forecastCache.get(key)
    if (!cached) {
      const model = etaModel(recent, tasks, project)
      cached = { count: model.fullCount, model }
      if (forecastCache.size >= 64) {
        const firstKey = forecastCache.keys().next().value
        if (firstKey !== undefined) forecastCache.delete(firstKey)
      }
      forecastCache.set(key, cached)
    }
  }

  const forecast: Forecast = {
    project,
    count: cached.count,
    chosen: "kept",
    model: cached.model,
    openQuests,
    openTasksByQuest,
  }
  lastFastCall = { quests, tasks, project, forecast }
  return forecast
}

function estimateStepRange(
  q: Quest,
  qTasks: readonly Task[],
  model: EtaModel,
  now: number,
  slots: number,
  opts: EstimateEtaOpts,
  lastBackCause?: Cause,
): { step: EtaStepId; midMin: number; highMin: number } {
  if (q.stepFails && !ownerCondition(q) && Number.isFinite(q.stepFails.until)) {
    opts = { ...opts, retryUntil: q.stepFails.until }
  }
  const step = stepOfState(q, qTasks)
  const hard = q.plan?.hard ?? 3
  const useFeatures = model.useTaskFeatures !== false
  const useElapsed = model.useElapsed !== false
  const hardMult = hardMultOf(hard, useFeatures)

  if (step === "plan") {
    if (q.state === "asking") {
      // Plan is already written; show remaining build step when approved.
      const open = qTasks.filter(t => t.state !== "done")
      if (open.length && model.taskDurs.length) {
        const { bMid, bHi } = computeTaskCritPath(open, model, hardMult, now, slots, opts)
        return { step: "build", midMin: Math.max(1, bMid), highMin: Math.max(1, bHi) }
      }
    }
    const planTable = model.planDurs.length ? model.planDurs : DEFAULT_PLAN_TABLE
    const el = useElapsed && q.leader && !q.leader.ended ? Math.max(0, (now - q.leader.started) / MINUTE) : 0
    return {
      step: "plan",
      midMin: Math.max(1, condRemaining(planTable, 1, el, 0.5)),
      highMin: Math.max(1, condRemaining(planTable, 1, el, 0.85)),
    }
  }
  if (step === "live") {
    const liveTable = model.liveDurs.length ? model.liveDurs : DEFAULT_LIVE_TABLE
    const el = useElapsed && q.pushed && q.state !== "push?" ? Math.max(0, (now - q.pushed) / MINUTE) : 0
    const mid = Math.max(1, Math.round(tableQuantile(liveTable, 0.5) - el))
    const hi = Math.max(mid, Math.ceil(Math.max(2, tableQuantile(liveTable, LIVE_HI_P)) - el), 2)
    return { step: "live", midMin: mid, highMin: hi }
  }
  if (step === "judge") {
    const el = useElapsed && q.judge && !q.judge.ended ? Math.max(0, (now - q.judge.started) / MINUTE) : 0
    const pool = q.short
      ? (model.shortCheckDurs.length ? model.shortCheckDurs : DEFAULT_SHORT_TABLE)
      : (model.judgeRoundDurs.length ? model.judgeRoundDurs : DEFAULT_PLAN_TABLE)
    return {
      step: "judge",
      midMin: Math.max(1, condRemaining(pool, 1, el, 0.5)),
      highMin: Math.max(1, condRemaining(pool, 1, el, 0.88)),
    }
  }
  if (step === "check") {
    const checking = qTasks.filter(t => t.state === "running" && t.check && !t.check.ended)
    let mid = 3.5
    let hi = 6
    for (let i = 0; i < checking.length; i++) {
      const el = Math.max(0, (now - checking[i]!.check!.started) / MINUTE)
      const m = model.checkDurs.length ? condRemaining(model.checkDurs, 1, el, 0.5) : Math.max(1, 3.5 - el)
      const h = model.checkDurs.length ? condRemaining(model.checkDurs, 1, el, 0.85) : Math.max(2, 6 - el)
      if (m > mid) mid = m
      if (h > hi) hi = h
    }
    return { step: "check", midMin: mid, highMin: Math.max(mid, hi) }
  }
  // build
  const open = qTasks.filter(t => t.state !== "done")
  if (open.length && model.taskDurs.length) {
    const { bMid, bHi } = computeTaskCritPath(open, model, hardMult, now, slots, opts)
    return { step: "build", midMin: Math.max(1, bMid), highMin: Math.max(1, bHi) }
  }
  const repBase = model.repairDurs.length ? model.repairDurs : model.taskDurs
  const pendingBack = hasPendingBack(q) || (!q.events?.length && (lastBackCause !== undefined || (q.round || 1) > 1))
  if (repBase.length && pendingBack) {
    return {
      step: "build",
      midMin: Math.max(1, tableQuantile(repBase, 0.5)),
      highMin: Math.max(1, tableQuantile(repBase, 0.85)),
    }
  }
  const jPool = model.judgeRoundDurs.length ? model.judgeRoundDurs : DEFAULT_PLAN_TABLE
  return {
    step: "judge",
    midMin: Math.max(1, tableQuantile(jPool, 0.5)),
    highMin: Math.max(1, tableQuantile(jPool, 0.88)),
  }
}

/** Estimates a single quest's own remaining working time using the unified model. */
export function estimateOwn(
  q: Quest,
  qTasks: readonly Task[],
  forecast: Forecast,
  now: number,
  _wayOverride?: WayId,
  lastBackCause?: Cause,
  slots = capacity(forecast, qTasks),
  admission?: Admission,
): CalibratedEstimate {
  const opts = { estimationVersion: forecast.estimationVersion, admission }
  const stage = stageOfState(q, qTasks, lastBackCause)
  const est = estimateEta(q, qTasks, forecast.model, now, slots, {
    ...opts,
    allowPrePlan: true,
    allowWaiting: true,
    minQuests: MIN_FORECAST_QUESTS,
    lastBackCause,
  })
  const stepInfo = estimateStepRange(q, qTasks, forecast.model, now, slots, opts, lastBackCause)

  if (!est) {
    return {
      lowMs: 0,
      middleMs: 0,
      highMs: 0,
      atMostOnly: true,
      step: stepInfo.step,
      stepMiddleMs: 0,
      stepHighMs: 0,
      stage,
      way: forecast.chosen,
    }
  }

  const lowMs = Math.max(6_000, Math.round(est.low * MINUTE))
  const highMs = Math.max(lowMs, Math.round(est.high * MINUTE))
  const rawMidMs = est.mid !== undefined ? Math.max(lowMs, Math.min(highMs, Math.round(est.mid * MINUTE))) : undefined
  // Where the middle is omitted (Angel, repairs) or too wide (high > 4 * mid and high > 5 min), show only "at most".
  const atMostOnly = rawMidMs === undefined || (highMs > 4 * rawMidMs && highMs > 5 * MINUTE)
  const middleMs = atMostOnly ? highMs : rawMidMs

  const stepHighMs = Math.max(6_000, Math.min(highMs, Math.round(stepInfo.highMin * MINUTE)))
  const stepMiddleMs = atMostOnly
    ? stepHighMs
    : Math.max(6_000, Math.min(stepHighMs, middleMs, Math.round(stepInfo.midMin * MINUTE)))

  return {
    lowMs,
    middleMs,
    highMs,
    atMostOnly,
    step: stepInfo.step,
    stepMiddleMs,
    stepHighMs,
    stage,
    way: forecast.chosen,
  }
}

/** When something last happened on a quest: its start, an event, a push, or a run that started or ended. */
export function lastHappened(q: Quest, qTasks: readonly Task[], now: number): number {
  const latest = now + CLOCK_SLACK_MS
  let last = q.at
  const see = (at: number | undefined) => {
    if (at !== undefined && at > last && at <= latest) last = at
  }
  const seeRun = (r: Run | undefined) => {
    see(r?.started)
    see(r?.ended)
  }
  for (const e of q.events ?? []) see(e.at)
  see(q.pushed)
  seeRun(q.leader)
  seeRun(q.judge)
  seeRun(q.short?.by)
  for (const t of qTasks) {
    seeRun(t.run)
    seeRun(t.check)
  }
  return last
}

/** The times after something happened at which the estimate is looked at again: each minute to 10, then 10% apart. */
const HOLD_OFFSETS_MS: readonly number[] = (() => {
  const out: number[] = []
  for (let m = 1; m <= 10; m++) out.push(m * MINUTE)
  for (let m = 11; m <= 14 * 24 * 60; m = Math.ceil(m * 1.1)) out.push(m * MINUTE)
  return out
})()

/**
 * estimateOwn() with an upper end that stays still until something happens. The survival tables move
 * in steps, so a later look alone could say "at most" more than before. This takes the smallest upper
 * end of all looks since the last thing that happened, and keeps the "about" or "at most" of that moment.
 */
export function estimateHeld(
  q: Quest,
  qTasks: readonly Task[],
  forecast: Forecast,
  now: number,
  way?: WayId,
  admission?: Admission,
): CalibratedEstimate {
  const slots = forecast.freeSlots !== undefined && admission?.occupied?.length
    ? forecast.freeSlots + admission.occupied.length : capacity(forecast, qTasks)
  const opts = { estimationVersion: forecast.estimationVersion, admission }
  const look = (at: number) => estimateOwn(q, qTasks, forecast, at, way, undefined, slots, admission)
  const changed = lastHappened(q, qTasks, now)
  const from = forecast.estimationVersion === "baseline" ? changed : Math.max(changed, queueSince(q, now) ?? 0)
  const until = Math.max(now, from)
  const first = look(from)
  if (first.highMs <= 0) return first

  let highMs = first.highMs
  let stepHighMs = first.stepHighMs
  // The looks depend only on `from`, so a later `now` always includes every earlier look.
  for (const offset of HOLD_OFFSETS_MS) {
    if (from + offset > until) break
    const est = look(from + offset)
    if (est.highMs <= 0) continue
    highMs = Math.min(highMs, est.highMs)
    stepHighMs = Math.min(stepHighMs, est.stepHighMs)
  }
  const atNow = look(until)
  const latest = atNow.highMs > 0 ? atNow : first

  const lowMs = Math.min(latest.lowMs, highMs)
  stepHighMs = Math.min(stepHighMs, highMs)
  const atMostOnly = first.atMostOnly
  let middleMs = highMs
  let stepMiddleMs = stepHighMs
  if (!atMostOnly) {
    // The raw middle, also when estimateOwn would call it too wide at this moment.
    const mid = estimateEta(q, qTasks, forecast.model, until, slots, {
      ...opts,
      allowPrePlan: true,
      allowWaiting: true,
      minQuests: MIN_FORECAST_QUESTS,
    })?.mid
    const rawMiddle = mid !== undefined ? Math.round(mid * MINUTE) : first.middleMs
    middleMs = Math.max(lowMs, Math.min(highMs, rawMiddle))
    const stepInfo = estimateStepRange(q, qTasks, forecast.model, until, slots, opts)
    stepMiddleMs = Math.max(6_000, Math.min(stepHighMs, middleMs, Math.round(stepInfo.midMin * MINUTE)))
  }

  return {
    ...latest,
    lowMs,
    middleMs,
    highMs,
    atMostOnly,
    stepMiddleMs: Math.min(stepMiddleMs, stepHighMs),
    stepHighMs,
  }
}

// Count only an evidenced capacity wait. The next worker becomes available
// when the first active turn ends, not when its entire quest ships.
function queueWait(q: Quest, tasks: readonly Task[], f: Forecast, now: number): Admission {
  const zero = { lo: 0, mid: 0, hi: 0 }
  if (f.estimationVersion === "baseline" || (f.slots === undefined && f.freeSlots === undefined) ||
    ownerCondition(q) || !f.model.taskDurs.length ||
    (q.state !== "working" && q.state !== "posted" && q.state !== "planning") ||
    tasks.some(t => t.state === "running") || (q.leader && !q.leader.ended) ||
    (f.freeSlots !== undefined && f.slots !== undefined && f.freeSlots >= f.slots)) return zero
  const queued = queueSince(q, now)
  if (queued === undefined) return zero
  const next = { lo: Infinity, mid: Infinity, hi: Infinity }
  const occupied: Range[] = []
  for (const peer of f.openQuests) {
    if (peer.id === q.id || peer.project !== q.project || peer.at > now || peer.state !== "working") continue
    const hard = hardMultOf(peer.plan?.hard ?? 3, f.model.useTaskFeatures !== false)
    for (const t of f.openTasksByQuest.get(peer.id) ?? []) {
      if (t.state !== "running" || !t.run || t.run.started > now || t.run.ended || t.check) continue
      const { bLo, bMid } = computeTaskCritPath([t], f.model, hard, now, 1)
      // Apply the same fixed looks as estimateHeld so a long-running peer's
      // survival curve cannot push the queue upper bound out on its own.
      const from = Math.max(t.run.started, queued)
      let high = computeTaskCritPath([t], f.model, hard, from, 1).bHi
      for (const offset of HOLD_OFFSETS_MS) {
        if (from + offset > now) break
        high = Math.min(high, computeTaskCritPath([t], f.model, hard, from + offset, 1).bHi)
      }
      next.lo = Math.min(next.lo, bLo, high)
      next.mid = Math.min(next.mid, bMid, high)
      next.hi = Math.min(next.hi, high)
      occupied.push({ lo: Math.min(bLo, high), mid: Math.min(bMid, high), hi: high })
    }
  }
  // Reserve the reported free slots. Only the earliest peer releases that
  // fit the total limit can add workers to this queue.
  if (f.freeSlots !== undefined && f.slots !== undefined && occupied.length > f.slots - f.freeSlots) {
    occupied.sort((a, b) => a.mid - b.mid)
    occupied.splice(Math.max(0, f.slots - f.freeSlots))
  }
  if (!occupied.length) return zero
  // When a second worker frees later, only the first turn can start immediately.
  const full = f.freeSlots === 0 || (f.slots !== undefined && occupied.length >= f.slots)
  return { ...(full ? next : zero), occupied }
}

const NON_ESTIMABLE_STATES: ReadonlySet<QuestState> = new Set(["delivered", "stopped", "stuck", "paused"])

export function forecastBlockers(q: Quest, forecast: Forecast, now: number): number[] {
  // Explicit plan prerequisites are known before dispatch writes "behind".
  // Closed prerequisites no longer occur in the open workspace snapshot.
  const prerequisites = forecast.estimationVersion !== "baseline" && (q.state === "posted" || q.state === "planning")
    ? q.after?.filter(n => forecast.openQuests.some(o => o.project === q.project && o.n === n && o.at <= now && !o.small))
    : undefined
  return q.anyway ? [] : [...(q.behind ?? []), ...(prerequisites ?? [])]
}

/**
 * Estimates remaining time for a quest, adding the longest blocker in `q.behind`
 * (guarding against cycles; if any open blocker has no estimate, marks `blockedUnknown`).
 */
export function estimateWithBehind(
  q: Quest,
  qTasks: readonly Task[],
  forecast: Forecast,
  now: number,
  wayOverride?: WayId,
  visited = new Set<number>(),
): FullEstimate {
  const baseline = forecast.estimationVersion === "baseline"
  const unknown = () => ({ ...estimateHeld(q, qTasks, forecast, now, wayOverride), blockedUnknown: true })
  const blockers = forecastBlockers(q, forecast, now)
  if (blockers.length) visited.add(q.n)
  let maxWaitMid = 0
  let maxWaitLow = 0
  let maxWaitHigh = 0
  let maxWaitAtMostOnly = false
  let anyWaitAtMostOnly = false
  let waitQuestN: number | undefined
  let upperQuestN: number | undefined

  const uniqueBehind = [...new Set(blockers)].filter(n => Number.isFinite(n))
  for (let i = 0; i < uniqueBehind.length; i++) {
    const bn = uniqueBehind[i]!
    if (visited.has(bn)) {
      return unknown()
    }
    const blocker = forecast.openQuests.find(o => o.n === bn && (!q.project || o.project === q.project))
    if (!blocker || (!baseline && blocker.at > now) || NON_ESTIMABLE_STATES.has(blocker.state)) {
      return unknown()
    }
    const bTasks = forecast.openTasksByQuest.get(blocker.id) ?? []
    const bEst = estimateWithBehind(blocker, bTasks, forecast, now, wayOverride, new Set(visited))
    if (bEst.blockedUnknown || !Number.isFinite(bEst.highMs) || bEst.highMs <= 0) {
      return unknown()
    }
    // Each taken over all blockers: the upper end then stays still when another one gets the longest middle.
    maxWaitLow = Math.max(maxWaitLow, bEst.lowMs)
    if (bEst.highMs > maxWaitHigh) upperQuestN = bn
    maxWaitHigh = Math.max(maxWaitHigh, bEst.highMs)
    anyWaitAtMostOnly ||= bEst.atMostOnly
    if (bEst.middleMs > maxWaitMid) {
      maxWaitMid = bEst.middleMs
      maxWaitAtMostOnly = bEst.atMostOnly
      waitQuestN = bn
    }
  }

  const queue = queueWait(q, qTasks, forecast, now)
  const admission = {
    occupied: queue.occupied,
    lo: Math.max(maxWaitLow / MINUTE, queue.lo),
    mid: Math.max(maxWaitMid / MINUTE, queue.mid),
    hi: Math.max(maxWaitHigh / MINUTE, queue.hi),
  }
  const own = estimateHeld(q, qTasks, forecast, now, wayOverride, admission)
  if (own.highMs <= 0) return { ...own, blockedUnknown: true }
  if (admission.mid <= 0) return own

  const atMostOnly = own.atMostOnly || anyWaitAtMostOnly
  // Only name a prerequisite that sets the displayed bound, never a shorter
  // wait hidden by worker availability.
  const upper = atMostOnly && !baseline
  const contributing = upper ? maxWaitHigh >= queue.hi * MINUTE : maxWaitMid >= queue.mid * MINUTE
  const lowMs = own.lowMs + Math.round(admission.lo * MINUTE)
  const highMs = own.highMs + Math.round(admission.hi * MINUTE)
  const middleMs = atMostOnly ? highMs : own.middleMs + Math.round(admission.mid * MINUTE)

  return {
    ...own,
    lowMs,
    middleMs,
    highMs,
    atMostOnly,
    ...(maxWaitMid > 0 && contributing && {
      waitsForMs: upper ? maxWaitHigh : maxWaitMid,
      waitsForQuestN: upper ? upperQuestN : waitQuestN,
      waitsAtMostOnly: upper || maxWaitAtMostOnly,
    }),
  }
}

/** Clears the internal forecast cache (useful in benchmarks measuring cold vs warm speed). */
export function clearEtaCache(): void {
  forecastCache.clear()
  lastFastCall = undefined
}
