/** Shared constants, types, and small pure helpers for the quest time estimator. */
import type { Cause } from "../history.ts"
import type { Quest, QuestState, Task, WaitCause } from "../types.ts"

export const MIN_FORECAST_QUESTS = 5
export const MIN_GLANCE_ETA_QUESTS = 4
export const MAX_HISTORY_QUESTS = 60
/** One clock step for every place that shows an estimate, so they all say the same. */
export const ETA_STEP_MS = 30_000

export const MINUTE = 60_000
/** The share of past go-lives that the upper end of going live covers. */
export const LIVE_HI_P = 0.95
/** How far into the future a time stamp may be and still count as happened (server clocks differ a little). */
export const CLOCK_SLACK_MS = 30_000
export const RANK_DECAY = 0.90
export const LEGACY_WEIGHT = 0.35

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
  estimationVersion?: Forecast["estimationVersion"]
  /** Minutes already charged outside this quest for concurrent blockers. */
  admission?: import("./schedule.ts").Admission
  retryUntil?: number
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
  estimationVersion?: "baseline" | "corrected"
  /** Total concurrent turns, or current additional worker capacity from dispatch. */
  slots?: number
  freeSlots?: number
  project?: string
  count: number
  chosen: WayId
  model: EtaModel
  openQuests: readonly Quest[]
  openTasksByQuest: ReadonlyMap<string, readonly Task[]>
  estimationVersion?: "baseline" | "corrected"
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

export type TimelineSeg = {
  a: number
  b: number
  work: boolean
  ownerOrLimitOrQuest: boolean
}

export type Interval = [number, number]

export type FastRun = {
  who: "leader" | "task" | "check" | "judge"
  n?: number
  server: string
  model?: string
  started: number
  ended?: number
  short?: boolean
}

export type QuestFacts = {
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

export const EMPTY_TABLE = new Float64Array(0)
export const DEFAULT_LIVE_TABLE = new Float64Array([0.3])
export const DEFAULT_SHORT_TABLE = new Float64Array([1.5, 2.5, 4.0])
export const DEFAULT_PLAN_TABLE = new Float64Array([2, 4, 7])

export const hardMultOf = (hard: number, useFeatures: boolean): number =>
  !useFeatures ? 1.0 : hard <= 1 ? 0.45 : hard === 2 ? 0.85 : hard === 3 ? 1.0 : hard === 4 ? 1.15 : 1.35

export const isWaitCause = (x: unknown): x is WaitCause =>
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

export function openWaitOf(q: Pick<Quest, "events">): OpenWait {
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
