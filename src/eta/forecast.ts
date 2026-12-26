/** Cached workspace forecast, held upper bounds, and blocker chaining. */
import type { Cause } from "../history.ts"
import type { Quest, QuestState, Run, Task } from "../types.ts"
import { hasPendingBack, stageOfState, stepOfState } from "./as-of.ts"
import { computeTaskCritPath, estimateEta } from "./estimate.ts"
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
  type EtaStepId,
  type Forecast,
  type FullEstimate,
  type WayId,
} from "./types.ts"

// --- Forecast caching by set of finished quests ---

type CachedModel = { count: number; model: EtaModel }
const forecastCache = new Map<string, CachedModel>()
let lastFastCall: { quests: readonly Quest[]; tasks: readonly Task[]; project: string | undefined; forecast: Forecast | undefined } | undefined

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

  if (fullCount < MIN_FORECAST_QUESTS) {
    lastFastCall = { quests, tasks, project, forecast: undefined }
    return undefined
  }

  delivered.sort((a, b) => (a.ended ?? a.at) - (b.ended ?? b.at) || a.n - b.n)
  const recent = delivered.length > MAX_HISTORY_QUESTS
    ? delivered.slice(delivered.length - MAX_HISTORY_QUESTS)
    : delivered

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

  const key = finishedFingerprint(project, recent)
  let cached = forecastCache.get(key)
  if (!cached) {
    const model = etaModel(recent, tasks, project)
    cached = { count: model.fullCount, model }
    if (forecastCache.size >= 64) {
      const firstKey = forecastCache.keys().next().value
      if (firstKey !== undefined) forecastCache.delete(firstKey)
    }
    forecastCache.set(key, cached)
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
  lastBackCause?: Cause,
): { step: EtaStepId; midMin: number; highMin: number } {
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
        const { bMid, bHi } = computeTaskCritPath(open, model, hardMult, now, slots)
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
    const { bMid, bHi } = computeTaskCritPath(open, model, hardMult, now, slots)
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
  slots = 2,
): CalibratedEstimate {
  const stage = stageOfState(q, qTasks, lastBackCause)
  const est = estimateEta(q, qTasks, forecast.model, now, slots, {
    allowPrePlan: true,
    allowWaiting: true,
    minQuests: MIN_FORECAST_QUESTS,
    lastBackCause,
  })
  const stepInfo = estimateStepRange(q, qTasks, forecast.model, now, slots, lastBackCause)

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
): CalibratedEstimate {
  const from = lastHappened(q, qTasks, now)
  const until = Math.max(now, from)
  const first = estimateOwn(q, qTasks, forecast, from, way)
  if (first.highMs <= 0) return first

  let highMs = first.highMs
  let stepHighMs = first.stepHighMs
  // The looks depend only on `from`, so a later `now` always includes every earlier look.
  for (const offset of HOLD_OFFSETS_MS) {
    if (from + offset > until) break
    const est = estimateOwn(q, qTasks, forecast, from + offset, way)
    if (est.highMs <= 0) continue
    highMs = Math.min(highMs, est.highMs)
    stepHighMs = Math.min(stepHighMs, est.stepHighMs)
  }
  const atNow = estimateOwn(q, qTasks, forecast, until, way)
  const latest = atNow.highMs > 0 ? atNow : first

  const lowMs = Math.min(latest.lowMs, highMs)
  stepHighMs = Math.min(stepHighMs, highMs)
  const atMostOnly = first.atMostOnly
  let middleMs = highMs
  let stepMiddleMs = stepHighMs
  if (!atMostOnly) {
    // The raw middle, also when estimateOwn would call it too wide at this moment.
    const mid = estimateEta(q, qTasks, forecast.model, until, 2, {
      allowPrePlan: true,
      allowWaiting: true,
      minQuests: MIN_FORECAST_QUESTS,
    })?.mid
    const rawMiddle = mid !== undefined ? Math.round(mid * MINUTE) : first.middleMs
    middleMs = Math.max(lowMs, Math.min(highMs, rawMiddle))
    const stepInfo = estimateStepRange(q, qTasks, forecast.model, until, 2)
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

const NON_ESTIMABLE_STATES: ReadonlySet<QuestState> = new Set(["delivered", "stopped", "stuck", "paused"])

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
  const own = estimateHeld(q, qTasks, forecast, now, wayOverride)
  if (own.highMs <= 0) return { ...own, blockedUnknown: true }
  if (q.anyway || !q.behind?.length) return own

  visited.add(q.n)
  let maxWaitMid = 0
  let maxWaitLow = 0
  let maxWaitHigh = 0
  let maxWaitAtMostOnly = false
  let anyWaitAtMostOnly = false
  let waitQuestN: number | undefined

  const uniqueBehind = [...new Set(q.behind)].filter(n => Number.isFinite(n))
  for (let i = 0; i < uniqueBehind.length; i++) {
    const bn = uniqueBehind[i]!
    if (visited.has(bn)) {
      return { ...own, blockedUnknown: true }
    }
    const blocker = forecast.openQuests.find(o => o.n === bn && (!q.project || o.project === q.project))
    if (!blocker || NON_ESTIMABLE_STATES.has(blocker.state)) {
      return { ...own, blockedUnknown: true }
    }
    const bTasks = forecast.openTasksByQuest.get(blocker.id) ?? []
    const bEst = estimateWithBehind(blocker, bTasks, forecast, now, wayOverride, new Set(visited))
    if (bEst.blockedUnknown || !Number.isFinite(bEst.highMs) || bEst.highMs <= 0) {
      return { ...own, blockedUnknown: true }
    }
    // Each taken over all blockers: the upper end then stays still when another one gets the longest middle.
    maxWaitLow = Math.max(maxWaitLow, bEst.lowMs)
    maxWaitHigh = Math.max(maxWaitHigh, bEst.highMs)
    anyWaitAtMostOnly ||= bEst.atMostOnly
    if (bEst.middleMs > maxWaitMid) {
      maxWaitMid = bEst.middleMs
      maxWaitAtMostOnly = bEst.atMostOnly
      waitQuestN = bn
    }
  }

  if (maxWaitMid <= 0) return own

  const atMostOnly = own.atMostOnly || anyWaitAtMostOnly
  const lowMs = own.lowMs + maxWaitLow
  const highMs = own.highMs + maxWaitHigh
  const middleMs = atMostOnly ? highMs : own.middleMs + maxWaitMid

  return {
    ...own,
    lowMs,
    middleMs,
    highMs,
    atMostOnly,
    waitsForMs: maxWaitMid,
    waitsForQuestN: waitQuestN,
    waitsAtMostOnly: maxWaitAtMostOnly,
  }
}

/** Clears the internal forecast cache (useful in benchmarks measuring cold vs warm speed). */
export function clearEtaCache(): void {
  forecastCache.clear()
  lastFastCall = undefined
}
