/**
 * Repeatable isolated benchmark for quest lifecycle thread & group settlement latency.
 *
 * Uses only public production entry points present on both the starting (143e9de94) and candidate
 * revisions (`store`, `quests.tick`, `cleanup`, `engine/land`, `groups.groupOf`, `servers.byAgent`,
 * `threads.collectStoreThreads`, `schedules`), process-isolated repetitions via
 * `runIsolatedSample`, an isolated temporary `ICHOR_HOME`, and
 * deterministic T3 worker fixtures — no live servers, SSH, real T3 CLI, or paid model calls.
 *
 * Usage:
 *   Parent mode: bun deploy/tests/quest-cleanup-latency.ts --compare [--samples=5]
 *   Child mode:  bun deploy/tests/quest-cleanup-latency.ts --sample=<scenario> --rep=<rep>
 *
 * Parent mode runs each repetition sequentially in a fresh process with zero production imports.
 * Child mode imports production modules inside its supplied isolated home, runs exactly one
 * fixture, observes actual monotonic trigger, dispatch, in-flight overlap, settle request,
 * confirmed completion (both at the original 2500 ms cutoff and through a bounded deadline),
 * record persistence, final Git completion, and post-deadline drain/duplicate checks, and emits
 * one marker-prefixed JSON `RepMetrics` record.
 *
 * All raw samples, cutoff counts, medians, tail times (p95/max), group visibility, diagnoses,
 * historical live first-record observations (Q98/Q97/Q94/Q109), read-only Angel verification
 * instructions, and any failures are printed strictly BEFORE returning a failing exit so both old
 * and new revisions produce directly comparable output without discarding failed observations.
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Group } from "../../src/groups.ts"
import type { Listed } from "../../src/t3.ts"
import type { Load, Project, Routine, Run, Server, Task } from "../../src/types.ts"

// The before proof copies only this file. Keep the runner identical to
// quest-cleanup-sample.ts so every revision uses the same process isolation.
type IsolatedSampleResult = {
  stdout: string
  stderr: string
  exit: number
  timedOut: boolean
}

function signalExitCode(signal: NodeJS.Signals | null): number {
  if (signal === "SIGINT") return 130
  if (signal === "SIGKILL") return 137
  if (signal === "SIGTERM") return 143
  return 1
}

function buildChildEnv(ichorHome: string, t3CodeHome: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value
  }
  // Disable external database credentials so isolated children stay strictly local.
  delete env.TS_KEY
  delete env.TS_KEY_FILE
  delete env.TS_URL
  delete env.TS_DATABASE
  env.ICHOR_HOME = ichorHome
  env.T3CODE_HOME = t3CodeHome
  env.ICHOR_TEST = "1"
  return env
}

async function runIsolatedSample(
  script: string,
  scenario: string,
  rep: number,
  timeoutMs: number,
): Promise<IsolatedSampleResult> {
  if (!script || !isAbsolute(script)) {
    throw new Error(`runIsolatedSample requires an absolute script path, got: ${script}`)
  }
  if (!scenario) {
    throw new Error("runIsolatedSample requires a non-empty scenario name")
  }
  if (!Number.isInteger(rep) || rep < 0) {
    throw new Error(`runIsolatedSample requires a non-negative integer rep, got: ${rep}`)
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`runIsolatedSample requires a positive finite timeoutMs, got: ${timeoutMs}`)
  }

  const tmpRoot = mkdtempSync(join(tmpdir(), "ichor-cleanup-sample-"))
  const ichorHome = join(tmpRoot, "ichor")
  const t3CodeHome = join(tmpRoot, "t3")

  let timeoutTimer: ReturnType<typeof setTimeout> | undefined
  let killTimer: ReturnType<typeof setTimeout> | undefined

  const clearTimers = () => {
    if (timeoutTimer !== undefined) {
      clearTimeout(timeoutTimer)
      timeoutTimer = undefined
    }
    if (killTimer !== undefined) {
      clearTimeout(killTimer)
      killTimer = undefined
    }
  }

  try {
    mkdirSync(ichorHome, { recursive: true })
    mkdirSync(t3CodeHome, { recursive: true })

    const env = buildChildEnv(ichorHome, t3CodeHome)
    const child = spawn(process.execPath, [script, `--sample=${scenario}`, `--rep=${rep}`], {
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    })

    const pid = child.pid
    const killGroup = (sig: NodeJS.Signals) => {
      if (pid !== undefined) {
        try {
          process.kill(-pid, sig)
        } catch {}
      }
      try {
        child.kill(sig)
      } catch {}
    }

    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    child.stdout?.on("data", (chunk: Buffer | string) => {
      outChunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk)
    })
    child.stderr?.on("data", (chunk: Buffer | string) => {
      errChunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk)
    })

    let timedOut = false
    let settled = false
    let exitCode: number | undefined

    return await new Promise<IsolatedSampleResult>((resolve) => {
      const finish = (code: number) => {
        if (settled) return
        settled = true
        clearTimers()
        resolve({
          stdout: Buffer.concat(outChunks).toString("utf8"),
          stderr: Buffer.concat(errChunks).toString("utf8"),
          exit: timedOut && code === 0 ? 143 : code,
          timedOut,
        })
      }

      const escalationMs = Math.min(250, Math.max(50, Math.floor(timeoutMs / 2)))
      timeoutTimer = setTimeout(() => {
        if (settled) return
        timedOut = true
        killGroup("SIGTERM")
        killTimer = setTimeout(() => {
          if (settled) return
          killGroup("SIGKILL")
        }, escalationMs)
        killTimer.unref?.()
      }, timeoutMs)

      child.on("error", (err) => {
        errChunks.push(Buffer.from(`${err.stack ?? err.message}\n`))
        finish(1)
      })

      child.on("exit", (code, signal) => {
        exitCode = code ?? signalExitCode(signal)
      })

      child.on("close", (code, signal) => {
        const finalCode = exitCode ?? code ?? signalExitCode(signal)
        finish(finalCode)
      })
    })
  } finally {
    clearTimers()
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

const MODEL = "opencode/deepseek-v4.1-flash"
const GOD_SERVER = "beta-gods"
const WORKER_IDS = ["w1", "w2", "w3"] as const
type WorkerId = (typeof WORKER_IDS)[number]
type AllServerId = WorkerId | typeof GOD_SERVER

const MIN_COMPARE_SAMPLES = 5
const SAMPLE_MARKER = "QUEST_CLEANUP_SAMPLE_JSON "
const ORIGINAL_HUSK_CUTOFF_MS = 2_500
const HUSK_DEADLINE_MS = 15_000
const DRAIN_MAX_MS = 2_500

/** Historical live production observations (NOT synthetic fixture measurements). */
const HISTORICAL_LIVE_OBSERVATIONS = {
  firstCleanupRecordAfterDelivery: [
    { quest: "Q98", firstRecordSeconds: 47.437, note: "historical live first-record observation" },
    { quest: "Q97", firstRecordSeconds: 60.493, note: "historical live first-record observation" },
    { quest: "Q94", firstRecordSeconds: 71.897, note: "historical live first-record observation" },
  ],
  transientRetryBaseline: {
    quest: "Q109",
    error: "Worktrees changed during fetch",
    retryWaitSeconds: 600,
    note: "historical live 10-minute retry baseline (cleanupTiming.waits[0])",
  },
  observedHuskSnapshot: {
    visibleMembers: 80,
    openQuests: 28,
    inAngelReview: 62,
    inWorking: 18,
    completedOverall: 79,
    activeOverall: 1,
    note: "observed live Husk counts; role/eligibility breakdown inside the fixture is synthetic",
  },
} as const

type ScenarioId =
  | "husk-backlog-restart"
  | "rapid-working-to-review"
  | "single-open-task-completion"
  | "active-and-protected-siblings"
  | "simultaneous-terminal-groups"
  | "unavailable-then-returning-worker"
  | "q109-changed-worktree-retry"
  | "take-back-protection"

type ScenarioMeta = {
  id: ScenarioId
  label: string
  childTimeoutMs: number
}

const SCENARIO_LIST: readonly ScenarioMeta[] = [
  {
    id: "husk-backlog-restart",
    label: "Husk observed distribution (80 visible, 28 open quests: 62 in Angel review, 18 working, 79 completed, 1 active Angel) + restart recovery",
    childTimeoutMs: 30_000,
  },
  {
    id: "rapid-working-to-review",
    label: "Rapid working-to-review transition before cleanup dispatch (3 completed tasks + 1 active Angel)",
    childTimeoutMs: 12_000,
  },
  {
    id: "single-open-task-completion",
    label: "Single newly completed task in an open working quest (1 eligible + 1 active sibling)",
    childTimeoutMs: 12_000,
  },
  {
    id: "active-and-protected-siblings",
    label: "Mixed open review quest: 2 eligible vs 8 active/protected/personal siblings (Angel, builder, unsaved, live child, parked, retryMerge, personal)",
    childTimeoutMs: 12_000,
  },
  {
    id: "simultaneous-terminal-groups",
    label: "6 simultaneous terminal groups via groupOf across fast (w1, w2) and slow (w3) workers",
    childTimeoutMs: 15_000,
  },
  {
    id: "unavailable-then-returning-worker",
    label: "Terminal group with unavailable worker w3 returning online mid-lifecycle",
    childTimeoutMs: 12_000,
  },
  {
    id: "q109-changed-worktree-retry",
    label: "Q109 transient 'Worktrees changed during fetch' retry recovery (production cleanupTiming.waits)",
    childTimeoutMs: 15_000,
  },
  {
    id: "take-back-protection",
    label: "Take back restores settled thread into Schedule.keep and prevents immediate/scheduled re-settlement",
    childTimeoutMs: 12_000,
  },
] as const

const SCENARIO_IDS = new Set<string>(SCENARIO_LIST.map(s => s.id))

type CliOpts =
  | { mode: "parent"; compare: boolean; samples: number }
  | { mode: "child"; scenario: ScenarioId; rep: number }

function parseCli(argv: string[]): CliOpts {
  let sampleArg: string | undefined
  let repArg: number | undefined
  const compare = argv.includes("--compare")
  let samples = MIN_COMPARE_SAMPLES

  for (const arg of argv) {
    if (arg.startsWith("--sample=")) {
      sampleArg = arg.slice("--sample=".length)
    } else if (arg.startsWith("--rep=")) {
      const n = Number(arg.slice("--rep=".length))
      if (!Number.isInteger(n) || n < 1) throw new Error(`Invalid --rep value: ${arg}`)
      repArg = n
    } else if (arg.startsWith("--samples=")) {
      const n = Number(arg.slice("--samples=".length))
      if (!Number.isInteger(n) || n < 1) throw new Error(`Invalid --samples value: ${arg}`)
      samples = n
    }
  }

  if (sampleArg !== undefined || repArg !== undefined) {
    if (!sampleArg || !SCENARIO_IDS.has(sampleArg)) {
      throw new Error(`Invalid or missing --sample scenario: ${sampleArg ?? "(none)"}`)
    }
    if (repArg === undefined) {
      throw new Error("--sample mode requires --rep=<positive integer>")
    }
    return { mode: "child", scenario: sampleArg as ScenarioId, rep: repArg }
  }

  if (compare && samples < MIN_COMPARE_SAMPLES) {
    throw new Error(`--compare requires at least ${MIN_COMPARE_SAMPLES} repetitions per scenario (got ${samples}).`)
  }
  return { mode: "parent", compare, samples }
}

function round2(n: number): number {
  return +n.toFixed(2)
}

function median(values: number[]): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const val = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
  return round2(val)
}

function percentile(values: number[], p: number): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return round2(sorted[rank]!)
}

function maxOf(values: number[]): number | null {
  if (!values.length) return null
  return round2(Math.max(...values))
}

function minOf(values: number[]): number | null {
  if (!values.length) return null
  return round2(Math.min(...values))
}

function fmtMs(v: number | null): string {
  return v === null ? "NOT_OBSERVED" : `${v.toFixed(1)}ms`
}

function fakeSha(seed: number): string {
  return seed.toString(16).padStart(40, "a").slice(0, 40)
}

type WorkerDelayConfig = {
  online: boolean
  listMs: number
  showMs: number
  checkSavedMs: number
  settleMs: number
  worktreeMs: number
  gitMs: number
}

type FakeThread = {
  threadId: string
  projectId: string
  server: AllServerId
  title: string
  branch: string | null
  worktreePath: string | null
  worktreeExists: boolean
  link: string
  status: string
  createdAt: string
  updatedAt: string
  settled: boolean
  settledAtPerf?: number
  settledAtWall?: number
  group?: Group
  parentThreadId: string | null
  pendingBackgroundTasks: unknown[]
  pendingRequestCount: number
  waitingForInput: boolean
  blockedOnThreadWait: boolean
  pinned: boolean
  snoozed: boolean
  uncommitted?: boolean
  notOnOrigin?: boolean
  refuseSettleLeft?: number
  refuseSettleWhy?: string
  /** Fixture metadata for reporting (never read by production code). */
  syntheticRole:
    | "eligible"
    | "active-angel"
    | "active-builder"
    | "protected-unsaved"
    | "protected-descendant"
    | "protected-parked"
    | "protected-retry-merge"
    | "protected-keep"
    | "personal"
}

type GroupVisibilitySnapshot = {
  groupId: string
  groupName: string
  totalMembers: number
  remainingVisible: number
  remainingEligible: number
  remainingProtected: number
}

type RepMetrics = {
  scenario: ScenarioId
  rep: number
  triggerKind: "startup" | "completion" | "transition" | "blocker-clearance" | "take-back"
  prodWaitsMs: number[]
  observationWindowMs: number
  cutoffMs: number | null
  wallElapsedMs: number
  wallElapsedWithDrainMs: number
  simClockAdvanceMs: number
  simulatedRetryWaitMs: number | null
  expectedEligible: number
  settledEligible: number
  settledAtCutoff: number | null
  unsettledEligibleInWindow: number
  postDeadlineSettledEligible: number
  settledEligibleFinal: number
  expectedProtected: number
  remainingProtected: number
  protectedAccidentallySettled: number
  duplicateSettles: number
  worktreesRemoved: number
  pendingBusyAtDeadline: number
  pendingBusyAtExit: number
  firstDispatchMs: number | null
  lastDispatchMs: number | null
  maxInFlightCalls: number
  maxInFlightWorkers: number
  maxInFlightSettles: number
  maxIdleGapWhileUnsettledMs: number
  totalWorkerCalls: number
  workerSleepMsTotal: number
  workerBusyMsTotal: number
  workerOverheadMsMax: number
  firstSettleRequestMs: number | null
  lastSettleRequestMs: number | null
  firstConfirmedSettleMs: number | null
  lastConfirmedSettleMs: number | null
  cleanupAtDeltaMs: number | null
  recordPersistedMs: number | null
  gitCompletedMs: number | null
  visibleGroupsTotal: number
  visibleGroupsRemaining: number
  visibleMembersRemaining: number
  diagnosis: string
  diagnosisDetail: string
  eligibilityReviewCount?: number
  eligibilityWorkingCount?: number
  takeBackRestored?: boolean
  takeBackKeptAfterRecheck?: boolean
  groups: GroupVisibilitySnapshot[]
}

type ChildFailure = {
  scenario: ScenarioId
  rep: number
  exit: number
  timedOut: boolean
  reason: string
  stderr: string
}

type ScenarioSummary = {
  scenario: ScenarioId
  label: string
  repetitions: number
  expectedRepetitions: number
  childFailuresCount: number
  cutoffMs: number | null
  settledAtCutoffMedian: number | null
  settledAtCutoffMin: number | null
  settledEligibleMedian: number | null
  expectedEligible: number
  unsettledInWindowTotal: number
  postDeadlineSettledTotal: number
  protectedViolationsTotal: number
  duplicateSettlesTotal: number
  worktreesRemovedTotal: number
  firstDispatchMedianMs: number | null
  maxInFlightCallsMedian: number | null
  maxInFlightWorkersMedian: number | null
  firstSettleRequestMedianMs: number | null
  firstSettleMedianMs: number | null
  firstSettleP95Ms: number | null
  firstSettleMaxMs: number | null
  lastSettleMedianMs: number | null
  lastSettleP95Ms: number | null
  lastSettleMaxMs: number | null
  cleanupAtMedianMs: number | null
  recordPersistedMedianMs: number | null
  gitCompletedMedianMs: number | null
  wallElapsedMedianMs: number | null
  simClockAdvanceMedianMs: number | null
  simulatedRetryWaitMedianMs: number | null
  visibleGroupsRemainingMedian: number | null
  visibleMembersRemainingMedian: number | null
  diagnoses: Record<string, number>
  runs: RepMetrics[]
}

function classifyTiming(input: {
  expectedEligible: number
  settledEligible: number
  settledAtCutoff: number | null
  postDeadlineSettledEligible: number
  cutoffMs: number | null
  observationWindowMs: number
  firstDispatchMs: number | null
  lastDispatchMs: number | null
  firstSettleRequestMs: number | null
  lastConfirmedSettleMs: number | null
  maxIdleGapWhileUnsettledMs: number
  totalWorkerCalls: number
  workerSleepMsTotal: number
  workerBusyMsTotal: number
  workerOverheadMsMax: number
  pendingBusyAtDeadline: number
}): { diagnosis: string; diagnosisDetail: string } {
  if (input.expectedEligible === 0) {
    return { diagnosis: "protection_only", diagnosisDetail: "No eligible settlements expected." }
  }

  const evidence =
    `dispatch=${fmtMs(input.firstDispatchMs)}..${fmtMs(input.lastDispatchMs)} `
    + `idle_gap=${input.maxIdleGapWhileUnsettledMs.toFixed(1)}ms `
    + `worker_busy=${input.workerBusyMsTotal.toFixed(1)}ms `
    + `worker_sleep=${input.workerSleepMsTotal.toFixed(1)}ms `
    + `sleep_overhead_max=${input.workerOverheadMsMax.toFixed(1)}ms `
    + `pending_at_deadline=${input.pendingBusyAtDeadline}`

  if (input.settledEligible === input.expectedEligible) {
    if (input.cutoffMs !== null && input.settledAtCutoff !== null && input.settledAtCutoff < input.expectedEligible) {
      if ((input.firstDispatchMs !== null && input.firstDispatchMs > 250) || input.maxIdleGapWhileUnsettledMs > 250) {
        return {
          diagnosis: "late_completion:dispatch_stall",
          diagnosisDetail: `${input.settledAtCutoff}/${input.expectedEligible} by ${input.cutoffMs}ms, all settled by ${fmtMs(input.lastConfirmedSettleMs)}; ${evidence}`,
        }
      }
      if (input.workerOverheadMsMax > 100 || (input.workerBusyMsTotal > 0 && input.workerBusyMsTotal > input.workerSleepMsTotal * 2 + 250)) {
        return {
          diagnosis: "late_completion:worker_contention",
          diagnosisDetail: `${input.settledAtCutoff}/${input.expectedEligible} by ${input.cutoffMs}ms, all settled by ${fmtMs(input.lastConfirmedSettleMs)}; ${evidence}`,
        }
      }
      if (input.workerSleepMsTotal >= input.cutoffMs) {
        return {
          diagnosis: "late_completion:worker_delay",
          diagnosisDetail: `${input.settledAtCutoff}/${input.expectedEligible} by ${input.cutoffMs}ms, all settled by ${fmtMs(input.lastConfirmedSettleMs)}; ${evidence}`,
        }
      }
      return {
        diagnosis: "late_completion:unexplained_delay",
        diagnosisDetail: `${input.settledAtCutoff}/${input.expectedEligible} by ${input.cutoffMs}ms, all settled by ${fmtMs(input.lastConfirmedSettleMs)}; unexplained delay (${evidence})`,
      }
    }
    return {
      diagnosis: "timely_complete",
      diagnosisDetail: `${input.settledEligible}/${input.expectedEligible} settled by ${fmtMs(input.lastConfirmedSettleMs)}; ${evidence}`,
    }
  }

  if (input.settledEligible === 0 && input.postDeadlineSettledEligible === 0) {
    if (input.totalWorkerCalls === 0 || input.firstDispatchMs === null) {
      return {
        diagnosis: "missing_settlement:no_dispatch",
        diagnosisDetail: `0/${input.expectedEligible} settled; zero worker calls dispatched within ${input.observationWindowMs}ms`,
      }
    }
    if (input.firstSettleRequestMs === null) {
      return {
        diagnosis: "missing_settlement:no_settle_request",
        diagnosisDetail: `0/${input.expectedEligible} settled; ${input.totalWorkerCalls} worker calls ran but no settle request was issued (${evidence})`,
      }
    }
    return {
      diagnosis: "missing_settlement:unconfirmed_settle",
      diagnosisDetail: `0/${input.expectedEligible} settled; settle requested at ${fmtMs(input.firstSettleRequestMs)} without confirmation (${evidence})`,
    }
  }

  if (input.postDeadlineSettledEligible > 0 && input.settledEligible + input.postDeadlineSettledEligible === input.expectedEligible) {
    return {
      diagnosis: "late_completion:after_deadline",
      diagnosisDetail: `${input.settledEligible}/${input.expectedEligible} before ${input.observationWindowMs}ms deadline + ${input.postDeadlineSettledEligible} during post-deadline drain (not counted as timely); ${evidence}`,
    }
  }

  if (
    input.maxIdleGapWhileUnsettledMs > 500 ||
    (input.lastDispatchMs !== null && input.observationWindowMs - input.lastDispatchMs > 500 && input.pendingBusyAtDeadline === 0)
  ) {
    return {
      diagnosis: "missing_settlement:dispatch_stall",
      diagnosisDetail: `${input.settledEligible}/${input.expectedEligible} settled by ${input.observationWindowMs}ms (post_deadline=${input.postDeadlineSettledEligible}); dispatch stopped with unsettled work remaining (${evidence})`,
    }
  }
  if (input.workerOverheadMsMax > 100) {
    return {
      diagnosis: "missing_settlement:worker_contention",
      diagnosisDetail: `${input.settledEligible}/${input.expectedEligible} settled by ${input.observationWindowMs}ms (post_deadline=${input.postDeadlineSettledEligible}); ${evidence}`,
    }
  }
  if (input.workerSleepMsTotal > input.observationWindowMs) {
    return {
      diagnosis: "missing_settlement:worker_delay",
      diagnosisDetail: `${input.settledEligible}/${input.expectedEligible} settled by ${input.observationWindowMs}ms (post_deadline=${input.postDeadlineSettledEligible}); ${evidence}`,
    }
  }
  return {
    diagnosis: "missing_settlement:unexplained_delay",
    diagnosisDetail: `${input.settledEligible}/${input.expectedEligible} settled by ${input.observationWindowMs}ms (post_deadline=${input.postDeadlineSettledEligible}); unexplained delay (${evidence})`,
  }
}

// ============================================================================
// Child mode: isolated single-repetition execution with production imports
// ============================================================================

async function runChild(scenario: ScenarioId, rep: number): Promise<void> {
  const suppliedHome = process.env.ICHOR_HOME
  const ownsHome = !suppliedHome
  const home = suppliedHome || mkdtempSync(join(tmpdir(), "ichor-quest-cleanup-latency-"))
  delete process.env.TS_KEY
  delete process.env.TS_KEY_FILE
  process.env.ICHOR_HOME = home
  process.env.ICHOR_TEST = "1"

  try {
    const store = await import("../../src/store.ts")
    const quests = await import("../../src/quests.ts")
    const { groupOf } = await import("../../src/groups.ts")
    const { byAgent } = await import("../../src/servers.ts")
    const { cleanupTiming } = await import("../../src/cleanup.ts")
    const { clearThreads, collectStoreThreads, MIN_AGE_MS } = await import("../../src/threads.ts")
    const { ensureDefaults, setSchedule, takeBack } = await import("../../src/schedules.ts")

    // Preserve engine-only fields while checking fixture literals against their full types.
    const saveTask = (task: KeptTask) => store.save("task", task)
    const saveQuest = (quest: Kept) => store.save("quest", quest)
    const prodWaitsMs = [...cleanupTiming.waits]

    function makeLoad(online: boolean, now = Date.now()): Load {
      return {
        at: now,
        online,
        cores: 8,
        load1: online ? 0.5 : 0,
        freeGb: online ? 12 : 0,
        totalGb: 16,
        diskGb: 100,
        ...(!online ? { error: "The server does not answer." } : {}),
      }
    }

    function createFixtureHarness(
      runTag: string,
      projectId: string,
      workerConfigs: Record<AllServerId, WorkerDelayConfig>,
    ) {
      const threadsByServer = new Map<AllServerId, FakeThread[]>([
        ["w1", []],
        ["w2", []],
        ["w3", []],
        [GOD_SERVER, []],
      ])
      const threadById = new Map<string, FakeThread>()
      const settleEvents: {
        threadId: string
        server: AllServerId
        groupId?: string
        requestedAtPerf: number
        confirmedAtPerf: number
        atWall: number
      }[] = []
      const settleRequests: { threadId: string; server: AllServerId; requestedAtPerf: number }[] = []
      const gitDropDoneByQuest = new Map<number, number>()
      const failChangedDuringFetch = new Map<string, number>()

      let duplicateSettles = 0
      let worktreesRemoved = 0
      let triggerPerf: number | null = null
      let trackedEligibleIds: ReadonlySet<string> = new Set()
      let allInFlight = 0
      let inFlight = 0
      let maxInFlightCalls = 0
      const inFlightByServer = new Map<AllServerId, number>()
      let maxInFlightWorkers = 0
      let inFlightSettles = 0
      let maxInFlightSettles = 0
      let firstDispatchPerf: number | null = null
      let lastDispatchPerf: number | null = null
      let idleSincePerf: number | null = null
      let maxIdleGapWhileUnsettledMs = 0
      let totalWorkerCalls = 0
      let workerSleepMsTotal = 0
      let workerBusyMsTotal = 0
      let workerOverheadMsMax = 0

      function hasUnsettledEligible(): boolean {
        for (const id of trackedEligibleIds) {
          if (!threadById.get(id)?.settled) return true
        }
        return false
      }

      function markTrigger(t0Perf: number, eligibleIds: ReadonlySet<string>) {
        triggerPerf = t0Perf
        trackedEligibleIds = eligibleIds
        idleSincePerf = t0Perf
      }

      async function sleepTracked(ms: number, counted: boolean) {
        if (ms <= 0) return
        const s0 = performance.now()
        await Bun.sleep(ms)
        const actual = performance.now() - s0
        if (counted) {
          workerSleepMsTotal += ms
          const overhead = Math.max(0, actual - ms)
          if (overhead > workerOverheadMsMax) workerOverheadMsMax = overhead
        }
      }

      function addThread(t: FakeThread): FakeThread {
        threadsByServer.get(t.server)!.push(t)
        threadById.set(t.threadId, t)
        return t
      }

      function toListed(t: FakeThread): Listed {
        return {
          threadId: t.threadId,
          projectId: t.projectId,
          title: t.title,
          status: t.status,
          link: t.link,
          createdAt: t.createdAt,
          updatedAt: t.updatedAt,
          settled: t.settled,
          settledAt: t.settledAtWall ? new Date(t.settledAtWall).toISOString() : null,
          snoozed: t.snoozed,
          pinned: t.pinned,
          blockedOnThreadWait: t.blockedOnThreadWait,
          pendingBackgroundTasks: t.pendingBackgroundTasks,
          waitingForInput: t.waitingForInput,
          parentThreadId: t.parentThreadId,
        }
      }

      function groupVisibility(deadlinePerf: number): GroupVisibilitySnapshot[] {
        const byGroup = new Map<string, { group: Group; members: FakeThread[] }>()
        for (const t of threadById.values()) {
          if (!t.group) continue
          let entry = byGroup.get(t.group.id)
          if (!entry) {
            entry = { group: t.group, members: [] }
            byGroup.set(t.group.id, entry)
          }
          entry.members.push(t)
        }
        const timelySettled = (m: FakeThread) =>
          m.settled && (m.settledAtPerf === undefined || m.settledAtPerf <= deadlinePerf)
        return [...byGroup.values()].map(({ group, members }) => ({
          groupId: group.id,
          groupName: group.name,
          totalMembers: members.length,
          remainingVisible: members.filter(m => !timelySettled(m)).length,
          remainingEligible: members.filter(m => m.syntheticRole === "eligible" && !timelySettled(m)).length,
          remainingProtected: members.filter(m => m.syntheticRole !== "eligible" && !timelySettled(m)).length,
        }))
      }

      function install() {
        byAgent.run = async (server, script, env) => {
          const sid = server.id as AllServerId
          const cfg = workerConfigs[sid]
          if (!cfg) return { ok: false, out: "", err: `Unknown server ${server.id}` }

          const startPerf = performance.now()
          const counted = triggerPerf !== null && startPerf >= triggerPerf
          const isSettleCall = script.includes("thread settle")

          allInFlight++
          if (counted) {
            if (inFlight === 0 && idleSincePerf !== null && hasUnsettledEligible()) {
              const gap = startPerf - idleSincePerf
              if (gap > maxIdleGapWhileUnsettledMs) maxIdleGapWhileUnsettledMs = gap
            }
            totalWorkerCalls++
            if (firstDispatchPerf === null || startPerf < firstDispatchPerf) firstDispatchPerf = startPerf
            if (lastDispatchPerf === null || startPerf > lastDispatchPerf) lastDispatchPerf = startPerf
            inFlight++
            if (inFlight > maxInFlightCalls) maxInFlightCalls = inFlight
            inFlightByServer.set(sid, (inFlightByServer.get(sid) ?? 0) + 1)
            if (inFlightByServer.size > maxInFlightWorkers) maxInFlightWorkers = inFlightByServer.size
            if (isSettleCall) {
              inFlightSettles++
              if (inFlightSettles > maxInFlightSettles) maxInFlightSettles = inFlightSettles
            }
          }

          try {
            if (!cfg.online) return { ok: false, out: "", err: "The server does not answer." }

            // 1. T3 thread list (project-scoped or all-project)
            if (script.includes("thread list")) {
              await sleepTracked(cfg.listMs, counted)
              if (!cfg.online) return { ok: false, out: "", err: "The server does not answer." }
              const pid = env.ID || env.PROJ || projectId
              const rows = (threadsByServer.get(sid) ?? [])
                .filter(t => !pid || t.projectId === pid)
                .map(toListed)
              return { ok: true, out: JSON.stringify(rows), err: "" }
            }

            // 2. T3 thread show
            if (script.includes("thread show")) {
              await sleepTracked(cfg.showMs, counted)
              if (!cfg.online) return { ok: false, out: "", err: "The server does not answer." }
              const found = env.ID ? threadById.get(env.ID) : undefined
              if (!found || found.server !== sid) {
                return { ok: false, out: "", err: `Thread ${env.ID ?? ""} was not found.` }
              }
              return {
                ok: true,
                out: JSON.stringify({
                  thread: {
                    threadId: found.threadId,
                    projectId: found.projectId,
                    title: found.title,
                    status: found.status,
                    link: found.link,
                    branch: found.branch,
                    worktreePath: found.worktreePath,
                    createdAt: found.createdAt,
                    updatedAt: found.updatedAt,
                    settled: found.settled,
                    settledAt: found.settledAtWall ? new Date(found.settledAtWall).toISOString() : null,
                    snoozed: found.snoozed,
                    pinned: found.pinned,
                    waitingForInput: found.waitingForInput,
                    blockedOnThreadWait: found.blockedOnThreadWait,
                    pendingBackgroundTasks: found.pendingBackgroundTasks,
                    pendingRequestCount: found.pendingRequestCount,
                    runCount: 1,
                    activeRunId: found.status === "running" ? `run-${found.threadId}:ordinal:1` : null,
                    latestRunId: `run-${found.threadId}:ordinal:1`,
                  },
                  messages: [],
                }),
                err: "",
              }
            }

            // 3. T3 thread unsettle (Take back)
            if (script.includes("thread unsettle")) {
              await sleepTracked(cfg.settleMs, counted)
              const found = env.ID ? threadById.get(env.ID) : undefined
              if (!found || found.server !== sid) return { ok: false, out: "", err: "Thread was not found." }
              found.settled = false
              found.settledAtPerf = undefined
              found.settledAtWall = undefined
              found.updatedAt = new Date().toISOString()
              return { ok: true, out: "", err: "" }
            }

            // 4. T3 thread settle
            if (isSettleCall) {
              const requestedAtPerf = performance.now()
              if (env.ID) settleRequests.push({ threadId: env.ID, server: sid, requestedAtPerf })
              await sleepTracked(cfg.settleMs, counted)
              if (!cfg.online) return { ok: false, out: "", err: "The server does not answer." }
              const found = env.ID ? threadById.get(env.ID) : undefined
              if (!found || found.server !== sid) return { ok: false, out: "", err: "Thread was not found." }
              if ((found.refuseSettleLeft ?? 0) > 0) {
                found.refuseSettleLeft = (found.refuseSettleLeft ?? 0) - 1
                return { ok: false, out: "", err: found.refuseSettleWhy ?? "Thread is still running background agents or commands." }
              }
              if (found.settled) {
                duplicateSettles++
              } else {
                const confirmedAtPerf = performance.now()
                const atWall = Date.now()
                found.settled = true
                found.settledAtPerf = confirmedAtPerf
                found.settledAtWall = atWall
                found.updatedAt = new Date(atWall).toISOString()
                settleEvents.push({
                  threadId: found.threadId,
                  server: sid,
                  groupId: found.group?.id,
                  requestedAtPerf,
                  confirmedAtPerf,
                  atWall,
                })
              }
              return { ok: true, out: "", err: "" }
            }

            // 5. Read-only saved-thread Git verification (checkSavedThread in src/thread-safety.ts)
            if (script.includes("echo @saved")) {
              await sleepTracked(cfg.checkSavedMs, counted)
              if (!cfg.online) return { ok: false, out: "", err: "The server does not answer." }
              const branch = env.BRANCH ?? ""
              const wt = env.WT ?? ""
              const match = (threadsByServer.get(sid) ?? []).find(t =>
                (branch && t.branch === branch) || (wt && t.worktreePath === wt),
              )
              if (match && (match.uncommitted || match.notOnOrigin)) {
                return { ok: false, out: "", err: "Worktree has uncommitted changes or commit is not on origin" }
              }
              return { ok: true, out: "@saved\n", err: "" }
            }

            // 6. WORKTREE_SCRIPT (src/cleanup.ts)
            if (script.includes("Worktrees changed during fetch") || (script.includes("echo @done") && script.includes("git -C"))) {
              await sleepTracked(cfg.worktreeMs, counted)
              if (!cfg.online) return { ok: false, out: "", err: "The server does not answer." }
              const qn = Number(env.QN ?? "0")
              const failKey = `${sid}:${qn}`
              const leftFails = failChangedDuringFetch.get(failKey) ?? 0
              if (leftFails > 0) {
                failChangedDuringFetch.set(failKey, leftFails - 1)
                return { ok: false, out: "", err: "Worktrees changed during fetch" }
              }
              const unsettledSet = new Set((env.UNSETTLED ?? "").split("\n").map(x => x.trim()).filter(Boolean))
              const lines: string[] = []
              const mode = env.MODE || "quest"
              if (mode === "quest" && qn > 0) {
                const prefix = `ichor/q${qn}-`
                for (const t of threadsByServer.get(sid) ?? []) {
                  if (t.projectId !== env.ID || !t.branch?.startsWith(prefix) || !t.worktreeExists || !t.worktreePath) continue
                  if (unsettledSet.has(t.branch) || unsettledSet.has(`refs/heads/${t.branch}`)) {
                    lines.push(`@retry its thread is not settled\t${t.worktreePath}`)
                  } else if (t.uncommitted) {
                    lines.push(`@kept has uncommitted changes\t${t.worktreePath}`)
                  } else if (t.notOnOrigin) {
                    lines.push(`@kept commit is not on origin\t${t.worktreePath}`)
                  } else {
                    t.worktreeExists = false
                    worktreesRemoved++
                    lines.push(`@removed ${t.branch}\t${t.worktreePath}`)
                  }
                }
              }
              lines.push("@done")
              return { ok: true, out: `${lines.join("\n")}\n`, err: "" }
            }

            // 7. git() remote branch deletion / repo scripts (src/git.ts)
            if (script.includes("echo @ready")) {
              await sleepTracked(cfg.gitMs, counted)
              if (!cfg.online) return { ok: false, out: "", err: "The server does not answer." }
              if (script.includes("git push -q origin --delete") && env.B) {
                const m = /^ichor\/q(\d+)$/.exec(env.B)
                if (m) gitDropDoneByQuest.set(Number(m[1]), performance.now())
              }
              return { ok: true, out: "@ready\n", err: "" }
            }

            // 8. Read-only SQLite project list (src/threads.ts Part B)
            if (script.includes("projection_projects")) {
              return {
                ok: true,
                out: `@projects ${JSON.stringify([{ id: projectId, dir: `${home}/projects/${projectId}` }])}\n`,
                err: "",
              }
            }

            // 9. Thread stop / interrupt / configure fallback
            if (script.includes("thread stop") || script.includes("thread interrupt")) {
              return { ok: true, out: "", err: "" }
            }
            return { ok: true, out: "", err: "" }
          } finally {
            const endPerf = performance.now()
            allInFlight--
            if (counted) {
              workerBusyMsTotal += Math.max(0, endPerf - startPerf)
              inFlight--
              const curSrv = (inFlightByServer.get(sid) ?? 1) - 1
              if (curSrv <= 0) inFlightByServer.delete(sid)
              else inFlightByServer.set(sid, curSrv)
              if (isSettleCall) inFlightSettles--
              if (inFlight === 0) idleSincePerf = endPerf
            }
          }
        }
      }

      function trailingIdleGap(deadlinePerf: number): number {
        if (inFlight === 0 && idleSincePerf !== null && hasUnsettledEligible() && deadlinePerf > idleSincePerf) {
          return Math.max(maxIdleGapWhileUnsettledMs, deadlinePerf - idleSincePerf)
        }
        return maxIdleGapWhileUnsettledMs
      }

      return {
        runTag,
        threadsByServer,
        threadById,
        settleEvents,
        settleRequests,
        gitDropDoneByQuest,
        failChangedDuringFetch,
        markTrigger,
        trailingIdleGap,
        get allInFlight() { return allInFlight },
        get inFlight() { return inFlight },
        get maxInFlightCalls() { return maxInFlightCalls },
        get maxInFlightWorkers() { return maxInFlightWorkers },
        get maxInFlightSettles() { return maxInFlightSettles },
        get firstDispatchPerf() { return firstDispatchPerf },
        get lastDispatchPerf() { return lastDispatchPerf },
        get totalWorkerCalls() { return totalWorkerCalls },
        get workerSleepMsTotal() { return workerSleepMsTotal },
        get workerBusyMsTotal() { return workerBusyMsTotal },
        get workerOverheadMsMax() { return workerOverheadMsMax },
        get duplicateSettles() { return duplicateSettles },
        get worktreesRemoved() { return worktreesRemoved },
        addThread,
        groupVisibility,
        install,
      }
    }

    async function drainPending(harness: { allInFlight: number }, maxMs = DRAIN_MAX_MS) {
      const end = performance.now() + maxMs
      let quietSince: number | null = null
      while (performance.now() < end) {
        if (quests.busy.size === 0 && harness.allInFlight === 0) {
          if (quietSince === null) quietSince = performance.now()
          else if (performance.now() - quietSince >= 50) break
        } else {
          quietSince = null
        }
        await Bun.sleep(10)
      }
    }

    async function observeUntil(windowMs: number, done: () => boolean): Promise<number> {
      const start = performance.now()
      while (performance.now() - start < windowMs) {
        quests.tick()
        if (done()) break
        await Bun.sleep(15)
      }
      return performance.now()
    }

    function setupServers(configs: Record<AllServerId, WorkerDelayConfig>, now = Date.now()) {
      for (const sid of [...WORKER_IDS, GOD_SERVER] as AllServerId[]) {
        const cfg = configs[sid]
        store.save("server", {
          id: sid,
          ssh: `${sid}.invalid`,
          on: true,
          ...(sid === GOD_SERVER ? { only: "gods" as const } : {}),
          load: makeLoad(cfg.online, now),
        } satisfies Server)
      }
    }

    function makeProject(projectId: string, name: string): Project {
      return store.save("project", {
        id: projectId,
        name,
        url: `https://example.invalid/${projectId}.git`,
        branch: "main",
        rule: "only",
        servers: [...WORKER_IDS],
        push: "alone",
        models: { god: MODEL, leader: MODEL, party: MODEL, judge: MODEL, helper: MODEL },
      } satisfies Project)
    }

    function fastWorkerConfigs(): Record<AllServerId, WorkerDelayConfig> {
      return {
        w1: { online: true, listMs: 4, showMs: 2, checkSavedMs: 3, settleMs: 5, worktreeMs: 10, gitMs: 12 },
        w2: { online: true, listMs: 4, showMs: 2, checkSavedMs: 3, settleMs: 5, worktreeMs: 10, gitMs: 12 },
        w3: { online: true, listMs: 4, showMs: 2, checkSavedMs: 3, settleMs: 5, worktreeMs: 10, gitMs: 12 },
        [GOD_SERVER]: { online: true, listMs: 4, showMs: 2, checkSavedMs: 3, settleMs: 5, worktreeMs: 10, gitMs: 12 },
      }
    }

    function computeCommonMetrics(opts: {
      scenario: ScenarioId
      rep: number
      triggerKind: RepMetrics["triggerKind"]
      observationWindowMs: number
      cutoffMs: number | null
      t0Perf: number
      observedEndPerf: number
      pendingBusyAtDeadline: number
      simClockAdvanceMs: number
      simulatedRetryWaitMs: number | null
      harness: ReturnType<typeof createFixtureHarness>
      eligibleIds: Set<string>
      protectedIds: Set<string>
      cleanupAtDeltaMs: number | null
      recordPersistedMs: number | null
      gitCompletedMs: number | null
      extra?: Partial<RepMetrics>
    }): RepMetrics {
      const deadlinePerf = opts.t0Perf + opts.observationWindowMs
      const cutoffPerf = opts.cutoffMs !== null ? opts.t0Perf + opts.cutoffMs : null

      // Derive all settlement counts from actual monotonic confirmation timestamps relative to trigger,
      // never from polling wakeups and never counting post-deadline drain activity as timely success.
      const allEligibleSettled = opts.harness.settleEvents.filter(
        e => opts.eligibleIds.has(e.threadId) && e.confirmedAtPerf >= opts.t0Perf,
      )
      const timelyEligibleSettled = allEligibleSettled.filter(e => e.confirmedAtPerf <= deadlinePerf)
      const postDeadlineSettled = allEligibleSettled.filter(e => e.confirmedAtPerf > deadlinePerf)

      const timelySet = new Set(timelyEligibleSettled.map(e => e.threadId))
      const finalSet = new Set(allEligibleSettled.map(e => e.threadId))
      const settledEligible = timelySet.size
      const settledEligibleFinal = finalSet.size
      const postDeadlineSettledEligible = settledEligibleFinal - settledEligible
      const expectedEligible = opts.eligibleIds.size
      const unsettledEligibleInWindow = expectedEligible - settledEligible

      const settledAtCutoff = cutoffPerf !== null
        ? new Set(allEligibleSettled.filter(e => e.confirmedAtPerf <= cutoffPerf).map(e => e.threadId)).size
        : null

      const eligibleRequests = opts.harness.settleRequests.filter(
        r => opts.eligibleIds.has(r.threadId) && r.requestedAtPerf >= opts.t0Perf && r.requestedAtPerf <= deadlinePerf,
      )
      const firstSettleRequestMs = eligibleRequests.length
        ? round2(Math.min(...eligibleRequests.map(r => r.requestedAtPerf)) - opts.t0Perf)
        : null
      const lastSettleRequestMs = eligibleRequests.length
        ? round2(Math.max(...eligibleRequests.map(r => r.requestedAtPerf)) - opts.t0Perf)
        : null

      const firstConfirmedSettleMs = timelyEligibleSettled.length
        ? round2(Math.min(...timelyEligibleSettled.map(e => e.confirmedAtPerf)) - opts.t0Perf)
        : null
      // Never substitute the deadline for completion: only report lastConfirmedSettleMs when all eligible settled timely.
      const lastConfirmedSettleMs = settledEligible === expectedEligible && expectedEligible > 0
        ? round2(Math.max(...timelyEligibleSettled.map(e => e.confirmedAtPerf)) - opts.t0Perf)
        : null

      const firstDispatchMs = opts.harness.firstDispatchPerf !== null
        ? round2(opts.harness.firstDispatchPerf - opts.t0Perf)
        : null
      const lastDispatchMs = opts.harness.lastDispatchPerf !== null
        ? round2(opts.harness.lastDispatchPerf - opts.t0Perf)
        : null
      const maxIdleGapWhileUnsettledMs = round2(opts.harness.trailingIdleGap(Math.min(opts.observedEndPerf, deadlinePerf)))

      let remainingProtected = 0
      let protectedAccidentallySettled = 0
      for (const id of opts.protectedIds) {
        const t = opts.harness.threadById.get(id)
        if (t && !t.settled) remainingProtected++
        else protectedAccidentallySettled++
      }

      const groups = opts.harness.groupVisibility(deadlinePerf)
      const visibleGroupsRemaining = groups.filter(g => g.remainingVisible > 0).length
      const visibleMembersRemaining = groups.reduce((acc, g) => acc + g.remainingVisible, 0)
      const pendingBusyAtExit = quests.busy.size + opts.harness.allInFlight

      const { diagnosis, diagnosisDetail } = classifyTiming({
        expectedEligible,
        settledEligible,
        settledAtCutoff,
        postDeadlineSettledEligible: Math.max(postDeadlineSettledEligible, postDeadlineSettled.length),
        cutoffMs: opts.cutoffMs,
        observationWindowMs: opts.observationWindowMs,
        firstDispatchMs,
        lastDispatchMs,
        firstSettleRequestMs,
        lastConfirmedSettleMs,
        maxIdleGapWhileUnsettledMs,
        totalWorkerCalls: opts.harness.totalWorkerCalls,
        workerSleepMsTotal: round2(opts.harness.workerSleepMsTotal),
        workerBusyMsTotal: round2(opts.harness.workerBusyMsTotal),
        workerOverheadMsMax: round2(opts.harness.workerOverheadMsMax),
        pendingBusyAtDeadline: opts.pendingBusyAtDeadline,
      })

      return {
        scenario: opts.scenario,
        rep: opts.rep,
        triggerKind: opts.triggerKind,
        prodWaitsMs,
        observationWindowMs: opts.observationWindowMs,
        cutoffMs: opts.cutoffMs,
        wallElapsedMs: round2(opts.observedEndPerf - opts.t0Perf),
        wallElapsedWithDrainMs: round2(performance.now() - opts.t0Perf),
        simClockAdvanceMs: opts.simClockAdvanceMs,
        simulatedRetryWaitMs: opts.simulatedRetryWaitMs,
        expectedEligible,
        settledEligible,
        settledAtCutoff,
        unsettledEligibleInWindow,
        postDeadlineSettledEligible,
        settledEligibleFinal,
        expectedProtected: opts.protectedIds.size,
        remainingProtected,
        protectedAccidentallySettled,
        duplicateSettles: opts.harness.duplicateSettles,
        worktreesRemoved: opts.harness.worktreesRemoved,
        pendingBusyAtDeadline: opts.pendingBusyAtDeadline,
        pendingBusyAtExit,
        firstDispatchMs,
        lastDispatchMs,
        maxInFlightCalls: opts.harness.maxInFlightCalls,
        maxInFlightWorkers: opts.harness.maxInFlightWorkers,
        maxInFlightSettles: opts.harness.maxInFlightSettles,
        maxIdleGapWhileUnsettledMs,
        totalWorkerCalls: opts.harness.totalWorkerCalls,
        workerSleepMsTotal: round2(opts.harness.workerSleepMsTotal),
        workerBusyMsTotal: round2(opts.harness.workerBusyMsTotal),
        workerOverheadMsMax: round2(opts.harness.workerOverheadMsMax),
        firstSettleRequestMs,
        lastSettleRequestMs,
        firstConfirmedSettleMs,
        lastConfirmedSettleMs,
        cleanupAtDeltaMs: opts.cleanupAtDeltaMs,
        recordPersistedMs: opts.recordPersistedMs,
        gitCompletedMs: opts.gitCompletedMs,
        visibleGroupsTotal: groups.length,
        visibleGroupsRemaining,
        visibleMembersRemaining,
        diagnosis,
        diagnosisDetail,
        groups,
        ...opts.extra,
      }
    }

    // -----------------------------------------------------------------------
    // Scenario 1: Husk Backlog + Restart with Pre-existing Completed Work
    // Observed Husk counts: 80 visible members in 28 open quests (62 in Angel
    // review, 18 in working; 79 completed overall, 1 active Angel).
    // Synthetic role/eligibility assignments inside the 80 members:
    //   - Review phase (21 quests, 62 visible members):
    //       1 active Angel (running on beta-gods)
    //       1 completed sibling with uncommitted work (protected)
    //       1 completed sibling in Schedule.keep (protected)
    //       59 eligible completed task threads (builders/scouts/testers)
    //   - Working phase (7 quests, 18 visible members):
    //       1 completed sibling with parked work (protected)
    //       1 completed sibling with retryMerge (protected)
    //       16 eligible completed task threads
    //   Total: 80 visible = 79 completed + 1 active = 75 eligible + 5 protected/active.
    // -----------------------------------------------------------------------
    async function runHuskBacklogRestart(): Promise<RepMetrics> {
      const runTag = `husk-r${rep}`
      const projectId = `bench-${runTag}`
      const now = Date.now()
      const configs = fastWorkerConfigs()
      setupServers(configs, now)
      ensureDefaults(now)
      setSchedule({ id: "threads", on: true }, now)
      const project = makeProject(projectId, `Husk Backlog ${rep}`)
      const harness = createFixtureHarness(runTag, projectId, configs)
      const questIds: string[] = []
      const eligibleIds = new Set<string>()
      const protectedIds = new Set<string>()
      const keepIds: string[] = []

      const createdAtIso = new Date(now - 5 * 60_000).toISOString()
      const updatedAtIso = new Date(now - 2 * 60_000).toISOString() // < 30 min quiet window!
      let threadSeq = 0
      let questNBase = rep * 100

      // 21 open quests in Angel review (`judging`) -> 62 visible members total (20 * 3 + 1 * 2 = 62)
      for (let qi = 0; qi < 21; qi++) {
        const qn = ++questNBase
        const qid = `${projectId}-rev-${qi + 1}`
        const qCommit = fakeSha(qn * 100)
        const qBase: Kept = {
          id: qid,
          n: qn,
          project: project.id,
          title: `Review quest ${qi + 1}`,
          goal: "Synthetic Husk review-phase fixture",
          state: "judging",
          round: 1,
          at: now - 10 * 60_000,
          began: now - 9 * 60_000,
          commit: qCommit,
          provedCommit: qCommit,
          passed: qCommit,
          clash: { files: ["src/shared.ts"] },
          ...(qi === 0 ? { turn: { at: now - 30_000, files: ["src/shared.ts"] } } : {}),
        }
        const group = groupOf(qBase)
        const memberCount = qi < 20 ? 3 : 2
        const qThreads: string[] = []

        for (let mi = 0; mi < memberCount; mi++) {
          threadSeq++
          if (qi === 0 && mi === 0) {
            const angelId = `thr-${runTag}-angel-${threadSeq}`
            const angelBranch = `ichor/q${qn}-judge-flash-1`
            qBase.judge = {
              server: GOD_SERVER,
              thread: angelId,
              link: `t3://bench/${angelId}`,
              model: MODEL,
              branch: angelBranch,
              started: now - 60_000,
            }
            qThreads.push(angelId)
            protectedIds.add(angelId)
            harness.addThread({
              threadId: angelId,
              projectId: project.id,
              server: GOD_SERVER,
              title: `[Q${qn}][ANGEL R1] ${qBase.title}`,
              branch: angelBranch,
              worktreePath: `${home}/worktrees/${angelId}`,
              worktreeExists: true,
              link: `t3://bench/${angelId}`,
              status: "running",
              createdAt: createdAtIso,
              updatedAt: new Date(now - 5_000).toISOString(),
              settled: false,
              group,
              parentThreadId: null,
              pendingBackgroundTasks: [],
              pendingRequestCount: 0,
              waitingForInput: false,
              blockedOnThreadWait: false,
              pinned: false,
              snoozed: false,
              syntheticRole: "active-angel",
            })
            continue
          }

          const taskN = mi + 1
          const sid = WORKER_IDS[(qi + mi) % WORKER_IDS.length]!
          const tid = `${qid}-t${taskN}`
          const threadId = `thr-${runTag}-rev-${threadSeq}`
          const branch = `ichor/q${qn}-${taskN}-part`
          const commit = fakeSha(qn * 100 + taskN)
          const isUnsaved = qi === 1 && mi === 0
          const isKeep = qi === 2 && mi === 0
          const role = taskN === 3 ? "scout" : "builder"
          const run: Run = {
            server: sid,
            thread: threadId,
            link: `t3://bench/${threadId}`,
            model: MODEL,
            branch,
            started: now - 8 * 60_000,
            ended: now - 2 * 60_000,
          }
          const task: KeptTask = {
            id: tid,
            quest: qid,
            n: taskN,
            title: `Review part ${taskN}`,
            brief: "Synthetic completed task",
            role,
            after: [],
            state: "done",
            tries: 1,
            run,
            ...(role === "scout" ? { summary: "Scout findings recorded." } : { commit, ...(isUnsaved ? {} : { proved: commit }), summary: "Saved on origin." }),
          }
          store.save("task", task)
          qThreads.push(threadId)

          if (isUnsaved) protectedIds.add(threadId)
          else if (isKeep) {
            protectedIds.add(threadId)
            keepIds.push(threadId)
          } else {
            eligibleIds.add(threadId)
          }

          harness.addThread({
            threadId,
            projectId: project.id,
            server: sid,
            title: `[Q${qn}][T${taskN}][${role.toUpperCase()}] ${task.title}`,
            branch,
            worktreePath: `${home}/worktrees/${threadId}`,
            worktreeExists: true,
            link: `t3://bench/${threadId}`,
            status: "completed",
            createdAt: createdAtIso,
            updatedAt: updatedAtIso,
            settled: false,
            group,
            parentThreadId: null,
            pendingBackgroundTasks: [],
            pendingRequestCount: 0,
            waitingForInput: false,
            blockedOnThreadWait: false,
            pinned: false,
            snoozed: false,
            uncommitted: isUnsaved,
            syntheticRole: isUnsaved ? "protected-unsaved" : isKeep ? "protected-keep" : "eligible",
          })
        }

        qBase.threads = qThreads
        store.save("quest", qBase)
        questIds.push(qid)
      }

      // 7 open quests in `working` -> 18 visible members total (4 * 3 + 3 * 2 = 18)
      for (let wi = 0; wi < 7; wi++) {
        const qn = ++questNBase
        const qid = `${projectId}-wrk-${wi + 1}`
        const qBase: Kept = {
          id: qid,
          n: qn,
          project: project.id,
          title: `Working quest ${wi + 1}`,
          goal: "Synthetic Husk working-phase fixture",
          state: "working",
          round: 1,
          at: now - 10 * 60_000,
          began: now - 9 * 60_000,
        }
        const group = groupOf(qBase)
        const memberCount = wi < 4 ? 3 : 2
        const qThreads: string[] = []

        for (let mi = 0; mi < memberCount; mi++) {
          threadSeq++
          const taskN = mi + 1
          const sid = WORKER_IDS[(wi + mi) % WORKER_IDS.length]!
          const tid = `${qid}-t${taskN}`
          const threadId = `thr-${runTag}-wrk-${threadSeq}`
          const branch = `ichor/q${qn}-${taskN}-part`
          const commit = fakeSha(qn * 100 + taskN)
          const isParked = wi === 0 && mi === 0
          const isRetryMerge = wi === 1 && mi === 0
          const run: Run = {
            server: sid,
            thread: threadId,
            link: `t3://bench/${threadId}`,
            model: MODEL,
            branch,
            started: now - 8 * 60_000,
            ended: now - 2 * 60_000,
          }
          const task: KeptTask = {
            id: tid,
            quest: qid,
            n: taskN,
            title: `Working part ${taskN}`,
            brief: "Synthetic completed task in working quest",
            role: "builder",
            after: [],
            state: "done",
            tries: 1,
            run,
            commit,
            proved: commit,
            summary: "Saved on origin.",
            ...(isParked ? { parked: { thread: threadId, branch, why: "Parked for pickup" } } : {}),
            ...(isRetryMerge ? { retryMerge: { files: ["src/a.ts"], questBranch: `ichor/q${qn}` } } : {}),
          }
          store.save("task", task)
          qThreads.push(threadId)

          if (isParked || isRetryMerge) protectedIds.add(threadId)
          else eligibleIds.add(threadId)

          harness.addThread({
            threadId,
            projectId: project.id,
            server: sid,
            title: `[Q${qn}][T${taskN}][BUILDER] ${task.title}`,
            branch,
            worktreePath: `${home}/worktrees/${threadId}`,
            worktreeExists: true,
            link: `t3://bench/${threadId}`,
            status: "completed",
            createdAt: createdAtIso,
            updatedAt: updatedAtIso,
            settled: false,
            group,
            parentThreadId: null,
            pendingBackgroundTasks: [],
            pendingRequestCount: 0,
            waitingForInput: false,
            blockedOnThreadWait: false,
            pinned: false,
            snoozed: false,
            syntheticRole: isParked ? "protected-parked" : isRetryMerge ? "protected-retry-merge" : "eligible",
          })
        }

        const holdTid = `${qid}-hold`
        saveTask({
          id: holdTid,
          quest: qid,
          n: 99,
          title: "Held follow-up",
          brief: "Waits on unfulfilled dependency so quest stays in working",
          role: "builder",
          after: [999],
          state: "waiting",
          tries: 0,
        } satisfies Task)

        qBase.threads = qThreads
        store.save("quest", qBase)
        questIds.push(qid)
      }

      const sched = store.get("schedule", "threads")
      if (sched) store.save("schedule", { ...sched, keep: keepIds })

      // Keep the entire store in view for cross-quest conflicts. Older public
      // indexes ignore the lifecycle argument and may have no completion map.
      const docs = {
        projects: [project],
        quests: store.all("quest"),
        tasks: store.all("task"),
        routines: store.all("routine"),
      }
      let eligibilityReviewCount = 0
      let eligibilityWorkingCount = 0
      for (const questId of questIds) {
        const snapshot = collectStoreThreads(docs, { questId })
        for (const [threadId, proof] of snapshot.completions ?? []) {
          if (snapshot.claims.get(threadId)?.quest !== questId || snapshot.blocked.has(threadId) ||
              snapshot.activeRunIds.has(threadId) || !eligibleIds.has(threadId) || !proof.receipt) continue
          if (threadId.includes("-rev-")) eligibilityReviewCount++
          else if (threadId.includes("-wrk-")) eligibilityWorkingCount++
        }
      }

      assert.equal(harness.threadById.size, 80, "Fixture must have exactly 80 visible members")
      assert.equal(questIds.length, 28, "Fixture must have exactly 28 open quests")
      assert.equal(eligibleIds.size + protectedIds.size, 80, "Eligible + protected must equal 80")

      harness.install()
      const t0Perf = performance.now()
      harness.markTrigger(t0Perf, eligibleIds)
      let observedEndPerf = t0Perf
      let pendingBusyAtDeadline = 0
      try {
        observedEndPerf = await observeUntil(HUSK_DEADLINE_MS, () => {
          for (const id of eligibleIds) {
            if (!harness.threadById.get(id)?.settled) return false
          }
          return true
        })
        pendingBusyAtDeadline = quests.busy.size + harness.allInFlight
      } finally {
        await drainPending(harness)
        quests.haltEngine()
        byAgent.run = undefined
      }

      return computeCommonMetrics({
        scenario: "husk-backlog-restart",
        rep,
        triggerKind: "startup",
        observationWindowMs: HUSK_DEADLINE_MS,
        cutoffMs: ORIGINAL_HUSK_CUTOFF_MS,
        t0Perf,
        observedEndPerf,
        pendingBusyAtDeadline,
        simClockAdvanceMs: 0,
        simulatedRetryWaitMs: null,
        harness,
        eligibleIds,
        protectedIds,
        cleanupAtDeltaMs: null,
        recordPersistedMs: null,
        gitCompletedMs: null,
        extra: { eligibilityReviewCount, eligibilityWorkingCount },
      })
    }

    // -----------------------------------------------------------------------
    // Scenario 2: Rapid working -> review transition before dispatch
    // -----------------------------------------------------------------------
    async function runRapidWorkingToReview(): Promise<RepMetrics> {
      const runTag = `rapid-r${rep}`
      const projectId = `bench-${runTag}`
      const now = Date.now()
      const configs = fastWorkerConfigs()
      setupServers(configs, now)
      ensureDefaults(now)
      setSchedule({ id: "threads", on: true }, now)
      const project = makeProject(projectId, `Rapid Transition ${rep}`)
      const harness = createFixtureHarness(runTag, projectId, configs)

      const qn = rep * 100 + 1
      const qid = `${projectId}-q1`
      const qCommit = fakeSha(qn * 10)
      const qInitial: Kept = {
        id: qid,
        n: qn,
        project: project.id,
        title: "Rapid working to review",
        goal: "Tasks finish and quest enters judging before cleanup dispatch",
        state: "working",
        round: 1,
        at: now - 5 * 60_000,
        began: now - 4 * 60_000,
      }
      const group = groupOf(qInitial)
      store.save("quest", qInitial)

      const eligibleIds = new Set<string>()
      const protectedIds = new Set<string>()
      const qThreads: string[] = []

      for (let i = 1; i <= 3; i++) {
        const sid = WORKER_IDS[(i - 1) % WORKER_IDS.length]!
        const tid = `${qid}-t${i}`
        const threadId = `thr-${runTag}-t${i}`
        const branch = `ichor/q${qn}-${i}-part`
        const commit = fakeSha(qn * 10 + i)
        const role = i === 3 ? "scout" : "builder"
        const task: KeptTask = {
          id: tid,
          quest: qid,
          n: i,
          title: `Rapid part ${i}`,
          brief: "Completes right before review transition",
          role,
          after: [],
          state: "done",
          tries: 1,
          run: {
            server: sid,
            thread: threadId,
            link: `t3://bench/${threadId}`,
            model: MODEL,
            branch,
            started: now - 3 * 60_000,
            ended: now,
          },
          ...(role === "scout" ? { summary: "Scout complete." } : { commit, proved: commit, summary: "Built and proved." }),
        }
        store.save("task", task)
        qThreads.push(threadId)
        eligibleIds.add(threadId)
        harness.addThread({
          threadId,
          projectId: project.id,
          server: sid,
          title: `[Q${qn}][T${i}][${role.toUpperCase()}] ${task.title}`,
          branch,
          worktreePath: `${home}/worktrees/${threadId}`,
          worktreeExists: true,
          link: `t3://bench/${threadId}`,
          status: "completed",
          createdAt: new Date(now - 3 * 60_000).toISOString(),
          updatedAt: new Date(now).toISOString(),
          settled: false,
          group,
          parentThreadId: null,
          pendingBackgroundTasks: [],
          pendingRequestCount: 0,
          waitingForInput: false,
          blockedOnThreadWait: false,
          pinned: false,
          snoozed: false,
          syntheticRole: "eligible",
        })
      }

      const angelId = `thr-${runTag}-angel`
      const angelBranch = `ichor/q${qn}-judge-flash-1`
      qThreads.push(angelId)
      protectedIds.add(angelId)
      harness.addThread({
        threadId: angelId,
        projectId: project.id,
        server: GOD_SERVER,
        title: `[Q${qn}][ANGEL R1] ${qInitial.title}`,
        branch: angelBranch,
        worktreePath: `${home}/worktrees/${angelId}`,
        worktreeExists: true,
        link: `t3://bench/${angelId}`,
        status: "running",
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
        settled: false,
        group,
        parentThreadId: null,
        pendingBackgroundTasks: [],
        pendingRequestCount: 0,
        waitingForInput: false,
        blockedOnThreadWait: false,
        pinned: false,
        snoozed: false,
        syntheticRole: "active-angel",
      })

      harness.install()
      const windowMs = 1_200
      const t0Perf = performance.now()
      const t0Wall = Date.now()
      harness.markTrigger(t0Perf, eligibleIds)

      saveQuest({
        ...qInitial,
        state: "judging",
        commit: qCommit,
        provedCommit: qCommit,
        threads: qThreads,
        judge: {
          server: GOD_SERVER,
          thread: angelId,
          link: `t3://bench/${angelId}`,
          model: MODEL,
          branch: angelBranch,
          started: t0Wall,
        },
      } satisfies Kept)

      let observedEndPerf = t0Perf
      let pendingBusyAtDeadline = 0
      try {
        observedEndPerf = await observeUntil(windowMs, () => [...eligibleIds].every(id => harness.threadById.get(id)?.settled))
        pendingBusyAtDeadline = quests.busy.size + harness.allInFlight
      } finally {
        await drainPending(harness)
        quests.haltEngine()
        byAgent.run = undefined
      }

      return computeCommonMetrics({
        scenario: "rapid-working-to-review",
        rep,
        triggerKind: "transition",
        observationWindowMs: windowMs,
        cutoffMs: null,
        t0Perf,
        observedEndPerf,
        pendingBusyAtDeadline,
        simClockAdvanceMs: 0,
        simulatedRetryWaitMs: null,
        harness,
        eligibleIds,
        protectedIds,
        cleanupAtDeltaMs: null,
        recordPersistedMs: null,
        gitCompletedMs: null,
      })
    }

    // -----------------------------------------------------------------------
    // Scenario 3: One newly completed individual task in an open working quest
    // -----------------------------------------------------------------------
    async function runSingleOpenTaskCompletion(): Promise<RepMetrics> {
      const runTag = `single-r${rep}`
      const projectId = `bench-${runTag}`
      const now = Date.now()
      const configs = fastWorkerConfigs()
      setupServers(configs, now)
      ensureDefaults(now)
      setSchedule({ id: "threads", on: true }, now)
      const project = makeProject(projectId, `Single Open Task ${rep}`)
      const harness = createFixtureHarness(runTag, projectId, configs)

      const qn = rep * 100 + 1
      const qid = `${projectId}-q1`
      const q: Kept = {
        id: qid,
        n: qn,
        project: project.id,
        title: "Open quest single completion",
        goal: "Settle task 1 immediately while task 2 keeps working",
        state: "working",
        round: 1,
        at: now - 2 * 60_000,
        began: now - 90_000,
      }
      const group = groupOf(q)
      const t1Id = `${qid}-t1`
      const t2Id = `${qid}-t2`
      const thr1 = `thr-${runTag}-t1`
      const thr2 = `thr-${runTag}-t2`
      const branch1 = `ichor/q${qn}-1-alpha`
      const branch2 = `ichor/q${qn}-2-beta`
      const commit1 = fakeSha(qn * 10 + 1)

      q.threads = [thr1, thr2]
      store.save("quest", q)

      const run1: Run = { server: "w1", thread: thr1, link: `t3://bench/${thr1}`, model: MODEL, branch: branch1, started: now - 60_000 }
      const run2: Run = { server: "w2", thread: thr2, link: `t3://bench/${thr2}`, model: MODEL, branch: branch2, started: now - 60_000 }

      saveTask({
        id: t1Id, quest: qid, n: 1, title: "Finish first", brief: "Finishes now", role: "builder", after: [], state: "running", tries: 1, run: run1,
      } satisfies KeptTask)
      saveTask({
        id: t2Id, quest: qid, n: 2, title: "Keep running", brief: "Stays active", role: "builder", after: [], state: "running", tries: 1, run: run2,
      } satisfies KeptTask)

      const fake1 = harness.addThread({
        threadId: thr1, projectId: project.id, server: "w1", title: `[Q${qn}][T1][BUILDER] Finish first`,
        branch: branch1, worktreePath: `${home}/worktrees/${thr1}`, worktreeExists: true, link: `t3://bench/${thr1}`,
        status: "running", createdAt: new Date(now - 60_000).toISOString(), updatedAt: new Date(now - 1_000).toISOString(),
        settled: false, group, parentThreadId: null, pendingBackgroundTasks: [], pendingRequestCount: 0,
        waitingForInput: false, blockedOnThreadWait: false, pinned: false, snoozed: false, syntheticRole: "eligible",
      })
      harness.addThread({
        threadId: thr2, projectId: project.id, server: "w2", title: `[Q${qn}][T2][BUILDER] Keep running`,
        branch: branch2, worktreePath: `${home}/worktrees/${thr2}`, worktreeExists: true, link: `t3://bench/${thr2}`,
        status: "running", createdAt: new Date(now - 60_000).toISOString(), updatedAt: new Date(now - 1_000).toISOString(),
        settled: false, group, parentThreadId: null, pendingBackgroundTasks: [], pendingRequestCount: 0,
        waitingForInput: false, blockedOnThreadWait: false, pinned: false, snoozed: false, syntheticRole: "active-builder",
      })

      const eligibleIds = new Set([thr1])
      harness.install()
      const windowMs = 1_200
      const t0Perf = performance.now()
      const t0Wall = Date.now()
      harness.markTrigger(t0Perf, eligibleIds)

      fake1.status = "completed"
      fake1.updatedAt = new Date(t0Wall).toISOString()
      saveTask({
        id: t1Id, quest: qid, n: 1, title: "Finish first", brief: "Finishes now", role: "builder", after: [],
        state: "done", tries: 1, commit: commit1, proved: commit1, summary: "Done and saved.",
        run: { ...run1, ended: t0Wall },
      } satisfies KeptTask)

      let observedEndPerf = t0Perf
      let pendingBusyAtDeadline = 0
      try {
        observedEndPerf = await observeUntil(windowMs, () => !!harness.threadById.get(thr1)?.settled)
        pendingBusyAtDeadline = quests.busy.size + harness.allInFlight
      } finally {
        await drainPending(harness)
        quests.haltEngine()
        byAgent.run = undefined
      }

      return computeCommonMetrics({
        scenario: "single-open-task-completion",
        rep,
        triggerKind: "completion",
        observationWindowMs: windowMs,
        cutoffMs: null,
        t0Perf,
        observedEndPerf,
        pendingBusyAtDeadline,
        simClockAdvanceMs: 0,
        simulatedRetryWaitMs: null,
        harness,
        eligibleIds,
        protectedIds: new Set([thr2]),
        cleanupAtDeltaMs: null,
        recordPersistedMs: null,
        gitCompletedMs: null,
      })
    }

    // -----------------------------------------------------------------------
    // Scenario 4: Active Angel + Protected Siblings + Personal Thread
    // -----------------------------------------------------------------------
    async function runActiveAndProtectedSiblings(): Promise<RepMetrics> {
      const runTag = `prot-r${rep}`
      const projectId = `bench-${runTag}`
      const now = Date.now()
      const configs = fastWorkerConfigs()
      setupServers(configs, now)
      ensureDefaults(now)
      setSchedule({ id: "threads", on: true }, now)
      const project = makeProject(projectId, `Protected Siblings ${rep}`)
      const harness = createFixtureHarness(runTag, projectId, configs)

      const qn = rep * 100 + 1
      const qid = `${projectId}-q1`
      const qCommit = fakeSha(qn * 10)
      const angelId = `thr-${runTag}-angel`
      const angelBranch = `ichor/q${qn}-judge-flash-1`
      const q: Kept = {
        id: qid,
        n: qn,
        project: project.id,
        title: "Mixed protected review quest",
        goal: "Settle only eligible completed tasks, protect every active/unsafe/personal thread",
        state: "judging",
        round: 1,
        at: now - 5 * 60_000,
        began: now - 4 * 60_000,
        commit: qCommit,
        provedCommit: qCommit,
        judge: {
          server: GOD_SERVER,
          thread: angelId,
          link: `t3://bench/${angelId}`,
          model: MODEL,
          branch: angelBranch,
          started: now - 30_000,
        },
      }
      const group = groupOf(q)
      const eligibleIds = new Set<string>()
      const protectedIds = new Set<string>()
      const qThreads: string[] = [angelId]

      protectedIds.add(angelId)
      harness.addThread({
        threadId: angelId, projectId: project.id, server: GOD_SERVER, title: `[Q${qn}][ANGEL R1] ${q.title}`,
        branch: angelBranch, worktreePath: `${home}/worktrees/${angelId}`, worktreeExists: true, link: `t3://bench/${angelId}`,
        status: "running", createdAt: new Date(now - 30_000).toISOString(), updatedAt: new Date(now - 2_000).toISOString(),
        settled: false, group, parentThreadId: null, pendingBackgroundTasks: [], pendingRequestCount: 0,
        waitingForInput: false, blockedOnThreadWait: false, pinned: false, snoozed: false, syntheticRole: "active-angel",
      })

      const addTaskThread = (
        n: number,
        sid: WorkerId,
        role: FakeThread["syntheticRole"],
        opts: { status?: string; uncommitted?: boolean; parked?: boolean; retryMerge?: boolean; childRunning?: boolean } = {},
      ) => {
        const tid = `${qid}-t${n}`
        const threadId = `thr-${runTag}-t${n}`
        const branch = `ichor/q${qn}-${n}-part`
        const commit = fakeSha(qn * 10 + n)
        const isRunning = opts.status === "running"
        const run: Run = {
          server: sid, thread: threadId, link: `t3://bench/${threadId}`, model: MODEL, branch,
          started: now - 4 * 60_000, ...(isRunning ? {} : { ended: now - 10_000 }),
        }
        saveTask({
          id: tid, quest: qid, n, title: `Sibling ${n}`, brief: "Mixed sibling fixture", role: "builder", after: [],
          state: isRunning ? "running" : "done", tries: 1, run,
          ...(isRunning ? {} : { commit, ...(opts.uncommitted ? {} : { proved: commit }), summary: "Done." }),
          ...(opts.parked ? { parked: { thread: threadId, branch, why: "Parked" } } : {}),
          ...(opts.retryMerge ? { retryMerge: { files: ["src/x.ts"], questBranch: `ichor/q${qn}` } } : {}),
        } satisfies KeptTask)
        qThreads.push(threadId)
        if (role === "eligible") eligibleIds.add(threadId)
        else protectedIds.add(threadId)
        harness.addThread({
          threadId, projectId: project.id, server: sid, title: `[Q${qn}][T${n}][BUILDER] Sibling ${n}`,
          branch, worktreePath: `${home}/worktrees/${threadId}`, worktreeExists: true, link: `t3://bench/${threadId}`,
          status: opts.status ?? "completed", createdAt: new Date(now - 4 * 60_000).toISOString(),
          updatedAt: new Date(now - 10_000).toISOString(), settled: false, group, parentThreadId: null,
          pendingBackgroundTasks: [], pendingRequestCount: 0, waitingForInput: false, blockedOnThreadWait: false,
          pinned: false, snoozed: false, uncommitted: opts.uncommitted, syntheticRole: role,
        })
        if (opts.childRunning) {
          const childId = `thr-${runTag}-child-${n}`
          protectedIds.add(childId)
          harness.addThread({
            threadId: childId, projectId: project.id, server: sid, title: "Live subagent child",
            branch: null, worktreePath: null, worktreeExists: false, link: `t3://bench/${childId}`,
            status: "running", createdAt: new Date(now - 15_000).toISOString(), updatedAt: new Date(now - 1_000).toISOString(),
            settled: false, group, parentThreadId: threadId, pendingBackgroundTasks: [], pendingRequestCount: 0,
            waitingForInput: false, blockedOnThreadWait: false, pinned: false, snoozed: false, syntheticRole: "protected-descendant",
          })
        }
      }

      addTaskThread(1, "w1", "eligible")
      addTaskThread(2, "w2", "eligible")
      addTaskThread(3, "w1", "active-builder", { status: "running" })
      addTaskThread(4, "w2", "protected-unsaved", { uncommitted: true })
      addTaskThread(5, "w3", "protected-descendant", { childRunning: true })
      addTaskThread(6, "w1", "protected-parked", { parked: true })
      addTaskThread(7, "w2", "protected-retry-merge", { retryMerge: true })

      const personalId = `thr-${runTag}-personal`
      protectedIds.add(personalId)
      harness.addThread({
        threadId: personalId, projectId: project.id, server: "w1", title: "My personal debugging notes",
        branch: "feature/my-experiment", worktreePath: `${home}/worktrees/${personalId}`, worktreeExists: true,
        link: `t3://bench/${personalId}`, status: "completed",
        createdAt: new Date(now - 60 * 60_000).toISOString(), updatedAt: new Date(now - 60 * 60_000).toISOString(),
        settled: false, parentThreadId: null, pendingBackgroundTasks: [], pendingRequestCount: 0,
        waitingForInput: false, blockedOnThreadWait: false, pinned: false, snoozed: false, syntheticRole: "personal",
      })

      q.threads = qThreads
      store.save("quest", q)

      harness.install()
      const windowMs = 1_200
      const t0Perf = performance.now()
      harness.markTrigger(t0Perf, eligibleIds)

      let observedEndPerf = t0Perf
      let pendingBusyAtDeadline = 0
      try {
        observedEndPerf = await observeUntil(windowMs, () => [...eligibleIds].every(id => harness.threadById.get(id)?.settled))
        pendingBusyAtDeadline = quests.busy.size + harness.allInFlight
      } finally {
        await drainPending(harness)
        quests.haltEngine()
        byAgent.run = undefined
      }

      return computeCommonMetrics({
        scenario: "active-and-protected-siblings",
        rep,
        triggerKind: "startup",
        observationWindowMs: windowMs,
        cutoffMs: null,
        t0Perf,
        observedEndPerf,
        pendingBusyAtDeadline,
        simClockAdvanceMs: 0,
        simulatedRetryWaitMs: null,
        harness,
        eligibleIds,
        protectedIds,
        cleanupAtDeltaMs: null,
        recordPersistedMs: null,
        gitCompletedMs: null,
      })
    }

    // -----------------------------------------------------------------------
    // Scenario 5: Simultaneous terminal groups using groupOf across workers
    // (w1, w2 fast; w3 slow worker)
    // -----------------------------------------------------------------------
    async function runSimultaneousTerminalGroups(): Promise<RepMetrics> {
      const runTag = `term-r${rep}`
      const projectId = `bench-${runTag}`
      const now = Date.now()
      const configs: Record<AllServerId, WorkerDelayConfig> = {
        w1: { online: true, listMs: 8, showMs: 4, checkSavedMs: 4, settleMs: 12, worktreeMs: 15, gitMs: 12 },
        w2: { online: true, listMs: 8, showMs: 4, checkSavedMs: 4, settleMs: 12, worktreeMs: 15, gitMs: 12 },
        w3: { online: true, listMs: 45, showMs: 20, checkSavedMs: 15, settleMs: 65, worktreeMs: 75, gitMs: 30 },
        [GOD_SERVER]: { online: true, listMs: 8, showMs: 4, checkSavedMs: 4, settleMs: 12, worktreeMs: 15, gitMs: 12 },
      }
      setupServers(configs, now)
      ensureDefaults(now)
      setSchedule({ id: "threads", on: true }, now)
      const project = makeProject(projectId, `Terminal Groups ${rep}`)
      const harness = createFixtureHarness(runTag, projectId, configs)

      const questCount = 6
      const questIds: string[] = []
      const questNums: number[] = []
      const eligibleIds = new Set<string>()
      const persistedByQuest = new Map<string, number>()

      const unlisten = store.listen(change => {
        if (change.kind === "quest" && "doc" in change) {
          const q = change.doc
          if (questIds.includes(q.id) && q.cleaned && q.cleanup && !persistedByQuest.has(q.id)) {
            persistedByQuest.set(q.id, performance.now())
          }
        }
      })

      for (let qi = 0; qi < questCount; qi++) {
        const qn = rep * 100 + qi + 1
        const qid = `${projectId}-q${qi + 1}`
        const q: Kept = {
          id: qid,
          n: qn,
          project: project.id,
          title: `Delivered group ${qi + 1}`,
          goal: "Settle terminal group across fast and slow workers",
          state: "delivered",
          round: 1,
          at: now - 5 * 60_000,
          ended: now,
          closed: false,
          cleaned: false,
        }
        const group = groupOf(q)
        const qThreads: string[] = []
        for (let wi = 0; wi < WORKER_IDS.length; wi++) {
          const sid = WORKER_IDS[wi]!
          const threadId = `thr-${runTag}-q${qi + 1}-${sid}`
          const branch = `ichor/q${qn}-${wi + 1}-done`
          qThreads.push(threadId)
          eligibleIds.add(threadId)
          harness.addThread({
            threadId,
            projectId: project.id,
            server: sid,
            title: `[Q${qn}][T${wi + 1}][BUILDER] Part ${wi + 1}`,
            branch,
            worktreePath: `${home}/worktrees/${threadId}`,
            worktreeExists: true,
            link: `t3://bench/${threadId}`,
            status: "completed",
            createdAt: new Date(now - 3 * 60_000).toISOString(),
            updatedAt: new Date(now - 1_000).toISOString(),
            settled: false,
            group,
            parentThreadId: null,
            pendingBackgroundTasks: [],
            pendingRequestCount: 0,
            waitingForInput: false,
            blockedOnThreadWait: false,
            pinned: false,
            snoozed: false,
            syntheticRole: "eligible",
          })
        }
        q.threads = qThreads
        store.save("quest", q)
        questIds.push(qid)
        questNums.push(qn)
      }

      harness.install()
      const windowMs = 4_000
      const t0Perf = performance.now()
      const t0Wall = Date.now()
      const deadlinePerf = t0Perf + windowMs
      harness.markTrigger(t0Perf, eligibleIds)

      let observedEndPerf = t0Perf
      let pendingBusyAtDeadline = 0
      try {
        observedEndPerf = await observeUntil(windowMs, () => questIds.every(id => store.get("quest", id)?.cleaned === true))
        pendingBusyAtDeadline = quests.busy.size + harness.allInFlight
      } finally {
        unlisten()
        await drainPending(harness)
        quests.haltEngine()
        byAgent.run = undefined
      }

      const cleanupAts = questIds.map(id => store.get("quest", id)?.cleanup?.at).filter((v): v is number => typeof v === "number")
      const timelyPersisted = [...persistedByQuest.values()].filter(t => t <= deadlinePerf)
      const cleanupAtDeltaMs = cleanupAts.length === questCount && timelyPersisted.length === questCount
        ? round2(Math.max(...cleanupAts) - t0Wall)
        : null
      const recordPersistedMs = timelyPersisted.length === questCount
        ? round2(Math.max(...timelyPersisted) - t0Perf)
        : null
      const gitTimes = questNums
        .map(qn => harness.gitDropDoneByQuest.get(qn))
        .filter((v): v is number => typeof v === "number" && v <= deadlinePerf)
      const gitCompletedMs = gitTimes.length === questCount ? round2(Math.max(...gitTimes) - t0Perf) : null

      return computeCommonMetrics({
        scenario: "simultaneous-terminal-groups",
        rep,
        triggerKind: "completion",
        observationWindowMs: windowMs,
        cutoffMs: null,
        t0Perf,
        observedEndPerf,
        pendingBusyAtDeadline,
        simClockAdvanceMs: 0,
        simulatedRetryWaitMs: null,
        harness,
        eligibleIds,
        protectedIds: new Set(),
        cleanupAtDeltaMs,
        recordPersistedMs,
        gitCompletedMs,
      })
    }

    // -----------------------------------------------------------------------
    // Scenario 6: Unavailable-then-returning worker
    // Measures from blocker clearance (w3 coming back online) to confirmed
    // settlement of w3's remaining threads, cleanup.at, record persistence & Git.
    // -----------------------------------------------------------------------
    async function runUnavailableThenReturningWorker(): Promise<RepMetrics> {
      const runTag = `offline-r${rep}`
      const projectId = `bench-${runTag}`
      const now = Date.now()
      const configs: Record<AllServerId, WorkerDelayConfig> = {
        ...fastWorkerConfigs(),
        w3: { online: false, listMs: 6, showMs: 3, checkSavedMs: 3, settleMs: 8, worktreeMs: 12, gitMs: 12 },
      }
      setupServers(configs, now)
      ensureDefaults(now)
      setSchedule({ id: "threads", on: true }, now)
      const project = makeProject(projectId, `Returning Worker ${rep}`)
      const harness = createFixtureHarness(runTag, projectId, configs)

      const qn = rep * 100 + 1
      const qid = `${projectId}-q1`
      const q: Kept = {
        id: qid,
        n: qn,
        project: project.id,
        title: "Offline then returning worker",
        goal: "Settle w3 threads promptly once w3 comes back online",
        state: "delivered",
        round: 1,
        at: now - 5 * 60_000,
        ended: now,
        closed: false,
        cleaned: false,
      }
      const group = groupOf(q)
      const w1Threads = [`thr-${runTag}-w1-1`, `thr-${runTag}-w1-2`]
      const w3Threads = [`thr-${runTag}-w3-1`, `thr-${runTag}-w3-2`]
      for (const [idx, threadId] of [...w1Threads, ...w3Threads].entries()) {
        const sid: WorkerId = idx < 2 ? "w1" : "w3"
        const branch = `ichor/q${qn}-${idx + 1}-part`
        harness.addThread({
          threadId, projectId: project.id, server: sid, title: `[Q${qn}][T${idx + 1}][BUILDER] Part ${idx + 1}`,
          branch, worktreePath: `${home}/worktrees/${threadId}`, worktreeExists: true, link: `t3://bench/${threadId}`,
          status: "completed", createdAt: new Date(now - 3 * 60_000).toISOString(),
          updatedAt: new Date(now - 1_000).toISOString(), settled: false, group, parentThreadId: null,
          pendingBackgroundTasks: [], pendingRequestCount: 0, waitingForInput: false, blockedOnThreadWait: false,
          pinned: false, snoozed: false, syntheticRole: "eligible",
        })
      }
      q.threads = [...w1Threads, ...w3Threads]
      store.save("quest", q)

      harness.install()
      // Phase 1: run initial cleanup while w3 is offline (w1 settles, w3 recorded in cleanup.left).
      await observeUntil(1_000, () => (store.get("quest", qid)?.cleanup?.tries ?? 0) >= 1)
      await drainPending(harness)

      const afterTry1 = store.get("quest", qid)
      const retryWaitMs = afterTry1?.cleanup?.next ? Math.max(0, afterTry1.cleanup.next - afterTry1.cleanup.at) : null

      let persistedAtPerf: number | null = null
      const unlisten = store.listen(change => {
        if (change.kind === "quest" && "doc" in change && change.doc.id === qid && change.doc.cleaned && change.doc.cleanup && persistedAtPerf === null) {
          persistedAtPerf = performance.now()
        }
      })

      // Phase 2: blocker clears (w3 returns online). Measure from blocker clearance!
      const windowMs = 1_200
      const t0Perf = performance.now()
      const t0Wall = Date.now()
      const deadlinePerf = t0Perf + windowMs
      const eligibleIds = new Set(w3Threads)
      harness.markTrigger(t0Perf, eligibleIds)

      configs.w3.online = true
      const w3Srv = store.get("server", "w3")!
      store.show("server", { ...w3Srv, load: makeLoad(true, t0Wall) })
      store.save("server", { ...w3Srv, load: makeLoad(true, t0Wall) })

      let observedEndPerf = t0Perf
      let pendingBusyAtDeadline = 0
      try {
        observedEndPerf = await observeUntil(windowMs, () => store.get("quest", qid)?.cleaned === true)
        pendingBusyAtDeadline = quests.busy.size + harness.allInFlight
      } finally {
        unlisten()
        await drainPending(harness)
        quests.haltEngine()
        byAgent.run = undefined
      }

      const finalQ = store.get("quest", qid)
      const timelyPersisted = persistedAtPerf !== null && persistedAtPerf <= deadlinePerf
      const cleanupAtDeltaMs = timelyPersisted && finalQ?.cleaned && finalQ.cleanup?.at !== undefined
        ? round2(finalQ.cleanup.at - t0Wall)
        : null
      const recordPersistedMs = timelyPersisted && persistedAtPerf !== null
        ? round2(persistedAtPerf - t0Perf)
        : null
      const gitPerf = harness.gitDropDoneByQuest.get(qn)
      const gitCompletedMs = gitPerf !== undefined && gitPerf >= t0Perf && gitPerf <= deadlinePerf
        ? round2(gitPerf - t0Perf)
        : null

      return computeCommonMetrics({
        scenario: "unavailable-then-returning-worker",
        rep,
        triggerKind: "blocker-clearance",
        observationWindowMs: windowMs,
        cutoffMs: null,
        t0Perf,
        observedEndPerf,
        pendingBusyAtDeadline,
        simClockAdvanceMs: 0,
        simulatedRetryWaitMs: retryWaitMs,
        harness,
        eligibleIds,
        protectedIds: new Set(),
        cleanupAtDeltaMs,
        recordPersistedMs,
        gitCompletedMs,
      })
    }

    // -----------------------------------------------------------------------
    // Scenario 7: Q109 transient "Worktrees changed during fetch" retry
    // Keeps production cleanupTiming.waits untouched so the old 600s wait is
    // exposed honestly.
    // -----------------------------------------------------------------------
    async function runQ109ChangedWorktreeRetry(): Promise<RepMetrics> {
      const runTag = `q109-r${rep}`
      const projectId = `bench-${runTag}`
      const now = Date.now()
      const configs = fastWorkerConfigs()
      setupServers(configs, now)
      ensureDefaults(now)
      setSchedule({ id: "threads", on: true }, now)
      const project = makeProject(projectId, `Q109 Retry ${rep}`)
      const harness = createFixtureHarness(runTag, projectId, configs)

      const qn = rep * 100 + 1
      const qid = `${projectId}-q1`
      const q: Kept = {
        id: qid,
        n: qn,
        project: project.id,
        title: "Q109 changed worktree retry",
        goal: "Recover promptly from transient Worktrees changed during fetch without a 10-minute wait",
        state: "delivered",
        round: 1,
        at: now - 5 * 60_000,
        ended: now,
        closed: false,
        cleaned: false,
      }
      const group = groupOf(q)
      const threadId = `thr-${runTag}-w1`
      const branch = `ichor/q${qn}-1-fix`
      harness.addThread({
        threadId, projectId: project.id, server: "w1", title: `[Q${qn}][T1][BUILDER] Fix`,
        branch, worktreePath: `${home}/worktrees/${threadId}`, worktreeExists: true, link: `t3://bench/${threadId}`,
        status: "completed", createdAt: new Date(now - 3 * 60_000).toISOString(),
        updatedAt: new Date(now - 1_000).toISOString(), settled: false, group, parentThreadId: null,
        pendingBackgroundTasks: [], pendingRequestCount: 0, waitingForInput: false, blockedOnThreadWait: false,
        pinned: false, snoozed: false, syntheticRole: "eligible",
      })
      harness.failChangedDuringFetch.set(`w1:${qn}`, 1)
      q.threads = [threadId]
      store.save("quest", q)

      let persistedAtPerf: number | null = null
      let retryWaitMs: number | null = null
      const unlisten = store.listen(change => {
        if (change.kind !== "quest" || !("doc" in change) || change.doc.id !== qid) return
        const { cleanup, cleaned } = change.doc
        if (!cleanup) return
        if (cleanup.tries === 1 && cleanup.next !== undefined && retryWaitMs === null &&
            cleanup.left.some(l => l.server === "w1" && l.why.includes("Worktrees changed during fetch"))) {
          retryWaitMs = cleanup.next - cleanup.at
        }
        if (cleaned && persistedAtPerf === null) persistedAtPerf = performance.now()
      })

      harness.install()
      const windowMs = 4_000
      const t0Perf = performance.now()
      const t0Wall = Date.now()
      const deadlinePerf = t0Perf + windowMs
      const eligibleIds = new Set([threadId])
      harness.markTrigger(t0Perf, eligibleIds)

      const gitDone = () => harness.threadById.get(threadId)?.worktreeExists === false &&
        harness.gitDropDoneByQuest.has(qn)

      let observedEndPerf = t0Perf
      let pendingBusyAtDeadline = 0
      try {
        observedEndPerf = await observeUntil(windowMs, () => persistedAtPerf !== null && gitDone())
        pendingBusyAtDeadline = quests.busy.size + harness.allInFlight
      } finally {
        unlisten()
        await drainPending(harness)
        quests.haltEngine()
        byAgent.run = undefined
      }

      const finalQ = store.get("quest", qid)
      const timelyPersisted = persistedAtPerf !== null && persistedAtPerf <= deadlinePerf
      const cleanupAtDeltaMs = finalQ?.cleanup?.at !== undefined ? round2(finalQ.cleanup.at - t0Wall) : null
      const recordPersistedMs = timelyPersisted && persistedAtPerf !== null ? round2(persistedAtPerf - t0Perf) : null
      const gitPerf = gitDone() ? harness.gitDropDoneByQuest.get(qn) : undefined
      const gitCompletedMs = gitPerf !== undefined && gitPerf <= deadlinePerf ? round2(gitPerf - t0Perf) : null

      return computeCommonMetrics({
        scenario: "q109-changed-worktree-retry",
        rep,
        triggerKind: "completion",
        observationWindowMs: windowMs,
        cutoffMs: null,
        t0Perf,
        observedEndPerf,
        pendingBusyAtDeadline,
        simClockAdvanceMs: 0,
        simulatedRetryWaitMs: retryWaitMs,
        harness,
        eligibleIds,
        protectedIds: new Set(),
        cleanupAtDeltaMs,
        recordPersistedMs,
        gitCompletedMs,
      })
    }

    // -----------------------------------------------------------------------
    // Scenario 8: Take back + protection against immediate re-settlement
    // -----------------------------------------------------------------------
    async function runTakeBackProtection(): Promise<RepMetrics> {
      const runTag = `takeback-r${rep}`
      const projectId = `bench-${runTag}`
      const now = Date.now()
      const configs = fastWorkerConfigs()
      setupServers(configs, now)
      ensureDefaults(now)
      setSchedule({ id: "threads", on: true }, now)
      const project = makeProject(projectId, `Take Back ${rep}`)
      const harness = createFixtureHarness(runTag, projectId, configs)

      const qn = rep * 100 + 1
      const qid = `${projectId}-q1`
      const q: Kept = {
        id: qid,
        n: qn,
        project: project.id,
        title: "Take back protection quest",
        goal: "Restore settled thread and prevent immediate re-settlement",
        state: "working",
        round: 1,
        at: now - 2 * MIN_AGE_MS,
        began: now - 2 * MIN_AGE_MS,
      }
      const group = groupOf(q)
      const tid = `${qid}-t1`
      const threadId = `thr-${runTag}-t1`
      const branch = `ichor/q${qn}-1-tb`
      const commit = fakeSha(qn * 10 + 1)

      q.threads = [threadId]
      store.save("quest", q)
      saveTask({
        id: tid, quest: qid, n: 1, title: "Taken back task", brief: "Completed task", role: "builder", after: [],
        state: "done", tries: 1, commit, proved: commit, summary: "Saved on origin.",
        run: {
          server: "w1", thread: threadId, link: `t3://bench/${threadId}`, model: MODEL, branch,
          started: now - 2 * MIN_AGE_MS, ended: now - MIN_AGE_MS - 60_000,
        },
      } satisfies KeptTask)
      const holdTid = `${qid}-hold`
      saveTask({
        id: holdTid, quest: qid, n: 99, title: "Hold open", brief: "Keeps quest in working", role: "builder", after: [999],
        state: "waiting", tries: 0,
      } satisfies Task)

      harness.addThread({
        threadId, projectId: project.id, server: "w1", title: `[Q${qn}][T1][BUILDER] Taken back task`,
        branch, worktreePath: `${home}/worktrees/${threadId}`, worktreeExists: true, link: `t3://bench/${threadId}`,
        status: "completed", createdAt: new Date(now - 2 * MIN_AGE_MS).toISOString(),
        updatedAt: new Date(now - MIN_AGE_MS - 60_000).toISOString(),
        settled: true, settledAtWall: now - 5_000, group, parentThreadId: null, pendingBackgroundTasks: [],
        pendingRequestCount: 0, waitingForInput: false, blockedOnThreadWait: false, pinned: false, snoozed: false,
        syntheticRole: "protected-keep",
      })

      const routineId = `rt-${runTag}`
      store.save("routine", {
        id: routineId,
        project: "",
        kind: "threads",
        state: "done",
        at: now - 6_000,
        ended: now - 5_000,
        threads: [{ server: "w1", thread: threadId, title: `[Q${qn}][T1][BUILDER] Taken back task` }],
      } satisfies Routine)

      harness.install()
      const windowMs = 400
      const t0Perf = performance.now()
      harness.markTrigger(t0Perf, new Set())

      let takeBackRestored = false
      let takeBackKeptAfterRecheck = false
      const simClockAdvanceMs = MIN_AGE_MS + 60_000
      let observedEndPerf = t0Perf
      let pendingBusyAtDeadline = 0
      try {
        await takeBack(routineId)
        const afterTakeBack = harness.threadById.get(threadId)
        const keepList = store.get("schedule", "threads")?.keep ?? []
        takeBackRestored = afterTakeBack?.settled === false && keepList.includes(threadId)

        await observeUntil(windowMs, () => false)
        const recheckRoutine = store.save("routine", {
          id: `${routineId}-recheck`,
          project: "",
          kind: "threads",
          state: "running",
          at: now + simClockAdvanceMs,
        } satisfies Routine)
        await clearThreads(recheckRoutine, { now: now + simClockAdvanceMs })
        takeBackKeptAfterRecheck = harness.threadById.get(threadId)?.settled === false
        observedEndPerf = performance.now()
        pendingBusyAtDeadline = quests.busy.size + harness.allInFlight
      } finally {
        await drainPending(harness)
        quests.haltEngine()
        byAgent.run = undefined
      }

      return computeCommonMetrics({
        scenario: "take-back-protection",
        rep,
        triggerKind: "take-back",
        observationWindowMs: windowMs,
        cutoffMs: null,
        t0Perf,
        observedEndPerf,
        pendingBusyAtDeadline,
        simClockAdvanceMs,
        simulatedRetryWaitMs: null,
        harness,
        eligibleIds: new Set(),
        protectedIds: new Set([threadId]),
        cleanupAtDeltaMs: null,
        recordPersistedMs: null,
        gitCompletedMs: null,
        extra: { takeBackRestored, takeBackKeptAfterRecheck },
      })
    }

    const runners: Record<ScenarioId, () => Promise<RepMetrics>> = {
      "husk-backlog-restart": runHuskBacklogRestart,
      "rapid-working-to-review": runRapidWorkingToReview,
      "single-open-task-completion": runSingleOpenTaskCompletion,
      "active-and-protected-siblings": runActiveAndProtectedSiblings,
      "simultaneous-terminal-groups": runSimultaneousTerminalGroups,
      "unavailable-then-returning-worker": runUnavailableThenReturningWorker,
      "q109-changed-worktree-retry": runQ109ChangedWorktreeRetry,
      "take-back-protection": runTakeBackProtection,
    }

    const metrics = await runners[scenario]()
    console.log(SAMPLE_MARKER + JSON.stringify(metrics))
  } finally {
    if (ownsHome) rmSync(home, { recursive: true, force: true })
  }
}

// ============================================================================
// Parent mode: sequential process-isolated orchestrator, reporting & assertions
// ============================================================================

function parseSampleOutput(stdout: string): RepMetrics | null {
  const lines = stdout.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (!line.startsWith(SAMPLE_MARKER)) continue
    try {
      return JSON.parse(line.slice(SAMPLE_MARKER.length)) as RepMetrics
    } catch {
      return null
    }
  }
  return null
}

async function runParent(compare: boolean, samples: number): Promise<void> {
  const scriptPath = fileURLToPath(import.meta.url)

  console.log("=== QUEST CLEANUP LATENCY BENCHMARK (SYNTHETIC ISOLATED FIXTURES — NOT LIVE DATA) ===")
  console.log(
    `CONFIG mode=${compare ? "compare" : "standard"} reps=${samples} isolation=per-sample-process `
    + `husk_cutoff_ms=${ORIGINAL_HUSK_CUTOFF_MS} husk_deadline_ms=${HUSK_DEADLINE_MS}`,
  )
  console.log(
    `OBSERVED_HUSK_COUNTS (live observation, separate from synthetic role/eligibility assignments): `
    + `visible_members=${HISTORICAL_LIVE_OBSERVATIONS.observedHuskSnapshot.visibleMembers} `
    + `open_quests=${HISTORICAL_LIVE_OBSERVATIONS.observedHuskSnapshot.openQuests} `
    + `in_angel_review=${HISTORICAL_LIVE_OBSERVATIONS.observedHuskSnapshot.inAngelReview} `
    + `in_working=${HISTORICAL_LIVE_OBSERVATIONS.observedHuskSnapshot.inWorking} `
    + `completed_overall=${HISTORICAL_LIVE_OBSERVATIONS.observedHuskSnapshot.completedOverall} `
    + `active_overall=${HISTORICAL_LIVE_OBSERVATIONS.observedHuskSnapshot.activeOverall}`,
  )
  console.log(
    `SYNTHETIC_HUSK_FIXTURE_ASSIGNMENTS: review_quests=21(62 members: 59 eligible, 1 active_angel, 1 unsaved, 1 schedule_keep) `
    + `working_quests=7(18 members: 16 eligible, 1 parked, 1 retry_merge) total_eligible=75 total_protected_or_active=5`,
  )
  console.log(
    `HISTORICAL_LIVE_FIRST_RECORD_OBSERVATIONS (reference only, NOT synthetic timings): `
    + HISTORICAL_LIVE_OBSERVATIONS.firstCleanupRecordAfterDelivery
      .map(x => `${x.quest}=${x.firstRecordSeconds.toFixed(3)}s`)
      .join(" ")
    + ` | Q109_retry_baseline=${HISTORICAL_LIVE_OBSERVATIONS.transientRetryBaseline.retryWaitSeconds}s ("${HISTORICAL_LIVE_OBSERVATIONS.transientRetryBaseline.error}")`,
  )

  const summaries: ScenarioSummary[] = []
  const childFailures: ChildFailure[] = []
  let observedProdWaitsMs: number[] | null = null

  for (const sc of SCENARIO_LIST) {
    console.log(`\nSCENARIO ${sc.id}: ${sc.label}`)
    const runs: RepMetrics[] = []
    let scenarioChildFailures = 0

    for (let rep = 1; rep <= samples; rep++) {
      const res = await runIsolatedSample(scriptPath, sc.id, rep, sc.childTimeoutMs)
      const parsed = parseSampleOutput(res.stdout)

      if (res.timedOut || res.exit !== 0 || !parsed) {
        scenarioChildFailures++
        const reason = res.timedOut
          ? `child timed out after ${sc.childTimeoutMs}ms`
          : res.exit !== 0
            ? `child exited with code ${res.exit}`
            : "missing or invalid QUEST_CLEANUP_SAMPLE_JSON marker"
        const stderrBrief = res.stderr.trim().replace(/\s+/g, " ").slice(0, 400)
        childFailures.push({
          scenario: sc.id,
          rep,
          exit: res.exit,
          timedOut: res.timedOut,
          reason,
          stderr: stderrBrief,
        })
        console.log(
          `  SAMPLE_CHILD_FAILURE rep=${rep}/${samples} exit=${res.exit} timed_out=${res.timedOut} `
          + `reason="${reason}"` + (stderrBrief ? ` stderr="${stderrBrief}"` : ""),
        )
      }

      if (!parsed) continue
      if (observedProdWaitsMs === null && parsed.prodWaitsMs.length > 0) {
        observedProdWaitsMs = parsed.prodWaitsMs
      }
      runs.push(parsed)

      const m = parsed
      const status = m.expectedEligible === 0
        ? "PROTECTION_CHECK"
        : m.unsettledEligibleInWindow === 0
          ? m.cutoffMs !== null && m.settledAtCutoff !== null && m.settledAtCutoff < m.expectedEligible
            ? "SETTLED_AFTER_CUTOFF"
            : "SETTLED"
          : m.settledEligible === 0
            ? "NOT_SETTLED_IN_WINDOW"
            : "PARTIAL_IN_WINDOW"

      const extraParts: string[] = []
      if (m.cutoffMs !== null) {
        extraParts.push(`cutoff=${m.settledAtCutoff ?? 0}/${m.expectedEligible}@${m.cutoffMs}ms`)
      }
      if (m.postDeadlineSettledEligible > 0) {
        extraParts.push(`post_deadline=${m.postDeadlineSettledEligible}`)
      }
      if (m.eligibilityReviewCount !== undefined) {
        extraParts.push(`elig_review=${m.eligibilityReviewCount} elig_working=${m.eligibilityWorkingCount}`)
      }
      if (m.takeBackRestored !== undefined) {
        extraParts.push(`tb_restored=${m.takeBackRestored} tb_kept=${m.takeBackKeptAfterRecheck}`)
      }
      if (m.simulatedRetryWaitMs !== null) {
        extraParts.push(`retry_wait_ms=${m.simulatedRetryWaitMs}`)
      }

      console.log(
        `  SAMPLE rep=${rep}/${samples} status=${status} diagnosis=${m.diagnosis} trigger=${m.triggerKind} `
        + `settled=${m.settledEligible}/${m.expectedEligible} unsettled=${m.unsettledEligibleInWindow} `
        + `first_dispatch=${fmtMs(m.firstDispatchMs)} inflight_max=${m.maxInFlightCalls}(w=${m.maxInFlightWorkers},s=${m.maxInFlightSettles}) `
        + `first_req=${fmtMs(m.firstSettleRequestMs)} first_settle=${fmtMs(m.firstConfirmedSettleMs)} last_settle=${fmtMs(m.lastConfirmedSettleMs)} `
        + `cleanup_at=${fmtMs(m.cleanupAtDeltaMs)} record_persisted=${fmtMs(m.recordPersistedMs)} git_done=${fmtMs(m.gitCompletedMs)} `
        + `visible_groups=${m.visibleGroupsRemaining}/${m.visibleGroupsTotal} visible_members=${m.visibleMembersRemaining} `
        + `protected=${m.remainingProtected}/${m.expectedProtected} dup=${m.duplicateSettles} wt_removed=${m.worktreesRemoved} `
        + `idle_gap_max=${m.maxIdleGapWhileUnsettledMs.toFixed(1)}ms worker_overhead_max=${m.workerOverheadMsMax.toFixed(1)}ms `
        + `wall_elapsed_ms=${m.wallElapsedMs.toFixed(1)} sim_clock_advance_ms=${m.simClockAdvanceMs}`
        + (extraParts.length ? ` ${extraParts.join(" ")}` : ""),
      )
    }

    const firstDispatches = runs.map(r => r.firstDispatchMs).filter((v): v is number => v !== null)
    const firstReqs = runs.map(r => r.firstSettleRequestMs).filter((v): v is number => v !== null)
    const firsts = runs.map(r => r.firstConfirmedSettleMs).filter((v): v is number => v !== null)
    const lasts = runs.map(r => r.lastConfirmedSettleMs).filter((v): v is number => v !== null)
    const cleanupAts = runs.map(r => r.cleanupAtDeltaMs).filter((v): v is number => v !== null)
    const persisted = runs.map(r => r.recordPersistedMs).filter((v): v is number => v !== null)
    const gitDones = runs.map(r => r.gitCompletedMs).filter((v): v is number => v !== null)
    const retryWaits = runs.map(r => r.simulatedRetryWaitMs).filter((v): v is number => v !== null)
    const cutoffCounts = runs.map(r => r.settledAtCutoff).filter((v): v is number => v !== null)

    const diagnoses: Record<string, number> = {}
    for (const r of runs) {
      diagnoses[r.diagnosis] = (diagnoses[r.diagnosis] ?? 0) + 1
    }

    const cutoffMs = runs[0]?.cutoffMs ?? (sc.id === "husk-backlog-restart" ? ORIGINAL_HUSK_CUTOFF_MS : null)
    const summary: ScenarioSummary = {
      scenario: sc.id,
      label: sc.label,
      repetitions: runs.length,
      expectedRepetitions: samples,
      childFailuresCount: scenarioChildFailures,
      cutoffMs,
      settledAtCutoffMedian: median(cutoffCounts),
      settledAtCutoffMin: minOf(cutoffCounts),
      settledEligibleMedian: median(runs.map(r => r.settledEligible)),
      expectedEligible: runs[0]?.expectedEligible ?? 0,
      unsettledInWindowTotal: runs.reduce((acc, r) => acc + r.unsettledEligibleInWindow, 0),
      postDeadlineSettledTotal: runs.reduce((acc, r) => acc + r.postDeadlineSettledEligible, 0),
      protectedViolationsTotal: runs.reduce((acc, r) => acc + r.protectedAccidentallySettled, 0),
      duplicateSettlesTotal: runs.reduce((acc, r) => acc + r.duplicateSettles, 0),
      worktreesRemovedTotal: runs.reduce((acc, r) => acc + r.worktreesRemoved, 0),
      firstDispatchMedianMs: median(firstDispatches),
      maxInFlightCallsMedian: median(runs.map(r => r.maxInFlightCalls)),
      maxInFlightWorkersMedian: median(runs.map(r => r.maxInFlightWorkers)),
      firstSettleRequestMedianMs: median(firstReqs),
      firstSettleMedianMs: median(firsts),
      firstSettleP95Ms: percentile(firsts, 95),
      firstSettleMaxMs: maxOf(firsts),
      lastSettleMedianMs: median(lasts),
      lastSettleP95Ms: percentile(lasts, 95),
      lastSettleMaxMs: maxOf(lasts),
      cleanupAtMedianMs: median(cleanupAts),
      recordPersistedMedianMs: median(persisted),
      gitCompletedMedianMs: median(gitDones),
      wallElapsedMedianMs: median(runs.map(r => r.wallElapsedMs)),
      simClockAdvanceMedianMs: median(runs.map(r => r.simClockAdvanceMs)),
      simulatedRetryWaitMedianMs: median(retryWaits),
      visibleGroupsRemainingMedian: median(runs.map(r => r.visibleGroupsRemaining)),
      visibleMembersRemainingMedian: median(runs.map(r => r.visibleMembersRemaining)),
      diagnoses,
      runs,
    }
    summaries.push(summary)

    const cutoffSummary = summary.cutoffMs !== null
      ? ` cutoff_med=${summary.settledAtCutoffMedian ?? 0}/${summary.expectedEligible}@${summary.cutoffMs}ms(min=${summary.settledAtCutoffMin ?? 0})`
      : ""
    console.log(
      `  SUMMARY scenario=${summary.scenario} reps=${summary.repetitions}/${summary.expectedRepetitions} child_failures=${summary.childFailuresCount} `
      + `settled_med=${summary.settledEligibleMedian ?? 0}/${summary.expectedEligible} unsettled_total=${summary.unsettledInWindowTotal} `
      + `post_deadline_total=${summary.postDeadlineSettledTotal}${cutoffSummary} `
      + `first_dispatch_med=${fmtMs(summary.firstDispatchMedianMs)} inflight_med=${summary.maxInFlightCallsMedian ?? 0}(w=${summary.maxInFlightWorkersMedian ?? 0}) `
      + `first_req_med=${fmtMs(summary.firstSettleRequestMedianMs)} `
      + `first_settle(med=${fmtMs(summary.firstSettleMedianMs)},p95=${fmtMs(summary.firstSettleP95Ms)},max=${fmtMs(summary.firstSettleMaxMs)}) `
      + `last_settle(med=${fmtMs(summary.lastSettleMedianMs)},p95=${fmtMs(summary.lastSettleP95Ms)},max=${fmtMs(summary.lastSettleMaxMs)}) `
      + `cleanup_at_med=${fmtMs(summary.cleanupAtMedianMs)} record_persisted_med=${fmtMs(summary.recordPersistedMedianMs)} git_done_med=${fmtMs(summary.gitCompletedMedianMs)} `
      + `visible_groups_med=${summary.visibleGroupsRemainingMedian ?? 0} visible_members_med=${summary.visibleMembersRemainingMedian ?? 0} `
      + `protected_violations=${summary.protectedViolationsTotal} dup_total=${summary.duplicateSettlesTotal} wt_removed=${summary.worktreesRemovedTotal} `
      + `wall_elapsed_med=${fmtMs(summary.wallElapsedMedianMs)} sim_clock_advance_med=${summary.simClockAdvanceMedianMs ?? 0}ms`
      + (summary.simulatedRetryWaitMedianMs !== null ? ` retry_wait_med=${summary.simulatedRetryWaitMedianMs}ms` : ""),
    )
  }

  console.log("\n=== READ-ONLY INDEPENDENT ANGEL VERIFICATION INSTRUCTIONS (LIVE EVIDENCE — SEPARATE FROM FIXTURES) ===")
  console.log("To verify live fleet visibility independently without launching agents, modifying owner threads, or spending:")
  console.log("  1. On each authorized worker host, inspect project thread listings (read-only):")
  console.log("     t3 thread list --project <project-dir> --json")
  console.log("  2. For any candidate unsettled [Q<n>] thread, inspect fresh thread details (read-only, 0 messages):")
  console.log("     t3 thread show <threadId> --messages 0 --json")
  console.log("  3. Compare unsettled [Q<n>] counts grouped by quest number against active/protected quests in Ichor:")
  console.log("     - Active Angels, running tasks, unsaved/uncommitted work, live descendants, parked/retrying tasks,")
  console.log("       Schedule.keep (Take back) threads, and personal owner threads MUST remain unsettled.")
  console.log("     - Safely saved completed Ichor task threads in open/review quests and delivered quests SHOULD be settled,")
  console.log("       with group visibility disappearing only when the last member of that group settles.")
  console.log("  4. Record any unreachable or unavailable worker explicitly as unverified.")
  console.log("  5. Never invoke `t3 thread start`, `t3 thread send`, `t3 thread settle`, or `t3 thread unsettle` during read-only audit.")

  console.log("\nBENCHMARK_SUMMARY_JSON " + JSON.stringify({
    syntheticFixtures: true,
    isolation: "per-sample-process",
    prodWaitsMs: observedProdWaitsMs,
    huskCutoffMs: ORIGINAL_HUSK_CUTOFF_MS,
    huskDeadlineMs: HUSK_DEADLINE_MS,
    historicalLiveObservations: HISTORICAL_LIVE_OBSERVATIONS,
    repetitions: samples,
    childFailures,
    scenarios: summaries.map(({ runs: _, ...rest }) => rest),
  }))

  // -------------------------------------------------------------------------
  // Invariant checks (collected in full and printed AFTER all measurements)
  // -------------------------------------------------------------------------
  const failures: string[] = []
  const check = (cond: boolean, msg: string) => {
    if (!cond) failures.push(msg)
  }

  for (const cf of childFailures) {
    failures.push(
      `child failure ${cf.scenario} rep ${cf.rep}: ${cf.reason} (exit=${cf.exit}, timedOut=${cf.timedOut})`
      + (cf.stderr ? ` stderr=${cf.stderr}` : ""),
    )
  }

  const byId = new Map(summaries.map(s => [s.scenario, s]))

  // 1. Completeness & universal safety invariants (must hold on every revision).
  for (const s of summaries) {
    check(s.repetitions === samples, `${s.scenario}: incomplete repetitions (${s.repetitions}/${samples})`)
    check(s.protectedViolationsTotal === 0, `${s.scenario}: active or protected fixture member was settled (${s.protectedViolationsTotal})`)
    check(s.duplicateSettlesTotal === 0, `${s.scenario}: duplicate settle calls detected (${s.duplicateSettlesTotal})`)
    for (const r of s.runs) {
      check(r.pendingBusyAtExit === 0, `${s.scenario} rep ${r.rep}: pending work remained at child exit (${r.pendingBusyAtExit})`)
    }
  }

  // Early open-quest settlement alone must NEVER remove work folders.
  for (const openId of [
    "husk-backlog-restart",
    "rapid-working-to-review",
    "single-open-task-completion",
    "active-and-protected-siblings",
  ] as const) {
    const s = byId.get(openId)!
    check(s.worktreesRemovedTotal === 0, `${openId}: early open-quest settlement must not delete work folders (${s.worktreesRemovedTotal})`)
  }

  // 2. Take back invariant (must hold on every revision).
  const takeBackSummary = byId.get("take-back-protection")!
  for (const r of takeBackSummary.runs) {
    check(r.takeBackRestored === true, `take-back-protection rep ${r.rep}: takeBack must restore thread and record Schedule.keep`)
    check(r.takeBackKeptAfterRecheck === true, `take-back-protection rep ${r.rep}: taken-back thread must not be re-settled`)
  }

  // 3. Husk backlog + restart recovery (exposes old review-phase & immediate-open-quest gaps).
  const husk = byId.get("husk-backlog-restart")!
  for (const r of husk.runs) {
    check(r.eligibilityReviewCount === 59, `husk-backlog-restart rep ${r.rep}: expected 59 immediate review completions (got ${r.eligibilityReviewCount})`)
    check(r.eligibilityWorkingCount === 16, `husk-backlog-restart rep ${r.rep}: expected 16 immediate working completions (got ${r.eligibilityWorkingCount})`)
    check(
      r.settledEligible === 75,
      `husk-backlog-restart rep ${r.rep}: expected all 75 eligible Husk backlog threads to settle within ${r.observationWindowMs}ms deadline `
      + `(settled=${r.settledEligible}/75, cutoff@${r.cutoffMs}ms=${r.settledAtCutoff}/75, post_deadline=${r.postDeadlineSettledEligible}, diagnosis=${r.diagnosis}: ${r.diagnosisDetail})`,
    )
    check(
      r.postDeadlineSettledEligible === 0,
      `husk-backlog-restart rep ${r.rep}: post-deadline drain settlements must not occur (${r.postDeadlineSettledEligible})`,
    )
    check(
      r.firstDispatchMs !== null && r.maxInFlightCalls >= 2,
      `husk-backlog-restart rep ${r.rep}: expected prompt concurrent dispatch (firstDispatch=${fmtMs(r.firstDispatchMs)}, maxInFlightCalls=${r.maxInFlightCalls})`,
    )
    check(
      r.remainingProtected === 5,
      `husk-backlog-restart rep ${r.rep}: all 5 active/protected Husk members must remain visible (got ${r.remainingProtected})`,
    )
    check(
      r.visibleGroupsRemaining === 5,
      `husk-backlog-restart rep ${r.rep}: only the 5 groups containing active/protected members should remain visible (saw ${r.visibleGroupsRemaining})`,
    )
  }

  // 4. Rapid working-to-review transition before dispatch.
  const rapid = byId.get("rapid-working-to-review")!
  for (const r of rapid.runs) {
    check(
      r.settledEligible === 3,
      `rapid-working-to-review rep ${r.rep}: all 3 completed tasks must settle after rapid transition to judging (settled=${r.settledEligible}/3, diagnosis=${r.diagnosis})`,
    )
    check(r.remainingProtected === 1, `rapid-working-to-review rep ${r.rep}: active Angel must stay visible (got ${r.remainingProtected})`)
    check(r.visibleMembersRemaining === 1, `rapid-working-to-review rep ${r.rep}: only the active Angel should remain in the group (got ${r.visibleMembersRemaining})`)
  }

  // 5. Single newly completed individual task in an open quest.
  const single = byId.get("single-open-task-completion")!
  for (const r of single.runs) {
    check(
      r.settledEligible === 1,
      `single-open-task-completion rep ${r.rep}: newly completed task must settle immediately without 30-min wait (settled=${r.settledEligible}/1, diagnosis=${r.diagnosis})`,
    )
    check(r.remainingProtected === 1, `single-open-task-completion rep ${r.rep}: running sibling must stay visible (got ${r.remainingProtected})`)
  }

  // 6. Active Angel and protected siblings.
  const prot = byId.get("active-and-protected-siblings")!
  for (const r of prot.runs) {
    check(
      r.settledEligible === 2,
      `active-and-protected-siblings rep ${r.rep}: both eligible tasks must settle (settled=${r.settledEligible}/2, diagnosis=${r.diagnosis})`,
    )
    check(
      r.remainingProtected === r.expectedProtected,
      `active-and-protected-siblings rep ${r.rep}: every active/protected/personal sibling must remain visible (${r.remainingProtected}/${r.expectedProtected})`,
    )
  }

  // 7. Simultaneous terminal groups across fast and slow workers.
  const term = byId.get("simultaneous-terminal-groups")!
  for (const r of term.runs) {
    check(r.settledEligible === 18, `simultaneous-terminal-groups rep ${r.rep}: all 18 terminal group threads must settle (settled=${r.settledEligible}/18)`)
    check(r.visibleGroupsRemaining === 0, `simultaneous-terminal-groups rep ${r.rep}: all 6 terminal groups must disappear (remaining=${r.visibleGroupsRemaining})`)
    check(r.cleanupAtDeltaMs !== null, `simultaneous-terminal-groups rep ${r.rep}: cleanup.at must be recorded`)
    check(r.recordPersistedMs !== null, `simultaneous-terminal-groups rep ${r.rep}: cleaned record persistence must be observed`)
    check(r.gitCompletedMs !== null, `simultaneous-terminal-groups rep ${r.rep}: final Git completion must be observed`)
  }

  // 8. Unavailable-then-returning worker (must recover promptly after blocker clearance, not wait 600s).
  const returning = byId.get("unavailable-then-returning-worker")!
  for (const r of returning.runs) {
    check(
      r.settledEligible === 2,
      `unavailable-then-returning-worker rep ${r.rep}: returning worker threads must settle promptly after blocker clearance (settled=${r.settledEligible}/2, retry_wait_ms=${r.simulatedRetryWaitMs})`,
    )
    check(r.visibleGroupsRemaining === 0, `unavailable-then-returning-worker rep ${r.rep}: group must disappear after w3 returns (remaining=${r.visibleGroupsRemaining})`)
    check(r.gitCompletedMs !== null, `unavailable-then-returning-worker rep ${r.rep}: final Git completion must be observed`)
    check(r.recordPersistedMs !== null, `unavailable-then-returning-worker rep ${r.rep}: cleaned record must persist after recovery`)
  }

  // 9. Q109 transient "Worktrees changed during fetch" retry (must recover promptly, not wait 600s).
  const q109 = byId.get("q109-changed-worktree-retry")!
  for (const r of q109.runs) {
    check(
      r.firstConfirmedSettleMs !== null && r.firstConfirmedSettleMs <= 1_200,
      `q109 rep ${r.rep}: settlement must still meet the original 1200ms window (got ${fmtMs(r.firstConfirmedSettleMs)})`,
    )
    check(r.simulatedRetryWaitMs === 2_000, `q109 rep ${r.rep}: first changed-worktree retry delay must be 2000ms (got ${r.simulatedRetryWaitMs})`)
    check(r.worktreesRemoved === 1, `q109 rep ${r.rep}: the failed worktree must be removed exactly once (got ${r.worktreesRemoved})`)
    check(
      r.gitCompletedMs !== null && r.gitCompletedMs >= 2_000 && r.gitCompletedMs <= r.observationWindowMs,
      `q109 rep ${r.rep}: expected Git completion after the retry within ${r.observationWindowMs}ms (got ${fmtMs(r.gitCompletedMs)})`,
    )
    check(r.settledEligible === 1, `q109-changed-worktree-retry rep ${r.rep}: quest thread must settle (settled=${r.settledEligible}/1)`)
    check(
      r.recordPersistedMs !== null,
      `q109-changed-worktree-retry rep ${r.rep}: transient 'Worktrees changed during fetch' must recover within window instead of 600s wait (retry_wait_ms=${r.simulatedRetryWaitMs})`,
    )
    check(r.gitCompletedMs !== null, `q109-changed-worktree-retry rep ${r.rep}: Git worktree + branch cleanup must complete after retry`)
  }

  if (failures.length > 0) {
    console.log(`\nFAILURES (${failures.length}):`)
    for (const f of failures) console.log(`  - ${f}`)
    assert.fail(`${failures.length} benchmark invariant(s) failed (see FAILURES list above).`)
  }

  console.log(`\nPASS: all ${SCENARIO_LIST.length * samples} isolated repetitions passed prompt settlement, cutoff, concurrency, group visibility, recovery, and protection assertions.`)
}

const cli = parseCli(process.argv.slice(2))
if (cli.mode === "child") {
  await runChild(cli.scenario, cli.rep)
} else {
  await runParent(cli.compare, cli.samples)
}
