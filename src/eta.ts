/**
 * Pure quest time estimator built from workspace history.
 * Reconstructs past quest states without future leakage (`asOf`), learns shrunk
 * recency-weighted durations and round probabilities from finished quests, calibrates
 * prediction intervals from walk-forward replay ratios, and picks the sharpest honest way.
 * Imports only types and src/history.ts; runs on the server, in the browser, and on the CLI.
 */
import { inferCause, type Cause } from "./history.ts"
import type { Happened, Quest, QuestState, Role, Run, Task, WaitCause } from "./types.ts"

export const MIN_FORECAST_QUESTS = 5
export const MIN_SELECT_QUESTS = 8
export const MAX_HISTORY_QUESTS = 60

export type EtaStepId = "plan" | "build" | "check" | "judge" | "live"
export type EtaStage = "plan" | "build" | "repair" | "judge" | "short" | "live"
export type TaskKind = "normal" | "repair" | "join"

export type WayId =
  | "median"
  | "size"
  | "parts-eq"
  | "parts-r90"
  | "parts-r80"
  | "mc-r90"
  | "mc-r80"

export const WAY_IDS: readonly WayId[] = [
  "median",
  "size",
  "parts-eq",
  "parts-r90",
  "parts-r80",
  "mc-r90",
  "mc-r80",
]

export const WAY_LABELS: Record<WayId, string> = {
  median: "All-quest median",
  size: "Like-sized quests",
  "parts-eq": "Parts chain (equal)",
  "parts-r90": "Parts chain (recent 0.90)",
  "parts-r80": "Parts chain (recent 0.80)",
  "mc-r90": "Monte Carlo (recent 0.90)",
  "mc-r80": "Monte Carlo (recent 0.80)",
}

export const DEFAULT_WAY: WayId = "parts-r90"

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

export type RawEstimate = {
  questMin: number
  step: EtaStepId
  stepMin: number
  stage: EtaStage
}

export type CalibratedEstimate = {
  lowMs: number
  middleMs: number
  highMs: number
  step: EtaStepId
  stepMiddleMs: number
  stepHighMs: number
  stage: EtaStage
  way: WayId
}

type WeightedVal = { v: number; w: number }

type SortedDist = {
  vs: Float64Array
  cumW: Float64Array
  totW: number
  med: number
  nEff: number
}

type CalibBand = {
  qLow: number
  qMid: number
  qHigh: number
  nEff: number
}

type Calibration = {
  all: CalibBand
  byStage: Partial<Record<EtaStage, CalibBand>>
  stepAll: CalibBand
  byStep: Partial<Record<EtaStepId, CalibBand>>
}

type TimelineSeg = {
  a: number
  b: number
  work: boolean
  ownerOrLimitOrQuest: boolean
}

type TaskSample = {
  min: number
  checkMin: number
  role: Role
  model: string
  kind: TaskKind
  files: number
  retried: boolean
}

type JudgeSample = {
  min: number
  model: string
  short: boolean
  round: number
}

type RoundOutcome = {
  round: number
  hadFaultBack: boolean
  isSmall: boolean
  hard: number
}

type ReplayMoment = {
  at: number
  kind: "posted" | "planned" | "done" | "judge" | "back" | "passed"
  stage: EtaStage
  step: EtaStepId
  actualRemMin: number
  actualStepRemMin: number
  elapsedWorkMin: number
  snap: AsOfResult
}

type QuestRecord = {
  id: string
  n: number
  project: string
  at: number
  ended: number
  totalWorkMin: number
  planMin: number
  postPlanMin: number
  liveMin: number
  hard: number
  taskCount: number
  fileCount: number
  buildOverhead: number
  tasks: TaskSample[]
  judgeRuns: JudgeSample[]
  roundOutcomes: RoundOutcome[]
  fromFirstJudgeRem?: number
  fromJudgeRem: number[]
  fromRepairFaultRem: number[]
  fromRepairJoinRem: number[]
  fromShortRem: number[]
  fromPassedRem: number[]
  joinBacks: number
  faultBacks: number
  moments?: ReplayMoment[]
  timeline: TimelineSeg[]
  rawMoments: { at: number; kind: ReplayMoment["kind"] }[]
  plannedAt?: number
  lastTaskDoneAt: number
}

type PartsStats = {
  totalWork: SortedDist
  planDurs: SortedDist
  postPlanDurs: SortedDist
  liveDurs: SortedDist
  taskAll: SortedDist
  taskByKind: Record<TaskKind, SortedDist>
  taskByRole: Partial<Record<Role, SortedDist>>
  taskByModel: Map<string, SortedDist>
  checkDurs: SortedDist
  judgeDurs: SortedDist
  shortDurs: SortedDist
  fromFirstJudgeRem: SortedDist
  fromJudgeRem: SortedDist
  fromRepairFaultRem: SortedDist
  fromRepairJoinRem: SortedDist
  fromShortRem: SortedDist
  fromPassedRem: SortedDist
  repairCycleDurs: SortedDist
  joinCycleDurs: SortedDist
  buildOverhead: number
  pRetry: number
  pFaultSmall: number
  pFaultMulti: number
  pFaultByRound: Map<number, { yes: number; tot: number }>
  pJoin: number
  sizeEntries: { workMin: number; hard: number; taskCount: number; fileCount: number; w: number }[]
}

type TrainedWay = {
  way: WayId
  stats: PartsStats
  calib: Calibration
  score: number
}

export type Forecast = {
  project?: string
  count: number
  chosen: WayId
  wayScores: Record<WayId, number>
  ways: Record<WayId, TrainedWay>
  openQuests: readonly Quest[]
  openTasksByQuest: ReadonlyMap<string, readonly Task[]>
}

const MINUTE = 60_000
const MIN_PRED_MIN = 0.5
const MIN_LIVE_MIN = 0.1
const ALL_STAGES: readonly EtaStage[] = ["plan", "build", "repair", "judge", "short", "live"]
const ALL_STEPS: readonly EtaStepId[] = ["plan", "build", "check", "judge", "live"]
const EMPTY_DIST: SortedDist = { vs: new Float64Array(0), cumW: new Float64Array(0), totW: 0, med: 0, nEff: 0 }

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

// --- Working-time timeline (A3: excludes owner, model limit, and quest waits; includes server waits and getting ready) ---

function buildWorkTimeline(
  q: Pick<Quest, "at" | "ended" | "state" | "before" | "pushed" | "events">,
  tasks: readonly Task[],
  end: number,
): TimelineSeg[] {
  const start = q.at
  if (end <= start) return []
  const rawEvents = [...(q.events ?? [])].sort((a, b) => a.at - b.at)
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

// --- Zero-allocation SortedDist math (O(log N) quantiles, survival & draws) ---

function makeDist(items: readonly WeightedVal[]): SortedDist {
  const n = items.length
  if (!n) return EMPTY_DIST
  const s = n === 1 ? items : [...items].sort((a, b) => a.v - b.v)
  const vs = new Float64Array(n)
  const cumW = new Float64Array(n)
  let totW = 0
  let sumW2 = 0
  for (let i = 0; i < n; i++) {
    const it = s[i]!
    const w = it.w > 0 ? it.w : 0
    vs[i] = it.v
    totW += w
    sumW2 += w * w
    cumW[i] = totW
  }
  const nEff = sumW2 > 0 ? (totW * totW) / sumW2 : 0
  const d: SortedDist = { vs, cumW, totW, med: 0, nEff }
  d.med = distQuantile(d, 0.5)
  return d
}

function distQuantileSlice(d: SortedDist, p: number, startIdx: number): number {
  const n = d.vs.length
  const len = n - startIdx
  if (len <= 0) return 0
  if (len === 1) return d.vs[startIdx]!
  const baseW = startIdx > 0 ? d.cumW[startIdx - 1]! : 0
  const tot = d.totW - baseW
  if (tot <= 0) return d.vs[startIdx + Math.floor(len / 2)]!
  const q = Math.max(0, Math.min(1, p))
  const target = q * tot

  let lo = startIdx
  let hi = n - 1
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    const prev = mid > startIdx ? d.cumW[mid - 1]! - baseW : 0
    const cur = d.cumW[mid]! - baseW
    if (0.5 * (prev + cur) >= target) hi = mid
    else lo = mid + 1
  }
  if (lo === startIdx) return d.vs[startIdx]!
  const prevPrev = lo - 1 > startIdx ? d.cumW[lo - 2]! - baseW : 0
  const prevCur = d.cumW[lo - 1]! - baseW
  const cur = d.cumW[lo]! - baseW
  const pm = 0.5 * (prevPrev + prevCur)
  const cm = 0.5 * (prevCur + cur)
  const frac = cm > pm ? Math.max(0, Math.min(1, (target - pm) / (cm - pm))) : 0
  const a = d.vs[lo - 1]!
  const b = d.vs[lo]!
  if (a > 0 && b > 0) return Math.exp(Math.log(a) + (Math.log(b) - Math.log(a)) * frac)
  return a + (b - a) * frac
}

function distQuantile(d: SortedDist, p: number): number {
  return distQuantileSlice(d, p, 0)
}

function firstAbove(vs: Float64Array, threshold: number): number {
  let lo = 0
  let hi = vs.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (vs[mid]! > threshold) hi = mid
    else lo = mid + 1
  }
  return lo
}

/** Empirical Bayes shrinkage in log space; never trusts a single sample. */
function shrunkMedian(sub: SortedDist | undefined, parentMed: number, priorK = 4, floor = MIN_PRED_MIN): number {
  const safeParent = Math.max(floor, parentMed)
  if (!sub || sub.vs.length < 2 || sub.nEff < 1.5) return safeParent
  const subMed = Math.max(floor, sub.med)
  const alpha = sub.nEff / (sub.nEff + priorK)
  return Math.exp(alpha * Math.log(subMed) + (1 - alpha) * Math.log(safeParent))
}

/** Conditional remaining duration given `elapsed` minutes already spent, never <= 0. */
function distCondRemaining(d: SortedDist, elapsed: number, p: number, scale = 1, floor = MIN_PRED_MIN): number {
  const n = d.vs.length
  if (!n) return Math.max(floor, elapsed * 0.3 + 2)
  if (elapsed <= 0.1) return Math.max(floor, distQuantile(d, p) * scale)
  const thresh = (elapsed + Math.min(0.25, floor)) / Math.max(0.1, scale)
  const idx = firstAbove(d.vs, thresh)
  if (n - idx >= 2) {
    return Math.max(floor, distQuantileSlice(d, p, idx) * scale - elapsed)
  }
  const med = Math.max(floor, d.med * scale)
  const base = Math.max(med * 0.35, elapsed * 0.28, floor)
  if (p <= 0.25) return Math.max(floor, base * 0.55)
  if (p >= 0.75) return Math.max(base * 1.4, med * 0.85, elapsed * 0.55)
  return base
}

/** Deterministic PRNG (Mulberry32) so every surface gets identical Monte Carlo numbers. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function distDrawSlice(d: SortedDist, startIdx: number, rng: () => number, fallback: number): number {
  const n = d.vs.length
  const len = n - startIdx
  if (len <= 0) return fallback
  if (len === 1) return d.vs[startIdx]!
  const baseW = startIdx > 0 ? d.cumW[startIdx - 1]! : 0
  const tot = d.totW - baseW
  if (tot <= 0) return d.vs[startIdx + Math.floor(rng() * len)]!
  const target = baseW + rng() * tot
  let lo = startIdx
  let hi = n - 1
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (d.cumW[mid]! >= target) hi = mid
    else lo = mid + 1
  }
  return d.vs[lo]!
}

function distDrawCond(d: SortedDist, elapsed: number, scale: number, rng: () => number, fallback: number, floor = MIN_PRED_MIN): number {
  const n = d.vs.length
  if (!n) return Math.max(floor, fallback)
  if (elapsed <= 0.1) return Math.max(floor, distDrawSlice(d, 0, rng, fallback) * scale)
  const thresh = (elapsed + Math.min(0.25, floor)) / Math.max(0.1, scale)
  const idx = firstAbove(d.vs, thresh)
  if (n - idx >= 2) {
    return Math.max(floor, distDrawSlice(d, idx, rng, fallback) * scale - elapsed)
  }
  const med = Math.max(floor, d.med * scale)
  const base = Math.max(med * 0.35, elapsed * 0.28, floor)
  const u = Math.max(0.05, Math.min(0.95, rng()))
  return Math.max(floor, base * (-Math.log(1 - u) / Math.LN2))
}

// --- Flat-array topological DAG for fast critical path (shared by parts and Monte Carlo) ---

type FlatDag = {
  n: number
  deps: number[][]
  topo: Int32Array
}

function buildFlatDag(open: readonly Task[]): FlatDag {
  const n = open.length
  const idxByN = new Map<number, number>()
  for (let i = 0; i < n; i++) idxByN.set(open[i]!.n, i)

  const deps: number[][] = new Array(n)
  const indeg = new Int32Array(n)
  const adj: number[][] = Array.from({ length: n }, () => [])

  for (let i = 0; i < n; i++) {
    const t = open[i]!
    const d: number[] = []
    for (let j = 0; j < t.after.length; j++) {
      const k = idxByN.get(t.after[j]!)
      if (k !== undefined && k !== i && !d.includes(k)) {
        d.push(k)
        adj[k]!.push(i)
        indeg[i]!++
      }
    }
    if (t.held?.length) {
      for (let j = 0; j < t.held.length; j++) {
        const k = idxByN.get(t.held[j]!.n)
        if (k !== undefined && k !== i && !d.includes(k)) {
          d.push(k)
          adj[k]!.push(i)
          indeg[i]!++
        }
      }
    }
    deps[i] = d
  }

  const topo = new Int32Array(n)
  let head = 0
  let tail = 0
  for (let i = 0; i < n; i++) if (indeg[i] === 0) topo[tail++] = i
  while (head < tail) {
    const u = topo[head++]!
    const nexts = adj[u]!
    for (let i = 0; i < nexts.length; i++) {
      const v = nexts[i]!
      if (--indeg[v]! === 0) topo[tail++] = v
    }
  }
  // Cycle fallback: append any remaining nodes in index order.
  if (tail < n) {
    for (let i = 0; i < n; i++) if (indeg[i]! > 0) topo[tail++] = i
  }
  return { n, deps, topo }
}

function evalFlatDag(dag: FlatDag, durs: Float64Array, chainBuf: Float64Array, slots = 2): number {
  const { n, deps, topo } = dag
  let maxChain = 0
  let totalSum = 0
  for (let i = 0; i < n; i++) {
    const k = topo[i]!
    const ds = deps[k]!
    let best = 0
    for (let j = 0; j < ds.length; j++) {
      const v = chainBuf[ds[j]!]!
      if (v > best) best = v
    }
    const d = durs[k]!
    const val = d + best
    chainBuf[k] = val
    if (val > maxChain) maxChain = val
    totalSum += d
  }
  return Math.max(maxChain, totalSum / Math.max(1, slots))
}

// --- Pre-extracting QuestRecords (cached per immutable delivered quest) ---

const recordCache = new WeakMap<Quest, { tasksLen: number; evLen: number; rec: QuestRecord }>()

function classifyTaskKind(t: Task, lastBackCause?: Cause): TaskKind {
  if (t.role !== "repair") return "normal"
  if (/bring it together|what others changed|\bjoin\b/i.test(t.title)) return "join"
  if (lastBackCause === "merge") return "join"
  return "repair"
}

function extractQuestRecord(q: Quest, qt: readonly Task[]): QuestRecord {
  const evLen = q.events?.length ?? 0
  const hit = recordCache.get(q)
  if (hit && hit.tasksLen === qt.length && hit.evLen === evLen) return hit.rec

  const end = Math.max(q.at, q.ended ?? q.at)
  const timeline = buildWorkTimeline(q, qt, end)
  const totalWorkMin = Math.max(MIN_PRED_MIN, workMsInRange(timeline, q.at, end) / MINUTE)

  const evs = [...(q.events ?? [])].sort((a, b) => a.at - b.at)
  const taskByN = new Map(qt.map(t => [t.n, t]))

  let plannedAt: number | undefined
  let lastPushingAt: number | undefined
  let lastBackCause: Cause | undefined
  let joinBacks = 0
  let faultBacks = 0

  const taskRunStart = new Map<number, { started: number; model: string }>()
  const taskCheckStart = new Map<number, number>()
  const taskWorkMs = new Map<number, number>()
  const taskCheckMs = new Map<number, number>()
  const taskKindByN = new Map<number, TaskKind>()
  const taskModelByN = new Map<number, string>()
  const taskRetried = new Set<number>()

  const judgeRuns: JudgeSample[] = []
  let openJudge: { started: number; model: string; short: boolean; round: number } | undefined
  let nextJudgeShort = false
  let curRound = 1
  const roundOutcomes: RoundOutcome[] = []

  let fromFirstJudgeRem: number | undefined
  const fromJudgeRem: number[] = []
  const fromRepairFaultRem: number[] = []
  const fromRepairJoinRem: number[] = []
  const fromShortRem: number[] = []
  const fromPassedRem: number[] = []

  const origTasks = qt.filter(t => t.role !== "repair")
  const isSmall = origTasks.length <= 1
  const hard = q.plan?.hard ?? 3

  let lastTaskDoneAt = q.at
  let firstJudgeAt: number | undefined
  let lastPassedAt: number | undefined

  const rawMoments: { at: number; kind: ReplayMoment["kind"] }[] = []

  for (let i = 0; i < evs.length; i++) {
    const e = evs[i]!
    switch (e.what) {
      case "posted":
        if (!rawMoments.some(m => m.kind === "posted")) rawMoments.push({ at: e.at, kind: "posted" })
        break
      case "planned":
        if (plannedAt === undefined) plannedAt = e.at
        rawMoments.push({ at: e.at, kind: "planned" })
        break
      case "begun":
        if (e.n !== undefined) {
          const td = taskByN.get(e.n)
          if (!taskKindByN.has(e.n)) {
            taskKindByN.set(e.n, td ? classifyTaskKind(td, lastBackCause) : (lastBackCause === "merge" ? "join" : lastBackCause ? "repair" : "normal"))
          }
          const mod = normalizeModel(e.model ?? td?.run?.model ?? td?.model)
          if (mod) taskModelByN.set(e.n, mod)
          taskRunStart.set(e.n, { started: e.at, model: mod })
        }
        break
      case "check":
        if (e.n !== undefined) {
          const r = taskRunStart.get(e.n)
          if (r) {
            taskWorkMs.set(e.n, (taskWorkMs.get(e.n) ?? 0) + Math.max(0, e.at - r.started))
            taskRunStart.delete(e.n)
          }
          taskCheckStart.set(e.n, e.at)
        }
        break
      case "done":
        if (e.n !== undefined) {
          const r = taskRunStart.get(e.n)
          if (r) {
            taskWorkMs.set(e.n, (taskWorkMs.get(e.n) ?? 0) + Math.max(0, e.at - r.started))
            taskRunStart.delete(e.n)
          }
          const c = taskCheckStart.get(e.n)
          if (c !== undefined) {
            taskCheckMs.set(e.n, (taskCheckMs.get(e.n) ?? 0) + Math.max(0, e.at - c))
            taskCheckStart.delete(e.n)
          }
          lastTaskDoneAt = e.at
          rawMoments.push({ at: e.at, kind: "done" })
        }
        break
      case "again":
        if (e.who === "judge") {
          if (openJudge) {
            const min = Math.max(0, e.at - openJudge.started) / MINUTE
            if (min > 0.1) judgeRuns.push({ min, model: openJudge.model, short: openJudge.short, round: openJudge.round })
            openJudge = undefined
          }
          nextJudgeShort = inferCause(e) === "merge" && e.from === "clean"
        } else if (e.n !== undefined) {
          taskRetried.add(e.n)
          const r = taskRunStart.get(e.n)
          if (r) {
            taskWorkMs.set(e.n, (taskWorkMs.get(e.n) ?? 0) + Math.max(0, e.at - r.started))
            taskRunStart.delete(e.n)
          }
          const c = taskCheckStart.get(e.n)
          if (c !== undefined) {
            taskCheckMs.set(e.n, (taskCheckMs.get(e.n) ?? 0) + Math.max(0, e.at - c))
            taskCheckStart.delete(e.n)
          }
        }
        break
      case "lost":
        if (e.who === "judge") {
          openJudge = undefined
        } else if (e.n !== undefined) {
          taskRunStart.delete(e.n)
          taskCheckStart.delete(e.n)
        }
        break
      case "judge": {
        const isShort = nextJudgeShort
        openJudge = { started: e.at, model: normalizeModel(e.model), short: isShort, round: curRound }
        nextJudgeShort = false
        const remMin = Math.max(0.2, workMsInRange(timeline, e.at, end) / MINUTE)
        if (firstJudgeAt === undefined && !isShort) {
          firstJudgeAt = e.at
          fromFirstJudgeRem = remMin
        }
        if (isShort) fromShortRem.push(remMin)
        else fromJudgeRem.push(remMin)
        rawMoments.push({ at: e.at, kind: "judge" })
        break
      }
      case "back": {
        const cause = inferCause(e)
        lastBackCause = cause
        if (openJudge) {
          const min = Math.max(0, e.at - openJudge.started) / MINUTE
          if (min > 0.1) judgeRuns.push({ min, model: openJudge.model, short: openJudge.short, round: openJudge.round })
          openJudge = undefined
        }
        const remMin = Math.max(0.5, workMsInRange(timeline, e.at, end) / MINUTE)
        if (cause === "merge") {
          joinBacks++
          fromRepairJoinRem.push(remMin)
        } else {
          faultBacks++
          fromRepairFaultRem.push(remMin)
          roundOutcomes.push({ round: curRound, hadFaultBack: true, isSmall, hard })
          curRound++
        }
        rawMoments.push({ at: e.at, kind: "back" })
        break
      }
      case "passed": {
        lastPassedAt = e.at
        if (openJudge) {
          const min = Math.max(0, e.at - openJudge.started) / MINUTE
          if (min > 0.1) judgeRuns.push({ min, model: openJudge.model, short: openJudge.short, round: openJudge.round })
          openJudge = undefined
        }
        roundOutcomes.push({ round: curRound, hadFaultBack: false, isSmall, hard })
        fromPassedRem.push(Math.max(MIN_LIVE_MIN, workMsInRange(timeline, e.at, end) / MINUTE))
        rawMoments.push({ at: e.at, kind: "passed" })
        break
      }
      case "pushing":
        lastPushingAt = e.at
        break
      case "delivered":
        if (openJudge) {
          const min = Math.max(0, e.at - openJudge.started) / MINUTE
          if (min > 0.1) judgeRuns.push({ min, model: openJudge.model, short: openJudge.short, round: openJudge.round })
          openJudge = undefined
        }
        break
    }
  }

  const planMin = plannedAt !== undefined
    ? Math.max(0.2, workMsInRange(timeline, q.at, plannedAt) / MINUTE)
    : Math.max(0.5, totalWorkMin * 0.08)

  const postPlanMin = plannedAt !== undefined
    ? Math.max(MIN_PRED_MIN, workMsInRange(timeline, plannedAt, end) / MINUTE)
    : Math.max(MIN_PRED_MIN, totalWorkMin - planMin)

  const liveStart = lastPushingAt ?? q.pushed ?? lastPassedAt
  const liveMin = liveStart !== undefined
    ? Math.max(MIN_LIVE_MIN, workMsInRange(timeline, liveStart, end) / MINUTE)
    : 0.35

  const taskSamples: TaskSample[] = []
  const seenTaskN = new Set<number>()
  let normalTaskSumMin = 0
  for (let i = 0; i < qt.length; i++) {
    const t = qt[i]!
    seenTaskN.add(t.n)
    const wMs = taskWorkMs.get(t.n) ?? (t.run?.ended ? Math.max(0, t.run.ended - t.run.started) : 0)
    const cMs = taskCheckMs.get(t.n) ?? (t.check?.ended ? Math.max(0, t.check.ended - t.check.started) : 0)
    const totalMin = (wMs + cMs) / MINUTE
    if (totalMin <= 0.1) continue
    const kind = taskKindByN.get(t.n) ?? classifyTaskKind(t)
    if (kind === "normal") normalTaskSumMin += totalMin
    taskSamples.push({
      min: totalMin,
      checkMin: cMs / MINUTE,
      role: t.role ?? "builder",
      model: taskModelByN.get(t.n) ?? normalizeModel(t.run?.model ?? t.model),
      kind,
      files: t.files?.length ?? 0,
      retried: taskRetried.has(t.n) || t.tries > 1,
    })
  }
  for (const [n, wMs] of taskWorkMs) {
    if (seenTaskN.has(n)) continue
    const cMs = taskCheckMs.get(n) ?? 0
    const totalMin = (wMs + cMs) / MINUTE
    if (totalMin <= 0.1) continue
    const kind = taskKindByN.get(n) ?? "normal"
    if (kind === "normal") normalTaskSumMin += totalMin
    taskSamples.push({
      min: totalMin,
      checkMin: cMs / MINUTE,
      role: kind === "normal" ? "builder" : "repair",
      model: taskModelByN.get(n) ?? "",
      kind,
      files: 0,
      retried: taskRetried.has(n),
    })
  }

  let buildOverhead = 1.0
  if (plannedAt !== undefined && firstJudgeAt !== undefined && firstJudgeAt > plannedAt && normalTaskSumMin > 1) {
    const buildWindowMin = workMsInRange(timeline, plannedAt, firstJudgeAt) / MINUTE
    buildOverhead = Math.max(0.65, Math.min(2.2, buildWindowMin / normalTaskSumMin))
  }

  const fileSet = new Set<string>(q.files ?? [])
  for (const t of qt) for (const f of t.files ?? []) fileSet.add(f)

  const rec: QuestRecord = {
    id: q.id,
    n: q.n,
    project: q.project,
    at: q.at,
    ended: end,
    totalWorkMin,
    planMin,
    postPlanMin,
    liveMin,
    hard,
    taskCount: Math.max(1, origTasks.length),
    fileCount: fileSet.size,
    buildOverhead,
    tasks: taskSamples,
    judgeRuns,
    roundOutcomes,
    fromFirstJudgeRem,
    fromJudgeRem,
    fromRepairFaultRem,
    fromRepairJoinRem,
    fromShortRem,
    fromPassedRem,
    joinBacks,
    faultBacks,
    timeline,
    rawMoments,
    plannedAt,
    lastTaskDoneAt,
  }
  recordCache.set(q, { tasksLen: qt.length, evLen, rec })
  return rec
}

function ensureMoments(rec: QuestRecord, q: Quest, qt: readonly Task[]): ReplayMoment[] {
  if (rec.moments) return rec.moments
  const evs = [...(q.events ?? [])].sort((a, b) => a.at - b.at)
  const seenMom = new Set<string>()
  const dedupRaw: { at: number; kind: ReplayMoment["kind"] }[] = []
  for (let i = 0; i < rec.rawMoments.length; i++) {
    const rm = rec.rawMoments[i]!
    const key = `${rm.kind}:${rm.at}`
    if (seenMom.has(key)) continue
    seenMom.add(key)
    dedupRaw.push(rm)
  }
  const pickedRaw: { at: number; kind: ReplayMoment["kind"] }[] = []
  const doneMoms = dedupRaw.filter(m => m.kind === "done")
  const judgeMoms = dedupRaw.filter(m => m.kind === "judge")
  const backMoms = dedupRaw.filter(m => m.kind === "back")
  const passedMoms = dedupRaw.filter(m => m.kind === "passed")
  const pickOne = (arr: typeof dedupRaw, idx: number) => { if (idx >= 0 && idx < arr.length) pickedRaw.push(arr[idx]!) }
  const firstPosted = dedupRaw.find(m => m.kind === "posted")
  const firstPlanned = dedupRaw.find(m => m.kind === "planned")
  if (firstPosted) pickedRaw.push(firstPosted)
  if (firstPlanned) pickedRaw.push(firstPlanned)
  if (doneMoms.length) pickOne(doneMoms, Math.floor((doneMoms.length - 1) / 2))
  if (doneMoms.length > 1) pickOne(doneMoms, doneMoms.length - 1)
  if (judgeMoms.length) pickOne(judgeMoms, 0)
  if (judgeMoms.length > 1) pickOne(judgeMoms, judgeMoms.length - 1)
  if (backMoms.length) pickOne(backMoms, 0)
  if (backMoms.length > 1) pickOne(backMoms, backMoms.length - 1)
  if (passedMoms.length) pickOne(passedMoms, 0)
  if (passedMoms.length > 1) pickOne(passedMoms, passedMoms.length - 1)
  pickedRaw.sort((a, b) => a.at - b.at)

  const end = rec.ended
  const moments: ReplayMoment[] = []
  for (let i = 0; i < pickedRaw.length; i++) {
    const rm = pickedRaw[i]!
    const snap = asOf(q, qt, rm.at)
    const elapsedWorkMin = workMsInRange(rec.timeline, q.at, rm.at) / MINUTE
    const actualRemMin = Math.max(MIN_LIVE_MIN, workMsInRange(rec.timeline, rm.at, end) / MINUTE)
    const step = rm.kind === "posted" ? "plan" : stepOfState(snap.quest, snap.tasks)

    let stepEndAt = end
    if (step === "plan") {
      stepEndAt = evs.find(e => e.at > rm.at && e.what === "planned")?.at ?? rec.plannedAt ?? end
    } else if (step === "build" || step === "check") {
      stepEndAt = evs.find(e => e.at > rm.at && (e.what === "judge" || e.what === "passed" || e.what === "delivered"))?.at
        ?? Math.max(rm.at, rec.lastTaskDoneAt)
    } else if (step === "judge") {
      stepEndAt = evs.find(e => e.at > rm.at && (e.what === "passed" || e.what === "back" || e.what === "delivered"))?.at ?? end
    }
    const actualStepRemMin = Math.max(MIN_LIVE_MIN, workMsInRange(rec.timeline, rm.at, Math.max(rm.at, stepEndAt)) / MINUTE)

    moments.push({
      at: rm.at,
      kind: rm.kind,
      stage: snap.stage,
      step,
      actualRemMin,
      actualStepRemMin,
      elapsedWorkMin,
      snap,
    })
  }
  rec.moments = moments
  return moments
}

// --- Learning statistics from QuestRecords with a recency decay ---

function buildPartsStats(records: readonly QuestRecord[], decay: number): PartsStats {
  const n = records.length
  const totalWork: WeightedVal[] = []
  const planDurs: WeightedVal[] = []
  const postPlanDurs: WeightedVal[] = []
  const liveDurs: WeightedVal[] = []
  const taskAll: WeightedVal[] = []
  const taskByKindRaw: Record<TaskKind, WeightedVal[]> = { normal: [], repair: [], join: [] }
  const taskByRoleRaw: Partial<Record<Role, WeightedVal[]>> = {}
  const taskByModelRaw = new Map<string, WeightedVal[]>()
  const checkDurs: WeightedVal[] = []
  const judgeDurs: WeightedVal[] = []
  const shortDurs: WeightedVal[] = []
  const fromFirstJudgeRem: WeightedVal[] = []
  const fromJudgeRem: WeightedVal[] = []
  const fromRepairFaultRem: WeightedVal[] = []
  const fromRepairJoinRem: WeightedVal[] = []
  const fromShortRem: WeightedVal[] = []
  const fromPassedRem: WeightedVal[] = []
  const repairCycleDurs: WeightedVal[] = []
  const joinCycleDurs: WeightedVal[] = []
  const sizeEntries: PartsStats["sizeEntries"] = []

  let retryYes = 0, retryTot = 0
  let smallFaultYes = 0, smallFaultTot = 0
  let multiFaultYes = 0, multiFaultTot = 0
  const pFaultByRound = new Map<number, { yes: number; tot: number }>()
  let joinSumW = 0, joinTotW = 0
  let overheadSum = 0, overheadW = 0

  for (let i = 0; i < n; i++) {
    const r = records[i]!
    const w = decay >= 1 ? 1 : Math.pow(decay, n - 1 - i)
    totalWork.push({ v: r.totalWorkMin, w })
    planDurs.push({ v: r.planMin, w })
    postPlanDurs.push({ v: r.postPlanMin, w })
    liveDurs.push({ v: r.liveMin, w })
    sizeEntries.push({ workMin: r.totalWorkMin, hard: r.hard, taskCount: r.taskCount, fileCount: r.fileCount, w })
    overheadSum += r.buildOverhead * w
    overheadW += w

    if (r.tasks.length) {
      const tw = w / r.tasks.length
      let repSum = 0, repCount = 0
      let joinSum = 0, joinCount = 0
      for (let j = 0; j < r.tasks.length; j++) {
        const ts = r.tasks[j]!
        const sample: WeightedVal = { v: ts.min, w: tw }
        taskAll.push(sample)
        taskByKindRaw[ts.kind].push(sample)
        const rArr = taskByRoleRaw[ts.role] ?? (taskByRoleRaw[ts.role] = [])
        rArr.push(sample)
        if (ts.model) {
          const mArr = taskByModelRaw.get(ts.model)
          if (mArr) mArr.push(sample)
          else taskByModelRaw.set(ts.model, [sample])
        }
        if (ts.checkMin > 0.05) checkDurs.push({ v: ts.checkMin, w: tw })
        retryTot += tw
        if (ts.retried) retryYes += tw
        if (ts.kind === "repair") { repSum += ts.min; repCount++ }
        if (ts.kind === "join") { joinSum += ts.min; joinCount++ }
      }
      if (repCount > 0) repairCycleDurs.push({ v: repSum / Math.max(1, r.faultBacks), w })
      if (joinCount > 0) joinCycleDurs.push({ v: joinSum / Math.max(1, r.joinBacks), w })
    }

    const fullJ = r.judgeRuns.filter(j => !j.short)
    const shortJ = r.judgeRuns.filter(j => j.short)
    if (fullJ.length) {
      const jw = w / fullJ.length
      for (const j of fullJ) judgeDurs.push({ v: j.min, w: jw })
    }
    if (shortJ.length) {
      const sw = w / shortJ.length
      for (const j of shortJ) shortDurs.push({ v: j.min, w: sw })
    }

    if (r.fromFirstJudgeRem !== undefined) {
      fromFirstJudgeRem.push({ v: r.fromFirstJudgeRem, w })
    }
    if (r.fromJudgeRem.length) {
      const jw = w / r.fromJudgeRem.length
      for (const v of r.fromJudgeRem) fromJudgeRem.push({ v, w: jw })
    }
    if (r.fromRepairFaultRem.length) {
      const rw = w / r.fromRepairFaultRem.length
      for (const v of r.fromRepairFaultRem) fromRepairFaultRem.push({ v, w: rw })
    }
    if (r.fromRepairJoinRem.length) {
      const rw = w / r.fromRepairJoinRem.length
      for (const v of r.fromRepairJoinRem) fromRepairJoinRem.push({ v, w: rw })
    }
    if (r.fromShortRem.length) {
      const sw = w / r.fromShortRem.length
      for (const v of r.fromShortRem) fromShortRem.push({ v, w: sw })
    }
    if (r.fromPassedRem.length) {
      const pw = w / r.fromPassedRem.length
      for (const v of r.fromPassedRem) fromPassedRem.push({ v, w: pw })
    }

    for (const ro of r.roundOutcomes) {
      if (ro.isSmall) {
        smallFaultTot += w
        if (ro.hadFaultBack) smallFaultYes += w
      } else {
        multiFaultTot += w
        if (ro.hadFaultBack) multiFaultYes += w
      }
      const cur = pFaultByRound.get(ro.round) ?? { yes: 0, tot: 0 }
      cur.tot += w
      if (ro.hadFaultBack) cur.yes += w
      pFaultByRound.set(ro.round, cur)
    }

    joinTotW += w
    joinSumW += w * Math.min(4, r.joinBacks)
  }

  const pRetry = retryTot > 0 ? Math.min(0.65, (retryYes + 0.15 * 3) / (retryTot + 3)) : 0.15
  const overallFault = (smallFaultYes + multiFaultYes + 0.35 * 3) / (smallFaultTot + multiFaultTot + 3)
  const pFaultSmall = smallFaultTot >= 2
    ? Math.max(0.08, Math.min(0.75, (smallFaultYes + overallFault * 3) / (smallFaultTot + 3)))
    : overallFault
  const pFaultMulti = multiFaultTot >= 2
    ? Math.max(0.12, Math.min(0.78, (multiFaultYes + overallFault * 3) / (multiFaultTot + 3)))
    : overallFault
  const pJoin = joinTotW > 0 ? Math.max(0.02, Math.min(2.5, (joinSumW + 0.25 * 3) / (joinTotW + 3))) : 0.25
  const buildOverhead = overheadW > 0 ? Math.max(0.8, Math.min(1.6, overheadSum / overheadW)) : 1.0

  const taskByRole: Partial<Record<Role, SortedDist>> = {}
  for (const [role, arr] of Object.entries(taskByRoleRaw)) {
    if (arr && arr.length) taskByRole[role as Role] = makeDist(arr)
  }
  const taskByModel = new Map<string, SortedDist>()
  for (const [mod, arr] of taskByModelRaw) {
    if (arr.length) taskByModel.set(mod, makeDist(arr))
  }

  return {
    totalWork: makeDist(totalWork),
    planDurs: makeDist(planDurs),
    postPlanDurs: makeDist(postPlanDurs),
    liveDurs: makeDist(liveDurs),
    taskAll: makeDist(taskAll),
    taskByKind: {
      normal: makeDist(taskByKindRaw.normal),
      repair: makeDist(taskByKindRaw.repair),
      join: makeDist(taskByKindRaw.join),
    },
    taskByRole,
    taskByModel,
    checkDurs: makeDist(checkDurs),
    judgeDurs: makeDist(judgeDurs),
    shortDurs: makeDist(shortDurs),
    fromFirstJudgeRem: makeDist(fromFirstJudgeRem),
    fromJudgeRem: makeDist(fromJudgeRem),
    fromRepairFaultRem: makeDist(fromRepairFaultRem),
    fromRepairJoinRem: makeDist(fromRepairJoinRem),
    fromShortRem: makeDist(fromShortRem),
    fromPassedRem: makeDist(fromPassedRem),
    repairCycleDurs: makeDist(repairCycleDurs),
    joinCycleDurs: makeDist(joinCycleDurs),
    buildOverhead,
    pRetry,
    pFaultSmall,
    pFaultMulti,
    pFaultByRound,
    pJoin,
    sizeEntries,
  }
}

// --- Candidate Way raw predictors ---

function hardMultiplier(hard?: number): number {
  const h = hard ?? 3
  if (h <= 1) return 0.65
  if (h === 2) return 0.85
  if (h === 3) return 1.0
  if (h === 4) return 1.15
  return 1.3
}

function sizeDist(stats: PartsStats, hard: number, taskCount: number, fileCount: number): SortedDist {
  const out: WeightedVal[] = []
  for (let i = 0; i < stats.sizeEntries.length; i++) {
    const e = stats.sizeEntries[i]!
    const dHard = (hard - e.hard) / 1.6
    const dTasks = (Math.log1p(taskCount) - Math.log1p(e.taskCount)) / 0.75
    const dFiles = fileCount > 0 && e.fileCount > 0
      ? (Math.log1p(fileCount) - Math.log1p(e.fileCount)) / 1.0
      : 0
    const dist2 = dHard * dHard + dTasks * dTasks + 0.5 * dFiles * dFiles
    const sw = e.w * Math.exp(-0.5 * dist2)
    if (sw > 1e-4) out.push({ v: e.workMin, w: sw })
  }
  return makeDist(out)
}

function taskExpectedScale(t: Task, stats: PartsStats, hard: number, allMed: number): { pool: SortedDist; scale: number } {
  const kind: TaskKind = t.role === "repair"
    ? (/bring it together|what others changed|\bjoin\b/i.test(t.title) ? "join" : "repair")
    : "normal"
  const role: Role = t.role ?? "builder"
  const kindPool = stats.taskByKind[kind]
  const pool = kindPool.vs.length >= 3 ? kindPool : stats.taskAll
  const kindMed = shrunkMedian(kindPool, allMed, 4)
  const roleMed = shrunkMedian(stats.taskByRole[role], kindMed, 4)
  const mod = normalizeModel(t.run?.model ?? t.model)
  const modelMed = mod ? shrunkMedian(stats.taskByModel.get(mod), allMed, 5) : allMed
  const modelMult = Math.max(0.7, Math.min(1.45, modelMed / Math.max(MIN_PRED_MIN, allMed)))
  const fileN = t.files?.length ?? 0
  const fileMult = fileN > 0 ? Math.max(0.75, Math.min(1.4, Math.pow(fileN / 5, 0.25))) : 1.0
  const basePoolMed = Math.max(MIN_PRED_MIN, pool.med || allMed)
  const target = roleMed * modelMult * fileMult * hardMultiplier(hard)
  const scale = Math.max(0.45, Math.min(2.2, target / basePoolMed))
  return { pool: pool.vs.length ? pool : stats.totalWork, scale }
}

function faultProb(stats: PartsStats, round: number, isSmall: boolean, hard: number): number {
  const base = isSmall ? stats.pFaultSmall : stats.pFaultMulti
  const rStat = stats.pFaultByRound.get(round)
  let p = base
  if (rStat && rStat.tot >= 2) {
    const rRate = (rStat.yes + base * 3) / (rStat.tot + 3)
    p = 0.55 * base + 0.45 * rRate
  }
  if (hard <= 1) p *= 0.65
  else if (hard >= 4) p = Math.min(0.8, p * 1.1)
  return Math.max(0.06, Math.min(0.75, p))
}

function predictRawByWay(
  way: WayId,
  q: Quest,
  qTasks: readonly Task[],
  stats: PartsStats,
  now: number,
  elapsedWorkMin: number,
  lastBackCause?: Cause,
  slots = 2,
  mcSims = 64,
): RawEstimate {
  const stage = stageOfState(q, qTasks, lastBackCause)
  const step = stepOfState(q, qTasks)
  const totalMed = Math.max(2, stats.totalWork.med)
  const planMed = Math.max(1, stats.planDurs.med || totalMed * 0.1)
  const postPlanMed = Math.max(2, stats.postPlanDurs.med || Math.max(2, totalMed - planMed))
  const liveMed = Math.max(MIN_LIVE_MIN, stats.liveDurs.med || 0.35)
  const passedMed = Math.max(MIN_LIVE_MIN, shrunkMedian(stats.fromPassedRem, liveMed, 3, MIN_LIVE_MIN))
  const judgeMed = Math.max(2, stats.judgeDurs.med || totalMed * 0.2)
  const shortMed = Math.max(1, stats.shortDurs.med || Math.min(judgeMed * 0.4, 4))
  const allTaskMed = Math.max(2, stats.taskAll.med || totalMed * 0.35)
  const checkMed = Math.max(0.8, stats.checkDurs.med || 2.5)
  const repairCycleMed = shrunkMedian(stats.repairCycleDurs, shrunkMedian(stats.taskByKind.repair, allTaskMed, 4), 3)
  const joinCycleMed = shrunkMedian(stats.joinCycleDurs, shrunkMedian(stats.taskByKind.join, allTaskMed * 0.8, 4), 3)

  const hard = q.plan?.hard ?? 3
  const origTasks = qTasks.filter(t => t.role !== "repair")
  const isSmall = origTasks.length <= 1
  const fileCount = q.files?.length ?? 0

  const open = qTasks.filter(t => t.state !== "done")
  const dag = open.length > 0 ? buildFlatDag(open) : undefined
  const durBuf = dag ? new Float64Array(dag.n) : undefined
  const chainBuf = dag ? new Float64Array(dag.n) : undefined

  const estimateStepMin = (): number => {
    if (step === "plan") {
      const el = q.leader && !q.leader.ended ? Math.max(0, (now - q.leader.started) / MINUTE) : Math.min(elapsedWorkMin, planMed * 1.5)
      return distCondRemaining(stats.planDurs, el, 0.5)
    }
    if (step === "live") {
      const el = q.pushed ? Math.max(0, (now - q.pushed) / MINUTE) : 0
      const pool = stats.fromPassedRem.vs.length >= 2 ? stats.fromPassedRem : stats.liveDurs
      return distCondRemaining(pool, el, 0.5, 1, MIN_LIVE_MIN)
    }
    if (step === "judge") {
      const el = q.judge && !q.judge.ended ? Math.max(0, (now - q.judge.started) / MINUTE) : 0
      const pool = q.short && stats.shortDurs.vs.length >= 2 ? stats.shortDurs : stats.judgeDurs
      return distCondRemaining(pool, el, 0.5, q.short ? 1 : hardMultiplier(hard))
    }
    if (step === "check") {
      let maxRem = checkMed
      for (let i = 0; i < open.length; i++) {
        const t = open[i]!
        if (t.state === "running" && t.check && !t.check.ended) {
          const el = Math.max(0, (now - t.check.started) / MINUTE)
          const r = distCondRemaining(stats.checkDurs, el, 0.5)
          if (r > maxRem) maxRem = r
        }
      }
      return maxRem
    }
    if (!dag || !durBuf || !chainBuf) {
      if (stage === "judge") return MIN_PRED_MIN
      return lastBackCause === "merge" ? joinCycleMed : repairCycleMed
    }
    for (let i = 0; i < open.length; i++) {
      const t = open[i]!
      if (t.state === "running" && t.check && !t.check.ended) {
        const el = Math.max(0, (now - t.check.started) / MINUTE)
        durBuf[i] = distCondRemaining(stats.checkDurs, el, 0.5)
      } else {
        const { pool, scale } = taskExpectedScale(t, stats, hard, allTaskMed)
        const el = t.state === "running" && t.run && !t.run.ended ? Math.max(0, (now - t.run.started) / MINUTE) : 0
        durBuf[i] = distCondRemaining(pool, el, 0.5, scale)
      }
    }
    return evalFlatDag(dag, durBuf, chainBuf, slots)
  }

  // (a) Median of all quests minus elapsed
  if (way === "median") {
    const questMin = distCondRemaining(stats.totalWork, elapsedWorkMin, 0.5)
    return { questMin, step, stepMin: Math.min(questMin, estimateStepMin()), stage }
  }

  // (b) Like-sized quests minus elapsed
  if (way === "size") {
    if (stage === "plan" && !q.plan && !qTasks.length) {
      const questMin = distCondRemaining(stats.totalWork, elapsedWorkMin, 0.5)
      return { questMin, step, stepMin: Math.min(questMin, estimateStepMin()), stage }
    }
    const pool = sizeDist(stats, hard, Math.max(1, origTasks.length), fileCount)
    let questMin: number
    if (pool.vs.length >= 2 && pool.nEff >= 2) {
      const sizeRem = distCondRemaining(pool, elapsedWorkMin, 0.5)
      const allRem = distCondRemaining(stats.totalWork, elapsedWorkMin, 0.5)
      const alpha = pool.nEff / (pool.nEff + 3)
      questMin = Math.exp(alpha * Math.log(sizeRem) + (1 - alpha) * Math.log(allRem))
    } else {
      questMin = distCondRemaining(stats.totalWork, elapsedWorkMin, 0.5)
    }
    return { questMin, step, stepMin: Math.min(questMin, estimateStepMin()), stage }
  }

  // Observed quest pace from finished tasks on this quest (shrunk towards 1.0).
  let doneObs = 0
  let doneExp = 0
  let doneCount = 0
  for (let i = 0; i < qTasks.length; i++) {
    const t = qTasks[i]!
    if (t.state === "done" && t.run?.ended && t.run.ended > t.run.started) {
      const obs = (t.run.ended - t.run.started) / MINUTE
      if (obs > 0.2) {
        const { pool, scale } = taskExpectedScale(t, stats, hard, allTaskMed)
        const exp = Math.max(1, (pool.med || allTaskMed) * scale)
        doneObs += obs
        doneExp += exp
        doneCount++
      }
    }
  }
  const questPace = doneCount >= 1 && doneExp > 0
    ? Math.max(0.65, Math.min(1.65, (doneCount * (doneObs / doneExp) + 2.5) / (doneCount + 2.5)))
    : 1.0

  const pF = faultProb(stats, q.round || 1, isSmall, hard)
  const roundsLeftCap = Math.max(0.5, 4 - Math.min(3, q.round || 1))
  const expectedExtraRounds = Math.min(roundsLeftCap, pF / Math.max(0.25, 1 - pF))
  const analyticalFromJudge = judgeMed * hardMultiplier(hard)
    + expectedExtraRounds * (repairCycleMed + judgeMed)
    + stats.pJoin * (joinCycleMed + shortMed)
    + liveMed
  const empiricalFromFirstJudge = shrunkMedian(stats.fromFirstJudgeRem, analyticalFromJudge, 3) * Math.max(0.75, hardMultiplier(hard))
  const empiricalFromAnyJudge = shrunkMedian(stats.fromJudgeRem, analyticalFromJudge, 3) * Math.max(0.75, hardMultiplier(hard))

  // (c) Parts chain (parts-eq, parts-r90, parts-r80)
  if (way === "parts-eq" || way === "parts-r90" || way === "parts-r80") {
    const stepMin = estimateStepMin()
    if (stage === "live") {
      const el = q.pushed ? Math.max(0, (now - q.pushed) / MINUTE) : 0
      const pool = stats.fromPassedRem.vs.length >= 2 ? stats.fromPassedRem : stats.liveDurs
      const qm = distCondRemaining(pool, el, 0.5, 1, MIN_LIVE_MIN)
      return { questMin: qm, step, stepMin: qm, stage }
    }
    if (stage === "short") {
      const el = q.judge && !q.judge.ended ? Math.max(0, (now - q.judge.started) / MINUTE) : 0
      const qm = stats.fromShortRem.vs.length >= 2
        ? distCondRemaining(stats.fromShortRem, el, 0.5)
        : stepMin + passedMed
      return { questMin: qm, step, stepMin, stage }
    }
    if (stage === "plan") {
      return { questMin: stepMin + postPlanMed, step, stepMin, stage }
    }
    if (stage === "judge") {
      const el = q.judge && !q.judge.ended ? Math.max(0, (now - q.judge.started) / MINUTE) : 0
      const jPool = (q.round || 1) === 1 && stats.fromFirstJudgeRem.vs.length >= 3
        ? stats.fromFirstJudgeRem
        : stats.fromJudgeRem
      const empJudge = jPool.vs.length >= 3
        ? distCondRemaining(jPool, el, 0.5, Math.max(0.75, hardMultiplier(hard)))
        : stepMin + Math.max(0, analyticalFromJudge - judgeMed * hardMultiplier(hard))
      const qm = Math.max(stepMin + liveMed, empJudge)
      return { questMin: qm, step, stepMin, stage }
    }

    let buildRem: number
    if (!dag || !durBuf || !chainBuf) {
      buildRem = lastBackCause === "merge" ? joinCycleMed : repairCycleMed
    } else {
      for (let i = 0; i < open.length; i++) {
        const t = open[i]!
        if (t.state === "running" && t.check && !t.check.ended) {
          const el = Math.max(0, (now - t.check.started) / MINUTE)
          durBuf[i] = distCondRemaining(stats.checkDurs, el, 0.5)
        } else {
          const { pool, scale } = taskExpectedScale(t, stats, hard, allTaskMed)
          const effScale = scale * questPace
          const el = t.state === "running" && t.run && !t.run.ended ? Math.max(0, (now - t.run.started) / MINUTE) : 0
          const retryBoost = t.state === "waiting" ? 1 + stats.pRetry * 0.45 : 1
          durBuf[i] = distCondRemaining(pool, el, 0.5, effScale) * retryBoost
        }
      }
      buildRem = evalFlatDag(dag, durBuf, chainBuf, slots) * (stage === "build" ? stats.buildOverhead : 1)
    }

    if (stage === "repair") {
      const analyticalRepair = buildRem + empiricalFromAnyJudge
      const repPool = lastBackCause === "merge" ? stats.fromRepairJoinRem : stats.fromRepairFaultRem
      const empRepair = shrunkMedian(repPool, analyticalRepair, 3)
      const qm = Math.max(buildRem + liveMed, Math.exp(0.5 * Math.log(analyticalRepair) + 0.5 * Math.log(empRepair)))
      return { questMin: qm, step, stepMin: step === "build" ? buildRem : stepMin, stage }
    }

    const questMin = buildRem + empiricalFromFirstJudge
    return { questMin, step, stepMin: step === "build" ? buildRem : stepMin, stage }
  }

  // (d) Seeded Monte Carlo (mc-r90, mc-r80) with flat-array DAG & O(log N) draws
  const NSIMS = mcSims
  const seed = (0x1c407e7a ^ (q.n * 2654435761) ^ ((q.round || 1) * 40503) ^ (qTasks.length * 12289) ^ (stage.charCodeAt(0) * 97)) >>> 0
  const rng = mulberry32(seed)
  const stepMin = estimateStepMin()

  if (stage === "live") {
    const el = q.pushed ? Math.max(0, (now - q.pushed) / MINUTE) : 0
    const pool = stats.fromPassedRem.vs.length >= 2 ? stats.fromPassedRem : stats.liveDurs
    const draws = new Float64Array(NSIMS)
    for (let s = 0; s < NSIMS; s++) draws[s] = distDrawCond(pool, el, 1, rng, passedMed, MIN_LIVE_MIN)
    draws.sort()
    const med = draws[NSIMS >>> 1]!
    return { questMin: med, step, stepMin: med, stage }
  }

  if (stage === "short") {
    const el = q.judge && !q.judge.ended ? Math.max(0, (now - q.judge.started) / MINUTE) : 0
    const pool = stats.fromShortRem.vs.length >= 2 ? stats.fromShortRem : (stats.shortDurs.vs.length >= 2 ? stats.shortDurs : stats.judgeDurs)
    const draws = new Float64Array(NSIMS)
    for (let s = 0; s < NSIMS; s++) {
      draws[s] = stats.fromShortRem.vs.length >= 2
        ? distDrawCond(pool, el, 1, rng, shortMed + passedMed)
        : distDrawCond(pool, el, 1, rng, shortMed) + distDrawSlice(stats.liveDurs, 0, rng, liveMed)
    }
    draws.sort()
    return { questMin: draws[NSIMS >>> 1]!, step, stepMin, stage }
  }

  if (stage === "plan") {
    const el = q.leader && !q.leader.ended ? Math.max(0, (now - q.leader.started) / MINUTE) : Math.min(elapsedWorkMin, planMed * 1.5)
    const draws = new Float64Array(NSIMS)
    for (let s = 0; s < NSIMS; s++) {
      draws[s] = distDrawCond(stats.planDurs, el, 1, rng, planMed) + distDrawSlice(stats.postPlanDurs, 0, rng, postPlanMed)
    }
    draws.sort()
    return { questMin: draws[NSIMS >>> 1]!, step, stepMin, stage }
  }

  const openSpecs = open.map(t => {
    const { pool, scale } = taskExpectedScale(t, stats, hard, allTaskMed)
    const isCheck = t.state === "running" && !!t.check && !t.check.ended
    const el = isCheck
      ? Math.max(0, (now - t.check!.started) / MINUTE)
      : t.state === "running" && t.run && !t.run.ended
        ? Math.max(0, (now - t.run.started) / MINUTE)
        : 0
    return { waiting: t.state === "waiting", pool, scale: scale * questPace, isCheck, el }
  })

  const repairPool = stats.repairCycleDurs.vs.length >= 2 ? stats.repairCycleDurs : (stats.taskByKind.repair.vs.length >= 2 ? stats.taskByKind.repair : stats.taskAll)
  const joinPool = stats.joinCycleDurs.vs.length >= 2 ? stats.joinCycleDurs : (stats.taskByKind.join.vs.length >= 2 ? stats.taskByKind.join : stats.taskAll)
  const jScale = hardMultiplier(hard)
  const judgeElapsed = stage === "judge" && q.judge && !q.judge.ended ? Math.max(0, (now - q.judge.started) / MINUTE) : 0
  const buildJudgePool = stats.fromFirstJudgeRem.vs.length >= 4 ? stats.fromFirstJudgeRem : stats.fromJudgeRem
  const activeJudgePool = (q.round || 1) === 1 && stats.fromFirstJudgeRem.vs.length >= 4 ? stats.fromFirstJudgeRem : stats.fromJudgeRem
  const useEmpiricalTail = buildJudgePool.vs.length >= 4

  const draws = new Float64Array(NSIMS)

  for (let s = 0; s < NSIMS; s++) {
    let rem = 0
    if (stage === "build" || stage === "repair") {
      if (!dag || !durBuf || !chainBuf) {
        rem += lastBackCause === "merge"
          ? distDrawSlice(joinPool, 0, rng, joinCycleMed)
          : distDrawSlice(repairPool, 0, rng, repairCycleMed)
      } else {
        for (let i = 0; i < openSpecs.length; i++) {
          const sp = openSpecs[i]!
          let d = sp.isCheck
            ? distDrawCond(stats.checkDurs, sp.el, 1, rng, checkMed)
            : distDrawCond(sp.pool, sp.el, sp.scale, rng, allTaskMed)
          if (sp.waiting && rng() < stats.pRetry) {
            d += distDrawSlice(sp.pool, 0, rng, allTaskMed) * sp.scale * 0.65
          }
          durBuf[i] = d
        }
        rem += evalFlatDag(dag, durBuf, chainBuf, slots) * (stage === "build" ? stats.buildOverhead : 1)
      }
      if (useEmpiricalTail) {
        const tailPool = stage === "repair" ? stats.fromJudgeRem : buildJudgePool
        rem += distDrawSlice(tailPool, 0, rng, empiricalFromFirstJudge) * Math.max(0.75, jScale)
      } else {
        rem += distDrawSlice(stats.judgeDurs, 0, rng, judgeMed) * jScale
        let roundSim = q.round || 1
        for (let extra = 0; extra < 3; extra++) {
          if (rng() < faultProb(stats, roundSim, isSmall, hard)) {
            rem += distDrawSlice(repairPool, 0, rng, repairCycleMed) + distDrawSlice(stats.judgeDurs, 0, rng, judgeMed) * jScale
            roundSim++
          } else break
        }
        rem += distDrawSlice(stats.liveDurs, 0, rng, liveMed)
      }
    } else {
      if (activeJudgePool.vs.length >= 4) {
        rem += distDrawCond(activeJudgePool, judgeElapsed, Math.max(0.75, jScale), rng, empiricalFromAnyJudge)
      } else {
        rem += distDrawCond(stats.judgeDurs, judgeElapsed, jScale, rng, judgeMed)
        let roundSim = q.round || 1
        for (let extra = 0; extra < 3; extra++) {
          if (rng() < faultProb(stats, roundSim, isSmall, hard)) {
            rem += distDrawSlice(repairPool, 0, rng, repairCycleMed) + distDrawSlice(stats.judgeDurs, 0, rng, judgeMed) * jScale
            roundSim++
          } else break
        }
        rem += distDrawSlice(stats.liveDurs, 0, rng, liveMed)
      }
    }
    draws[s] = Math.max(MIN_PRED_MIN, rem)
  }

  draws.sort()
  const med = draws[NSIMS >>> 1]!
  return { questMin: med, step, stepMin: Math.min(med, stepMin), stage }
}

// --- Calibration from walk-forward replay ratios (A5) & Way scoring (A6) ---

type CalibBucket = {
  vals: WeightedVal[]
  qSumW: number
  qSumW2: number
}

const makeBucket = (): CalibBucket => ({ vals: [], qSumW: 0, qSumW2: 0 })
const bucketNEff = (b: CalibBucket): number => (b.qSumW2 > 0 ? (b.qSumW * b.qSumW) / b.qSumW2 : 0)

function bandFromWeighted(bucket: CalibBucket, fallback?: CalibBand, isLive = false): CalibBand {
  if (!bucket.vals.length) {
    return fallback ?? { qLow: 0.5, qMid: 1.0, qHigh: 2.0, nEff: 0 }
  }
  const dist = makeDist(bucket.vals)
  const nEff = Math.max(1, bucketNEff(bucket))
  // Shrink the median bias correction toward 1.0 when few calibration quests exist,
  // so 2-3 early quests cannot swing the full-history prediction wildly.
  const rawMid = Math.max(0.25, Math.min(4.0, dist.med))
  const midAlpha = nEff >= 3 ? (nEff - 2) / (nEff + 4) : 0
  const qMid = Math.exp(midAlpha * Math.log(rawMid))

  // Finite-sample conformal tail aiming for 80% inside [low, high].
  const tail = Math.max(0, Math.min(0.095, 0.10 - 0.5 / (nEff + 1)))
  const empLow = Math.max(0.05, distQuantile(dist, tail))
  const empHigh = Math.max(empLow, distQuantile(dist, 1 - tail))

  // Student-t finite-sample log-spread expansion around empirical median (never shrinks empHigh or raises empLow).
  const expand = Math.sqrt((nEff + 1) / Math.max(1.5, nEff - 1))
  const empMed = Math.max(0.05, dist.med)
  const logMed = Math.log(empMed)
  const adjLow = Math.exp(logMed + (Math.log(empLow) - logMed) * expand)
  const adjHigh = Math.exp(logMed + (Math.log(empHigh) - logMed) * expand)

  let qLow = Math.max(0.05, Math.min(qMid, empLow, adjLow))
  if (isLive) qLow = Math.min(qLow, 0.45)
  const qHigh = Math.max(qMid, empHigh, adjHigh)
  return { qLow, qMid, qHigh, nEff }
}

function shrinkBand(stageBand: CalibBand, allBand: CalibBand, priorK = 3): CalibBand {
  if (stageBand.nEff < 2) return allBand
  const a = stageBand.nEff / (stageBand.nEff + priorK)
  const mix = (x: number, y: number) => Math.exp(a * Math.log(Math.max(0.04, x)) + (1 - a) * Math.log(Math.max(0.04, y)))
  const qLow = mix(stageBand.qLow, allBand.qLow)
  const qMid = Math.max(qLow, mix(stageBand.qMid, allBand.qMid))
  const qHigh = Math.max(qMid, mix(stageBand.qHigh, allBand.qHigh))
  return { qLow, qMid, qHigh, nEff: stageBand.nEff }
}

function buildCalibrationGrouped(
  activeAll: CalibBucket,
  byStageRaw: Record<EtaStage, CalibBucket>,
  stepActiveAll: CalibBucket,
  byStepRaw: Record<EtaStepId, CalibBucket>,
): Calibration {
  const all = bandFromWeighted(activeAll.vals.length ? activeAll : byStageRaw.live)
  const byStage: Partial<Record<EtaStage, CalibBand>> = {}
  for (let i = 0; i < ALL_STAGES.length; i++) {
    const st = ALL_STAGES[i]!
    const sub = byStageRaw[st]
    if (st === "live") {
      if (sub.vals.length >= 2) byStage.live = bandFromWeighted(sub, { qLow: 0.4, qMid: 1.0, qHigh: 2.5, nEff: 0 }, true)
    } else if (sub.vals.length >= 2) {
      byStage[st] = shrinkBand(bandFromWeighted(sub, all), all, 3)
    }
  }
  const stepAll = bandFromWeighted(stepActiveAll.vals.length ? stepActiveAll : byStepRaw.live, all)
  const byStep: Partial<Record<EtaStepId, CalibBand>> = {}
  for (let i = 0; i < ALL_STEPS.length; i++) {
    const st = ALL_STEPS[i]!
    const sub = byStepRaw[st]
    if (st === "live") {
      if (sub.vals.length >= 2) byStep.live = bandFromWeighted(sub, { qLow: 0.4, qMid: 1.0, qHigh: 2.5, nEff: 0 }, true)
    } else if (sub.vals.length >= 2) {
      byStep[st] = shrinkBand(bandFromWeighted(sub, stepAll), stepAll, 3)
    }
  }
  return { all, byStage, stepAll, byStep }
}

/** Winkler interval score on log(minutes) for nominal 80% coverage (lower is better). */
export function intervalLogScore(actualMin: number, lowMin: number, midMin: number, highMin: number): number {
  const y = Math.log(Math.max(1, actualMin))
  const l = Math.log(Math.max(1, lowMin))
  const u = Math.log(Math.max(1, Math.max(lowMin, highMin)))
  const m = Math.log(Math.max(1, midMin))
  const alpha = 0.2
  const missLow = y < l ? l - y : 0
  const missHigh = y > u ? y - u : 0
  return (u - l) + (2 / alpha) * (missLow + missHigh) + 0.4 * Math.abs(m - y)
}

function decayOfWay(way: WayId): number {
  if (way === "parts-eq") return 1.0
  if (way === "parts-r80" || way === "mc-r80") return 0.80
  return 0.90
}

function trainWay(
  way: WayId,
  records: readonly QuestRecord[],
  statsByPrefix: ReadonlyMap<number, PartsStats>,
  finalStats: PartsStats,
): TrainedWay {
  const decay = decayOfWay(way)
  const n = records.length

  const activeAll = makeBucket()
  const byStageRaw: Record<EtaStage, CalibBucket> = {
    plan: makeBucket(), build: makeBucket(), repair: makeBucket(),
    judge: makeBucket(), short: makeBucket(), live: makeBucket(),
  }
  const stepActiveAll = makeBucket()
  const byStepRaw: Record<EtaStepId, CalibBucket> = {
    plan: makeBucket(), build: makeBucket(), check: makeBucket(),
    judge: makeBucket(), live: makeBucket(),
  }

  let scoreNum = 0
  let scoreDen = 0
  // Cap calibration walk-forward to at most the latest 16 quests so 60-quest cold training stays well under 100 ms.
  const startCalib = Math.max(2, n - 16)

  for (let i = startCalib; i < n; i++) {
    const rec = records[i]!
    const moments = rec.moments ?? []
    const priorStats = statsByPrefix.get(i)!
    const recencyWeight = decay >= 1 ? 1 : Math.pow(decay, n - 1 - i)
    const recencyW2 = recencyWeight * recencyWeight

    const priorCalib = i >= Math.max(MIN_FORECAST_QUESTS, startCalib + 2) && activeAll.vals.length >= 4
      ? buildCalibrationGrouped(activeAll, byStageRaw, stepActiveAll, byStepRaw)
      : undefined

    let qScoreSum = 0
    let qScoreCount = 0

    const qActiveRs: number[] = []
    const qStepActiveRs: number[] = []
    const qStageRs: Partial<Record<EtaStage, number[]>> = {}
    const qStepRs: Partial<Record<EtaStepId, number[]>> = {}

    for (let j = 0; j < moments.length; j++) {
      const m = moments[j]!
      const raw = predictRawByWay(way, m.snap.quest, m.snap.tasks, priorStats, m.at, m.elapsedWorkMin, m.snap.lastBackCause, 2, 16)
      const floor = raw.stage === "live" ? MIN_LIVE_MIN : MIN_PRED_MIN
      if (priorCalib) {
        const band = priorCalib.byStage[raw.stage] ?? priorCalib.all
        const lo = Math.max(floor, raw.questMin * band.qLow)
        const mid = Math.max(lo, raw.questMin * band.qMid)
        const hi = Math.max(mid, raw.questMin * band.qHigh)
        qScoreSum += intervalLogScore(m.actualRemMin, lo, mid, hi)
        qScoreCount++
      }
      const maxR = raw.stage === "live" ? 400 : 12
      const r = Math.max(0.05, Math.min(maxR, Math.max(floor, m.actualRemMin) / Math.max(floor, raw.questMin)))
      const stArr = qStageRs[raw.stage]
      if (stArr) stArr.push(r)
      else qStageRs[raw.stage] = [r]
      if (raw.stage !== "live") qActiveRs.push(r)

      const sFloor = raw.step === "live" ? MIN_LIVE_MIN : MIN_PRED_MIN
      const maxSR = raw.step === "live" ? 400 : 12
      const sr = Math.max(0.05, Math.min(maxSR, Math.max(sFloor, m.actualStepRemMin) / Math.max(sFloor, raw.stepMin)))
      const stepArr = qStepRs[raw.step]
      if (stepArr) stepArr.push(sr)
      else qStepRs[raw.step] = [sr]
      if (raw.step !== "live") qStepActiveRs.push(sr)
    }

    if (qActiveRs.length) {
      const wEach = recencyWeight / qActiveRs.length
      for (let k = 0; k < qActiveRs.length; k++) activeAll.vals.push({ v: qActiveRs[k]!, w: wEach })
      activeAll.qSumW += recencyWeight
      activeAll.qSumW2 += recencyW2
    }
    for (let s = 0; s < ALL_STAGES.length; s++) {
      const st = ALL_STAGES[s]!
      const arr = qStageRs[st]
      if (!arr?.length) continue
      const bucket = byStageRaw[st]
      const wEach = recencyWeight / arr.length
      for (let k = 0; k < arr.length; k++) bucket.vals.push({ v: arr[k]!, w: wEach })
      bucket.qSumW += recencyWeight
      bucket.qSumW2 += recencyW2
    }
    if (qStepActiveRs.length) {
      const wEach = recencyWeight / qStepActiveRs.length
      for (let k = 0; k < qStepActiveRs.length; k++) stepActiveAll.vals.push({ v: qStepActiveRs[k]!, w: wEach })
      stepActiveAll.qSumW += recencyWeight
      stepActiveAll.qSumW2 += recencyW2
    }
    for (let s = 0; s < ALL_STEPS.length; s++) {
      const st = ALL_STEPS[s]!
      const arr = qStepRs[st]
      if (!arr?.length) continue
      const bucket = byStepRaw[st]
      const wEach = recencyWeight / arr.length
      for (let k = 0; k < arr.length; k++) bucket.vals.push({ v: arr[k]!, w: wEach })
      bucket.qSumW += recencyWeight
      bucket.qSumW2 += recencyW2
    }

    if (qScoreCount > 0) {
      const evalW = Math.pow(0.90, n - 1 - i)
      scoreNum += (qScoreSum / qScoreCount) * evalW
      scoreDen += evalW
    }
  }

  const finalCalib = buildCalibrationGrouped(activeAll, byStageRaw, stepActiveAll, byStepRaw)
  const score = scoreDen > 0 ? scoreNum / scoreDen : Number.POSITIVE_INFINITY

  return { way, stats: finalStats, calib: finalCalib, score }
}

// --- Forecast caching by set of finished quests (A6) ---

type CachedLearned = {
  count: number
  chosen: WayId
  wayScores: Record<WayId, number>
  ways: Record<WayId, TrainedWay>
}

const forecastCache = new Map<string, CachedLearned>()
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
 * Learns a workspace Forecast from finished quests (those delivered, non-report, starting with "posted").
 * Returns `undefined` when fewer than 5 qualifying quests exist.
 * Cached by the set of finished quests so page updates stay fast.
 */
export function buildForecast(
  quests: readonly Quest[],
  tasks: readonly Task[],
  project?: string,
): Forecast | undefined {
  if (lastFastCall && lastFastCall.quests === quests && lastFastCall.tasks === tasks && lastFastCall.project === project) {
    return lastFastCall.forecast
  }

  const qualified: Quest[] = []
  const openQuests: Quest[] = []

  for (let i = 0; i < quests.length; i++) {
    const q = quests[i]!
    if (project && q.project !== project) continue
    if (q.state === "delivered") {
      if (!q.report && beginsWithPosted(q)) qualified.push(q)
    } else if (q.state !== "stopped") {
      openQuests.push(q)
    }
  }

  if (qualified.length < MIN_FORECAST_QUESTS) {
    lastFastCall = { quests, tasks, project, forecast: undefined }
    return undefined
  }

  qualified.sort((a, b) => (a.ended ?? a.at) - (b.ended ?? b.at) || a.n - b.n)
  const recent = qualified.length > MAX_HISTORY_QUESTS
    ? qualified.slice(qualified.length - MAX_HISTORY_QUESTS)
    : qualified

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
  let learned = forecastCache.get(key)
  if (!learned) {
    const recentIds = new Set(recent.map(q => q.id))
    const delivTasksByQuest = new Map<string, Task[]>()
    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i]!
      if (recentIds.has(t.quest)) {
        const list = delivTasksByQuest.get(t.quest)
        if (list) list.push(t)
        else delivTasksByQuest.set(t.quest, [t])
      }
    }

    const records = recent.map(q => extractQuestRecord(q, delivTasksByQuest.get(q.id) ?? []))
    const n = records.length
    const startCalib = Math.max(2, n - 16)
    for (let i = startCalib; i < n; i++) {
      ensureMoments(records[i]!, recent[i]!, delivTasksByQuest.get(recent[i]!.id) ?? [])
    }

    const uniqueDecays = [...new Set(WAY_IDS.map(decayOfWay))]
    const prefixByDecay = new Map<number, Map<number, PartsStats>>()
    const finalByDecay = new Map<number, PartsStats>()
    const prefStep = n > 24 ? 2 : 1
    for (const dec of uniqueDecays) {
      const pref = new Map<number, PartsStats>()
      let lastBuilt: PartsStats | undefined
      for (let i = startCalib; i < n; i++) {
        if (!lastBuilt || (i - startCalib) % prefStep === 0) {
          lastBuilt = buildPartsStats(records.slice(0, i), dec)
        }
        pref.set(i, lastBuilt)
      }
      prefixByDecay.set(dec, pref)
      finalByDecay.set(dec, buildPartsStats(records, dec))
    }

    const ways = {} as Record<WayId, TrainedWay>
    const wayScores = {} as Record<WayId, number>
    for (let i = 0; i < WAY_IDS.length; i++) {
      const wid = WAY_IDS[i]!
      const dec = decayOfWay(wid)
      const trained = trainWay(wid, records, prefixByDecay.get(dec)!, finalByDecay.get(dec)!)
      ways[wid] = trained
      wayScores[wid] = trained.score
    }

    let chosen: WayId = DEFAULT_WAY
    if (records.length >= MIN_SELECT_QUESTS) {
      let bestScore = Number.POSITIVE_INFINITY
      for (let i = 0; i < WAY_IDS.length; i++) {
        const wid = WAY_IDS[i]!
        const sc = wayScores[wid]
        if (Number.isFinite(sc) && sc < bestScore) {
          bestScore = sc
          chosen = wid
        }
      }
    }

    learned = { count: recent.length, chosen, wayScores, ways }
    if (forecastCache.size >= 64) {
      const firstKey = forecastCache.keys().next().value
      if (firstKey !== undefined) forecastCache.delete(firstKey)
    }
    forecastCache.set(key, learned)
  }

  const forecast: Forecast = {
    project,
    count: learned.count,
    chosen: learned.chosen,
    wayScores: learned.wayScores,
    ways: learned.ways,
    openQuests,
    openTasksByQuest,
  }
  lastFastCall = { quests, tasks, project, forecast }
  return forecast
}

/** Estimates a single quest's own remaining working time (excluding `q.behind` waits). */
export function estimateOwn(
  q: Quest,
  qTasks: readonly Task[],
  forecast: Forecast,
  now: number,
  wayOverride?: WayId,
  lastBackCause?: Cause,
): CalibratedEstimate {
  const way = wayOverride ?? forecast.chosen
  const trained = forecast.ways[way] ?? forecast.ways[forecast.chosen]
  const elapsedWorkMin = workingMs(q, qTasks, q.at, now) / MINUTE

  let backCause = lastBackCause
  if (backCause === undefined && q.events?.length) {
    for (let i = q.events.length - 1; i >= 0; i--) {
      const e = q.events[i]!
      if (e.at > now) continue
      if (e.what === "back") { backCause = inferCause(e); break }
      if (e.what === "planned" || e.what === "posted" || e.what === "passed") break
    }
  }

  const raw = predictRawByWay(way, q, qTasks, trained.stats, now, elapsedWorkMin, backCause)
  const floor = raw.stage === "live" ? MIN_LIVE_MIN : MIN_PRED_MIN
  const band = trained.calib.byStage[raw.stage] ?? trained.calib.all
  const lowMin = Math.max(floor, raw.questMin * band.qLow)
  const midMin = Math.max(lowMin, raw.questMin * band.qMid)
  const highMin = Math.max(midMin, raw.questMin * band.qHigh)

  const stepFloor = raw.step === "live" ? MIN_LIVE_MIN : MIN_PRED_MIN
  const stepBand = trained.calib.byStep[raw.step] ?? trained.calib.stepAll
  const stepMidMin = Math.max(stepFloor, Math.min(midMin, raw.stepMin * stepBand.qMid))
  const stepHighMin = Math.max(stepMidMin, Math.min(highMin, raw.stepMin * stepBand.qHigh))

  return {
    lowMs: Math.round(lowMin * MINUTE),
    middleMs: Math.round(midMin * MINUTE),
    highMs: Math.round(highMin * MINUTE),
    step: raw.step,
    stepMiddleMs: Math.round(stepMidMin * MINUTE),
    stepHighMs: Math.round(stepHighMin * MINUTE),
    stage: raw.stage,
    way,
  }
}

export type FullEstimate = CalibratedEstimate & {
  waitsForMs?: number
  waitsForQuestN?: number
  blockedUnknown?: boolean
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
  const own = estimateOwn(q, qTasks, forecast, now, wayOverride)
  if (q.anyway || !q.behind?.length) return own

  visited.add(q.n)
  let maxWaitMid = 0
  let maxWaitLow = 0
  let maxWaitHigh = 0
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
    if (bEst.blockedUnknown || !Number.isFinite(bEst.middleMs) || bEst.middleMs <= 0) {
      return { ...own, blockedUnknown: true }
    }
    if (bEst.middleMs > maxWaitMid) {
      maxWaitMid = bEst.middleMs
      maxWaitLow = bEst.lowMs
      maxWaitHigh = bEst.highMs
      waitQuestN = bn
    }
  }

  if (maxWaitMid <= 0) return own

  return {
    ...own,
    lowMs: own.lowMs + maxWaitLow,
    middleMs: own.middleMs + maxWaitMid,
    highMs: own.highMs + maxWaitHigh,
    waitsForMs: maxWaitMid,
    waitsForQuestN: waitQuestN,
  }
}

/** Clears the internal forecast cache (useful in benchmarks measuring cold vs warm speed). */
export function clearEtaCache(): void {
  forecastCache.clear()
  lastFastCall = undefined
}
