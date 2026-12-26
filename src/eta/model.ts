/** Weighted quantile tables, conditional survival math, and the workspace `etaModel`. */
import type { Quest, Task } from "../types.ts"
import { extractFacts } from "./timeline.ts"
import {
  EMPTY_TABLE,
  LEGACY_WEIGHT,
  MAX_HISTORY_QUESTS,
  MINUTE,
  normalizeModel,
  RANK_DECAY,
  type EtaModel,
  type EtaModelOpts,
  type EtaSample,
  type Interval,
} from "./types.ts"

function mergeIntervals(raw: Interval[]): Interval[] {
  const valid = raw.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0] || x[1] - y[1])
  if (!valid.length) return []
  const out: Interval[] = [[valid[0]![0], valid[0]![1]]]
  for (let i = 1; i < valid.length; i++) {
    const [a, b] = valid[i]!
    const last = out[out.length - 1]!
    if (a <= last[1]) last[1] = Math.max(last[1], b)
    else out.push([a, b])
  }
  return out
}

function unionMs(intervals: Interval[]): number {
  let sum = 0
  for (let i = 0; i < intervals.length; i++) sum += intervals[i]![1] - intervals[i]![0]
  return sum
}

// --- Weighted quantile tables & conditional survival (proven glance.ts math) ---

function interpPositive(a: number, b: number, frac: number): number {
  if (frac <= 0) return a
  if (frac >= 1) return b
  if (a > 0 && b > a * 2) return Math.exp(Math.log(a) + (Math.log(b) - Math.log(a)) * frac)
  return a + (b - a) * frac
}

function weightedQuantileSorted(s: readonly EtaSample[], total: number, p: number): number {
  if (!s.length || total <= 0) return 0
  if (s.length === 1) return s[0]!.v
  let cum = 0
  for (let i = 0; i < s.length; i++) {
    const prev = cum
    cum += s[i]!.w
    const mid = (prev + cum) / 2
    if (mid / total >= p) {
      if (i === 0) return s[0]!.v
      const prevMid = (prev - s[i - 1]!.w / 2) / total
      const curMid = mid / total
      const frac = curMid > prevMid ? (p - prevMid) / (curMid - prevMid) : 0
      return interpPositive(s[i - 1]!.v, s[i]!.v, Math.max(0, Math.min(1, frac)))
    }
  }
  return s[s.length - 1]!.v
}

function weightedQuantile(items: readonly EtaSample[], p: number): number {
  if (!items.length) return 0
  if (items.length === 1) return items[0]!.v
  const s = [...items].sort((a, b) => a.v - b.v)
  let total = 0
  for (let i = 0; i < s.length; i++) total += s[i]!.w
  return weightedQuantileSorted(s, total, p)
}

export function toQuantileTable(items: readonly EtaSample[], pts = 12): Float64Array {
  const n = items.length
  if (!n) return new Float64Array(0)
  const out = new Float64Array(pts)
  if (n === 1) { out.fill(items[0]!.v); return out }
  const s = [...items].sort((a, b) => a.v - b.v)
  let total = 0
  for (let i = 0; i < n; i++) total += s[i]!.w
  if (total <= 0) return out
  let idx = 0
  let prevCum = 0
  let cum = s[0]!.w
  for (let k = 0; k < pts; k++) {
    const p = (k + 0.5) / pts
    while (idx + 1 < n && (prevCum + cum) / (2 * total) < p) {
      idx++
      prevCum = cum
      cum += s[idx]!.w
    }
    if (idx === 0) {
      out[k] = s[0]!.v
    } else {
      const curMid = (prevCum + cum) / (2 * total)
      if (curMid < p) {
        out[k] = s[n - 1]!.v
      } else {
        const prevMid = (prevCum - s[idx - 1]!.w / 2) / total
        const frac = curMid > prevMid ? (p - prevMid) / (curMid - prevMid) : 0
        out[k] = interpPositive(s[idx - 1]!.v, s[idx]!.v, Math.max(0, Math.min(1, frac)))
      }
    }
  }
  return out
}

export function tableQuantile(t: Float64Array, p: number): number {
  const n = t.length
  if (!n) return 0
  if (n === 1) return t[0]!
  const pos = Math.max(0, Math.min(n - 1, p * n - 0.5))
  const lo = Math.floor(pos)
  const hi = Math.min(n - 1, Math.ceil(pos))
  return lo === hi ? t[lo]! : interpPositive(t[lo]!, t[hi]!, pos - lo)
}

/** Conditional remaining minutes given `elapsed` minutes already spent in a step (`E[T - e | T > e]`). */
export function condRemaining(table: Float64Array, scale: number, elapsed: number, p: number): number {
  const n = table.length
  if (!n) return Math.max(1, elapsed * 0.3)
  if (elapsed <= 0.2) return tableQuantile(table, p) * scale
  let first = -1
  for (let i = 0; i < n; i++) {
    if (table[i]! * scale > elapsed + 0.5) { first = i; break }
  }
  const remCount = first >= 0 ? n - first : 0
  if (remCount >= 3) {
    const pos = Math.max(0, Math.min(remCount - 1, p * remCount - 0.5))
    const lo = first + Math.floor(pos)
    const hi = first + Math.min(remCount - 1, Math.ceil(pos))
    const v = lo === hi ? table[lo]! : table[lo]! + (table[hi]! - table[lo]!) * (pos - Math.floor(pos))
    return Math.max(1, v * scale - elapsed)
  }
  const med = tableQuantile(table, 0.5) * scale
  const base = Math.max(med * 0.35, elapsed * 0.28)
  if (p <= 0.25) return Math.max(1, base * 0.5)
  if (p >= 0.75) return Math.max(med * 0.9, elapsed * 0.65)
  return base
}

// --- THE ONE ETA MODEL (`etaModel` + `estimateEta`) ---

/** Builds a workspace ETA model from delivered quests. Working time only; newer quests count more. */
export function etaModel(
  quests: readonly Quest[],
  tasks: readonly Task[],
  project?: string,
  preGrouped?: Map<string, Task[]>,
  opts: EtaModelOpts = {},
): EtaModel {
  let delivered = quests
    .filter(q => (!project || q.project === project) && q.state === "delivered" && !q.report)
    .sort((a, b) => (a.ended ?? a.at) - (b.ended ?? b.at))
  const refNow = opts.now ?? (delivered.length ? (delivered[delivered.length - 1]!.ended ?? delivered[delivered.length - 1]!.at) : 0)
  if (opts.todayOnly) {
    const refDay = Math.floor(refNow / 86_400_000)
    delivered = delivered.filter(q => Math.floor((q.ended ?? q.at) / 86_400_000) === refDay)
  } else if (opts.maxAgeHours !== undefined) {
    const cutoff = refNow - opts.maxAgeHours * 3_600_000
    delivered = delivered.filter(q => (q.ended ?? q.at) >= cutoff)
  }
  if (delivered.length > MAX_HISTORY_QUESTS) {
    delivered = delivered.slice(delivered.length - MAX_HISTORY_QUESTS)
  }

  const n = delivered.length
  if (!n) {
    return {
      count: 0,
      fullCount: 0,
      taskDurs: EMPTY_TABLE,
      repairDurs: EMPTY_TABLE,
      roleTables: {},
      modelMult: {},
      shortBriefMult: 1,
      medianTaskFiles: 6,
      judgeRoundDurs: EMPTY_TABLE,
      shortCheckDurs: EMPTY_TABLE,
      fromJudgeDurs: EMPTY_TABLE,
      fromJudgeAnyDurs: EMPTY_TABLE,
      fromRepairDurs: EMPTY_TABLE,
      fromRepairFaultDurs: EMPTY_TABLE,
      fromRepairJoinDurs: EMPTY_TABLE,
      planDurs: EMPTY_TABLE,
      postPlanDurs: EMPTY_TABLE,
      totalWorkDurs: EMPTY_TABLE,
      checkDurs: EMPTY_TABLE,
      liveDurs: EMPTY_TABLE,
      pExtraSmall: 0.4,
      pExtraMulti: 0.7,
      pExtraByRound: {},
      sizeEntries: [],
      useTaskFeatures: opts.useTaskFeatures ?? true,
      useElapsed: opts.useElapsed ?? true,
      useRoundHazard: opts.useRoundHazard ?? true,
    }
  }

  let byQuest: Map<string, Task[]>
  if (preGrouped) {
    byQuest = preGrouped
  } else {
    byQuest = new Map<string, Task[]>()
    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i]!
      const arr = byQuest.get(t.quest)
      if (arr) arr.push(t)
      else byQuest.set(t.quest, [t])
    }
  }

  let fullCount = 0
  const decay = opts.rankDecay ?? RANK_DECAY
  const taskDurs: EtaSample[] = []
  const repairDurs: EtaSample[] = []
  const byRole = new Map<string, EtaSample[]>()
  const byModel = new Map<string, EtaSample[]>()
  const taskFileCounts: EtaSample[] = []
  const shortBriefDurs: EtaSample[] = []
  const checkDurs: EtaSample[] = []
  const judgeRoundDurs: EtaSample[] = []
  const shortCheckDurs: EtaSample[] = []
  const fromJudgeDurs: EtaSample[] = []
  const fromJudgeAnyDurs: EtaSample[] = []
  const fromRepairDurs: EtaSample[] = []
  const fromRepairFaultDurs: EtaSample[] = []
  const fromRepairJoinDurs: EtaSample[] = []
  const planDurs: EtaSample[] = []
  const postPlanDurs: EtaSample[] = []
  const liveDurs: EtaSample[] = []
  const workTotals: EtaSample[] = []
  const sizeEntries: EtaModel["sizeEntries"] = []

  let smallYes = 0, smallTot = 0, multiYes = 0, multiTot = 0
  const roundYes = new Map<number, number>()
  const roundTot = new Map<number, number>()

  for (let i = 0; i < n; i++) {
    const q = delivered[i]!
    const qt = byQuest.get(q.id) ?? []
    const end = q.ended ?? q.at
    const f = extractFacts(q, qt)
    if (f.full) fullCount++
    const recencyW = opts.equalWeights
      ? 1
      : opts.ageHalfLifeHours !== undefined
        ? Math.pow(0.5, Math.max(0, (refNow - end) / 3_600_000) / opts.ageHalfLifeHours)
        : Math.pow(decay, n - 1 - i)
    const w = recencyW * (f.full ? 1 : LEGACY_WEIGHT)

    if (f.workMinutes > 0.1) {
      workTotals.push({ v: f.workMinutes, w })
      sizeEntries.push({ workMin: f.workMinutes, hard: f.hard, taskCount: f.origTasks, fileCount: f.fileCount, w })
    }
    if (f.planMinutes !== undefined) planDurs.push({ v: f.planMinutes, w })
    if (f.postPlanMinutes !== undefined) postPlanDurs.push({ v: f.postPlanMinutes, w })

    // Per-task working durations (merged intervals for retried tasks, fast path for single-run).
    const singleDur = new Map<number, number>()
    let multiByN: Map<number, Interval[]> | undefined
    for (let j = 0; j < f.runs.length; j++) {
      const r = f.runs[j]!
      if (r.who === "check" && r.ended !== undefined) {
        const cm = (r.ended - r.started) / MINUTE
        if (cm > 0.1) checkDurs.push({ v: cm, w })
      }
      if ((r.who === "task" || r.who === "check") && r.n !== undefined && r.ended !== undefined) {
        const mArr = multiByN?.get(r.n)
        if (mArr) {
          mArr.push([r.started, r.ended])
        } else if (singleDur.has(r.n)) {
          if (!multiByN) multiByN = new Map()
          const first = f.runs.find(x => (x.who === "task" || x.who === "check") && x.n === r.n && x.ended !== undefined)!
          multiByN.set(r.n, [[first.started, first.ended!], [r.started, r.ended]])
        } else {
          singleDur.set(r.n, Math.max(0, r.ended - r.started))
        }
      }
    }

    const qTaskObs: { min: number; role: string; model: string; briefLen: number; fileCount: number }[] = []
    for (let j = 0; j < qt.length; j++) {
      const t = qt[j]!
      const mIvs = multiByN?.get(t.n)
      const ms = mIvs ? unionMs(mergeIntervals(mIvs)) : singleDur.get(t.n)
      if (!ms) continue
      const min = ms / MINUTE
      if (min > 0.2) {
        qTaskObs.push({
          min,
          role: t.role ?? "builder",
          model: normalizeModel(t.run?.model ?? t.model),
          briefLen: t.brief.length,
          fileCount: t.files?.length ?? 0,
        })
      }
    }
    const perTaskW = qTaskObs.length ? w / qTaskObs.length : w
    for (let j = 0; j < qTaskObs.length; j++) {
      const o = qTaskObs[j]!
      const sample: EtaSample = { v: o.min, w: perTaskW }
      if (o.role === "repair") {
        repairDurs.push(sample)
      } else {
        taskDurs.push(sample)
        if (o.fileCount > 0) taskFileCounts.push({ v: o.fileCount, w: perTaskW })
      }
      const rArr = byRole.get(o.role)
      if (rArr) rArr.push(sample)
      else byRole.set(o.role, [sample])
      if (o.model) {
        const mArr = byModel.get(o.model)
        if (mArr) mArr.push(sample)
        else byModel.set(o.model, [sample])
      }
      if (o.briefLen > 0 && o.briefLen < 500) shortBriefDurs.push(sample)
    }

    // Separate full Angel runs from short checks.
    const fullJRuns: number[] = []
    for (let j = 0; j < f.runs.length; j++) {
      const r = f.runs[j]!
      if (r.who === "judge" && r.ended !== undefined) {
        const min = (r.ended - r.started) / MINUTE
        if (min <= 0.1) continue
        if (r.short) shortCheckDurs.push({ v: min, w })
        else fullJRuns.push(min)
      }
    }
    for (let j = 0; j < fullJRuns.length; j++) {
      judgeRoundDurs.push({ v: fullJRuns[j]!, w: w / fullJRuns.length })
    }

    if (f.workMinutesAtFirstJudge !== undefined) {
      fromJudgeDurs.push({ v: Math.max(0.5, f.workMinutes - f.workMinutesAtFirstJudge), w })
    } else if (fullJRuns.length) {
      let sum = 0
      for (let j = 0; j < fullJRuns.length; j++) sum += fullJRuns[j]!
      fromJudgeDurs.push({ v: sum + (f.liveMinutes ?? 0), w })
    }

    if (f.fromJudgeAnyRem.length) {
      const jw = w / f.fromJudgeAnyRem.length
      for (let j = 0; j < f.fromJudgeAnyRem.length; j++) fromJudgeAnyDurs.push({ v: f.fromJudgeAnyRem[j]!, w: jw })
    }

    const totalBacks = f.fromRepairFaultRem.length + f.fromRepairJoinRem.length
    if (totalBacks > 0) {
      const bw = w / totalBacks
      for (let j = 0; j < f.fromRepairFaultRem.length; j++) {
        const v = f.fromRepairFaultRem[j]!
        fromRepairDurs.push({ v, w: bw })
        fromRepairFaultDurs.push({ v, w: w / f.fromRepairFaultRem.length })
      }
      for (let j = 0; j < f.fromRepairJoinRem.length; j++) {
        const v = f.fromRepairJoinRem[j]!
        fromRepairDurs.push({ v, w: bw })
        fromRepairJoinDurs.push({ v, w: w / f.fromRepairJoinRem.length })
      }
    }

    if (f.workMinutesAtPushing.length) {
      const pw = w / f.workMinutesAtPushing.length
      for (let j = 0; j < f.workMinutesAtPushing.length; j++) {
        liveDurs.push({ v: Math.max(0.2, f.workMinutes - f.workMinutesAtPushing[j]!), w: pw })
      }
    } else if (f.liveMinutes !== undefined) {
      liveDurs.push({ v: f.liveMinutes, w })
    }

    const isSmall = f.origTasks <= 1
    for (let j = 0; j < f.roundOutcomes.length; j++) {
      const ro = f.roundOutcomes[j]!
      if (isSmall) { smallTot += w; if (ro.hadAnother) smallYes += w }
      else { multiTot += w; if (ro.hadAnother) multiYes += w }
      roundTot.set(ro.round, (roundTot.get(ro.round) ?? 0) + w)
      if (ro.hadAnother) roundYes.set(ro.round, (roundYes.get(ro.round) ?? 0) + w)
    }
  }

  const allTaskTable = taskDurs.length >= 3 ? toQuantileTable(taskDurs, 12) : EMPTY_TABLE
  const overallMed = allTaskTable.length ? Math.max(1, tableQuantile(allTaskTable, 0.5)) : 15
  const repairTable = repairDurs.length >= 3 ? toQuantileTable(repairDurs, 12) : EMPTY_TABLE

  const roleTables: Record<string, Float64Array> = {}
  for (const [role, arr] of byRole) {
    if (role === "repair") {
      if (repairTable.length) roleTables.repair = repairTable
    } else if (role === "builder" && arr.length === taskDurs.length && allTaskTable.length) {
      roleTables.builder = allTaskTable
    } else if (arr.length >= 4) {
      roleTables[role] = toQuantileTable(arr, 12)
    }
  }

  const modelMult: Record<string, number> = {}
  for (const [mod, arr] of byModel) {
    if (arr.length >= 5) {
      const ratio = weightedQuantile(arr, 0.5) / overallMed
      modelMult[mod] = Math.max(0.65, Math.min(1.5, 0.7 + 0.3 * ratio))
    }
  }
  const shortBriefMult = shortBriefDurs.length >= 4
    ? Math.max(0.65, Math.min(1.2, 0.6 + 0.4 * (weightedQuantile(shortBriefDurs, 0.5) / overallMed)))
    : 1
  const medianTaskFiles = taskFileCounts.length >= 3
    ? Math.max(1, weightedQuantile(taskFileCounts, 0.5))
    : 6

  const pExtraByRound: Record<number, number> = {}
  for (const [r, tot] of roundTot) {
    if (tot > 0) pExtraByRound[r] = Math.max(0.15, Math.min(0.85, (roundYes.get(r) ?? 0) / tot))
  }

  return {
    count: n,
    fullCount,
    taskDurs: allTaskTable,
    repairDurs: repairTable,
    roleTables,
    modelMult,
    shortBriefMult,
    medianTaskFiles,
    judgeRoundDurs: judgeRoundDurs.length >= 3 ? toQuantileTable(judgeRoundDurs, 12) : EMPTY_TABLE,
    shortCheckDurs: shortCheckDurs.length >= 2 ? toQuantileTable(shortCheckDurs, 8) : EMPTY_TABLE,
    fromJudgeDurs: fromJudgeDurs.length >= 3 ? toQuantileTable(fromJudgeDurs, 12) : EMPTY_TABLE,
    fromJudgeAnyDurs: fromJudgeAnyDurs.length >= 3 ? toQuantileTable(fromJudgeAnyDurs, 12) : EMPTY_TABLE,
    fromRepairDurs: fromRepairDurs.length >= 3 ? toQuantileTable(fromRepairDurs, 12) : EMPTY_TABLE,
    fromRepairFaultDurs: fromRepairFaultDurs.length >= 3 ? toQuantileTable(fromRepairFaultDurs, 12) : EMPTY_TABLE,
    fromRepairJoinDurs: fromRepairJoinDurs.length >= 3 ? toQuantileTable(fromRepairJoinDurs, 12) : EMPTY_TABLE,
    planDurs: planDurs.length >= 3 ? toQuantileTable(planDurs, 12) : EMPTY_TABLE,
    postPlanDurs: postPlanDurs.length >= 3 ? toQuantileTable(postPlanDurs, 12) : EMPTY_TABLE,
    totalWorkDurs: workTotals.length >= 3 ? toQuantileTable(workTotals, 12) : EMPTY_TABLE,
    checkDurs: checkDurs.length >= 3 ? toQuantileTable(checkDurs, 12) : EMPTY_TABLE,
    liveDurs: liveDurs.length >= 3 ? toQuantileTable(liveDurs, 12) : EMPTY_TABLE,
    pExtraSmall: smallTot > 0 ? Math.max(0.15, Math.min(0.85, smallYes / smallTot)) : 0.4,
    pExtraMulti: multiTot > 0 ? Math.max(0.15, Math.min(0.85, multiYes / multiTot)) : 0.7,
    pExtraByRound,
    ...(workTotals.length > 0 && { medianWorkMin: weightedQuantile(workTotals, 0.5) }),
    sizeEntries,
    useTaskFeatures: opts.useTaskFeatures ?? true,
    useElapsed: opts.useElapsed ?? true,
    useRoundHazard: opts.useRoundHazard ?? true,
  }
}
