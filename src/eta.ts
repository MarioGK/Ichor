/**
 * The single pure quest time estimator built from workspace history.
 * Reconstructs past quest states without future leakage (`asOf`), learns recency-weighted
 * quantile tables for tasks, checks, repairs, Angel rounds, planning and going live,
 * and powers status.ts eta(), glance.ts, chat, board, map, the God, CLI, and `bun run eta`.
 * Imports only types and src/history.ts; runs on the server, in the browser, and on the CLI.
 */
import { inferCause, type Cause } from "./history.ts"
import type { Happened, Quest, QuestState, Role, Run, Task, WaitCause } from "./types.ts"

export const MIN_FORECAST_QUESTS = 5
const MIN_GLANCE_ETA_QUESTS = 4
export const MAX_HISTORY_QUESTS = 60
/** One clock step for every place that shows an estimate, so they all say the same. */
export const ETA_STEP_MS = 30_000

const MINUTE = 60_000
/** The share of past go-lives that the upper end of going live covers. */
const LIVE_HI_P = 0.95
/** How far into the future a time stamp may be and still count as happened (server clocks differ a little). */
const CLOCK_SLACK_MS = 30_000
const RANK_DECAY = 0.90
const LEGACY_WEIGHT = 0.35

export type Eta = { low: number; high: number; mid?: number; at: number; why?: string }
export type EtaSample = { v: number; w: number }
export type EtaStepId = "plan" | "build" | "check" | "judge" | "live"
export type EtaStage = "plan" | "build" | "repair" | "judge" | "short" | "live"

export type WayId =
  | "median"
  | "size"
  | "dag-uniform"
  | "dag-features"
  | "dag-elapsed"
  | "dag-hazard"
  | "age-4h"
  | "kept"

export const WAY_IDS: readonly WayId[] = [
  "median",
  "size",
  "dag-uniform",
  "dag-features",
  "dag-elapsed",
  "dag-hazard",
  "age-4h",
  "kept",
]

export const WAY_LABELS: Record<WayId, string> = {
  median: "All-quest median",
  size: "Like-sized quests",
  "dag-uniform": "DAG seq+par (uniform)",
  "dag-features": "+ Task features",
  "dag-elapsed": "+ Elapsed survival",
  "dag-hazard": "+ Round hazard (equal)",
  "age-4h": "+ Age 4h half-life",
  kept: "Kept (unified model)",
}

export type EtaModel = {
  count: number
  fullCount: number
  taskDurs: Float64Array
  repairDurs: Float64Array
  roleTables: Record<string, Float64Array>
  modelMult: Record<string, number>
  shortBriefMult: number
  medianTaskFiles: number
  judgeRoundDurs: Float64Array
  shortCheckDurs: Float64Array
  fromJudgeDurs: Float64Array
  fromJudgeAnyDurs: Float64Array
  fromRepairDurs: Float64Array
  fromRepairFaultDurs: Float64Array
  fromRepairJoinDurs: Float64Array
  planDurs: Float64Array
  postPlanDurs: Float64Array
  totalWorkDurs: Float64Array
  checkDurs: Float64Array
  liveDurs: Float64Array
  pExtraSmall: number
  pExtraMulti: number
  pExtraByRound: Record<number, number>
  medianWorkMin?: number
  sizeEntries: { workMin: number; hard: number; taskCount: number; fileCount: number; w: number }[]
  useTaskFeatures?: boolean
  useElapsed?: boolean
  useRoundHazard?: boolean
}

export type EtaModelOpts = {
  /** Reference timestamp for age weighting (defaults to latest delivered quest end). */
  now?: number
  /** Per-quest rank decay (default 0.90). */
  rankDecay?: number
  /** Exponential half-life in hours for quest age weighting (overrides rankDecay when set). */
  ageHalfLifeHours?: number
  /** If set, use only quests delivered within this many hours of `now`. */
  maxAgeHours?: number
  /** If true, use only quests delivered on the same UTC calendar day as `now`. */
  todayOnly?: boolean
  /** Disable recency weighting (equal weight for all full-event quests). */
  equalWeights?: boolean
  /** Enable per-role, model, brief-size, file-count, and difficulty adjustments (default true). */
  useTaskFeatures?: boolean
  /** Enable conditional survival for elapsed time in running steps (default true). */
  useElapsed?: boolean
  /** Enable extra-round hazard from round number, size, and open findings (default true). */
  useRoundHazard?: boolean
}

export type EstimateEtaOpts = {
  /** Allow pre-plan states (posted, planning) and missing task docs (used by status.ts eta()). */
  allowPrePlan?: boolean
  /** Allow waiting/owner-first states (asking, push?, wants, behind, open waits; used by status.ts eta()). */
  allowWaiting?: boolean
  /** Minimum full-event delivered quests required (default 4 for glance, 5 for status.ts). */
  minQuests?: number
  /** Optional last `back` cause when already known from asOf(). */
  lastBackCause?: Cause
}

export type OpenRun = {
  who: "leader" | "task" | "check" | "judge"
  n?: number
  started: number
  model?: string
  server?: string
}

export type OpenWait = {
  open: boolean
  cause?: WaitCause
  at?: number
  why?: string
}

export type AsOfResult = {
  quest: Quest
  tasks: Task[]
  openRuns: OpenRun[]
  openWait: OpenWait
  lastBackCause?: Cause
  stage: EtaStage
  plannedAt?: number
  replanned: boolean
}

export type Forecast = {
  project?: string
  count: number
  chosen: WayId
  model: EtaModel
  openQuests: readonly Quest[]
  openTasksByQuest: ReadonlyMap<string, readonly Task[]>
}

export type CalibratedEstimate = {
  lowMs: number
  middleMs: number
  highMs: number
  atMostOnly: boolean
  step: EtaStepId
  stepMiddleMs: number
  stepHighMs: number
  stage: EtaStage
  way: WayId
}

export type FullEstimate = CalibratedEstimate & {
  waitsForMs?: number
  waitsForQuestN?: number
  waitsAtMostOnly?: boolean
  blockedUnknown?: boolean
}

type TimelineSeg = {
  a: number
  b: number
  work: boolean
  ownerOrLimitOrQuest: boolean
}

type Interval = [number, number]

type FastRun = {
  who: "leader" | "task" | "check" | "judge"
  n?: number
  server: string
  model?: string
  started: number
  ended?: number
  short?: boolean
}

type QuestFacts = {
  workMinutes: number
  planMinutes?: number
  postPlanMinutes?: number
  workMinutesAtFirstJudge?: number
  fromJudgeAnyRem: number[]
  fromRepairFaultRem: number[]
  fromRepairJoinRem: number[]
  workMinutesAtPushing: number[]
  liveMinutes?: number
  runs: FastRun[]
  roundOutcomes: { round: number; hadAnother: boolean }[]
  full: boolean
  hard: number
  origTasks: number
  fileCount: number
}

const EMPTY_TABLE = new Float64Array(0)
const DEFAULT_LIVE_TABLE = new Float64Array([0.3])
const DEFAULT_SHORT_TABLE = new Float64Array([1.5, 2.5, 4.0])
const DEFAULT_PLAN_TABLE = new Float64Array([2, 4, 7])

const hardMultOf = (hard: number, useFeatures: boolean): number =>
  !useFeatures ? 1.0 : hard <= 1 ? 0.45 : hard === 2 ? 0.85 : hard === 3 ? 1.0 : hard === 4 ? 1.15 : 1.35

const isWaitCause = (x: unknown): x is WaitCause =>
  x === "room" || x === "quest" || x === "owner" || x === "limit" || x === "git"

export function beginsWithPosted(q: Pick<Quest, "events">): boolean {
  const ev = q.events
  if (!ev?.length) return false
  let minAt = ev[0]!.at
  let what = ev[0]!.what
  for (let i = 1; i < ev.length; i++) {
    if (ev[i]!.at < minAt) {
      minAt = ev[i]!.at
      what = ev[i]!.what
    }
  }
  return what === "posted"
}

export function normalizeModel(raw?: string): string {
  if (!raw) return ""
  const trimmed = raw.trim()
  if (!trimmed) return ""
  const slash = trimmed.lastIndexOf("/")
  const base = slash >= 0 ? trimmed.slice(slash + 1) : trimmed
  const colon = base.lastIndexOf(":")
  return (colon > 0 ? base.slice(0, colon) : base).toLowerCase()
}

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

function openWaitOf(q: Pick<Quest, "events">): OpenWait {
  const events = q.events ?? []
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!
    if (e.what === "waits") {
      return {
        open: true,
        ...(isWaitCause(e.cause) && { cause: e.cause }),
        at: e.at,
        ...(e.why && { why: e.why }),
      }
    }
    if (e.what === "on" || e.what === "stopped" || e.what === "delivered" || e.what === "stuck") {
      return { open: false }
    }
  }
  return { open: false }
}

// --- Working-time timeline (excludes owner, model limit, and quest waits; includes server waits and getting ready) ---

function isSortedEvents(ev: readonly Happened[]): boolean {
  for (let i = 1; i < ev.length; i++) if (ev[i]!.at < ev[i - 1]!.at) return false
  return true
}

function buildWorkTimeline(
  q: Pick<Quest, "at" | "ended" | "state" | "before" | "pushed" | "events">,
  tasks: readonly Task[],
  end: number,
): TimelineSeg[] {
  const start = q.at
  if (end <= start) return []
  const srcEvents = q.events ?? []
  const rawEvents = isSortedEvents(srcEvents) ? srcEvents : [...srcEvents].sort((a, b) => a.at - b.at)
  if (!rawEvents.length) {
    return [{ a: start, b: end, work: true, ownerOrLimitOrQuest: false }]
  }

  const segs: TimelineSeg[] = []
  let paused = false
  let asking = false
  let pushWait = false
  let stuck = false
  let waitCause: WaitCause | "other" | null = null
  let runningTasks = 0
  let leaderRunning = false
  let judgeRunning = false

  const isNonWorking = (): boolean => {
    if (paused || asking || pushWait || stuck) return true
    if (runningTasks > 0 || judgeRunning || leaderRunning) return false
    return waitCause === "owner" || waitCause === "limit" || waitCause === "quest"
  }

  const pushSeg = (a: number, b: number) => {
    if (b <= a) return
    const nonWork = isNonWorking()
    const prev = segs[segs.length - 1]
    if (prev && prev.b === a && prev.work === !nonWork) {
      prev.b = b
    } else {
      segs.push({ a, b, work: !nonWork, ownerOrLimitOrQuest: nonWork })
    }
  }

  const openTaskNs = new Set<number>()
  let cursor = start

  for (let i = 0; i < rawEvents.length; i++) {
    const e = rawEvents[i]!
    const t = Math.max(cursor, Math.min(end, e.at))
    pushSeg(cursor, t)
    cursor = t

    switch (e.what) {
      case "posted":
      case "taken":
        break
      case "step":
        asking = false
        pushWait = false
        stuck = false
        break
      case "leader":
        leaderRunning = true
        asking = false
        stuck = false
        break
      case "planned": {
        leaderRunning = false
        openTaskNs.clear()
        runningTasks = 0
        const afterIdx = rawEvents.findIndex(
          (x, idx) => idx > i && x.what !== "paused" && x.what !== "resumed" && x.what !== "waits" && x.what !== "on" && x.what !== "step",
        )
        const after = afterIdx >= 0 ? rawEvents[afterIdx] : undefined
        if (after?.what === "go") {
          asking = true
        } else if (after?.what === "added") {
          const nextAfter = rawEvents
            .slice(afterIdx + 1)
            .find(x => x.what !== "paused" && x.what !== "resumed" && x.what !== "added" && x.what !== "step")
          if (nextAfter?.what === "leader" || nextAfter?.what === "planned" || (!nextAfter && q.state === "planning")) {
            asking = true
          }
        } else if (!after && (q.state === "asking" || (q.state === "paused" && q.before === "asking"))) {
          asking = true
        } else if (after?.what === "stopped" && !tasks.some(x => x.run)) {
          asking = true
        }
        break
      }
      case "go":
        asking = false
        break
      case "added":
        asking = false
        pushWait = false
        stuck = false
        break
      case "begun":
        if (e.n !== undefined) {
          openTaskNs.add(e.n)
          runningTasks = openTaskNs.size
        }
        asking = false
        stuck = false
        break
      case "check":
        if (e.n !== undefined) {
          openTaskNs.add(e.n)
          runningTasks = openTaskNs.size
        }
        break
      case "done":
        if (e.n !== undefined) {
          openTaskNs.delete(e.n)
          runningTasks = openTaskNs.size
        }
        break
      case "again":
        if (e.who === "judge") {
          judgeRunning = false
          pushWait = false
        } else if (e.who === "leader") {
          leaderRunning = false
        } else if (e.n !== undefined) {
          openTaskNs.delete(e.n)
          runningTasks = openTaskNs.size
        }
        break
      case "lost":
        if (e.who === "leader") leaderRunning = false
        else if (e.who === "judge") judgeRunning = false
        else if (e.n !== undefined) {
          openTaskNs.delete(e.n)
          runningTasks = openTaskNs.size
        }
        break
      case "judge":
        judgeRunning = true
        pushWait = false
        stuck = false
        break
      case "back":
        judgeRunning = false
        pushWait = false
        break
      case "passed": {
        judgeRunning = false
        const next = rawEvents[i + 1]
        if (next && (next.what === "pushing" || next.what === "delivered" || next.what === "step") && next.at - e.at <= 1_000) {
          pushWait = false
        } else {
          pushWait = true
        }
        break
      }
      case "pushing":
        pushWait = false
        break
      case "waits":
        waitCause = isWaitCause(e.cause) ? e.cause : "other"
        break
      case "on":
        waitCause = null
        break
      case "paused":
        paused = true
        break
      case "resumed":
        if (paused) {
          paused = false
        } else {
          stuck = false
          asking = false
          pushWait = false
          leaderRunning = false
          judgeRunning = false
          openTaskNs.clear()
          runningTasks = 0
          waitCause = null
        }
        break
      case "stuck":
        stuck = true
        leaderRunning = false
        judgeRunning = false
        openTaskNs.clear()
        runningTasks = 0
        waitCause = null
        break
      case "delivered":
      case "stopped":
        paused = false
        asking = false
        pushWait = false
        stuck = false
        leaderRunning = false
        judgeRunning = false
        openTaskNs.clear()
        runningTasks = 0
        waitCause = null
        break
    }
  }

  pushSeg(cursor, end)
  return segs
}

function workMsInRange(segs: readonly TimelineSeg[], from: number, to: number): number {
  if (to <= from) return 0
  let sum = 0
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]!
    if (!s.work) continue
    if (s.b <= from) continue
    if (s.a >= to) break
    const a = s.a > from ? s.a : from
    const b = s.b < to ? s.b : to
    if (b > a) sum += b - a
  }
  return sum
}

function nonWorkMsInRange(segs: readonly TimelineSeg[], from: number, to: number): number {
  if (to <= from) return 0
  let sum = 0
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]!
    if (!s.ownerOrLimitOrQuest) continue
    if (s.b <= from) continue
    if (s.a >= to) break
    const a = s.a > from ? s.a : from
    const b = s.b < to ? s.b : to
    if (b > a) sum += b - a
  }
  return sum
}

/** Working time (ms) of a quest between `from` and `to`, excluding owner, limit, and quest waits. */
export function workingMs(
  q: Pick<Quest, "at" | "ended" | "state" | "before" | "pushed" | "events">,
  tasks: readonly Task[],
  from = q.at,
  to = q.ended ?? Date.now(),
): number {
  const segs = buildWorkTimeline(q, tasks, Math.max(q.at, to))
  return workMsInRange(segs, from, to)
}

/** Non-working wait time (ms) of a quest between `from` and `to` (owner, model limit, quest waits). */
export function nonWorkingMs(
  q: Pick<Quest, "at" | "ended" | "state" | "before" | "pushed" | "events">,
  tasks: readonly Task[],
  from = q.at,
  to = q.ended ?? Date.now(),
): number {
  const segs = buildWorkTimeline(q, tasks, Math.max(q.at, to))
  return nonWorkMsInRange(segs, from, to)
}

// --- Zero-leakage state reconstruction: asOf(q, tasks, t) ---

function parseBehindFromWhy(why?: string): number[] | undefined {
  if (!why) return undefined
  const nums: number[] = []
  const re = /\bquests?\s+(\d+)/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(why)) !== null) {
    const n = Number(m[1])
    if (Number.isFinite(n) && !nums.includes(n)) nums.push(n)
  }
  return nums.length ? nums : undefined
}

function hasPendingBack(q: Pick<Quest, "events">): boolean {
  const evs = q.events
  if (!evs?.length) return false
  let latestBack = -1
  let latestClear = -1
  for (let i = 0; i < evs.length; i++) {
    const e = evs[i]!
    if (e.what === "back") {
      if (e.at >= latestBack) latestBack = e.at
    } else if (e.what === "done" || e.what === "judge" || e.what === "passed" || e.what === "planned" || e.what === "posted") {
      if (e.at >= latestClear) latestClear = e.at
    }
  }
  return latestBack >= 0 && latestBack >= latestClear
}

function stageOfState(
  q: Pick<Quest, "state" | "round" | "short" | "events">,
  qTasks: readonly Task[],
  lastBackCause?: Cause,
): EtaStage {
  if (q.state === "posted" || q.state === "planning") return "plan"
  if (q.state === "push?" || q.state === "pushing" || q.state === "going") return "live"
  if (q.state === "judging") return q.short ? "short" : "judge"
  if (q.state === "asking") return "build"
  const open = qTasks.filter(t => t.state !== "done")
  if (!open.length) {
    if (hasPendingBack(q) || (!q.events?.length && (lastBackCause !== undefined || q.round > 1))) return "repair"
    return qTasks.length > 0 ? "judge" : "build"
  }
  if (q.round > 1 || open.every(t => t.role === "repair")) return "repair"
  return "build"
}

export function stepOfState(q: Pick<Quest, "state" | "before">, qTasks: readonly Task[]): EtaStepId {
  const eff = q.state === "paused" ? (q.before ?? "working") : q.state
  if (eff === "posted" || eff === "planning" || eff === "asking") return "plan"
  if (eff === "judging") return "judge"
  if (eff === "push?" || eff === "pushing" || eff === "going") return "live"
  const running = qTasks.filter(t => t.state === "running")
  if (running.length > 0 && running.every(t => t.check && !t.check.ended)) return "check"
  return "build"
}

/**
 * Rebuilds a quest and its tasks strictly as they were known at time `t`,
 * using only events with `at <= t`. Nothing after `t` may leak.
 */
export function asOf(q: Quest, tasks: readonly Task[], t: number): AsOfResult {
  const events = (q.events ?? [])
    .filter(e => e.at <= t)
    .sort((a, b) => a.at - b.at)

  let state: QuestState = "posted"
  let before: QuestState | undefined
  let round = 1
  let merges = 0
  let leader: Run | undefined
  let judge: Run | undefined
  let short: Quest["short"] | undefined
  let pushed: number | undefined
  let ended: number | undefined
  let openWait: OpenWait = { open: false }
  let plannedCount = 0
  let plannedAt: number | undefined
  let hasPlanNow = false
  let lastBackCause: Cause | undefined

  const taskState = new Map<number, { state: Task["state"]; run?: Run; check?: Run; tries: number; seenInEvents: boolean }>()
  const ensureTask = (n: number) => {
    let cur = taskState.get(n)
    if (!cur) {
      cur = { state: "waiting", tries: 0, seenInEvents: true }
      taskState.set(n, cur)
    } else {
      cur.seenInEvents = true
    }
    return cur
  }

  const closeAllRuns = (at: number) => {
    if (leader && leader.ended === undefined) leader = { ...leader, ended: at }
    if (judge && judge.ended === undefined) judge = { ...judge, ended: at }
    for (const cur of taskState.values()) {
      if (cur.run && cur.run.ended === undefined) cur.run = { ...cur.run, ended: at }
      if (cur.check && cur.check.ended === undefined) cur.check = { ...cur.check, ended: at }
    }
  }

  for (let i = 0; i < events.length; i++) {
    const e = events[i]!
    switch (e.what) {
      case "posted":
      case "taken":
        break
      case "step":
        break
      case "leader":
        state = "planning"
        leader = { server: e.server ?? "", thread: "", link: "", model: e.model ?? "", started: e.at }
        openWait = { open: false }
        break
      case "planned":
        if (leader && leader.ended === undefined) leader = { ...leader, ended: e.at }
        plannedCount++
        if (plannedAt === undefined) plannedAt = e.at
        hasPlanNow = true
        state = "working"
        round = 1
        lastBackCause = undefined
        short = undefined
        openWait = { open: false }
        for (const [tn, ts] of taskState) {
          if (ts.state !== "done") taskState.delete(tn)
        }
        break
      case "go":
        state = "working"
        openWait = { open: false }
        break
      case "begun":
        state = "working"
        openWait = { open: false }
        if (e.n !== undefined) {
          const cur = ensureTask(e.n)
          cur.state = "running"
          cur.tries++
          cur.run = { server: e.server ?? "", thread: "", link: "", model: e.model ?? "", started: e.at }
          cur.check = undefined
        }
        break
      case "check":
        state = "working"
        openWait = { open: false }
        if (e.n !== undefined) {
          const cur = ensureTask(e.n)
          cur.state = "running"
          if (cur.run && cur.run.ended === undefined) cur.run = { ...cur.run, ended: e.at }
          cur.check = { server: e.server ?? "", thread: "", link: "", model: e.model ?? "", started: e.at }
        }
        break
      case "done":
        if (e.n !== undefined) {
          const cur = ensureTask(e.n)
          cur.state = "done"
          if (cur.run && cur.run.ended === undefined) cur.run = { ...cur.run, ended: e.at }
          if (cur.check && cur.check.ended === undefined) cur.check = { ...cur.check, ended: e.at }
        }
        break
      case "again": {
        const cause = inferCause(e)
        if (cause === "merge") merges++
        if (e.who === "judge") {
          if (judge && judge.ended === undefined) judge = { ...judge, ended: e.at }
          judge = undefined
          state = "judging"
          short = cause === "merge" && e.from === "clean" ? { judged: "judged" } : undefined
        } else if (e.who === "leader") {
          if (leader && leader.ended === undefined) leader = { ...leader, ended: e.at }
          leader = undefined
          state = "planning"
        } else if (e.n !== undefined) {
          const cur = ensureTask(e.n)
          cur.state = "waiting"
          if (cur.run && cur.run.ended === undefined) cur.run = { ...cur.run, ended: e.at }
          if (cur.check && cur.check.ended === undefined) cur.check = { ...cur.check, ended: e.at }
        }
        break
      }
      case "lost":
        if (e.who === "leader") {
          if (leader && leader.ended === undefined) leader = { ...leader, ended: e.at }
          leader = undefined
        } else if (e.who === "judge") {
          if (judge && judge.ended === undefined) judge = { ...judge, ended: e.at }
          judge = undefined
        } else if (e.n !== undefined) {
          const cur = ensureTask(e.n)
          if (e.who === "check") {
            if (cur.check && cur.check.ended === undefined) cur.check = { ...cur.check, ended: e.at }
          } else {
            if (cur.run && cur.run.ended === undefined) cur.run = { ...cur.run, ended: e.at }
            cur.state = "waiting"
          }
        }
        break
      case "judge":
        state = "judging"
        openWait = { open: false }
        judge = { server: e.server ?? "", thread: "", link: "", model: e.model ?? "", started: e.at }
        break
      case "back": {
        if (judge && judge.ended === undefined) judge = { ...judge, ended: e.at }
        judge = undefined
        short = undefined
        state = "working"
        const cause = inferCause(e)
        lastBackCause = cause
        if (cause === "merge") merges++
        else round++
        break
      }
      case "passed":
        if (judge && judge.ended === undefined) judge = { ...judge, ended: e.at }
        short = undefined
        state = "push?"
        break
      case "pushing":
        state = "pushing"
        pushed = e.at
        openWait = { open: false }
        break
      case "delivered":
        closeAllRuns(e.at)
        state = "delivered"
        ended = e.at
        openWait = { open: false }
        break
      case "stopped":
        closeAllRuns(e.at)
        state = "stopped"
        ended = e.at
        openWait = { open: false }
        break
      case "stuck":
        closeAllRuns(e.at)
        state = "stuck"
        openWait = { open: false }
        break
      case "paused":
        before = state
        state = "paused"
        break
      case "resumed":
        state = before ?? "working"
        before = undefined
        openWait = { open: false }
        break
      case "waits":
        openWait = {
          open: true,
          ...(isWaitCause(e.cause) && { cause: e.cause }),
          at: e.at,
          ...(e.why && { why: e.why }),
        }
        break
      case "on":
        openWait = { open: false }
        break
      case "added":
        break
    }
  }

  const qTasks = tasks.filter(x => x.quest === q.id).sort((a, b) => a.n - b.n)
  const visibleTasks: Task[] = []
  const seenNs = new Set<number>()

  if (hasPlanNow) {
    for (let i = 0; i < qTasks.length; i++) {
      const orig = qTasks[i]!
      const evState = taskState.get(orig.n)
      if (orig.role === "repair" && !evState?.seenInEvents) continue
      seenNs.add(orig.n)
      visibleTasks.push({
        id: orig.id,
        quest: orig.quest,
        n: orig.n,
        title: orig.title,
        brief: orig.brief,
        ...(orig.role && { role: orig.role }),
        ...(orig.model && { model: orig.model }),
        ...(orig.files && { files: [...orig.files] }),
        after: [...orig.after],
        ...(orig.held && { held: orig.held.map(h => ({ ...h })) }),
        state: evState?.state ?? "waiting",
        tries: evState?.tries ?? 0,
        ...(evState?.run && { run: evState.run }),
        ...(evState?.check && { check: evState.check }),
      })
    }
    for (const [n, evState] of taskState) {
      if (seenNs.has(n)) continue
      visibleTasks.push({
        id: `${q.id}-t-${n}`,
        quest: q.id,
        n,
        title: `Task ${n}`,
        brief: "",
        role: lastBackCause !== undefined || round > 1 ? "repair" : "builder",
        after: [],
        state: evState.state,
        tries: evState.tries,
        ...(evState.run && { run: evState.run }),
        ...(evState.check && { check: evState.check }),
      })
    }
    visibleTasks.sort((a, b) => a.n - b.n)
  }

  const openRuns: OpenRun[] = []
  if (leader && leader.ended === undefined) {
    openRuns.push({ who: "leader", started: leader.started, model: leader.model, server: leader.server })
  }
  for (let i = 0; i < visibleTasks.length; i++) {
    const tk = visibleTasks[i]!
    if (tk.run && tk.run.ended === undefined) {
      openRuns.push({ who: "task", n: tk.n, started: tk.run.started, model: tk.run.model, server: tk.run.server })
    }
    if (tk.check && tk.check.ended === undefined) {
      openRuns.push({ who: "check", n: tk.n, started: tk.check.started, model: tk.check.model, server: tk.check.server })
    }
  }
  if (judge && judge.ended === undefined) {
    openRuns.push({ who: "judge", started: judge.started, model: judge.model, server: judge.server })
  }

  const behind = openWait.open && openWait.cause === "quest" ? parseBehindFromWhy(openWait.why) : undefined

  const rebuiltQuest: Quest = {
    id: q.id,
    n: q.n,
    project: q.project,
    title: q.title,
    goal: q.goal,
    state,
    ...(before && { before }),
    round,
    ...(merges > 0 && { merges }),
    ...(hasPlanNow && q.plan && { plan: q.plan }),
    ...(hasPlanNow && q.files && { files: [...q.files] }),
    ...(leader && { leader }),
    ...(judge && { judge }),
    ...(short && { short }),
    ...(pushed !== undefined && { pushed }),
    ...(ended !== undefined && { ended }),
    ...(behind && { behind }),
    ...(q.after && { after: [...q.after] }),
    ...(q.anyway && { anyway: q.anyway }),
    at: q.at,
    events,
  }

  const stage = stageOfState(rebuiltQuest, visibleTasks, lastBackCause)

  return {
    quest: rebuiltQuest,
    tasks: visibleTasks,
    openRuns,
    openWait,
    lastBackCause,
    stage,
    plannedAt,
    replanned: plannedCount > 1,
  }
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

function toQuantileTable(items: readonly EtaSample[], pts = 12): Float64Array {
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

function tableQuantile(t: Float64Array, p: number): number {
  const n = t.length
  if (!n) return 0
  if (n === 1) return t[0]!
  const pos = Math.max(0, Math.min(n - 1, p * n - 0.5))
  const lo = Math.floor(pos)
  const hi = Math.min(n - 1, Math.ceil(pos))
  return lo === hi ? t[lo]! : interpPositive(t[lo]!, t[hi]!, pos - lo)
}

/** Conditional remaining minutes given `elapsed` minutes already spent in a step (`E[T - e | T > e]`). */
function condRemaining(table: Float64Array, scale: number, elapsed: number, p: number): number {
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

// --- Cached single-pass extraction of delivered quest facts ---

const factsCache = new WeakMap<Quest, { tasksLen: number; evLen: number; facts: QuestFacts }>()

function extractFacts(q: Quest, qt: readonly Task[]): QuestFacts {
  const evLen = q.events?.length ?? 0
  const hit = factsCache.get(q)
  if (hit && hit.tasksLen === qt.length && hit.evLen === evLen) return hit.facts

  const end = Math.max(q.at, q.ended ?? q.at)
  const timeline = buildWorkTimeline(q, qt, end)
  const fullWorkMs = workMsInRange(timeline, q.at, end)
  const workMinutes = fullWorkMs / MINUTE
  const rawEvs = q.events ?? []
  const evs = isSortedEvents(rawEvs) ? rawEvs : [...rawEvs].sort((a, b) => a.at - b.at)
  const full = beginsWithPosted(q)

  const runs: FastRun[] = []
  const open = new Map<string, FastRun>()
  const keyOf = (who: FastRun["who"], n?: number) => n === undefined ? who : `${who}:${n}`
  const closeRun = (k: string, at: number) => {
    const cur = open.get(k)
    if (cur && cur.ended === undefined) { cur.ended = at; open.delete(k) }
  }
  const closeAll = (at: number) => {
    for (const cur of open.values()) if (cur.ended === undefined) cur.ended = at
    open.clear()
  }
  const startRun = (who: FastRun["who"], server: string | undefined, model: string | undefined, started: number, n?: number, short?: boolean) => {
    const k = keyOf(who, n)
    closeRun(k, started)
    const entry: FastRun = { who, ...(n !== undefined && { n }), server: server ?? "", ...(model && { model }), started, ...(short && { short }) }
    runs.push(entry)
    open.set(k, entry)
  }

  let plannedAt: number | undefined
  let workMinutesAtFirstJudge: number | undefined
  const fromJudgeAnyRem: number[] = []
  const fromRepairFaultRem: number[] = []
  const fromRepairJoinRem: number[] = []
  const workMinutesAtPushing: number[] = []
  const roundOutcomes: { round: number; hadAnother: boolean }[] = []
  let roundNum = 1
  let nextJudgeIsShort = false
  let lastPushAt: number | undefined
  let pushReverted = false

  for (let i = 0; i < evs.length; i++) {
    const e = evs[i]!
    switch (e.what) {
      case "leader":
        startRun("leader", e.server, e.model, e.at)
        break
      case "planned":
        closeRun("leader", e.at)
        if (plannedAt === undefined) plannedAt = e.at
        break
      case "begun":
        if (e.n !== undefined) startRun("task", e.server, e.model, e.at, e.n)
        break
      case "check":
        if (e.n !== undefined) {
          closeRun(keyOf("task", e.n), e.at)
          startRun("check", e.server, e.model, e.at, e.n)
        }
        break
      case "done":
        if (e.n !== undefined) {
          closeRun(keyOf("task", e.n), e.at)
          closeRun(keyOf("check", e.n), e.at)
        }
        break
      case "again":
        if (e.who === "judge") {
          closeRun("judge", e.at)
          if (lastPushAt !== undefined) pushReverted = true
          nextJudgeIsShort = inferCause(e) === "merge" && e.from === "clean"
        } else if (e.who === "leader") {
          closeRun("leader", e.at)
        } else if (e.n !== undefined) {
          closeRun(keyOf("task", e.n), e.at)
          closeRun(keyOf("check", e.n), e.at)
        }
        break
      case "lost":
        if (e.who === "leader") closeRun("leader", e.at)
        else if (e.who === "judge") closeRun("judge", e.at)
        else if (e.n !== undefined) {
          closeRun(keyOf(e.who === "check" ? "check" : "task", e.n), e.at)
        }
        break
      case "judge": {
        const isShort = nextJudgeIsShort
        nextJudgeIsShort = false
        if (lastPushAt !== undefined) pushReverted = true
        startRun("judge", e.server, e.model, e.at, undefined, isShort)
        if (!isShort) {
          const workBefore = workMsInRange(timeline, q.at, e.at) / MINUTE
          const rem = Math.max(0.5, workMinutes - workBefore)
          if (workMinutesAtFirstJudge === undefined) workMinutesAtFirstJudge = workBefore
          fromJudgeAnyRem.push(rem)
        }
        break
      }
      case "back": {
        closeRun("judge", e.at)
        if (lastPushAt !== undefined) pushReverted = true
        nextJudgeIsShort = false
        const cause = inferCause(e)
        const rem = Math.max(0.5, workMsInRange(timeline, e.at, end) / MINUTE)
        if (cause === "merge") {
          fromRepairJoinRem.push(rem)
        } else {
          fromRepairFaultRem.push(rem)
          roundOutcomes.push({ round: roundNum, hadAnother: true })
          roundNum++
        }
        break
      }
      case "passed":
        closeRun("judge", e.at)
        roundOutcomes.push({ round: roundNum, hadAnother: false })
        nextJudgeIsShort = false
        break
      case "pushing":
        lastPushAt = e.at
        pushReverted = false
        workMinutesAtPushing.push(workMsInRange(timeline, q.at, e.at) / MINUTE)
        break
      case "delivered":
      case "stopped":
      case "stuck":
        closeAll(e.at)
        break
    }
  }
  closeAll(end)

  // Supplement runs from stored doc runs when events were absent or partial.
  const addDocRun = (who: FastRun["who"], r: Run | undefined, n?: number) => {
    if (!r) return
    const matched = runs.some(x =>
      x.who === who && x.n === n
      && x.started <= (r.ended ?? end) + 5_000
      && (x.ended ?? end) >= r.started - 5_000,
    )
    if (!matched) {
      runs.push({ who, ...(n !== undefined && { n }), server: r.server, ...(r.model && { model: r.model }), started: r.started, ended: r.ended ?? end })
    }
  }
  addDocRun("leader", q.leader)
  for (let i = 0; i < qt.length; i++) {
    const t = qt[i]!
    addDocRun("task", t.run, t.n)
    addDocRun("check", t.check, t.n)
  }
  if (q.short?.by && q.short.by.thread !== q.judge?.thread) addDocRun("judge", q.short.by)
  addDocRun("judge", q.judge)

  let liveMinutes: number | undefined
  if (lastPushAt !== undefined && !pushReverted) {
    liveMinutes = Math.max(0.1, (end - lastPushAt) / MINUTE)
  } else if (q.pushed !== undefined && q.state === "delivered") {
    liveMinutes = Math.max(0.1, (end - q.pushed) / MINUTE)
  }

  let origTasks = 0
  const fileSet = new Set<string>(q.files ?? [])
  for (let i = 0; i < qt.length; i++) {
    const t = qt[i]!
    if (t.role !== "repair") origTasks++
    if (t.files) for (let j = 0; j < t.files.length; j++) fileSet.add(t.files[j]!)
  }

  const facts: QuestFacts = {
    workMinutes,
    ...(plannedAt !== undefined && {
      planMinutes: Math.max(0.2, workMsInRange(timeline, q.at, plannedAt) / MINUTE),
      postPlanMinutes: Math.max(0.5, workMsInRange(timeline, plannedAt, end) / MINUTE),
    }),
    ...(workMinutesAtFirstJudge !== undefined && { workMinutesAtFirstJudge }),
    fromJudgeAnyRem,
    fromRepairFaultRem,
    fromRepairJoinRem,
    workMinutesAtPushing,
    ...(liveMinutes !== undefined && { liveMinutes }),
    runs,
    roundOutcomes,
    full,
    hard: q.plan?.hard ?? 3,
    origTasks: Math.max(1, origTasks),
    fileCount: fileSet.size,
  }
  if (q.state === "delivered" || q.state === "stopped") {
    factsCache.set(q, { tasksLen: qt.length, evLen, facts })
  }
  return facts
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

function inferLastBackInfo(q: Pick<Quest, "events">, now: number, overrideCause?: Cause): { cause?: Cause; at?: number } {
  const evs = q.events ?? []
  for (let i = evs.length - 1; i >= 0; i--) {
    const e = evs[i]!
    if (e.at > now) continue
    if (e.what === "back") return { cause: overrideCause ?? inferCause(e), at: e.at }
    if (e.what === "planned" || e.what === "posted" || e.what === "passed") break
  }
  return overrideCause !== undefined ? { cause: overrideCause } : {}
}

function computeTaskCritPath(
  open: readonly Task[],
  model: EtaModel,
  hardMult: number,
  now: number,
  slots: number,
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
    const planElapsed = useElapsed && q.leader && !q.leader.ended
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

  const { bLo, bMid, bHi } = computeTaskCritPath(open, model, hardMult, now, slots)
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
