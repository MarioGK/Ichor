/** Critical-path estimation, `estimateEta`, and comparison ways for `bun run eta`. */
import type { Cause } from "../history.ts"
import type { Quest, Task } from "../types.ts"
import { hasPendingBack, inferLastBackInfo } from "./as-of.ts"
import { condRemaining, etaModel, tableQuantile, toQuantileTable } from "./model.ts"
import { ownerCondition, queueSince, schedule } from "./schedule.ts"
import { workingMs } from "./timeline.ts"
import {
  DEFAULT_LIVE_TABLE,
  DEFAULT_PLAN_TABLE,
  DEFAULT_SHORT_TABLE,
  hardMultOf,
  LIVE_HI_P,
  MIN_FORECAST_QUESTS,
  MIN_GLANCE_ETA_QUESTS,
  MINUTE,
  normalizeModel,
  openWaitOf,
  type EstimateEtaOpts,
  type Eta,
  type EtaModel,
  type EtaModelOpts,
  type EtaSample,
  type WayId,
} from "./types.ts"

export function computeTaskCritPath(
  open: readonly Task[],
  model: EtaModel,
  hardMult: number,
  now: number,
  slots: number,
  opts: EstimateEtaOpts = {},
): { bLo: number; bMid: number; bHi: number } {
  const useFeatures = model.useTaskFeatures !== false
  const useElapsed = model.useElapsed !== false

  const taskEstimate = (t: Task): { lo: number; mid: number; hi: number } => {
    if (useElapsed && t.state === "running" && t.check && !t.check.ended) {
      const el = Math.max(0, (now - t.check.started) / MINUTE)
      if (model.checkDurs.length) {
        return {
          lo: condRemaining(model.checkDurs, 1, el, 0.1),
          mid: condRemaining(model.checkDurs, 1, el, 0.5),
          hi: condRemaining(model.checkDurs, 1, el, 0.85),
        }
      }
      return { lo: Math.max(0.5, 1.5 - el), mid: Math.max(1, 3.5 - el), hi: Math.max(2, 6 - el) }
    }
    const role = t.role ?? "builder"
    const baseTable = useFeatures ? (model.roleTables[role] ?? model.taskDurs) : model.taskDurs
    let mult = hardMult
    if (useFeatures) {
      const fN = t.files?.length ?? 0
      if (fN > 0) mult *= Math.max(0.7, Math.min(1.45, Math.sqrt(fN / Math.max(1, model.medianTaskFiles))))
      if (t.brief.length > 0 && t.brief.length < 500) mult *= model.shortBriefMult
      const mb = normalizeModel(t.run?.model ?? t.model)
      if (mb && model.modelMult[mb] !== undefined) mult *= model.modelMult[mb]!
      if (role === "scout" && !model.roleTables.scout) mult *= 0.65
      mult = Math.max(0.4, Math.min(1.9, mult))
    }
    if (useElapsed && t.state === "running" && t.run && !t.run.ended) {
      const el = Math.max(0, (now - t.run.started) / MINUTE)
      return {
        lo: condRemaining(baseTable, mult, el, 0.1),
        mid: condRemaining(baseTable, mult, el, 0.5),
        hi: condRemaining(baseTable, mult, el, 0.85),
      }
    }
    return {
      lo: tableQuantile(baseTable, 0.1) * mult,
      mid: tableQuantile(baseTable, 0.5) * mult,
      hi: tableQuantile(baseTable, 0.85) * mult,
    }
  }

  const openByN = new Map<number, Task>()
  const estByN = new Map<number, { lo: number; mid: number; hi: number }>()
  for (let i = 0; i < open.length; i++) {
    const t = open[i]!
    openByN.set(t.n, t)
    estByN.set(t.n, taskEstimate(t))
  }

  const critPath = (field: "lo" | "mid" | "hi"): number => {
    if (opts.estimationVersion !== "baseline") {
      const finish = schedule(open, estByN, slots, now, field, opts.admission, opts.retryUntil)
      if (finish !== undefined) return finish
    }
    const memo = new Map<number, number>()
    const visiting = new Set<number>()
    const go = (t: Task): number => {
      const c = memo.get(t.n)
      if (c !== undefined) return c
      const self = estByN.get(t.n)![field]
      if (visiting.has(t.n)) return self
      visiting.add(t.n)
      let mx = 0
      for (let i = 0; i < t.after.length; i++) {
        const p = openByN.get(t.after[i]!)
        if (p) { const d = go(p); if (d > mx) mx = d }
      }
      if (t.held?.length) {
        for (let i = 0; i < t.held.length; i++) {
          const p = openByN.get(t.held[i]!.n)
          if (p) { const d = go(p); if (d > mx) mx = d }
        }
      }
      visiting.delete(t.n)
      const v = self + mx
      memo.set(t.n, v)
      return v
    }
    let maxP = 0
    let sumAll = 0
    for (let i = 0; i < open.length; i++) {
      const t = open[i]!
      const d = go(t)
      if (d > maxP) maxP = d
      sumAll += estByN.get(t.n)![field]
    }
    return Math.max(maxP, sumAll / Math.max(1, slots))
  }

  return { bLo: critPath("lo"), bMid: critPath("mid"), bHi: critPath("hi") }
}

/**
 * Estimates remaining working minutes until live from workspace history and remaining work.
 * - `mid` is set on stages where a point estimate is reliable (working, short check, going live, plan).
 * - `mid` is omitted on repairs and full Angel rounds, giving an honest "at most" (`high`) bound.
 * - Returns undefined when there is too little history (or for closed/stuck/paused quests, or
 *   for waiting/pre-plan quests unless opts.allowWaiting/allowPrePlan is set).
 */
export function estimateEta(
  q: Quest,
  qTasks: readonly Task[],
  model: EtaModel,
  now: number,
  slots = 2,
  opts: EstimateEtaOpts = {},
): Eta | undefined {
  if (opts.estimationVersion !== "baseline" && q.stepFails && Number.isFinite(q.stepFails.until)
    && q.stepFails.until > now && !ownerCondition(q)) {
    // Workers already dispatched continue during a failed engine poll.
    if (q.state === "working" && qTasks.some(t => t.state !== "done")) {
      return estimateEta({ ...q, stepFails: undefined }, qTasks, model, now, slots, { ...opts, retryUntil: q.stepFails.until })
    }
    const wait = (q.stepFails.until - now) / MINUTE
    const { lo = 0, mid = 0, hi = 0 } = opts.admission ?? {}
    const admission = { lo: Math.max(lo, wait), mid: Math.max(mid, wait), hi: Math.max(hi, wait) }
    const work = estimateEta({ ...q, stepFails: undefined }, qTasks, model, now, slots, { ...opts, admission })
    if (!work) return
    const extra = admission.mid - mid
    return {
      ...work, low: work.low + admission.lo - lo, high: work.high + admission.hi - hi,
      ...(work.mid !== undefined && { mid: work.mid + extra }),
      at: work.at + (work.mid === undefined ? admission.hi - hi : extra) * MINUTE,
    }
  }
  const minQuests = opts.minQuests ?? MIN_GLANCE_ETA_QUESTS
  if (model.fullCount < minQuests) return undefined
  if (q.state === "delivered" || q.state === "stopped" || q.state === "stuck" || q.state === "paused") {
    return undefined
  }
  if (!opts.allowPrePlan && (q.state === "posted" || q.state === "planning")) return undefined
  if (!opts.allowWaiting) {
    if (q.state === "asking" || q.state === "push?" || q.wants) return undefined
    if (q.state === "working" && !q.anyway && q.behind?.length) return undefined
    if (openWaitOf(q).open) return undefined
  }

  const useFeatures = model.useTaskFeatures !== false
  const useElapsed = model.useElapsed !== false
  const useHazard = model.useRoundHazard !== false

  const liveTable = model.liveDurs.length ? model.liveDurs : DEFAULT_LIVE_TABLE
  const liveLo = tableQuantile(liveTable, 0.1)
  const liveMid = tableQuantile(liveTable, 0.5)
  const liveHi = Math.max(2, tableQuantile(liveTable, LIVE_HI_P))

  // Pre-plan (posted / planning)
  if (q.state === "posted" || q.state === "planning") {
    const planTable = model.planDurs.length ? model.planDurs : DEFAULT_PLAN_TABLE
    const postTable = model.postPlanDurs.length ? model.postPlanDurs : model.totalWorkDurs
    if (!postTable.length) return undefined
    // A posted quest in the admission queue has not spent that time planning.
    const queued = opts.estimationVersion !== "baseline" && q.state === "posted" &&
      (!q.anyway && q.behind?.length || queueSince(q, now) !== undefined || opts.admission?.mid)
    const planElapsed = queued ? 0 : useElapsed && q.leader && !q.leader.ended
      ? Math.max(0, (now - q.leader.started) / MINUTE)
      : (useElapsed ? Math.min(10, workingMs(q, qTasks, q.at, now) / MINUTE) : 0)
    const pLo = condRemaining(planTable, 1, planElapsed, 0.1)
    const pMid = condRemaining(planTable, 1, planElapsed, 0.5)
    const pHi = condRemaining(planTable, 1, planElapsed, 0.85)
    const postLo = tableQuantile(postTable, 0.08)
    const postMid = tableQuantile(postTable, 0.5)
    const postHi = tableQuantile(postTable, 0.90)
    const low = Math.max(0, Math.floor(pLo + postLo))
    const rawMid = pMid + postMid
    const dP = Math.max(0, pHi - pMid)
    const dPost = Math.max(0, postHi - postMid)
    const high = Math.max(low + 1, Math.ceil(rawMid + Math.sqrt(dP * dP + dPost * dPost)))
    const mid = Math.min(high, Math.max(low, Math.max(1, Math.round(rawMid))))
    return {
      low,
      ...(high <= 4 * mid || high <= 5 ? { mid } : {}),
      high,
      at: now + (high <= 4 * mid || high <= 5 ? mid : high) * MINUTE,
      why: high <= 4 * mid || high <= 5
        ? `Working time from ${model.count} delivered quests.`
        : "At most; too wide before a plan for one number.",
    }
  }

  // Going live / push?
  if (q.state === "pushing" || q.state === "going" || q.state === "push?") {
    const elapsed = useElapsed && q.pushed && q.state !== "push?" ? Math.max(0, (now - q.pushed) / MINUTE) : 0
    const low = Math.max(0, Math.floor(liveLo - elapsed))
    const mid = Math.max(1, Math.round(liveMid - elapsed))
    const high = Math.max(mid, Math.ceil(liveHi - elapsed), 2)
    return {
      low,
      mid,
      high,
      at: now + mid * MINUTE,
      why: `Working time from ${model.count} delivered quests.`,
    }
  }

  if (!model.judgeRoundDurs.length || !model.fromJudgeDurs.length) return undefined

  const hard = q.plan?.hard ?? 3
  const hardMult = hardMultOf(hard, useFeatures)
  const fjMed = tableQuantile(model.fromJudgeDurs, 0.5) * Math.max(0.55, hardMult)
  const fjHi = tableQuantile(model.fromJudgeDurs, 0.85) * Math.max(0.65, hardMult)

  // Angel / short check
  if (q.state === "judging") {
    const elapsed = useElapsed && q.judge && !q.judge.ended ? Math.max(0, (now - q.judge.started) / MINUTE) : 0
    if (q.short) {
      const sTable = model.shortCheckDurs.length ? model.shortCheckDurs : DEFAULT_SHORT_TABLE
      const low = Math.max(0, Math.floor(condRemaining(sTable, 1, elapsed, 0.1) + liveLo))
      const mid = Math.max(1, Math.round(condRemaining(sTable, 1, elapsed, 0.5) + liveMid))
      const high = Math.max(mid + 1, Math.ceil(condRemaining(sTable, 1, elapsed, 0.88) + liveHi))
      return {
        low,
        mid,
        high,
        at: now + mid * MINUTE,
        why: "Quick check after other work went live.",
      }
    }
    // Full Angel rounds vary too much for one point estimate -> honest "at most" only,
    // using conditional survival on recent Angel + post-Angel tail history.
    const jPool = (q.round || 1) > 1 && model.fromJudgeAnyDurs.length >= 3
      ? model.fromJudgeAnyDurs
      : model.fromJudgeDurs
    const low = Math.max(0, Math.floor(condRemaining(model.judgeRoundDurs, 1, elapsed, 0.1) + liveLo))
    const jRunHi = condRemaining(model.judgeRoundDurs, 1, elapsed, 0.88) + liveHi
    const jTailHi = condRemaining(jPool, Math.max(0.65, hardMult), elapsed, 0.88)
    const high = Math.max(low + 1, Math.ceil(Math.max(jRunHi, jTailHi)))
    return {
      low,
      high,
      at: now + high * MINUTE,
      why: "At most; Angel rounds vary too much for one number.",
    }
  }

  // Working / asking
  const backInfo = inferLastBackInfo(q, now, opts.lastBackCause)
  const pendingBack = hasPendingBack(q) || (!q.events?.length && (backInfo.cause !== undefined || (q.round || 1) > 1))
  const jScale = hard <= 1 ? 0.6 : 1
  const jLo = tableQuantile(model.judgeRoundDurs, 0.1) * jScale

  const pickRepairTable = () => {
    if (backInfo.cause === "merge" && model.fromRepairJoinDurs.length >= 3) return model.fromRepairJoinDurs
    if (backInfo.cause && backInfo.cause !== "merge" && model.fromRepairFaultDurs.length >= 3) return model.fromRepairFaultDurs
    return model.fromRepairDurs
  }

  if (!qTasks.length) {
    if (!opts.allowPrePlan) return undefined
    if (pendingBack) {
      const repBase = model.repairDurs.length ? model.repairDurs : model.taskDurs
      const rLo = repBase.length ? tableQuantile(repBase, 0.1) : 2
      const rMid = repBase.length ? tableQuantile(repBase, 0.5) : 10
      const rHi = repBase.length ? tableQuantile(repBase, 0.85) : 20
      const low = Math.max(0, Math.floor(rLo + jLo + liveLo))
      const rssHi = Math.ceil(rMid + fjMed + Math.sqrt(Math.max(0, rHi - rMid) ** 2 + Math.max(0, fjHi - fjMed) ** 2))
      const repTable = pickRepairTable()
      const repElapsed = useElapsed && backInfo.at !== undefined ? Math.max(0, (now - backInfo.at) / MINUTE) : 0
      const empHi = repTable.length >= 3 ? Math.ceil(condRemaining(repTable, Math.max(0.7, hardMult), repElapsed, 0.88)) : 0
      const high = Math.max(low + 1, rssHi, empHi)
      return {
        low,
        high,
        at: now + high * MINUTE,
        why: "At most; repair rounds vary too much for one number.",
      }
    }
    const postTable = model.postPlanDurs.length ? model.postPlanDurs : model.totalWorkDurs
    if (!postTable.length) return undefined
    const el = useElapsed ? Math.max(0, workingMs(q, qTasks, q.at, now) / MINUTE) : 0
    const low = Math.max(0, Math.floor(condRemaining(postTable, Math.max(0.6, hardMult), el, 0.1)))
    const mid = Math.max(1, Math.round(condRemaining(postTable, Math.max(0.6, hardMult), el, 0.5)))
    const high = Math.max(mid + 1, Math.ceil(condRemaining(postTable, Math.max(0.6, hardMult), el, 0.85)))
    return {
      low,
      ...(high <= 4 * mid || high <= 5 ? { mid } : {}),
      high,
      at: now + (high <= 4 * mid || high <= 5 ? mid : high) * MINUTE,
      why: `Working time from ${model.count} delivered quests.`,
    }
  }

  const open: Task[] = []
  let origTasks = 0
  for (let i = 0; i < qTasks.length; i++) {
    const t = qTasks[i]!
    if (t.role !== "repair") origTasks++
    if (t.state !== "done") open.push(t)
  }

  if (!open.length) {
    if (pendingBack) {
      // Right after `back` before repair task begins.
      const repBase = model.repairDurs.length ? model.repairDurs : model.taskDurs
      const rLo = repBase.length ? tableQuantile(repBase, 0.1) : 2
      const rMid = repBase.length ? tableQuantile(repBase, 0.5) : 10
      const rHi = repBase.length ? tableQuantile(repBase, 0.85) : 20
      const low = Math.max(0, Math.floor(rLo + jLo + liveLo))
      const rssHi = Math.ceil(rMid + fjMed + Math.sqrt(Math.max(0, rHi - rMid) ** 2 + Math.max(0, fjHi - fjMed) ** 2))
      const repTable = pickRepairTable()
      const repElapsed = useElapsed && backInfo.at !== undefined ? Math.max(0, (now - backInfo.at) / MINUTE) : 0
      const empHi = repTable.length >= 3 ? Math.ceil(condRemaining(repTable, Math.max(0.7, hardMult), repElapsed, 0.88)) : 0
      const high = Math.max(low + 1, rssHi, empHi)
      return {
        low,
        high,
        at: now + high * MINUTE,
        why: "At most; repair rounds vary too much for one number.",
      }
    }
    const jPool = (q.round || 1) > 1 && model.fromJudgeAnyDurs.length >= 3
      ? model.fromJudgeAnyDurs
      : model.fromJudgeDurs
    const low = Math.max(0, Math.floor(tableQuantile(model.judgeRoundDurs, 0.1) + liveLo))
    const jRunHi = tableQuantile(model.judgeRoundDurs, 0.88) + liveHi
    const jTailHi = tableQuantile(jPool, 0.88) * Math.max(0.65, hardMult)
    const high = Math.max(low + 1, Math.ceil(Math.max(jRunHi, jTailHi)))
    return {
      low,
      high,
      at: now + high * MINUTE,
      why: "At most; Angel rounds vary too much for one number.",
    }
  }

  if (!model.taskDurs.length) return undefined

  let allRepair = true
  for (let i = 0; i < open.length; i++) if (open[i]!.role !== "repair") { allRepair = false; break }
  const isRepairStage = (q.round || 1) > 1 || allRepair

  const { bLo, bMid, bHi } = computeTaskCritPath(open, model, hardMult, now, slots, opts)
  const low = Math.max(0, Math.floor(bLo + jLo + liveLo))
  const dB = Math.max(0, bHi - bMid)
  const dJ = Math.max(0, fjHi - fjMed)
  const rssHigh = Math.max(low + 1, Math.ceil(bMid + fjMed + Math.sqrt(dB * dB + dJ * dJ)))

  if (isRepairStage) {
    // Repairs vary too much for a single middle -> give calibrated "at most" bound backed by empirical repair tails.
    const repTable = pickRepairTable()
    const repElapsed = useElapsed && backInfo.at !== undefined ? Math.max(0, (now - backInfo.at) / MINUTE) : 0
    const empRepairHi = repTable.length >= 3
      ? Math.ceil(condRemaining(repTable, Math.max(0.7, hardMult), repElapsed, 0.88))
      : 0
    const high = Math.max(low + 1, rssHigh, empRepairHi)
    return {
      low,
      high,
      at: now + high * MINUTE,
      why: "At most; repair rounds vary too much for one number.",
    }
  }

  let postMid = fjMed
  if (useHazard) {
    const baseP = origTasks <= 1 ? model.pExtraSmall : model.pExtraMulti
    const roundP = model.pExtraByRound[q.round]
    let pExtra = roundP !== undefined ? 0.65 * baseP + 0.35 * roundP : baseP
    if (useFeatures && hard <= 1) pExtra *= 0.5
    let openMust = 0
    if (q.findings?.length) {
      for (let i = 0; i < q.findings.length; i++) {
        const f = q.findings[i]!
        if (f.open && f.weight === "must") openMust++
      }
    }
    if (openMust >= 4) pExtra = Math.min(0.85, pExtra + 0.15)
    pExtra = Math.max(0.15, Math.min(0.85, pExtra))
    const avgP = Math.max(0.2, 0.5 * (model.pExtraSmall + model.pExtraMulti))
    const hazMult = Math.max(0.75, Math.min(1.25, 0.75 + 0.25 * (pExtra / avgP)))
    postMid = fjMed * hazMult
  }
  // Empirical floor, as for repairs: how long past quests still took after their plan.
  let plannedAt = q.at
  for (const e of q.events ?? []) if (e.what === "planned" && e.at <= now && e.at > plannedAt) plannedAt = e.at
  const sincePlan = useElapsed ? Math.max(0, workingMs(q, qTasks, plannedAt, now) / MINUTE) : 0
  const floor = model.postPlanDurs.length
    ? Math.ceil(condRemaining(model.postPlanDurs, Math.max(0.7, hardMult), sincePlan, 0.88))
    : 0
  const high = Math.max(rssHigh, floor)
  const rawMid = bMid + postMid
  const mid = Math.min(high, Math.max(low, Math.max(1, Math.round(rawMid))))
  return {
    low,
    mid,
    high,
    at: now + mid * MINUTE,
    why: `Working time from ${model.count} delivered quests.`,
  }
}

// --- Comparison ways for `bun run eta` replay ---

function sizeSamples(model: EtaModel, hard: number, taskCount: number, fileCount: number): EtaSample[] {
  const out: EtaSample[] = []
  for (let i = 0; i < model.sizeEntries.length; i++) {
    const e = model.sizeEntries[i]!
    const dHard = (hard - e.hard) / 1.6
    const dTasks = (Math.log1p(taskCount) - Math.log1p(e.taskCount)) / 0.75
    const dFiles = fileCount > 0 && e.fileCount > 0
      ? (Math.log1p(fileCount) - Math.log1p(e.fileCount)) / 1.0
      : 0
    const dist2 = dHard * dHard + dTasks * dTasks + 0.5 * dFiles * dFiles
    const sw = e.w * Math.exp(-0.5 * dist2)
    if (sw > 1e-4) out.push({ v: e.workMin, w: sw })
  }
  return out
}

/** Evaluates any comparison way in `WAY_IDS` on a quest snapshot (used by `bun run eta` and tests). */
export function evaluateWay(
  way: WayId,
  q: Quest,
  qTasks: readonly Task[],
  prior: readonly Quest[],
  allTasks: readonly Task[],
  now: number,
  slots = 2,
  opts: EstimateEtaOpts = {},
): Eta | undefined {
  if (opts.estimationVersion !== "baseline") {
    prior = prior.filter(o => o.id !== q.id && o.ended !== undefined && o.ended <= now)
  }
  if (way === "kept") {
    const m = etaModel(prior, allTasks, q.project, undefined, { now })
    return estimateEta(q, qTasks, m, now, slots, opts)
  }
  if (way === "median" || way === "size") {
    const m = etaModel(prior, allTasks, q.project, undefined, { now })
    const minQ = opts.minQuests ?? MIN_FORECAST_QUESTS
    if (m.fullCount < minQ || !m.totalWorkDurs.length) return undefined
    const el = Math.max(0, workingMs(q, qTasks, q.at, now) / MINUTE)
    let table = m.totalWorkDurs
    if (way === "size" && (q.plan || qTasks.length)) {
      const origCount = Math.max(1, qTasks.filter(t => t.role !== "repair").length)
      const samples = sizeSamples(m, q.plan?.hard ?? 3, origCount, q.files?.length ?? 0)
      if (samples.length >= 3) table = toQuantileTable(samples, 12)
    }
    const low = Math.max(0, Math.floor(condRemaining(table, 1, el, 0.2)))
    const mid = Math.max(1, Math.round(condRemaining(table, 1, el, 0.5)))
    const high = Math.max(mid + 1, Math.ceil(condRemaining(table, 1, el, 0.8)))
    return { low, mid, high, at: now + mid * MINUTE }
  }
  const modelOpts: EtaModelOpts = way === "dag-uniform"
    ? { now, equalWeights: true, useTaskFeatures: false, useElapsed: false, useRoundHazard: false }
    : way === "dag-features"
      ? { now, equalWeights: true, useTaskFeatures: true, useElapsed: false, useRoundHazard: false }
      : way === "dag-elapsed"
        ? { now, equalWeights: true, useTaskFeatures: true, useElapsed: true, useRoundHazard: false }
        : way === "dag-hazard"
          ? { now, equalWeights: true, useTaskFeatures: true, useElapsed: true, useRoundHazard: true }
          : { now, ageHalfLifeHours: 4 }
  const m = etaModel(prior, allTasks, q.project, undefined, modelOpts)
  const est = estimateEta(q, qTasks, m, now, slots, opts)
  if (!est) return undefined
  if (est.mid === undefined) {
    return { ...est, mid: Math.max(1, Math.round((est.low + est.high) * 0.45)) }
  }
  return est
}
