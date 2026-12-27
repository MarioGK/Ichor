#!/usr/bin/env bun
/**
 * Replays delivered quests in strict chronological order (zero future leakage),
 * compares BEFORE baselines (old usual() step ranges, all-quest median, like-sized quests)
 * against AFTER (the automatically chosen estimator from src/eta.ts & src/status.ts)
 * and all candidate ways, counting both moments and each quest once.
 *
 * Usage: bun run eta [WORKSPACE] [--file F] [--save F] [--json]
 *        bun run eta --audit [--file F] [--json]
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import {
  asOf,
  beginsWithPosted,
  buildForecast,
  estimateOwn,
  evaluateWay,
  MIN_FORECAST_QUESTS,
  WAY_IDS,
  WAY_LABELS,
  workingMs,
  type EtaStage,
  type EtaStepId,
  type WayId,
} from "../src/eta.ts"
import { steps, type StepId } from "../src/status.ts"
import type { Happened, Project, Quest, Run, Task } from "../src/types.ts"
import { project as madeUpProject, quests as madeUpQuests, tasks as madeUpTasks } from "./made-up.ts"

export type RawQuestFile = Quest & { tasks?: Task[]; say?: unknown }

/** Loads raw `r*.raw` quest dumps from a directory (kept for gallery & glance tests). */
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

/** Factor error between real and predicted working minutes (1.0 = exact, 1-min floor). */
export function factorError(actualMin: number, midMin: number): number {
  const a = Math.max(1, actualMin)
  const m = Math.max(1, midMin)
  return Math.max(a / m, m / a)
}

export type SanitizedHistory = {
  version: 1
  capturedFrom?: "live-ichor-api" | "file" | "made-up"
  quests: Quest[]
  tasks: Task[]
}

const VALID_WHO = new Set(["leader", "task", "check", "judge"])

/**
 * Strips all private text (titles, goals, words, briefs, reasons, file names, URLs,
 * server names, threads, people) and replaces all IDs with neutral ones.
 */
export function sanitizeHistory(
  quests: readonly Quest[],
  tasks: readonly Task[],
  capturedFrom?: SanitizedHistory["capturedFrom"],
): SanitizedHistory {
  const projIds = new Map<string, string>()
  const serverIds = new Map<string, string>()
  const questIds = new Map<string, { id: string; n: number }>()
  const questNumByProject = new Map<string, Map<number, number>>()

  const neutralProject = (pid: string): string => {
    let v = projIds.get(pid)
    if (!v) {
      v = `p${projIds.size + 1}`
      projIds.set(pid, v)
    }
    return v
  }
  const neutralServer = (s?: string): string => {
    if (!s) return "s1"
    let v = serverIds.get(s)
    if (!v) {
      v = `s${serverIds.size + 1}`
      serverIds.set(s, v)
    }
    return v
  }
  const cleanRun = (r?: Run): Run | undefined => {
    if (!r) return undefined
    return {
      server: neutralServer(r.server),
      thread: "",
      link: "",
      model: r.model || "",
      started: r.started,
      ...(r.ended !== undefined && { ended: r.ended }),
    }
  }

  const sortedQuests = [...quests].sort((a, b) => (a.ended ?? a.at) - (b.ended ?? b.at) || a.n - b.n)
  for (let i = 0; i < sortedQuests.length; i++) {
    const q = sortedQuests[i]!
    const pn = neutralProject(q.project)
    const numMap = questNumByProject.get(pn) ?? new Map<number, number>()
    const nn = numMap.size + 1
    numMap.set(q.n, nn)
    questNumByProject.set(pn, numMap)
    questIds.set(q.id, { id: `${pn}-q${nn}`, n: nn })
  }

  const outQuests: Quest[] = []
  for (let i = 0; i < sortedQuests.length; i++) {
    const q = sortedQuests[i]!
    const pn = neutralProject(q.project)
    const qInfo = questIds.get(q.id)!
    const numMap = questNumByProject.get(pn)!
    const remapNums = (nums?: number[]) => {
      if (!nums?.length) return undefined
      const mapped = nums.map(n => numMap.get(n)).filter((n): n is number => n !== undefined)
      return mapped.length ? mapped : undefined
    }
    const events: Happened[] | undefined = q.events?.map(e => ({
      at: e.at,
      what: e.what,
      ...(e.n !== undefined && { n: e.n }),
      ...(e.who && VALID_WHO.has(e.who) && { who: e.who }),
      ...(e.server && { server: neutralServer(e.server) }),
      ...(e.model && { model: e.model }),
      ...(e.cause && { cause: e.cause }),
      ...(e.step && { step: e.step }),
      ...(e.from && { from: e.from }),
    }))
    const behind = remapNums(q.behind)
    const after = remapNums(q.after)
    outQuests.push({
      id: qInfo.id,
      n: qInfo.n,
      project: pn,
      title: "",
      goal: "",
      state: q.state,
      ...(q.before && { before: q.before }),
      round: q.round,
      ...(q.merges !== undefined && { merges: q.merges }),
      ...(q.ready !== undefined && { ready: q.ready }),
      ...(behind && { behind }),
      ...(after && { after }),
      ...(q.anyway && { anyway: true }),
      ...(q.pushed !== undefined && { pushed: q.pushed }),
      ...(q.plan && {
        plan: {
          summary: "",
          tests: [],
          risks: [],
          assumed: [],
          ...(q.plan.hard !== undefined && { hard: q.plan.hard }),
        },
      }),
      ...(q.files?.length && { files: q.files.map((_, idx) => `f${idx + 1}`) }),
      ...(q.leader && { leader: cleanRun(q.leader) }),
      ...(q.judge && { judge: cleanRun(q.judge) }),
      ...(q.short && { short: { judged: "1", ...(q.short.by && { by: cleanRun(q.short.by) }) } }),
      at: q.at,
      ...(q.ended !== undefined && { ended: q.ended }),
      ...(events && { events }),
    })
  }

  const outTasks: Task[] = []
  const seenPerQuest = new Map<string, number>()
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i]!
    const qInfo = questIds.get(t.quest)
    if (!qInfo) continue
    const seq = (seenPerQuest.get(qInfo.id) ?? 0) + 1
    seenPerQuest.set(qInfo.id, seq)
    const run = cleanRun(t.run)
    const check = cleanRun(t.check)
    outTasks.push({
      id: `${qInfo.id}-t${seq}`,
      quest: qInfo.id,
      n: t.n,
      title: "",
      brief: "",
      ...(t.role && { role: t.role }),
      ...(t.model && { model: t.model }),
      ...(t.files?.length && { files: t.files.map((_, idx) => `f${idx + 1}`) }),
      after: [...t.after],
      ...(t.held?.length && { held: t.held.map((h, idx) => ({ n: h.n, file: `f${idx + 1}` })) }),
      state: t.state,
      tries: t.tries,
      ...(run && { run }),
      ...(check && { check }),
    })
  }

  return { version: 1, ...(capturedFrom && { capturedFrom }), quests: outQuests, tasks: outTasks }
}

function formatSanitizedJson(data: SanitizedHistory): string {
  const lines = [
    "{",
    `  "version": ${data.version},`,
    ...(data.capturedFrom ? [`  "capturedFrom": ${JSON.stringify(data.capturedFrom)},`] : []),
    `  "quests": [`,
    ...data.quests.map((q, i) => `    ${JSON.stringify(q)}${i + 1 < data.quests.length ? "," : ""}`),
    `  ],`,
    `  "tasks": [`,
    ...data.tasks.map((t, i) => `    ${JSON.stringify(t)}${i + 1 < data.tasks.length ? "," : ""}`),
    `  ]`,
    "}",
  ]
  return `${lines.join("\n")}\n`
}

// --- Metrics & Replay Engine ---

const STEP_IDS: readonly StepId[] = ["plan", "build", "check", "judge", "live"]
const STEP_LABELS: Record<StepId, string> = {
  plan: "Plan",
  build: "Build",
  check: "Check",
  judge: "Angel",
  live: "Live",
}
const STAGE_IDS: readonly EtaStage[] = ["plan", "build", "repair", "judge", "short", "live"]
const STAGE_LABELS: Record<EtaStage, string> = {
  plan: "Plan",
  build: "Build",
  repair: "Repair (at most)",
  judge: "Angel (at most)",
  short: "Short check",
  live: "Live",
}

const MIN_OLD_USUAL_QUESTS = 5

export type OldStepRange = { low: number; high: number; count: number }

function quartile(sorted: number[], p: number): number {
  const pos = (sorted.length - 1) * p
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  if (lo === hi) return sorted[lo]!
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo)
}

/** Copy of the old interquartile step-range estimator kept solely for the BEFORE row in `bun run eta`. */
export function oldStepRanges(
  quests: readonly Quest[],
  tasks: readonly Task[] = [],
  project?: string,
): Partial<Record<StepId, OldStepRange>> {
  const eligible = quests.filter(q =>
    (!project || q.project === project)
    && q.state === "delivered"
    && !q.report
    && beginsWithPosted(q),
  )
  if (eligible.length < MIN_OLD_USUAL_QUESTS) return {}

  const byQuest = new Map<string, Task[]>()
  for (const t of tasks) {
    const list = byQuest.get(t.quest)
    if (list) list.push(t)
    else byQuest.set(t.quest, [t])
  }

  const samples: Record<StepId, number[]> = { plan: [], build: [], check: [], judge: [], live: [] }
  for (const q of eligible) {
    const st = steps(q, byQuest.get(q.id) ?? [], q.ended ?? q.at)
    for (const s of st) {
      if (s.ms !== undefined) samples[s.step].push(s.ms / 60_000)
    }
  }

  const out: Partial<Record<StepId, OldStepRange>> = {}
  for (const step of STEP_IDS) {
    const list = samples[step]
    if (list.length < MIN_OLD_USUAL_QUESTS) continue
    list.sort((a, b) => a - b)
    const low = Math.max(0, Math.round(quartile(list, 0.25)))
    const high = Math.max(low, Math.round(quartile(list, 0.75)))
    out[step] = { low, high, count: list.length }
  }
  return out
}

const medianOf = (xs: readonly number[]): number => {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
}

export type EvalRow = {
  way: string
  n: number
  midN: number
  inside: number
  atMost: number
  questsN: number
  questInsidePct: number
  questAtMostPct: number
  medFactor: number
  medWide: number
}

export type QuestReplayLine = {
  n: number
  way: WayId
  toldLowMin: number
  toldMidMin: number
  toldHighMin: number
  realMin: number
  inside: boolean
  momentsInside: number
  momentsTotal: number
}

export type FullReplayReport = {
  source: string
  madeUp: boolean
  totalQuests: number
  deliveredQuests: number
  qualifyingQuests: number
  beforeWhole: EvalRow[]
  afterWhole: EvalRow
  allWays: EvalRow[]
  byStage: Record<EtaStage, EvalRow>
  beforeSteps: Record<StepId, EvalRow>
  afterSteps: Record<StepId, EvalRow>
  perQuest: QuestReplayLine[]
  aimReachedMoments: boolean
  aimReachedQuests: boolean
}

type MomentEval = {
  questN: number
  at: number
  kind: "posted" | "planned" | "done" | "judge" | "back" | "passed"
  stage: EtaStage
  step: EtaStepId
  actualMin: number
  actualStepMin: number
  lowMin: number
  midMin: number
  highMin: number
  atMostOnly: boolean
  stepMidMin: number
  stepHighMin: number
  way: WayId
}

function summarizeMoments(way: string, items: readonly MomentEval[]): EvalRow {
  const n = items.length
  let midN = 0
  let inside = 0
  let atMost = 0
  const factors: number[] = []
  const widths: number[] = []
  const byQ = new Map<number, { inCnt: number; hiCnt: number; tot: number }>()

  for (let i = 0; i < n; i++) {
    const it = items[i]!
    const isIn = it.actualMin >= it.lowMin && it.actualMin <= it.highMin
    const isHi = it.actualMin <= it.highMin
    if (isIn) inside++
    if (isHi) atMost++
    if (!it.atMostOnly) {
      midN++
      factors.push(factorError(it.actualMin, it.midMin))
      widths.push(it.highMin / Math.max(0.1, it.midMin))
    }
    const pq = byQ.get(it.questN) ?? { inCnt: 0, hiCnt: 0, tot: 0 }
    pq.tot++
    if (isIn) pq.inCnt++
    if (isHi) pq.hiCnt++
    byQ.set(it.questN, pq)
  }

  let qInSum = 0
  let qHiSum = 0
  for (const pq of byQ.values()) {
    qInSum += pq.inCnt / pq.tot
    qHiSum += pq.hiCnt / pq.tot
  }
  const questsN = byQ.size
  return {
    way,
    n,
    midN,
    inside,
    atMost,
    questsN,
    questInsidePct: questsN ? (qInSum / questsN) * 100 : 0,
    questAtMostPct: questsN ? (qHiSum / questsN) * 100 : 0,
    medFactor: medianOf(factors),
    medWide: medianOf(widths),
  }
}

/**
 * Replays delivered quests strictly chronologically: at each moment (posted, planned,
 * each task done, each Angel start, each back, passed), uses ONLY quests ended <= moment.at.
 */
export function replayHistory(
  quests: readonly Quest[],
  tasks: readonly Task[],
  source: string,
  madeUp = false,
): FullReplayReport {
  const delivered = quests
    .filter(q => q.state === "delivered" && !q.report)
    .sort((a, b) => (a.ended ?? a.at) - (b.ended ?? b.at) || a.n - b.n)
  const qualifying = delivered.filter(beginsWithPosted)

  const tasksByQuest = new Map<string, Task[]>()
  for (const t of tasks) {
    const arr = tasksByQuest.get(t.quest)
    if (arr) arr.push(t)
    else tasksByQuest.set(t.quest, [t])
  }

  // BEFORE: old usual() step ranges at the start of each step (strictly prior quests only).
  const oldStepEvals: Record<StepId, MomentEval[]> = { plan: [], build: [], check: [], judge: [], live: [] }
  for (let i = 0; i < qualifying.length; i++) {
    const q = qualifying[i]!
    const prior = qualifying.filter(o => o.id !== q.id && (o.ended ?? o.at) <= q.at)
    const u = oldStepRanges(prior, tasks, q.project)
    const qt = tasksByQuest.get(q.id) ?? []
    const st = steps(q, qt, q.ended ?? q.at)
    for (const s of st) {
      const r = u[s.step]
      if (!r || s.ms === undefined) continue
      const actualMin = s.ms / 60_000
      const midMin = Math.max(0.5, (r.low + r.high) / 2)
      oldStepEvals[s.step].push({
        questN: q.n,
        at: q.at,
        kind: "posted",
        stage: s.step === "check" ? "build" : s.step,
        step: s.step,
        actualMin,
        actualStepMin: actualMin,
        lowMin: r.low,
        midMin,
        highMin: Math.max(r.high, midMin),
        atMostOnly: false,
        stepMidMin: midMin,
        stepHighMin: Math.max(r.high, midMin),
        way: "median",
      })
    }
  }

  // AFTER + all candidate ways across all replay moments.
  const chosenEvals: MomentEval[] = []
  const byWayEvals = Object.fromEntries(WAY_IDS.map(w => [w, [] as MomentEval[]])) as Record<WayId, MomentEval[]>
  const byStageEvals = Object.fromEntries(STAGE_IDS.map(st => [st, [] as MomentEval[]])) as Record<EtaStage, MomentEval[]>
  const afterStepEvals: Record<StepId, MomentEval[]> = { plan: [], build: [], check: [], judge: [], live: [] }
  const perQuest: QuestReplayLine[] = []

  const REPLAY_KINDS = new Set(["posted", "planned", "done", "judge", "back", "passed"])

  for (let i = 0; i < qualifying.length; i++) {
    const q = qualifying[i]!
    const qt = tasksByQuest.get(q.id) ?? []
    const end = q.ended ?? q.at
    const evs = [...(q.events ?? [])].sort((a, b) => a.at - b.at)
    const seen = new Set<string>()
    const qChosen: MomentEval[] = []

    for (let k = 0; k < evs.length; k++) {
      const e = evs[k]!
      if (!REPLAY_KINDS.has(e.what)) continue
      const mk = `${e.what}:${e.at}`
      if (seen.has(mk)) continue
      seen.add(mk)

      const prior = delivered.filter(o => o.id !== q.id && (o.ended ?? o.at) <= e.at)
      const fc = buildForecast(prior, tasks, q.project)
      if (!fc) continue

      const snap = asOf(q, qt, e.at)
      if (snap.quest.state === "delivered" || snap.quest.state === "stopped" || snap.quest.state === "stuck" || snap.quest.state === "paused") {
        continue
      }
      const actualMin = Math.max(0.1, workingMs(q, qt, e.at, end) / 60_000)

      // Compute actual remaining working time for the current step.
      const stepEndAt = (() => {
        if (e.what === "posted") return evs.find(x => x.at > e.at && x.what === "planned")?.at ?? end
        if (snap.stage === "plan") return evs.find(x => x.at > e.at && x.what === "planned")?.at ?? end
        if (snap.stage === "build" || snap.stage === "repair") {
          return evs.find(x => x.at > e.at && (x.what === "judge" || x.what === "passed" || x.what === "delivered"))?.at ?? end
        }
        if (snap.stage === "judge" || snap.stage === "short") {
          return evs.find(x => x.at > e.at && (x.what === "passed" || x.what === "back" || x.what === "delivered"))?.at ?? end
        }
        return end
      })()
      const actualStepMin = Math.max(0.1, workingMs(q, qt, e.at, Math.max(e.at, stepEndAt)) / 60_000)

      const chosenEst = estimateOwn(snap.quest, snap.tasks, fc, e.at, undefined, snap.lastBackCause)
      if (chosenEst.highMs <= 0) continue
      const cEv: MomentEval = {
        questN: q.n,
        at: e.at,
        kind: e.what as MomentEval["kind"],
        stage: chosenEst.stage,
        step: chosenEst.step,
        actualMin,
        actualStepMin,
        lowMin: chosenEst.lowMs / 60_000,
        midMin: chosenEst.middleMs / 60_000,
        highMin: chosenEst.highMs / 60_000,
        atMostOnly: chosenEst.atMostOnly,
        stepMidMin: chosenEst.stepMiddleMs / 60_000,
        stepHighMin: chosenEst.stepHighMs / 60_000,
        way: chosenEst.way,
      }
      chosenEvals.push(cEv)
      byStageEvals[chosenEst.stage].push(cEv)
      qChosen.push(cEv)

      // Step evaluation at start of each step (posted -> plan, planned -> build, judge -> judge, passed -> live).
      if (
        (e.what === "posted" && chosenEst.step === "plan")
        || (e.what === "planned" && chosenEst.step === "build")
        || (e.what === "judge" && chosenEst.step === "judge")
        || (e.what === "passed" && chosenEst.step === "live")
      ) {
        const sLow = Math.max(0.1, cEv.stepMidMin * (cEv.lowMin / Math.max(0.1, cEv.midMin)))
        afterStepEvals[chosenEst.step].push({
          ...cEv,
          actualMin: actualStepMin,
          lowMin: sLow,
          midMin: cEv.stepMidMin,
          highMin: cEv.stepHighMin,
        })
      }

      for (let wi = 0; wi < WAY_IDS.length; wi++) {
        const wid = WAY_IDS[wi]!
        if (wid === "kept") {
          byWayEvals[wid].push(cEv)
          continue
        }
        const est = evaluateWay(wid, snap.quest, snap.tasks, prior, tasks, e.at, 2, {
          allowPrePlan: true,
          allowWaiting: true,
          minQuests: MIN_FORECAST_QUESTS,
          lastBackCause: snap.lastBackCause,
        })
        if (!est) continue
        const lowMin = Math.max(0.1, est.low)
        const highMin = Math.max(lowMin, est.high)
        const atMostOnly = est.mid === undefined
        const midMin = atMostOnly ? highMin : Math.max(lowMin, Math.min(highMin, est.mid!))
        byWayEvals[wid].push({
          questN: q.n,
          at: e.at,
          kind: e.what as MomentEval["kind"],
          stage: chosenEst.stage,
          step: chosenEst.step,
          actualMin,
          actualStepMin,
          lowMin,
          midMin,
          highMin,
          atMostOnly,
          stepMidMin: cEv.stepMidMin,
          stepHighMin: cEv.stepHighMin,
          way: wid,
        })
      }
    }

    if (qChosen.length) {
      const rep = qChosen.find(m => m.kind === "planned") ?? qChosen[0]!
      const momentsInside = qChosen.filter(m => m.actualMin >= m.lowMin && m.actualMin <= m.highMin).length
      perQuest.push({
        n: q.n,
        way: rep.way,
        toldLowMin: rep.lowMin,
        toldMidMin: rep.midMin,
        toldHighMin: rep.highMin,
        realMin: rep.actualMin,
        inside: rep.actualMin >= rep.lowMin && rep.actualMin <= rep.highMin,
        momentsInside,
        momentsTotal: qChosen.length,
      })
    }
  }

  const allWays = WAY_IDS.map(wid => summarizeMoments(WAY_LABELS[wid], byWayEvals[wid]))
  const beforeWhole = [
    summarizeMoments("BEFORE: All-quest median", byWayEvals.median),
    summarizeMoments("BEFORE: Like-sized quests", byWayEvals.size),
  ]
  const afterWhole = summarizeMoments("AFTER: Unified model", chosenEvals)

  const byStage = {} as Record<EtaStage, EvalRow>
  for (const st of STAGE_IDS) {
    byStage[st] = summarizeMoments(STAGE_LABELS[st], byStageEvals[st])
  }

  const beforeSteps = {} as Record<StepId, EvalRow>
  const afterSteps = {} as Record<StepId, EvalRow>
  for (const st of STEP_IDS) {
    beforeSteps[st] = summarizeMoments(`BEFORE usual() ${STEP_LABELS[st]}`, oldStepEvals[st])
    afterSteps[st] = summarizeMoments(`AFTER unified ${STEP_LABELS[st]}`, afterStepEvals[st])
  }

  const momentInsidePct = afterWhole.n ? (afterWhole.inside / afterWhole.n) * 100 : 0
  return {
    source,
    madeUp,
    totalQuests: quests.length,
    deliveredQuests: delivered.length,
    qualifyingQuests: qualifying.length,
    beforeWhole,
    afterWhole,
    allWays,
    byStage,
    beforeSteps,
    afterSteps,
    perQuest,
    aimReachedMoments: afterWhole.n > 0 && momentInsidePct >= 80,
    aimReachedQuests: afterWhole.questsN > 0 && afterWhole.questInsidePct >= 80,
  }
}

// --- Formatting tables ---

function fmtPct(num: number, den: number): string {
  if (!den) return "  -   "
  return `${((num / den) * 100).toFixed(0).padStart(3)}%`
}

function fmtRow(r: EvalRow): string {
  const insideStr = r.n ? `${String(r.inside).padStart(3)}/${String(r.n).padEnd(3)} (${fmtPct(r.inside, r.n)})` : "     -      "
  const qInStr = r.questsN ? `${r.questInsidePct.toFixed(0).padStart(3)}%` : "  -"
  const hiStr = r.n ? `${String(r.atMost).padStart(3)}/${String(r.n).padEnd(3)} (${fmtPct(r.atMost, r.n)})` : "     -      "
  const qHiStr = r.questsN ? `${r.questAtMostPct.toFixed(0).padStart(3)}%` : "  -"
  const facStr = r.midN ? `${r.medFactor.toFixed(2).padStart(5)}x` : "    - "
  const wideStr = r.midN ? `${r.medWide.toFixed(2).padStart(5)}x` : "    - "
  return `  ${r.way.padEnd(28)} | ${String(r.n).padStart(3)} | ${insideStr} | ${qInStr.padStart(5)} | ${hiStr} | ${qHiStr.padStart(5)} | ${facStr} | ${wideStr}`
}

export function formatReport(rep: FullReplayReport): string {
  const lines: string[] = []
  if (rep.madeUp) {
    lines.push("Made-up quests: this proves nothing about the real ones.")
    lines.push("Not proven on the real quests: no key here.")
  }
  lines.push(`Source: ${rep.source}`)
  lines.push(`Quests: ${rep.totalQuests} total, ${rep.deliveredQuests} delivered, ${rep.qualifyingQuests} starting with posted`)
  lines.push("")

  const header = "  Way                          |   N | Inside range   | Quest | At most kept   | Quest | Factor |  Wide"
  const rule = "  " + "-".repeat(header.length - 2)

  lines.push("Whole quest (BEFORE vs AFTER):")
  lines.push(header)
  lines.push(rule)
  for (const r of rep.beforeWhole) lines.push(fmtRow(r))
  lines.push(fmtRow(rep.afterWhole))
  lines.push("")

  lines.push("By stage (AFTER unified model; Factor shown where middle is given):")
  lines.push(header)
  lines.push(rule)
  for (const st of STAGE_IDS) {
    const r = rep.byStage[st]
    if (!r.n) continue
    lines.push(fmtRow(r))
  }
  lines.push("")

  lines.push("By step (BEFORE usual() vs AFTER unified):")
  lines.push(header)
  lines.push(rule)
  for (const st of STEP_IDS) {
    const b = rep.beforeSteps[st]
    const a = rep.afterSteps[st]
    if (!b.n && !a.n) continue
    lines.push(fmtRow(b))
    lines.push(fmtRow(a))
  }
  lines.push("")

  lines.push("All ways tried (whole quest):")
  lines.push(header)
  lines.push(rule)
  for (const r of rep.allWays) lines.push(fmtRow(r))
  lines.push("")

  if (rep.perQuest.length) {
    lines.push("Per quest (at planned / first estimable moment):")
    for (const q of rep.perQuest) {
      const mark = q.inside ? "in " : "OUT"
      const mPct = q.momentsTotal ? Math.round((q.momentsInside / q.momentsTotal) * 100) : 0
      lines.push(
        `  Q${String(q.n).padStart(3)} [${mark}] told ${Math.round(q.toldLowMin)}..${Math.round(q.toldMidMin)}..${Math.round(q.toldHighMin)} min, real ${q.realMin.toFixed(1)} min (${q.momentsInside}/${q.momentsTotal} moments ${mPct}%, way ${q.way})`,
      )
    }
    lines.push("")
  }

  const mPct = rep.afterWhole.n ? ((rep.afterWhole.inside / rep.afterWhole.n) * 100).toFixed(1) : "0.0"
  const qPct = rep.afterWhole.questInsidePct.toFixed(1)
  if (rep.aimReachedMoments && rep.aimReachedQuests) {
    lines.push(`Aim of 8 of 10 inside the range reached (moments: ${mPct}%, counting each quest once: ${qPct}%).`)
  } else {
    lines.push(`Aim of 8 of 10 inside the range was NOT reached (moments: ${mPct}%, counting each quest once: ${qPct}%).`)
  }

  return lines.join("\n")
}

// --- Live API & file loading ---

type LiveState = { projects: Project[]; quests: Quest[] }
type LiveQuestFull = Quest & { tasks?: Task[] }

async function loadFromLive(workspaceArg: string | undefined, url: string, key: string): Promise<{ quests: Quest[]; tasks: Task[]; source: string }> {
  const headers = { authorization: `Bearer ${key}` }
  const getJson = async <T>(path: string): Promise<T> => {
    const r = await fetch(`${url}${path}`, { headers, signal: AbortSignal.timeout(20_000) })
    if (!r.ok) throw new Error(`Ichor ${path} returned ${r.status}`)
    return (await r.json()) as T
  }
  const state = await getJson<LiveState>("/api/state")
  let proj: Project | undefined
  if (workspaceArg) {
    proj = state.projects.find(p => p.id === workspaceArg)
      ?? state.projects.find(p => !p.archived && p.name.toLowerCase() === workspaceArg.toLowerCase())
      ?? state.projects.find(p => p.name.toLowerCase() === workspaceArg.toLowerCase())
    if (!proj) throw new Error(`There is no workspace named ${workspaceArg}.`)
  } else {
    const counts = new Map<string, number>()
    for (const q of state.quests) {
      if (q.state === "delivered") counts.set(q.project, (counts.get(q.project) ?? 0) + 1)
    }
    proj = [...state.projects].sort((a, b) => (counts.get(b.id) ?? 0) - (counts.get(a.id) ?? 0))[0]
  }
  if (!proj) return { quests: [], tasks: [], source: `live Ichor (${url})` }

  const pQuests = state.quests.filter(q => q.project === proj!.id)
  const quests: Quest[] = []
  const tasks: Task[] = []
  const batchSize = 8
  for (let i = 0; i < pQuests.length; i += batchSize) {
    const chunk = pQuests.slice(i, i + batchSize)
    const fulls = await Promise.all(chunk.map(q => getJson<LiveQuestFull>(`/api/quest/${q.id}`)))
    for (const fq of fulls) {
      const { tasks: ts, ...rest } = fq
      quests.push(rest as Quest)
      for (const t of ts ?? []) tasks.push(t)
    }
  }
  return { quests, tasks, source: `live Ichor (${proj.name}, ${url})` }
}

function loadFromFile(path: string): { quests: Quest[]; tasks: Task[]; source: string } {
  const st = statSync(path)
  if (st.isDirectory()) {
    const raw = loadRawQuests(path)
    return { ...raw, source: `file: ${path}` }
  }
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { quests?: Quest[]; tasks?: Task[] }
  return {
    quests: parsed.quests ?? [],
    tasks: parsed.tasks ?? [],
    source: `file: ${path}`,
  }
}

async function main(argv: string[]) {
  if (argv.some(arg => arg === "--audit" || arg.startsWith("--audit="))) {
    const { runAudit } = await import("./eta-audit.ts")
    return runAudit(argv)
  }

  let fileArg: string | undefined
  let saveArg: string | undefined
  let asJson = false
  let workspaceArg: string | undefined

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === "--file") {
      fileArg = argv[++i]
      if (!fileArg) { console.error("--file requires a path"); process.exit(2) }
    } else if (a === "--save") {
      saveArg = argv[++i]
      if (!saveArg) { console.error("--save requires a path"); process.exit(2) }
    } else if (a === "--json") {
      asJson = true
    } else if (!a.startsWith("-")) {
      workspaceArg = a
    } else {
      console.error(`Unknown option: ${a}`)
      process.exit(2)
    }
  }

  const root = dirname(import.meta.dir)
  const defaultHistoryFile = join(root, "deploy", "eta-history.json")
  const url = (process.env.ICHOR_URL ?? "https://ichor.mariogk.com").replace(/\/$/, "")
  const keyFile = process.env.HOME ? join(process.env.HOME, ".config", "ichor-app", "key") : ""
  const key = (process.env.ICHOR_KEY !== undefined
    ? process.env.ICHOR_KEY
    : (keyFile && existsSync(keyFile) ? readFileSync(keyFile, "utf8") : "")
  ).trim()

  let loaded: { quests: Quest[]; tasks: Task[]; source: string; madeUp: boolean; kind: SanitizedHistory["capturedFrom"] }

  if (fileArg) {
    if (!existsSync(fileArg)) { console.error(`File not found: ${fileArg}`); process.exit(1) }
    loaded = { ...loadFromFile(fileArg), madeUp: false, kind: "file" }
  } else if (key) {
    const live = await loadFromLive(workspaceArg, url, key)
    loaded = { ...live, madeUp: false, kind: "live-ichor-api" }
  } else if (existsSync(defaultHistoryFile)) {
    const f = loadFromFile(defaultHistoryFile)
    loaded = { quests: f.quests, tasks: f.tasks, source: "deploy/eta-history.json (sanitized live history snapshot)", madeUp: false, kind: "file" }
  } else {
    loaded = {
      quests: madeUpQuests.filter(q => q.project === madeUpProject.id),
      tasks: madeUpTasks,
      source: "made-up quests (deploy/made-up.ts)",
      madeUp: true,
      kind: "made-up",
    }
  }

  if (saveArg) {
    const sanitized = sanitizeHistory(loaded.quests, loaded.tasks, loaded.kind)
    writeFileSync(saveArg, formatSanitizedJson(sanitized))
  }

  const report = replayHistory(loaded.quests, loaded.tasks, loaded.source, loaded.madeUp)
  if (asJson) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(formatReport(report))
  }
}

if (import.meta.main) await main(process.argv.slice(2))
