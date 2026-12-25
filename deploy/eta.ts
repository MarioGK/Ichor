/**
 * Replays delivered quests in strict chronological order (zero peeking into the future),
 * compares multiple ETA methods in a table (median factor error of `mid`, 8-in-10 `<= high`,
 * and range width), and reports the kept model from src/web/game/glance.ts alongside today's
 * usual() baseline from src/status.ts.
 *
 * Usage: bun deploy/eta.ts [dir]
 */
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { inferCause, past } from "../src/history.ts"
import { steps, usual } from "../src/status.ts"
import type { Quest, Task } from "../src/types.ts"
import { estimateEta, etaModel } from "../src/web/game/glance.ts"

export type RawQuestFile = Quest & { tasks?: Task[]; say?: unknown }

export function loadRawQuests(dir = "/tmp/quest-review"): { quests: Quest[]; tasks: Task[] } {
  if (!existsSync(dir)) return { quests: [], tasks: [] }
  const files = readdirSync(dir)
    .filter(f => /^r\d+\.raw$/.test(f))
    .sort((a, b) => Number(a.slice(1, -4)) - Number(b.slice(1, -4)))
  const quests: Quest[] = []
  const tasks: Task[] = []
  for (const f of files) {
    const raw = readFileSync(join(dir, f), "utf8")
    const idx = raw.indexOf("{")
    if (idx < 0) continue
    const parsed = JSON.parse(raw.slice(idx)) as RawQuestFile
    const { tasks: ts, say: _say, ...q } = parsed
    quests.push(q as Quest)
    for (const t of ts ?? []) tasks.push(t)
  }
  return { quests, tasks }
}

const workMinutesOf = (p: ReturnType<typeof past>) =>
  p.parts.planning + p.parts.preparing + p.parts.building + p.parts.repairing + p.parts.judging + p.parts.live

function beginsWithPosted(q: Quest): boolean {
  const ev = q.events
  if (!ev?.length) return false
  let first = ev[0]!
  for (let i = 1; i < ev.length; i++) if (ev[i]!.at < first.at) first = ev[i]!
  return first.what === "posted"
}

const medianOf = (xs: number[]): number => {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
}

/** Factor error between real and predicted working minutes (1.0 = exact, whole-minute floor). */
export function factorError(actualMin: number, midMin: number): number {
  const a = Math.max(1, actualMin)
  const m = Math.max(1, midMin)
  return Math.max(a / m, m / a)
}

type StageKey = "working" | "repair" | "judging" | "short" | "pushing"

type Checkpoint = {
  questN: number
  stage: StageKey
  label: string
  at: number
  actualMin: number
  qSnap: Quest
  visibleTasks: Task[]
}

function buildCheckpoints(delivered: readonly Quest[], tasks: readonly Task[]): Checkpoint[] {
  const out: Checkpoint[] = []
  for (const q of delivered) {
    if (!beginsWithPosted(q)) continue
    const evs = [...(q.events ?? [])].sort((a, b) => a.at - b.at)
    const qt = tasks.filter(t => t.quest === q.id)
    const end = q.ended ?? q.at
    const fullWork = workMinutesOf(past(q, qt, end))

    type RawCp = {
      stage: StageKey
      label: string
      at: number
      state: Quest["state"]
      round: number
      short?: boolean
      judgeStart?: number
      pushed?: number
    }
    const rawCps: RawCp[] = []
    const doneNs = new Set<number>()
    let round = 1
    let isShort = false

    for (const e of evs) {
      if (e.what === "planned") {
        isShort = false
        rawCps.push({ stage: "working", label: "working:start", at: e.at, state: "working", round })
      } else if (e.what === "begun" && e.n !== undefined) {
        const t = qt.find(x => x.n === e.n)
        if (t?.run?.ended && t.run.ended - t.run.started > 12 * 60_000) {
          const midAt = Math.round((t.run.started + t.run.ended) / 2)
          const st: StageKey = t.role === "repair" || round > 1 ? "repair" : "working"
          rawCps.push({ stage: st, label: `${st}:run`, at: midAt, state: "working", round })
        }
      } else if (e.what === "done" && e.n !== undefined) {
        doneNs.add(e.n)
        if (qt.some(t => t.role !== "repair" && !doneNs.has(t.n))) {
          const st: StageKey = round > 1 ? "repair" : "working"
          rawCps.push({ stage: st, label: `${st}:mid`, at: e.at, state: "working", round })
        }
      } else if (e.what === "again" && e.who === "judge" && e.cause === "merge" && e.from === "clean") {
        isShort = true
      } else if (e.what === "judge") {
        const st: StageKey = isShort ? "short" : "judging"
        rawCps.push({
          stage: st,
          label: isShort ? "short" : `judging:r${round}`,
          at: e.at,
          state: "judging",
          round,
          short: isShort,
          judgeStart: e.at,
        })
      } else if (e.what === "back") {
        isShort = false
        if (inferCause(e) !== "merge") round++
        rawCps.push({ stage: "repair", label: `repair:r${round}`, at: e.at, state: "working", round })
      } else if (e.what === "pushing") {
        isShort = false
        rawCps.push({ stage: "pushing", label: "pushing", at: e.at, state: "pushing", round, pushed: e.at })
      }
    }

    rawCps.sort((a, b) => a.at - b.at)
    for (const cp of rawCps) {
      const doneAtCp = new Set<number>()
      for (const e of evs) if (e.at <= cp.at && e.what === "done" && e.n !== undefined) doneAtCp.add(e.n)
      const visibleTasks: Task[] = qt
        .filter(t => t.role !== "repair" || (t.run && t.run.started <= cp.at + 60_000))
        .map(t => ({
          ...t,
          state: doneAtCp.has(t.n)
            ? "done"
            : t.run && t.run.started <= cp.at
              ? "running"
              : "waiting",
          run: t.run && t.run.started <= cp.at
            ? { ...t.run, ended: t.run.ended && t.run.ended <= cp.at ? t.run.ended : undefined }
            : undefined,
          check: t.check && t.check.started <= cp.at
            ? { ...t.check, ended: t.check.ended && t.check.ended <= cp.at ? t.check.ended : undefined }
            : undefined,
        }))
      if (cp.stage === "repair" && !visibleTasks.some(t => t.state !== "done")) {
        visibleTasks.push({
          id: `${q.id}-repair-snap`,
          quest: q.id,
          n: 999,
          title: "Repair what the judge found",
          brief: "",
          role: "repair",
          after: [],
          state: "waiting",
          tries: 0,
        })
      }

      const qSnap: Quest = {
        ...q,
        state: cp.state,
        round: cp.round,
        short: cp.short ? { judged: q.commit ?? "judged" } : undefined,
        ended: undefined,
        pushed: cp.pushed,
        judge: cp.judgeStart
          ? { server: "s", thread: "th", link: "", model: "m", started: cp.judgeStart }
          : undefined,
        events: evs.filter(e => e.at <= cp.at),
      }
      const beforeWork = workMinutesOf(past({ ...q, ended: undefined }, qt, cp.at))
      const actualMin = Math.max(0, fullWork - beforeWork)
      out.push({ questN: q.n, stage: cp.stage, label: cp.label, at: cp.at, actualMin, qSnap, visibleTasks })
    }
  }
  return out
}

// --- Experimental candidate methods for comparison table ---

type Sample = { v: number; w: number }
function wq(items: Sample[], p: number): number {
  if (!items.length) return 0
  if (items.length === 1) return items[0]!.v
  const s = [...items].sort((a, b) => a.v - b.v)
  const tot = s.reduce((a, x) => a + x.w, 0)
  if (tot <= 0) return 0
  let cum = 0
  for (let i = 0; i < s.length; i++) {
    const prev = cum
    cum += s[i]!.w
    const mid = (prev + cum) / 2
    if (mid / tot >= p) {
      if (i === 0) return s[0]!.v
      const pm = (prev - s[i - 1]!.w / 2) / tot
      const cm = mid / tot
      return s[i - 1]!.v + (s[i]!.v - s[i - 1]!.v) * Math.max(0, Math.min(1, cm > pm ? (p - pm) / (cm - pm) : 0))
    }
  }
  return s[s.length - 1]!.v
}

export type MethodRow = {
  name: string
  n: number
  midCount: number
  medFactor: number
  leHighPct: number
  questLeHighPct: number
  inRangePct: number
  medWidth: number
  byStageFactor: Partial<Record<StageKey, number>>
}

function evaluateMethods(delivered: readonly Quest[], tasks: readonly Task[], cps: readonly Checkpoint[], slots = 2): MethodRow[] {
  // Precompute per-quest stage remaining samples for plain-median baseline.
  const qStageRem = new Map<string, Partial<Record<StageKey, number>>>()
  for (const q of delivered) {
    if (!beginsWithPosted(q)) continue
    const qt = tasks.filter(t => t.quest === q.id)
    const evs = [...(q.events ?? [])].sort((a, b) => a.at - b.at)
    const fullWork = workMinutesOf(past(q, qt, q.ended ?? q.at))
    const remAt = (at: number) => Math.max(0.2, fullWork - workMinutesOf(past({ ...q, ended: undefined }, qt, at)))
    const entry: Partial<Record<StageKey, number>> = {}
    const pl = evs.find(e => e.what === "planned")
    if (pl) entry.working = remAt(pl.at)
    const fj = evs.find(e => e.what === "judge")
    if (fj) entry.judging = remAt(fj.at)
    const fb = evs.find(e => e.what === "back" && inferCause(e) !== "merge")
    if (fb) entry.repair = remAt(fb.at)
    const lp = [...evs].reverse().find(e => e.what === "pushing")
    if (lp) entry.pushing = remAt(lp.at)
    qStageRem.set(q.id, entry)
  }

  const runVariant = (
    name: string,
    evalCp: (cp: Checkpoint, prior: Quest[]) => { low: number; mid?: number; high: number } | undefined,
  ): MethodRow => {
    const factors: number[] = []
    const widths: number[] = []
    const stFactors: Record<StageKey, number[]> = { working: [], repair: [], judging: [], short: [], pushing: [] }
    const perQuest = new Map<number, { hit: number; tot: number }>()
    let n = 0
    let leHi = 0
    let inRg = 0
    for (const cp of cps) {
      const prior = delivered.filter(o => o.id !== cp.qSnap.id && (o.ended ?? o.at) <= cp.at)
      const est = evalCp(cp, prior)
      if (!est) continue
      n++
      const pq = perQuest.get(cp.questN) ?? { hit: 0, tot: 0 }
      pq.tot++
      if (cp.actualMin <= est.high) { leHi++; pq.hit++ }
      perQuest.set(cp.questN, pq)
      if (cp.actualMin >= est.low && cp.actualMin <= est.high) inRg++
      widths.push(est.high - est.low)
      if (est.mid !== undefined) {
        const f = factorError(cp.actualMin, est.mid)
        factors.push(f)
        stFactors[cp.stage].push(f)
      }
    }
    let qRateSum = 0
    for (const pq of perQuest.values()) qRateSum += pq.hit / pq.tot
    const questLeHighPct = perQuest.size ? (qRateSum / perQuest.size) * 100 : 0
    const byStageFactor: Partial<Record<StageKey, number>> = {}
    for (const k of ["working", "repair", "judging", "short", "pushing"] as const) {
      if (stFactors[k].length) byStageFactor[k] = medianOf(stFactors[k])
    }
    return {
      name,
      n,
      midCount: factors.length,
      medFactor: medianOf(factors),
      leHighPct: n ? (leHi / n) * 100 : 0,
      questLeHighPct,
      inRangePct: n ? (inRg / n) * 100 : 0,
      medWidth: medianOf(widths),
      byStageFactor,
    }
  }

  const forceMid = (est: { low: number; mid?: number; high: number } | undefined) =>
    est ? { ...est, mid: est.mid ?? Math.max(1, Math.round((est.low + est.high) * 0.45)) } : undefined

  const rows: MethodRow[] = []

  // 1. Plain stage median baseline (equal weight per stage).
  rows.push(
    runVariant("1. Plain stage median", (cp, prior) => {
      if (prior.filter(beginsWithPosted).length < 4) return undefined
      const vals: Sample[] = []
      for (const q of prior) {
        const v = qStageRem.get(q.id)?.[cp.stage]
        if (v !== undefined) vals.push({ v, w: 1 })
      }
      if (vals.length < 3) return undefined
      const lo = Math.max(0, Math.floor(wq(vals, 0.2)))
      const mid = Math.max(1, Math.round(wq(vals, 0.5)))
      const hi = Math.max(mid, Math.ceil(wq(vals, 0.8)))
      return { low: lo, mid, high: hi }
    }),
  )

  // 2. DAG seq+par only (uniform task median, equal weights, no features/elapsed/hazard).
  rows.push(
    runVariant("2. DAG seq+par (uniform)", (cp, prior) => {
      const m = etaModel(prior, tasks, cp.qSnap.project, undefined, {
        now: cp.at, equalWeights: true, useTaskFeatures: false, useElapsed: false, useRoundHazard: false,
      })
      return forceMid(estimateEta(cp.qSnap, cp.visibleTasks, m, cp.at, slots))
    }),
  )

  // 3. + Task features (role, model, brief size, file count, difficulty).
  rows.push(
    runVariant("3. + Task features", (cp, prior) => {
      const m = etaModel(prior, tasks, cp.qSnap.project, undefined, {
        now: cp.at, equalWeights: true, useTaskFeatures: true, useElapsed: false, useRoundHazard: false,
      })
      return forceMid(estimateEta(cp.qSnap, cp.visibleTasks, m, cp.at, slots))
    }),
  )

  // 4. + Elapsed survival (running step time spent).
  rows.push(
    runVariant("4. + Elapsed survival", (cp, prior) => {
      const m = etaModel(prior, tasks, cp.qSnap.project, undefined, {
        now: cp.at, equalWeights: true, useTaskFeatures: true, useElapsed: true, useRoundHazard: false,
      })
      return forceMid(estimateEta(cp.qSnap, cp.visibleTasks, m, cp.at, slots))
    }),
  )

  // 5. + Round & findings hazard (all signals, equal weights).
  rows.push(
    runVariant("5. + Round hazard (equal)", (cp, prior) => {
      const m = etaModel(prior, tasks, cp.qSnap.project, undefined, {
        now: cp.at, equalWeights: true, useTaskFeatures: true, useElapsed: true, useRoundHazard: true,
      })
      return forceMid(estimateEta(cp.qSnap, cp.visibleTasks, m, cp.at, slots))
    }),
  )

  // 6. + Age decay (4h half-life, newer quests count much more).
  rows.push(
    runVariant("6. + Age 4h half-life", (cp, prior) => {
      const m = etaModel(prior, tasks, cp.qSnap.project, undefined, { now: cp.at, ageHalfLifeHours: 4 })
      return forceMid(estimateEta(cp.qSnap, cp.visibleTasks, m, cp.at, slots))
    }),
  )

  // 7. Today only (same UTC calendar day).
  rows.push(
    runVariant("7. Today only (same day)", (cp, prior) => {
      const m = etaModel(prior, tasks, cp.qSnap.project, undefined, { now: cp.at, todayOnly: true })
      return forceMid(estimateEta(cp.qSnap, cp.visibleTasks, m, cp.at, slots))
    }),
  )

  // 8. Kept (glance.ts): DAG + features + elapsed + hazard + rank decay 0.96 + at-most gate (>1.6).
  rows.push(
    runVariant("8. Kept (glance.ts)", (cp, prior) => {
      const m = etaModel(prior, tasks, cp.qSnap.project, undefined, { now: cp.at })
      return estimateEta(cp.qSnap, cp.visibleTasks, m, cp.at, slots)
    }),
  )

  return rows
}

export type CheckpointResult = {
  questN: number
  stage: StageKey
  label: string
  actualMin: number
  low: number
  mid?: number
  high: number
  leHigh: boolean
  inRange: boolean
  factor?: number
}

export type ReplayReport = {
  totalQuests: number
  deliveredQuests: number
  baselineHits: number
  baselineTotal: number
  baselineNonLiveHits: number
  baselineNonLiveTotal: number
  methods: MethodRow[]
  results: CheckpointResult[]
  leHighHits: number
  inRangeHits: number
  total: number
  abstained: number
  medFactor: number
  medWidthMin: number
  avgWidthMin: number
  byStage: Record<string, { leHigh: number; inRange: number; total: number; medFactor?: number; medWidth: number }>
}

export function replayEta(quests: readonly Quest[], tasks: readonly Task[], slots = 2): ReplayReport {
  const delivered = quests
    .filter(q => q.state === "delivered")
    .sort((a, b) => (a.ended ?? a.at) - (b.ended ?? b.at))

  // Old usual() baseline.
  let baselineHits = 0
  let baselineTotal = 0
  let baselineNonLiveHits = 0
  let baselineNonLiveTotal = 0
  for (let i = 0; i < delivered.length; i++) {
    const prior = delivered.slice(0, i)
    const u = usual(prior, tasks as Task[])
    const q = delivered[i]!
    const qt = tasks.filter(t => t.quest === q.id)
    const st = steps(q, qt, q.ended ?? q.at)
    for (const s of st) {
      const r = u[s.step]
      if (!r || s.ms === undefined) continue
      const actual = s.ms / 60_000
      const rounded = Math.round(actual)
      baselineTotal++
      if (actual >= r.low && actual <= r.high) baselineHits++
      if (s.step !== "live") {
        baselineNonLiveTotal++
        if (rounded >= r.low && rounded <= r.high) baselineNonLiveHits++
      }
    }
  }

  const cps = buildCheckpoints(delivered, tasks)
  const methods = evaluateMethods(delivered, tasks, cps, slots)

  const results: CheckpointResult[] = []
  let abstained = 0
  const byStageRaw: Record<string, { leHigh: number; inRange: number; total: number; factors: number[]; widths: number[] }> = {}

  for (const cp of cps) {
    const prior = delivered.filter(o => o.id !== cp.qSnap.id && (o.ended ?? o.at) <= cp.at)
    const model = etaModel(prior, tasks, cp.qSnap.project, undefined, { now: cp.at })
    const est = estimateEta(cp.qSnap, cp.visibleTasks, model, cp.at, slots)
    if (!est) { abstained++; continue }
    const leHigh = cp.actualMin <= est.high
    const inRange = cp.actualMin >= est.low && cp.actualMin <= est.high
    const factor = est.mid !== undefined ? factorError(cp.actualMin, est.mid) : undefined
    results.push({
      questN: cp.questN,
      stage: cp.stage,
      label: cp.label,
      actualMin: cp.actualMin,
      low: est.low,
      mid: est.mid,
      high: est.high,
      leHigh,
      inRange,
      factor,
    })
    const cur = byStageRaw[cp.stage] ?? { leHigh: 0, inRange: 0, total: 0, factors: [], widths: [] }
    cur.total++
    if (leHigh) cur.leHigh++
    if (inRange) cur.inRange++
    if (factor !== undefined) cur.factors.push(factor)
    cur.widths.push(est.high - est.low)
    byStageRaw[cp.stage] = cur
  }

  const total = results.length
  const leHighHits = results.filter(r => r.leHigh).length
  const inRangeHits = results.filter(r => r.inRange).length
  const allFactors = results.map(r => r.factor).filter((f): f is number => f !== undefined)
  const allWidths = results.map(r => r.high - r.low)
  const byStage: ReplayReport["byStage"] = {}
  for (const [k, v] of Object.entries(byStageRaw)) {
    byStage[k] = {
      leHigh: v.leHigh,
      inRange: v.inRange,
      total: v.total,
      ...(v.factors.length > 0 && { medFactor: medianOf(v.factors) }),
      medWidth: medianOf(v.widths),
    }
  }

  return {
    totalQuests: quests.length,
    deliveredQuests: delivered.length,
    baselineHits,
    baselineTotal,
    baselineNonLiveHits,
    baselineNonLiveTotal,
    methods,
    results,
    leHighHits,
    inRangeHits,
    total,
    abstained,
    medFactor: medianOf(allFactors),
    medWidthMin: medianOf(allWidths),
    avgWidthMin: total ? allWidths.reduce((a, b) => a + b, 0) / total : 0,
    byStage,
  }
}

if (import.meta.main) {
  const defaultDir = existsSync("/tmp/quest-review/fresh") ? "/tmp/quest-review/fresh" : "/tmp/quest-review"
  const dir = process.argv[2] ?? defaultDir
  const { quests, tasks } = loadRawQuests(dir)
  if (!quests.length) {
    console.error(`No r*.raw quest files found in ${dir}`)
    process.exit(1)
  }
  const rep = replayEta(quests, tasks)
  console.log(`Loaded ${rep.totalQuests} quests (${rep.deliveredQuests} delivered) from ${dir}\n`)

  console.log("Method comparison (chronological replay, zero future leakage):")
  console.log("  Method                     |  N | MidN | MedFactor | <=Hi(cp) | <=Hi(q) | MedW | By stage (work / rep  / judg / shrt / push)")
  console.log("  " + "-".repeat(122))
  for (const m of rep.methods) {
    const st = (["working", "repair", "judging", "short", "pushing"] as const)
      .map(k => m.byStageFactor[k] !== undefined ? m.byStageFactor[k]!.toFixed(2).padStart(4) : "   -")
      .join(" / ")
    console.log(
      `  ${m.name.padEnd(26)} | ${String(m.n).padStart(2)} | ${String(m.midCount).padStart(4)} | ${m.medFactor.toFixed(2).padStart(9)} | ${m.leHighPct.toFixed(0).padStart(7)}% | ${m.questLeHighPct.toFixed(0).padStart(6)}% | ${m.medWidth.toFixed(0).padStart(3)}m | ${st}`,
    )
  }

  console.log("")
  const lePct = rep.total ? ((rep.leHighHits / rep.total) * 100).toFixed(1) : "0.0"
  const rgPct = rep.total ? ((rep.inRangeHits / rep.total) * 100).toFixed(1) : "0.0"
  console.log(
    `Kept model (glance.ts): mid median factor=${rep.medFactor.toFixed(2)} (on ${rep.results.filter(r => r.mid !== undefined).length}/${rep.total} checkpoints), <=high=${rep.leHighHits}/${rep.total} (${lePct}%), [low,high]=${rep.inRangeHits}/${rep.total} (${rgPct}%), median width=${rep.medWidthMin.toFixed(0)}m (${rep.abstained} early checkpoints abstained)`,
  )
  console.log("  By stage:")
  for (const k of ["working", "short", "pushing", "repair", "judging"] as const) {
    const s = rep.byStage[k]
    if (!s) continue
    const midStr = s.medFactor !== undefined ? `midFactor=${s.medFactor.toFixed(2)}` : "at-most only (mid omitted; >1.6)"
    console.log(
      `    ${k.padEnd(8)} n=${String(s.total).padEnd(2)} <=high=${s.leHigh}/${s.total} (${((s.leHigh / s.total) * 100).toFixed(0)}%)  medWidth=${s.medWidth.toFixed(0).padStart(3)}m  ${midStr}`,
    )
  }
  console.log("")
  const basePct = rep.baselineNonLiveTotal ? ((rep.baselineNonLiveHits / rep.baselineNonLiveTotal) * 100).toFixed(1) : "0.0"
  console.log(
    `Old usual() baseline (status.ts): ${rep.baselineNonLiveHits}/${rep.baselineNonLiveTotal} (${basePct}%) rounded non-live steps; ${rep.baselineHits}/${rep.baselineTotal} exact all-step checks`,
  )
}
