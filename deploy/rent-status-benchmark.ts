/**
 * Repeatable before-and-after benchmark for Agent 37 worker status polling.
 *
 * Default mode is deterministic offline (real `createRentalPoller` coordinator with
 * simulated transport). Live mode (`--live --rounds 5`) is opt-in and strictly read-only
 * against existing authorized awake Agent 37 workers: never provisions, wakes, extends,
 * modifies threads, changes model settings, or prints credentials, content, or titles.
 */
import { join } from "node:path"
import { workerMilliseconds } from "../src/worker-clock.ts"
import { list as listInstances, type Instance } from "../src/agent37.ts"
import { hideKeys, keyOf } from "../src/rent-keys.ts"
import { createRentalPoller } from "../src/rent-status.ts"
import { worker } from "../src/server-role.ts"
import { run, type Ran } from "../src/servers.ts"
import { all, get, openStore } from "../src/store.ts"
import { cli, type Listed, type Look, type ThreadShown } from "../src/t3.ts"
import type { Run, Server } from "../src/types.ts"

/** Owner-reported ranges kept strictly as external reference, never treated as measured results. */
export const OWNER_REFERENCE_RANGES = {
  t3ListMs: { min: 3049, max: 8585 },
  t3ShowMs: { min: 2281, max: 12176 },
  peakConcurrentT3: { max: 15 },
  projectionMs: { min: 47, max: 75 },
  threadsPerHost: { min: 7, max: 14 },
} as const

export const MAX_SAFE_CONCURRENCY = 6
export const DEFAULT_CONCURRENCY = 4
export const DEFAULT_ROUNDS = 5
export const TARGET_THREADS_MIN = 7
export const TARGET_THREADS_MAX = 14

const LIVE_STATUSES = new Set(["running", "starting", "queued", "preparing", "waiting"])

export type EligibilityReason =
  | "server_missing"
  | "server_disabled"
  | "not_worker"
  | "not_rented"
  | "not_awake"
  | "draining"
  | "missing_instance"
  | "missing_project"
  | "project_mismatch"
  | "missing_key"
  | "instance_not_running"

export type EligibilityResult = { ok: true } | { ok: false; reason: EligibilityReason }

export type MetricSummary = {
  count: number
  min: number | null
  median: number | null
  p95: number | null
  max: number | null
}

export type WorkloadThread = {
  threadId: string
  status: string
  updatedAt: string
  runCount?: number
  projectId: string
}

export type WorkloadHostInput = {
  serverId: string
  projectId: string
  threads: readonly WorkloadThread[]
}

export type FrozenRequest = {
  seq: number
  threadId: string
  threadAlias: string
  duplicateIndex: number
}

export type FrozenHostWorkload = {
  serverId: string
  hostAlias: string
  projectId: string
  projectAlias: string
  threads: Array<{ threadId: string; threadAlias: string }>
  requests: FrozenRequest[]
  concurrency: number
  duplicateFanout: number
  targetBandMet: boolean
}

export type FrozenWorkload = {
  seed: number
  concurrency: number
  hosts: FrozenHostWorkload[]
}

export type ObservationSnapshot = {
  state: Look["state"]
  runCount?: number
  updatedAt?: string
  projectId?: string
}

export type AuthoritativeSnapshot = {
  state: Look["state"]
  runCount?: number
  updatedAt?: string
  projectId: string
}

export type CrossCheckResult = {
  match: boolean
  discrepancy: boolean
  interveningTransition: boolean
  reasons: string[]
}

export type FailureAccounting = {
  errors: number
  timeouts: number
  refusals: number
  fallbacks: number
  discrepancies: number
  interveningTransitions: number
  errorCodes: Record<string, number>
}

export type BenchmarkMode = "baseline" | "candidate" | "candidate_fallback"
export type RoundPhase = "cold" | "warm"

export type BackgroundLoadSample = {
  observed: boolean
  load1?: number
  cores?: number
  freeGb?: number
}

export type RoundResult = {
  round: number
  phase: RoundPhase
  hostAlias: string
  projectAlias: string
  mode: BenchmarkMode
  requests: number
  uniqueThreads: number
  concurrency: number
  timing: {
    projectionMs: number | null
    cliListMs: number | null
    cliShowMs: MetricSummary
    execApiWallMs: MetricSummary
    fullPollingWallMs: number
  }
  processes: {
    processStarts: number
    peakConcurrentT3: number
    backgroundLoad: BackgroundLoadSample
  }
  calls: {
    apiCalls: number
    readCalls: number
    directCalls: number
  }
  accounting: FailureAccounting
  authoritativeChecked: number
}

export type HostModeSummary = {
  hostAlias: string
  mode: BenchmarkMode
  phase: "all" | "cold" | "warm"
  sampleSize: number
  projectionMs: MetricSummary
  cliListMs: MetricSummary
  cliShowMedianMs: MetricSummary
  cliShowP95Ms: MetricSummary
  execApiWallMedianMs: MetricSummary
  execApiWallP95Ms: MetricSummary
  fullPollingWallMs: MetricSummary
  processStarts: MetricSummary
  peakConcurrentT3: MetricSummary
  totals: {
    requests: number
    apiCalls: number
    readCalls: number
    directCalls: number
    fallbacks: number
    errors: number
    timeouts: number
    refusals: number
    discrepancies: number
    interveningTransitions: number
  }
}

export type HostComparison = {
  hostAlias: string
  warmSpeedupRatio: number | null
  warmProcessReductionPct: number | null
  warmApiCallReductionPct: number | null
  vsOwnerRanges: {
    baselineListVsOwner: string
    baselineShowVsOwner: string
    candidateProjectionVsOwner: string
    peakProcessesVsOwner: string
  }
}

export type BenchmarkReport = {
  kind: "offline" | "live"
  seed: number
  rounds: number
  concurrency: number
  startedAt: string
  finishedAt: string
  ownerReferenceRanges: typeof OWNER_REFERENCE_RANGES
  ownerReferenceNote: string
  workloads: Array<{
    hostAlias: string
    projectAlias: string
    uniqueThreads: number
    requestsPerRound: number
    duplicateFanout: number
    concurrency: number
    targetBandMet: boolean
  }>
  refusedHosts: Array<{ hostAlias: string; reason: EligibilityReason }>
  rawRounds: RoundResult[]
  summaries: HostModeSummary[]
  comparisons: HostComparison[]
}

export type BenchmarkCliOptions = {
  live: boolean
  rounds: number
  concurrency: number
  seed: number
  hosts?: string[]
  json: boolean
  help: boolean
}

type ProjectionPayload = {
  elapsedMs: number
  rows: Array<{ thread: string; state: "busy"; runs: number; updatedAt: string }>
}

const round2 = (n: number) => Math.round(n * 100) / 100

/** Deterministic Mulberry32 PRNG for reproducible offline workloads and request ordering. */
export function createRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Linear-interpolation percentile (R-7) over finite numbers. Returns null for empty input. */
export function percentile(values: readonly number[], p: number): number | null {
  const clean = values.filter(v => Number.isFinite(v)).sort((a, b) => a - b)
  if (!clean.length) return null
  const clamped = Math.max(0, Math.min(100, p))
  const idx = (clamped / 100) * (clean.length - 1)
  const lo = Math.floor(idx)
  const hi = Math.ceil(idx)
  const a = clean[lo]!
  const b = clean[hi]!
  return round2(a + (b - a) * (idx - lo))
}

export function summarizeSamples(values: readonly number[]): MetricSummary {
  const clean = values.filter(v => Number.isFinite(v)).sort((a, b) => a - b)
  if (!clean.length) return { count: 0, min: null, median: null, p95: null, max: null }
  return {
    count: clean.length,
    min: round2(clean[0]!),
    median: percentile(clean, 50),
    p95: percentile(clean, 95),
    max: round2(clean[clean.length - 1]!),
  }
}

export class Anonymizer {
  private readonly hosts = new Map<string, string>()
  private readonly projects = new Map<string, string>()
  private readonly threads = new Map<string, string>()

  host(id: string): string {
    let alias = this.hosts.get(id)
    if (!alias) {
      alias = `host-${this.hosts.size + 1}`
      this.hosts.set(id, alias)
    }
    return alias
  }

  project(id: string): string {
    let alias = this.projects.get(id)
    if (!alias) {
      alias = `project-${this.projects.size + 1}`
      this.projects.set(id, alias)
    }
    return alias
  }

  thread(id: string): string {
    let alias = this.threads.get(id)
    if (!alias) {
      alias = `thread-${String(this.threads.size + 1).padStart(2, "0")}`
      this.threads.set(id, alias)
    }
    return alias
  }
}

/** Strips keys, tokens, and sensitive fragments from error strings before reporting. */
export function sanitizeDiagnostic(text: string): string {
  const hidden = hideKeys(text)
    .replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, "Bearer [hidden]")
    .replace(/(?:x-agent37-key|authorization|token|password|secret)\s*[:=]\s*\S+/gi, "[hidden]")
    .replace(/\b(?:sk-|ghp_|github_pat_|a37_)[A-Za-z0-9_\-]{6,}\b/g, "[hidden]")
    .replace(/https?:\/\/\S+/gi, "[url]")
    .replace(/\s+/g, " ")
    .trim()
  return hidden.slice(0, 200)
}

export function emptyFailureAccounting(): FailureAccounting {
  return {
    errors: 0,
    timeouts: 0,
    refusals: 0,
    fallbacks: 0,
    discrepancies: 0,
    interveningTransitions: 0,
    errorCodes: {},
  }
}

export function recordFailure(
  acc: FailureAccounting,
  kind: "error" | "timeout" | "refusal" | "fallback" | "discrepancy" | "interveningTransition",
  code?: string,
): void {
  if (kind === "error") acc.errors++
  else if (kind === "timeout") {
    acc.timeouts++
    acc.errors++
  } else if (kind === "refusal") acc.refusals++
  else if (kind === "fallback") acc.fallbacks++
  else if (kind === "discrepancy") acc.discrepancies++
  else if (kind === "interveningTransition") acc.interveningTransitions++
  if (code) acc.errorCodes[code] = (acc.errorCodes[code] ?? 0) + 1
}

/** Safety gate: verifies an existing authorized awake Agent 37 worker and project ownership. */
export function checkWorkerEligibility(
  server: Server | undefined,
  opts: {
    expectedProject?: string
    liveInstance?: Pick<Instance, "id" | "status"> | null
    hasKey?: (keyId: string | undefined) => boolean
  } = {},
): EligibilityResult {
  if (!server) return { ok: false, reason: "server_missing" }
  if (!server.on) return { ok: false, reason: "server_disabled" }
  if (!worker(server)) return { ok: false, reason: "not_worker" }
  if (!server.rented) return { ok: false, reason: "not_rented" }
  if (server.rented.state !== "awake") return { ok: false, reason: "not_awake" }
  if (server.rented.drain) return { ok: false, reason: "draining" }
  if (!server.rented.instance) return { ok: false, reason: "missing_instance" }
  if (!server.rented.project) return { ok: false, reason: "missing_project" }
  if (opts.expectedProject && server.rented.project !== opts.expectedProject) {
    return { ok: false, reason: "project_mismatch" }
  }
  const hasKey = opts.hasKey ?? ((id: string | undefined) => Boolean(keyOf(id)))
  if (!hasKey(server.rented.key)) return { ok: false, reason: "missing_key" }
  if (opts.liveInstance !== undefined) {
    if (
      !opts.liveInstance
      || opts.liveInstance.id !== server.rented.instance
      || opts.liveInstance.status !== "running"
    ) {
      return { ok: false, reason: "instance_not_running" }
    }
  }
  return { ok: true }
}

/** Rechecks eligibility and project ownership immediately before a remote sample. */
export async function assertSafeRemoteSample(
  getServer: () => Server | undefined,
  expectedProject: string,
  opts: {
    getLiveInstance?: () => Promise<Pick<Instance, "id" | "status"> | null>
    hasKey?: (keyId: string | undefined) => boolean
  } = {},
): Promise<EligibilityResult> {
  const server = getServer()
  const liveInstance = opts.getLiveInstance ? await opts.getLiveInstance() : undefined
  return checkWorkerEligibility(server, {
    expectedProject,
    liveInstance,
    hasKey: opts.hasKey,
  })
}

/**
 * Freezes the same per-host project, thread set (targeting 7–14 threads), request order,
 * duplicate fanout, and bounded concurrency for paired baseline and candidate rounds.
 */
export function selectFrozenWorkload(
  inputs: readonly WorkloadHostInput[],
  opts: {
    minThreads?: number
    maxThreads?: number
    duplicateFanout?: number
    concurrency?: number
    seed?: number
    anonymizer?: Anonymizer
  } = {},
): FrozenWorkload {
  const minThreads = Math.max(1, opts.minThreads ?? TARGET_THREADS_MIN)
  const maxThreads = Math.max(minThreads, opts.maxThreads ?? TARGET_THREADS_MAX)
  const concurrency = Math.max(1, Math.min(MAX_SAFE_CONCURRENCY, Math.floor(opts.concurrency ?? DEFAULT_CONCURRENCY)))
  const seed = opts.seed ?? 6801
  const rng = createRng(seed)
  const anon = opts.anonymizer ?? new Anonymizer()

  const sortedHosts = [...inputs].sort((a, b) => a.serverId.localeCompare(b.serverId))
  const hosts: FrozenHostWorkload[] = []

  for (const input of sortedHosts) {
    const hostAlias = anon.host(input.serverId)
    const projectAlias = anon.project(input.projectId)
    // Keep only threads belonging to the host's project, deduplicated by threadId.
    const seen = new Set<string>()
    const owned = input.threads.filter(t => {
      if (t.projectId !== input.projectId || seen.has(t.threadId)) return false
      seen.add(t.threadId)
      return true
    })
    // Prioritize active/busy threads, then newest updatedAt, then deterministic threadId.
    owned.sort((a, b) => {
      const aLive = LIVE_STATUSES.has(a.status) ? 0 : 1
      const bLive = LIVE_STATUSES.has(b.status) ? 0 : 1
      if (aLive !== bLive) return aLive - bLive
      const byTime = b.updatedAt.localeCompare(a.updatedAt)
      if (byTime !== 0) return byTime
      return a.threadId.localeCompare(b.threadId)
    })

    const picked = owned.slice(0, maxThreads)
    const threads = picked.map(t => ({
      threadId: t.threadId,
      threadAlias: anon.thread(t.threadId),
    }))

    const duplicateFanout = Math.min(
      threads.length,
      Math.max(0, opts.duplicateFanout ?? Math.min(4, Math.ceil(threads.length / 3))),
    )

    // Base schedule: one request per thread, plus deterministic duplicate fanout.
    const rawQueue: Array<{ threadId: string; threadAlias: string; duplicateIndex: number }> = []
    for (const t of threads) {
      rawQueue.push({ threadId: t.threadId, threadAlias: t.threadAlias, duplicateIndex: 0 })
    }
    for (let i = 0; i < duplicateFanout; i++) {
      const target = threads[i]!
      rawQueue.push({ threadId: target.threadId, threadAlias: target.threadAlias, duplicateIndex: 1 })
    }

    // Deterministic Fisher-Yates shuffle so duplicate requests overlap concurrently in waves.
    for (let i = rawQueue.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1))
      const tmp = rawQueue[i]!
      rawQueue[i] = rawQueue[j]!
      rawQueue[j] = tmp
    }

    const requests: FrozenRequest[] = rawQueue.map((item, idx) => ({
      seq: idx + 1,
      threadId: item.threadId,
      threadAlias: item.threadAlias,
      duplicateIndex: item.duplicateIndex,
    }))

    hosts.push({
      serverId: input.serverId,
      hostAlias,
      projectId: input.projectId,
      projectAlias,
      threads,
      requests,
      concurrency,
      duplicateFanout,
      targetBandMet: threads.length >= minThreads && threads.length <= maxThreads,
    })
  }

  return { seed, concurrency, hosts }
}

/**
 * Cross-checks candidate observation against authoritative before/after observations.
 * Reports intervening transitions separately from true discrepancies.
 */
export function crossCheckObservation(
  candidate: ObservationSnapshot,
  authBefore: AuthoritativeSnapshot,
  authAfter?: AuthoritativeSnapshot,
): CrossCheckResult {
  const reasons: string[] = []
  if (candidate.projectId !== undefined && candidate.projectId !== authBefore.projectId) {
    reasons.push("project_mismatch")
    return { match: false, discrepancy: true, interveningTransition: false, reasons }
  }
  if (authAfter && authAfter.projectId !== authBefore.projectId) {
    reasons.push("authoritative_project_mismatch")
    return { match: false, discrepancy: true, interveningTransition: false, reasons }
  }

  const matchesSnapshot = (snap: AuthoritativeSnapshot): string[] => {
    const diffs: string[] = []
    if (candidate.state !== snap.state) diffs.push("status_mismatch")
    if (
      candidate.runCount !== undefined
      && snap.runCount !== undefined
      && candidate.runCount !== snap.runCount
    ) {
      diffs.push("run_count_mismatch")
    }
    if (
      candidate.updatedAt !== undefined
      && snap.updatedAt !== undefined
      && candidate.updatedAt !== snap.updatedAt
    ) {
      diffs.push("timestamp_mismatch")
    }
    return diffs
  }

  const beforeDiffs = matchesSnapshot(authBefore)
  if (!beforeDiffs.length) {
    return { match: true, discrepancy: false, interveningTransition: false, reasons: [] }
  }

  if (authAfter) {
    const transitioned =
      authBefore.state !== authAfter.state
      || authBefore.runCount !== authAfter.runCount
      || authBefore.updatedAt !== authAfter.updatedAt
    const afterDiffs = matchesSnapshot(authAfter)
    if (transitioned && !afterDiffs.length) {
      return { match: true, discrepancy: false, interveningTransition: true, reasons: [] }
    }
  }

  return { match: false, discrepancy: true, interveningTransition: false, reasons: beforeDiffs }
}

/** Bounded-concurrency async worker pool capped at MAX_SAFE_CONCURRENCY. */
export async function runBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const limit = Math.max(1, Math.min(MAX_SAFE_CONCURRENCY, Math.floor(concurrency)))
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++
      results[idx] = await fn(items[idx]!, idx)
    }
  })
  await Promise.all(workers)
  return results
}

function summarizeGroup(
  hostAlias: string,
  mode: BenchmarkMode,
  phase: "all" | "cold" | "warm",
  rows: readonly RoundResult[],
): HostModeSummary {
  const totals = {
    requests: 0,
    apiCalls: 0,
    readCalls: 0,
    directCalls: 0,
    fallbacks: 0,
    errors: 0,
    timeouts: 0,
    refusals: 0,
    discrepancies: 0,
    interveningTransitions: 0,
  }
  const projections: number[] = []
  const lists: number[] = []
  const showMedians: number[] = []
  const showP95s: number[] = []
  const execMedians: number[] = []
  const execP95s: number[] = []
  const fullWalls: number[] = []
  const starts: number[] = []
  const peaks: number[] = []

  for (const r of rows) {
    totals.requests += r.requests
    totals.apiCalls += r.calls.apiCalls
    totals.readCalls += r.calls.readCalls
    totals.directCalls += r.calls.directCalls
    totals.fallbacks += r.accounting.fallbacks
    totals.errors += r.accounting.errors
    totals.timeouts += r.accounting.timeouts
    totals.refusals += r.accounting.refusals
    totals.discrepancies += r.accounting.discrepancies
    totals.interveningTransitions += r.accounting.interveningTransitions

    if (r.timing.projectionMs !== null) projections.push(r.timing.projectionMs)
    if (r.timing.cliListMs !== null) lists.push(r.timing.cliListMs)
    if (r.timing.cliShowMs.median !== null) showMedians.push(r.timing.cliShowMs.median)
    if (r.timing.cliShowMs.p95 !== null) showP95s.push(r.timing.cliShowMs.p95)
    if (r.timing.execApiWallMs.median !== null) execMedians.push(r.timing.execApiWallMs.median)
    if (r.timing.execApiWallMs.p95 !== null) execP95s.push(r.timing.execApiWallMs.p95)
    fullWalls.push(r.timing.fullPollingWallMs)
    starts.push(r.processes.processStarts)
    peaks.push(r.processes.peakConcurrentT3)
  }

  return {
    hostAlias,
    mode,
    phase,
    sampleSize: rows.length,
    projectionMs: summarizeSamples(projections),
    cliListMs: summarizeSamples(lists),
    cliShowMedianMs: summarizeSamples(showMedians),
    cliShowP95Ms: summarizeSamples(showP95s),
    execApiWallMedianMs: summarizeSamples(execMedians),
    execApiWallP95Ms: summarizeSamples(execP95s),
    fullPollingWallMs: summarizeSamples(fullWalls),
    processStarts: summarizeSamples(starts),
    peakConcurrentT3: summarizeSamples(peaks),
    totals,
  }
}

function compareRange(measured: number | null, min: number | null, max: number, unit: string): string {
  if (measured === null) return "not measured"
  const range = min === null ? `<=${max} ${unit}` : `${min}–${max} ${unit}`
  if (min !== null && measured < min) return `${measured} ${unit} (below owner reference ${range})`
  if (measured > max) return `${measured} ${unit} (above owner reference ${range})`
  return `${measured} ${unit} (within owner reference ${range})`
}

export function buildSummariesAndComparisons(rawRounds: readonly RoundResult[]): {
  summaries: HostModeSummary[]
  comparisons: HostComparison[]
} {
  const hostAliases = [...new Set(rawRounds.map(r => r.hostAlias))].sort()
  const modes: BenchmarkMode[] = ["baseline", "candidate", "candidate_fallback"]
  const summaries: HostModeSummary[] = []
  const comparisons: HostComparison[] = []

  for (const hostAlias of hostAliases) {
    for (const mode of modes) {
      const hostMode = rawRounds.filter(r => r.hostAlias === hostAlias && r.mode === mode)
      if (!hostMode.length) continue
      const cold = hostMode.filter(r => r.phase === "cold")
      const warm = hostMode.filter(r => r.phase === "warm")
      if (cold.length) summaries.push(summarizeGroup(hostAlias, mode, "cold", cold))
      if (warm.length) summaries.push(summarizeGroup(hostAlias, mode, "warm", warm))
      summaries.push(summarizeGroup(hostAlias, mode, "all", hostMode))
    }

    const baseWarm = summaries.find(s => s.hostAlias === hostAlias && s.mode === "baseline" && s.phase === "warm")
      ?? summaries.find(s => s.hostAlias === hostAlias && s.mode === "baseline" && s.phase === "all")
    const candWarm = summaries.find(s => s.hostAlias === hostAlias && s.mode === "candidate" && s.phase === "warm")
      ?? summaries.find(s => s.hostAlias === hostAlias && s.mode === "candidate" && s.phase === "all")

    const warmSpeedupRatio =
      baseWarm?.fullPollingWallMs.median && candWarm?.fullPollingWallMs.median && candWarm.fullPollingWallMs.median > 0
        ? round2(baseWarm.fullPollingWallMs.median / candWarm.fullPollingWallMs.median)
        : null
    const warmProcessReductionPct =
      baseWarm && candWarm && baseWarm.totals.requests > 0 && baseWarm.processStarts.median && baseWarm.processStarts.median > 0
        ? round2(((baseWarm.processStarts.median - (candWarm.processStarts.median ?? 0)) / baseWarm.processStarts.median) * 100)
        : null
    const warmApiCallReductionPct =
      baseWarm && candWarm && baseWarm.totals.apiCalls > 0
        ? round2(((baseWarm.totals.apiCalls - candWarm.totals.apiCalls) / baseWarm.totals.apiCalls) * 100)
        : null

    const peakT3All = summaries
      .filter(s => s.hostAlias === hostAlias && s.phase === "all")
      .map(s => s.peakConcurrentT3.max)
      .filter((v): v is number => v !== null)
    const maxPeakT3 = peakT3All.length ? Math.max(...peakT3All) : null

    comparisons.push({
      hostAlias,
      warmSpeedupRatio,
      warmProcessReductionPct,
      warmApiCallReductionPct,
      vsOwnerRanges: {
        baselineListVsOwner: compareRange(
          baseWarm?.cliListMs.median ?? null,
          OWNER_REFERENCE_RANGES.t3ListMs.min,
          OWNER_REFERENCE_RANGES.t3ListMs.max,
          "ms",
        ),
        baselineShowVsOwner: compareRange(
          baseWarm?.cliShowMedianMs.median ?? null,
          OWNER_REFERENCE_RANGES.t3ShowMs.min,
          OWNER_REFERENCE_RANGES.t3ShowMs.max,
          "ms",
        ),
        candidateProjectionVsOwner: compareRange(
          candWarm?.projectionMs.median ?? null,
          OWNER_REFERENCE_RANGES.projectionMs.min,
          OWNER_REFERENCE_RANGES.projectionMs.max,
          "ms",
        ),
        peakProcessesVsOwner: compareRange(
          maxPeakT3,
          null,
          OWNER_REFERENCE_RANGES.peakConcurrentT3.max,
          "procs",
        ),
      },
    })
  }

  return { summaries, comparisons }
}

/** Deterministic offline benchmark using the real `createRentalPoller` production coordinator. */
export async function runOfflineBenchmark(opts: {
  rounds?: number
  concurrency?: number
  seed?: number
} = {}): Promise<BenchmarkReport> {
  const startedAt = new Date().toISOString()
  const rounds = Math.max(1, Math.floor(opts.rounds ?? DEFAULT_ROUNDS))
  const concurrency = Math.max(1, Math.min(MAX_SAFE_CONCURRENCY, Math.floor(opts.concurrency ?? DEFAULT_CONCURRENCY)))
  const seed = opts.seed ?? 6801
  const rng = createRng(seed)
  const anon = new Anonymizer()

  const epoch = 1_700_000_000_000
  const makeThreads = (hostIdx: number, projectId: string, count: number): WorkloadThread[] =>
    Array.from({ length: count }, (_, i) => ({
      threadId: `offline-h${hostIdx}-t${String(i + 1).padStart(2, "0")}`,
      status: "running",
      updatedAt: new Date(epoch - i * 1000).toISOString(),
      runCount: 1 + (i % 3),
      projectId,
    }))

  const syntheticServers: Server[] = [
    {
      id: "offline-rent-1",
      ssh: null,
      on: true,
      rented: { instance: "inst-offline-1", state: "awake", made: 1, project: "proj-alpha" },
      load: { at: Date.now(), online: true, cores: 8, load1: 1.4, freeGb: 22.5, totalGb: 32 },
    },
    {
      id: "offline-rent-2",
      ssh: null,
      on: true,
      rented: { instance: "inst-offline-2", state: "awake", made: 1, project: "proj-beta" },
      load: { at: Date.now(), online: true, cores: 8, load1: 2.1, freeGb: 19.8, totalGb: 32 },
    },
  ]

  const hostInputs: WorkloadHostInput[] = [
    { serverId: "offline-rent-1", projectId: "proj-alpha", threads: makeThreads(1, "proj-alpha", 10) },
    { serverId: "offline-rent-2", projectId: "proj-beta", threads: makeThreads(2, "proj-beta", 14) },
  ]

  const workload = selectFrozenWorkload(hostInputs, {
    concurrency,
    seed,
    anonymizer: anon,
  })

  const serverMap = new Map(syntheticServers.map(s => [s.id, s]))
  const threadTruth = new Map<string, { state: Look["state"]; runCount: number; updatedAt: string; projectId: string }>()
  for (const h of hostInputs) {
    for (const t of h.threads) {
      threadTruth.set(`${h.serverId}:${t.threadId}`, {
        state: "busy",
        runCount: t.runCount ?? 1,
        updatedAt: t.updatedAt,
        projectId: h.projectId,
      })
    }
  }

  const rawRounds: RoundResult[] = []

  const jitter = (base: number, spread: number) => Math.max(0.5, base + (rng() - 0.5) * spread)
  const pause = (ms: number) => Bun.sleep(Math.max(1, Math.round(ms)))

  for (const host of workload.hosts) {
    const server = serverMap.get(host.serverId)!
    const eligible = checkWorkerEligibility(server, {
      expectedProject: host.projectId,
      liveInstance: { id: server.rented!.instance, status: "running" },
      hasKey: () => true,
    })
    if (!eligible.ok) continue

    let virtualNow = epoch
    let roundProjectionMs: number[] = []
    let roundExecMs: number[] = []
    let roundReadCalls = 0
    let roundApiCalls = 0
    let roundProcessStarts = 0
    let activeT3 = 0
    let peakT3 = 0
    let failProjection = false

    const poller = createRentalPoller({
      now: () => virtualNow,
      current: s => s.on && s.rented?.state === "awake" && !s.rented.drain,
      read: async (s, threads): Promise<ProjectionPayload> => {
        roundReadCalls++
        roundApiCalls++
        roundProcessStarts++
        const apiStart = performance.now()
        const projMs = round2(jitter(1.5, 0.8))
        const execOverhead = jitter(2.5, 1.0)
        await pause(projMs + execOverhead)
        roundExecMs.push(round2(performance.now() - apiStart))
        roundProjectionMs.push(projMs)
        if (failProjection) throw new Error("Simulated projection read failure")
        const rows: ProjectionPayload["rows"] = []
        for (const thread of threads) {
          const truth = threadTruth.get(`${s.id}:${thread}`)
          if (truth && truth.state === "busy") {
            rows.push({ thread, state: "busy", runs: truth.runCount, updatedAt: truth.updatedAt })
          }
        }
        return { elapsedMs: projMs, rows }
      },
    })

    const makeRun = (threadId: string): Run => ({
      server: server.id,
      thread: threadId,
      link: `http://local.invalid/${threadId}`,
      model: "opencode/deepseek-v4.1-flash",
      started: epoch - 30_000,
    })

    for (let r = 1; r <= rounds; r++) {
      const phase: RoundPhase = r === 1 ? "cold" : "warm"
      const bgLoad: BackgroundLoadSample = {
        observed: true,
        load1: server.load?.load1,
        cores: server.load?.cores,
        freeGb: server.load?.freeGb,
      }

      // 1) Paired baseline round: project list + bounded individual show per request.
      {
        const acc = emptyFailureAccounting()
        const showSamples: number[] = []
        const execSamples: number[] = []
        let baseStarts = 0
        let baseApiCalls = 0
        let baseDirectCalls = 0
        activeT3 = 0
        peakT3 = 0

        const wallStart = performance.now()

        // Project list
        baseStarts++
        baseApiCalls++
        activeT3++
        peakT3 = Math.max(peakT3, activeT3)
        const listApiStart = performance.now()
        const listCliMs = round2(jitter(16, 4))
        await pause(listCliMs + jitter(2.5, 1))
        const listApiWall = round2(performance.now() - listApiStart)
        activeT3--
        execSamples.push(listApiWall)

        await runBounded(host.requests, host.concurrency, async req => {
          baseStarts++
          baseApiCalls++
          baseDirectCalls++
          activeT3++
          peakT3 = Math.max(peakT3, activeT3)
          const apiStart = performance.now()
          const cliMs = round2(jitter(12, 4))
          await pause(cliMs + jitter(2, 0.8))
          const apiWall = round2(performance.now() - apiStart)
          activeT3--
          showSamples.push(cliMs)
          execSamples.push(apiWall)
          const truth = threadTruth.get(`${server.id}:${req.threadId}`)!
          const check = crossCheckObservation(
            { state: truth.state, runCount: truth.runCount, updatedAt: truth.updatedAt, projectId: truth.projectId },
            truth,
          )
          if (check.discrepancy) recordFailure(acc, "discrepancy", check.reasons[0])
        })

        const fullWall = round2(performance.now() - wallStart)
        rawRounds.push({
          round: r,
          phase,
          hostAlias: host.hostAlias,
          projectAlias: host.projectAlias,
          mode: "baseline",
          requests: host.requests.length,
          uniqueThreads: host.threads.length,
          concurrency: host.concurrency,
          timing: {
            projectionMs: null,
            cliListMs: listCliMs,
            cliShowMs: summarizeSamples(showSamples),
            execApiWallMs: summarizeSamples(execSamples),
            fullPollingWallMs: fullWall,
          },
          processes: {
            processStarts: baseStarts,
            peakConcurrentT3: peakT3,
            backgroundLoad: bgLoad,
          },
          calls: {
            apiCalls: baseApiCalls,
            readCalls: 0,
            directCalls: baseDirectCalls,
          },
          accounting: acc,
          authoritativeChecked: host.requests.length,
        })
      }

      // 2) Paired candidate round using the real production coordinator.
      {
        const acc = emptyFailureAccounting()
        const showSamples: number[] = []
        roundProjectionMs = []
        roundExecMs = []
        roundReadCalls = 0
        roundApiCalls = 0
        roundProcessStarts = 0
        let candDirectCalls = 0
        activeT3 = 0
        peakT3 = 0
        failProjection = false

        // Simulate one deterministic intervening transition on round 2 for thread[0] to exercise separate accounting.
        const beforeSnapshots = new Map<string, AuthoritativeSnapshot>()
        for (const t of host.threads) {
          const truth = threadTruth.get(`${server.id}:${t.threadId}`)!
          beforeSnapshots.set(t.threadId, { ...truth })
        }
        const transitionThread = r === 2 && host.threads.length > 0 ? host.threads[0]!.threadId : undefined
        if (transitionThread) {
          const truth = threadTruth.get(`${server.id}:${transitionThread}`)!
          truth.runCount += 1
          truth.updatedAt = new Date(virtualNow).toISOString()
        }

        const wallStart = performance.now()
        const looks = await runBounded(host.requests, host.concurrency, async req => {
          const runObj = makeRun(req.threadId)
          return poller(server, runObj, async () => {
            candDirectCalls++
            roundApiCalls++
            roundProcessStarts++
            activeT3++
            peakT3 = Math.max(peakT3, activeT3)
            const apiStart = performance.now()
            const cliMs = round2(jitter(12, 4))
            await pause(cliMs + jitter(2, 0.8))
            const apiWall = round2(performance.now() - apiStart)
            activeT3--
            showSamples.push(cliMs)
            roundExecMs.push(apiWall)
            const truth = threadTruth.get(`${server.id}:${req.threadId}`)!
            return {
              state: truth.state,
              text: "",
              link: runObj.link,
              runCount: truth.runCount,
              updatedAt: truth.updatedAt,
            }
          })
        })
        const fullWall = round2(performance.now() - wallStart)

        if (phase === "warm" && candDirectCalls > 0) {
          for (let i = 0; i < candDirectCalls; i++) recordFailure(acc, "fallback", "direct_fallback")
        }

        for (let i = 0; i < host.requests.length; i++) {
          const req = host.requests[i]!
          const look = looks[i]!
          const before = beforeSnapshots.get(req.threadId)!
          const after = threadTruth.get(`${server.id}:${req.threadId}`)!
          const check = crossCheckObservation(
            {
              state: look.state,
              runCount: look.runCount,
              updatedAt: look.updatedAt,
              projectId: host.projectId,
            },
            before,
            after,
          )
          if (check.interveningTransition) recordFailure(acc, "interveningTransition")
          else if (check.discrepancy) recordFailure(acc, "discrepancy", check.reasons[0])
        }

        rawRounds.push({
          round: r,
          phase,
          hostAlias: host.hostAlias,
          projectAlias: host.projectAlias,
          mode: "candidate",
          requests: host.requests.length,
          uniqueThreads: host.threads.length,
          concurrency: host.concurrency,
          timing: {
            projectionMs: roundProjectionMs.length ? percentile(roundProjectionMs, 50) : null,
            cliListMs: null,
            cliShowMs: summarizeSamples(showSamples),
            execApiWallMs: summarizeSamples(roundExecMs),
            fullPollingWallMs: fullWall,
          },
          processes: {
            processStarts: roundProcessStarts,
            peakConcurrentT3: peakT3,
            backgroundLoad: bgLoad,
          },
          calls: {
            apiCalls: roundApiCalls,
            readCalls: roundReadCalls,
            directCalls: candDirectCalls,
          },
          accounting: acc,
          authoritativeChecked: host.requests.length,
        })
      }

      // Advance virtual clock between rounds so each round is a fresh poll within the trust window.
      virtualNow += 6_000
    }

    // 3) Explicit fallback verification round on the real coordinator when projection fails.
    {
      const acc = emptyFailureAccounting()
      const showSamples: number[] = []
      roundProjectionMs = []
      roundExecMs = []
      roundReadCalls = 0
      roundApiCalls = 0
      roundProcessStarts = 0
      let fallbackDirectCalls = 0
      activeT3 = 0
      peakT3 = 0
      failProjection = true

      const wallStart = performance.now()
      const subset = host.requests.slice(0, Math.min(4, host.requests.length))
      const looks = await runBounded(subset, host.concurrency, async req => {
        const runObj = makeRun(req.threadId)
        return poller(server, runObj, async () => {
          fallbackDirectCalls++
          roundApiCalls++
          roundProcessStarts++
          recordFailure(acc, "fallback", "projection_failed")
          activeT3++
          peakT3 = Math.max(peakT3, activeT3)
          const apiStart = performance.now()
          const cliMs = round2(jitter(12, 3))
          await pause(cliMs + jitter(2, 0.5))
          const apiWall = round2(performance.now() - apiStart)
          activeT3--
          showSamples.push(cliMs)
          roundExecMs.push(apiWall)
          const truth = threadTruth.get(`${server.id}:${req.threadId}`)!
          return {
            state: truth.state,
            text: "",
            link: runObj.link,
            runCount: truth.runCount,
            updatedAt: truth.updatedAt,
          }
        })
      })
      const fullWall = round2(performance.now() - wallStart)
      failProjection = false

      for (let i = 0; i < subset.length; i++) {
        const req = subset[i]!
        const look = looks[i]!
        const truth = threadTruth.get(`${server.id}:${req.threadId}`)!
        const check = crossCheckObservation(
          { state: look.state, runCount: look.runCount, updatedAt: look.updatedAt, projectId: host.projectId },
          truth,
        )
        if (check.discrepancy) recordFailure(acc, "discrepancy", check.reasons[0])
      }

      rawRounds.push({
        round: rounds + 1,
        phase: "warm",
        hostAlias: host.hostAlias,
        projectAlias: host.projectAlias,
        mode: "candidate_fallback",
        requests: subset.length,
        uniqueThreads: new Set(subset.map(x => x.threadId)).size,
        concurrency: host.concurrency,
        timing: {
          projectionMs: roundProjectionMs.length ? percentile(roundProjectionMs, 50) : null,
          cliListMs: null,
          cliShowMs: summarizeSamples(showSamples),
          execApiWallMs: summarizeSamples(roundExecMs),
          fullPollingWallMs: fullWall,
        },
        processes: {
          processStarts: roundProcessStarts,
          peakConcurrentT3: peakT3,
          backgroundLoad: {
            observed: true,
            load1: server.load?.load1,
            cores: server.load?.cores,
            freeGb: server.load?.freeGb,
          },
        },
        calls: {
          apiCalls: roundApiCalls,
          readCalls: roundReadCalls,
          directCalls: fallbackDirectCalls,
        },
        accounting: acc,
        authoritativeChecked: subset.length,
      })
    }
  }

  const { summaries, comparisons } = buildSummariesAndComparisons(rawRounds)
  return {
    kind: "offline",
    seed,
    rounds,
    concurrency,
    startedAt,
    finishedAt: new Date().toISOString(),
    ownerReferenceRanges: OWNER_REFERENCE_RANGES,
    ownerReferenceNote: "Owner-reported ranges are external reference bounds only and are never treated as measured results.",
    workloads: workload.hosts.map(h => ({
      hostAlias: h.hostAlias,
      projectAlias: h.projectAlias,
      uniqueThreads: h.threads.length,
      requestsPerRound: h.requests.length,
      duplicateFanout: h.duplicateFanout,
      concurrency: h.concurrency,
      targetBandMet: h.targetBandMet,
    })),
    refusedHosts: [],
    rawRounds,
    summaries,
    comparisons,
  }
}

function parseJsonOutput<T>(out: string, startsWith: "{" | "["): T | undefined {
  const lines = out.trim().split("\n")
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim()
    if (!line.startsWith(startsWith)) continue
    try {
      return JSON.parse(line) as T
    } catch {}
  }
  const idx = out.indexOf(startsWith)
  if (idx >= 0) {
    try {
      return JSON.parse(out.slice(idx)) as T
    } catch {}
  }
  return undefined
}

function parseMetricLine(out: string, tag: string): string | undefined {
  const m = out.match(new RegExp(`^@${tag} (.*)$`, "m"))
  return m?.[1]?.trim()
}

function parseBackgroundLoad(out: string): BackgroundLoadSample {
  const raw = parseMetricLine(out, "bg")
  if (!raw) return { observed: false }
  const [load1Str, coresStr, freeKbStr] = raw.split(" ")
  const load1 = Number(load1Str)
  const cores = Number(coresStr)
  const freeKb = Number(freeKbStr)
  if (!Number.isFinite(load1) || !Number.isFinite(cores)) return { observed: false }
  return {
    observed: true,
    load1: round2(load1),
    cores,
    ...(Number.isFinite(freeKb) && freeKb >= 0 ? { freeGb: round2(freeKb / 1048576) } : {}),
  }
}

function shownToLook(shown: ThreadShown, fallbackLink: string): Look {
  const { status, link, updatedAt, pendingRequestCount, runCount } = shown.thread
  const last = shown.messages?.at(-1)
  const text = last?.role === "assistant" ? last.text : ""
  if (pendingRequestCount) {
    return { state: "asks", text: "", link: link || fallbackLink, runCount, updatedAt, pendingRequestCount }
  }
  if (LIVE_STATUSES.has(status)) {
    return { state: "busy", text: "", link: link || fallbackLink, runCount, updatedAt }
  }
  if (status !== "completed" && status !== "idle") {
    return { state: "failed", text: "", link: link || fallbackLink, runCount, updatedAt }
  }
  if (last?.role === "user" && Date.now() - Date.parse(updatedAt) < 60_000) {
    return { state: "busy", text: "", link: link || fallbackLink, runCount, updatedAt }
  }
  return { state: "done", text: text ? "[redacted]" : "", link: link || fallbackLink, runCount, updatedAt }
}

const TIMEOUT_RE = /took too long|timed? ?out|abort/i

/**
 * Live read-only benchmark against existing authorized awake Agent 37 workers.
 * Opt-in only (`--live`). Never provisions, wakes, extends, or modifies threads.
 */
export async function runLiveBenchmark(opts: {
  rounds?: number
  concurrency?: number
  seed?: number
  hosts?: string[]
} = {}): Promise<BenchmarkReport> {
  const startedAt = new Date().toISOString()
  const rounds = Math.max(1, Math.floor(opts.rounds ?? DEFAULT_ROUNDS))
  const concurrency = Math.max(1, Math.min(MAX_SAFE_CONCURRENCY, Math.floor(opts.concurrency ?? DEFAULT_CONCURRENCY)))
  const seed = opts.seed ?? 6801
  const anon = new Anonymizer()

  await openStore()

  const rentedServers = all("server").filter(s => Boolean(s.rented))
  const candidates = opts.hosts?.length
    ? rentedServers.filter(s => opts.hosts!.includes(s.id))
    : rentedServers

  // Fetch live instance states read-only per key (never creates/starts/sleeps/removes).
  const liveByKey = new Map<string, Map<string, Instance>>()
  const keysNeeded = new Set(candidates.map(s => s.rented?.key))
  for (const keyId of keysNeeded) {
    if (!keyOf(keyId)) continue
    try {
      const instances = await listInstances(keyId)
      liveByKey.set(keyId ?? "__shared__", new Map(instances.map(i => [i.id, i])))
    } catch {
      // Leave absent so eligibility check refuses safely.
    }
  }

  const getLiveInstance = (s: Server): Pick<Instance, "id" | "status"> | null => {
    const instId = s.rented?.instance
    if (!instId) return null
    const map = liveByKey.get(s.rented?.key ?? "__shared__")
    const found = map?.get(instId)
    return found ? { id: found.id, status: found.status } : null
  }

  const refusedHosts: Array<{ hostAlias: string; reason: EligibilityReason }> = []
  const eligibleServers: Server[] = []

  for (const s of candidates) {
    const check = checkWorkerEligibility(s, { liveInstance: getLiveInstance(s) })
    if (!check.ok) {
      refusedHosts.push({ hostAlias: anon.host(s.id), reason: check.reason })
      continue
    }
    eligibleServers.push(s)
  }

  if (opts.hosts?.length) {
    for (const id of opts.hosts) {
      if (!candidates.some(s => s.id === id)) {
        refusedHosts.push({ hostAlias: anon.host(id), reason: "server_missing" })
      }
    }
  }

  if (!eligibleServers.length) {
    return {
      kind: "live",
      seed,
      rounds,
      concurrency,
      startedAt,
      finishedAt: new Date().toISOString(),
      ownerReferenceRanges: OWNER_REFERENCE_RANGES,
      ownerReferenceNote: "Owner-reported ranges are external reference bounds only and are never treated as measured results.",
      workloads: [],
      refusedHosts,
      rawRounds: [],
      summaries: [],
      comparisons: [],
    }
  }

  const rentStatusPy = await Bun.file(join(import.meta.dir, "../src/rent-status.py")).text()

  // Helper: refresh live instance state safely from store + cached/refreshed instance status.
  const recheckBeforeSample = async (serverId: string, expectedProject: string): Promise<EligibilityResult> => {
    return assertSafeRemoteSample(() => get("server", serverId), expectedProject, {
      getLiveInstance: async () => {
        const cur = get("server", serverId)
        if (!cur?.rented?.instance) return null
        return getLiveInstance(cur)
      },
    })
  }

  // Helper: timed T3 thread list using deployed CLI version selection and flags.
  const runTimedList = async (s: Server, projectId: string) => {
    const apiStart = performance.now()
    const script = [
      `d="$HOME/ichor/projects/$ID"`,
      `[ -d "$d/.git" ] || exit 2`,
      `t0=${workerMilliseconds}`,
      `out=$("$T3" thread list --project "$d" --json)`,
      `c=$?`,
      `t1=${workerMilliseconds}`,
      `p=$(pgrep -fc '/t3\\b|t3 thread' 2>/dev/null || echo 0)`,
      `bg_load=$(cut -d' ' -f1 /proc/loadavg 2>/dev/null || echo 0)`,
      `bg_cores=$(nproc 2>/dev/null || echo 1)`,
      `bg_free=$(awk '/^MemAvailable:/{print $2}' /proc/meminfo 2>/dev/null || echo 0)`,
      `printf '@cli_ms %s\\n@t3_procs %s\\n@bg %s %s %s\\n' "$((t1 - t0))" "$p" "$bg_load" "$bg_cores" "$bg_free"`,
      `printf '%s\\n' "$out"`,
      `exit $c`,
    ].join("\n")
    const r = await cli(s, script, { ID: projectId }, "", 30_000)
    const apiWallMs = round2(performance.now() - apiStart)
    const cliMs = Number(parseMetricLine(r.out, "cli_ms"))
    const procs = Number(parseMetricLine(r.out, "t3_procs"))
    const bg = parseBackgroundLoad(r.out)
    const threads = r.ok ? parseJsonOutput<Listed[]>(r.out, "[") : undefined
    return {
      ok: r.ok && Array.isArray(threads),
      threads: Array.isArray(threads) ? threads : [],
      cliMs: Number.isFinite(cliMs) ? round2(cliMs) : null,
      apiWallMs,
      observedProcs: Number.isFinite(procs) ? procs : 1,
      bg,
      err: r.err,
    }
  }

  // Helper: timed T3 thread show using deployed CLI version selection and flags.
  const runTimedShow = async (s: Server, threadId: string) => {
    const apiStart = performance.now()
    const script = [
      `t0=${workerMilliseconds}`,
      `out=$("$T3" thread show "$ID" --messages 1 --json)`,
      `c=$?`,
      `t1=${workerMilliseconds}`,
      `p=$(pgrep -fc '/t3\\b|t3 thread' 2>/dev/null || echo 0)`,
      `printf '@cli_ms %s\\n@t3_procs %s\\n' "$((t1 - t0))" "$p"`,
      `printf '%s\\n' "$out"`,
      `exit $c`,
    ].join("\n")
    const r = await cli(s, script, { ID: threadId }, "", 25_000)
    const apiWallMs = round2(performance.now() - apiStart)
    const cliMs = Number(parseMetricLine(r.out, "cli_ms"))
    const procs = Number(parseMetricLine(r.out, "t3_procs"))
    const shown = r.ok ? parseJsonOutput<ThreadShown>(r.out, "{") : undefined
    return {
      ok: r.ok && Boolean(shown?.thread),
      shown,
      cliMs: Number.isFinite(cliMs) ? round2(cliMs) : null,
      apiWallMs,
      observedProcs: Number.isFinite(procs) ? procs : 1,
      err: r.err,
    }
  }

  // Helper: timed read-only projection using production src/rent-status.py over run().
  const runTimedProjection = async (s: Server, projectId: string, threads: string[]) => {
    const apiStart = performance.now()
    const script = [
      `p=\${ICHOR_PYTHON:-python3}`,
      `out=$("$p" -I -c "$PY")`,
      `c=$?`,
      `procs=$(pgrep -fc '/t3\\b|t3 thread' 2>/dev/null || echo 0)`,
      `bg_load=$(cut -d' ' -f1 /proc/loadavg 2>/dev/null || echo 0)`,
      `bg_cores=$(nproc 2>/dev/null || echo 1)`,
      `bg_free=$(awk '/^MemAvailable:/{print $2}' /proc/meminfo 2>/dev/null || echo 0)`,
      `printf '@t3_procs %s\\n@bg %s %s %s\\n' "$procs" "$bg_load" "$bg_cores" "$bg_free"`,
      `printf '%s\\n' "$out"`,
      `exit $c`,
    ].join("\n")
    const r: Ran = await run(s, script, { PY: rentStatusPy }, JSON.stringify({ project: projectId, threads }), 5_000)
    const apiWallMs = round2(performance.now() - apiStart)
    const procs = Number(parseMetricLine(r.out, "t3_procs"))
    const bg = parseBackgroundLoad(r.out)
    const payload = r.ok && !r.lost ? parseJsonOutput<ProjectionPayload>(r.out, "{") : undefined
    return {
      ok: r.ok && Boolean(payload && typeof payload.elapsedMs === "number" && Array.isArray(payload.rows)),
      payload,
      apiWallMs,
      observedProcs: Number.isFinite(procs) ? procs : 0,
      bg,
      err: r.err,
    }
  }

  // Discover frozen workloads for eligible awake hosts.
  const hostInputs: WorkloadHostInput[] = []
  const runsByHost = new Map<string, Map<string, Run>>()
  for (const s of eligibleServers) {
    const projectId = s.rented!.project!
    const gate = await recheckBeforeSample(s.id, projectId)
    if (!gate.ok) {
      refusedHosts.push({ hostAlias: anon.host(s.id), reason: gate.reason })
      continue
    }
    const listed = await runTimedList(s, projectId)
    if (!listed.ok || !listed.threads.length) continue
    // Preserve the thread identity across rounds without inventing a fresh activity time.
    const runs = new Map<string, Run>()
    for (const t of listed.threads) {
      const started = Date.parse(t.updatedAt)
      runs.set(t.threadId, {
        server: s.id, thread: t.threadId, model: "",
        link: Number.isFinite(started) ? t.link : "",
        started: Number.isFinite(started) ? started : 0,
      })
    }
    runsByHost.set(s.id, runs)
    hostInputs.push({
      serverId: s.id,
      projectId,
      threads: listed.threads.map(t => ({
        threadId: t.threadId,
        status: t.status,
        updatedAt: t.updatedAt,
        projectId,
      })),
    })
  }

  const workload = selectFrozenWorkload(hostInputs, {
    concurrency,
    seed,
    anonymizer: anon,
  })

  const rawRounds: RoundResult[] = []

  for (const host of workload.hosts) {
    const runs = runsByHost.get(host.serverId)!
    let readBatch: (s: Server, threads: string[]) => Promise<ProjectionPayload | undefined>
    const poller = createRentalPoller({
      now: Date.now,
      current: s => get("server", s.id) === s && !s.rented?.drain && s.rented?.project === host.projectId,
      read: (s, threads) => readBatch(s, threads),
    })
    for (let r = 1; r <= rounds; r++) {
      const phase: RoundPhase = r === 1 ? "cold" : "warm"
      const authoritativeBefore = new Map<string, AuthoritativeSnapshot>()

      // 1) Baseline round: actual T3 project list + bounded individual show.
      {
        const acc = emptyFailureAccounting()
        const showSamples: number[] = []
        const execSamples: number[] = []
        let listCliMs: number | null = null
        let baseStarts = 0
        let baseApiCalls = 0
        let baseDirectCalls = 0
        let peakT3 = 0
        let bgLoad: BackgroundLoadSample = { observed: false }

        const wallStart = performance.now()
        const listGate = await recheckBeforeSample(host.serverId, host.projectId)
        if (!listGate.ok) {
          recordFailure(acc, "refusal", listGate.reason)
        } else {
          const curServer = get("server", host.serverId)!
          baseStarts++
          baseApiCalls++
          const listed = await runTimedList(curServer, host.projectId)
          execSamples.push(listed.apiWallMs)
          listCliMs = listed.cliMs
          peakT3 = Math.max(peakT3, listed.observedProcs)
          if (listed.bg.observed) bgLoad = listed.bg
          if (!listed.ok) {
            recordFailure(acc, TIMEOUT_RE.test(listed.err) ? "timeout" : "error", "cli_list_failed")
          }
        }

        await runBounded(host.requests, host.concurrency, async req => {
          const gate = await recheckBeforeSample(host.serverId, host.projectId)
          if (!gate.ok) {
            recordFailure(acc, "refusal", gate.reason)
            return
          }
          const curServer = get("server", host.serverId)!
          baseStarts++
          baseApiCalls++
          baseDirectCalls++
          const shown = await runTimedShow(curServer, req.threadId)
          execSamples.push(shown.apiWallMs)
          if (shown.cliMs !== null) showSamples.push(shown.cliMs)
          peakT3 = Math.max(peakT3, shown.observedProcs)
          if (!shown.ok || !shown.shown) {
            recordFailure(acc, TIMEOUT_RE.test(shown.err) ? "timeout" : "error", "cli_show_failed")
            return
          }
          const look = shownToLook(shown.shown, "")
          authoritativeBefore.set(req.threadId, {
            state: look.state,
            runCount: look.runCount,
            updatedAt: look.updatedAt,
            projectId: host.projectId,
          })
        })

        const fullWall = round2(performance.now() - wallStart)
        rawRounds.push({
          round: r,
          phase,
          hostAlias: host.hostAlias,
          projectAlias: host.projectAlias,
          mode: "baseline",
          requests: host.requests.length,
          uniqueThreads: host.threads.length,
          concurrency: host.concurrency,
          timing: {
            projectionMs: null,
            cliListMs: listCliMs,
            cliShowMs: summarizeSamples(showSamples),
            execApiWallMs: summarizeSamples(execSamples),
            fullPollingWallMs: fullWall,
          },
          processes: {
            processStarts: baseStarts,
            peakConcurrentT3: peakT3,
            backgroundLoad: bgLoad,
          },
          calls: {
            apiCalls: baseApiCalls,
            readCalls: 0,
            directCalls: baseDirectCalls,
          },
          accounting: acc,
          authoritativeChecked: authoritativeBefore.size,
        })
      }

      // 2) Candidate round: time the actual batches requested by the coordinator.
      {
        const acc = emptyFailureAccounting()
        const showSamples: number[] = []
        const execSamples: number[] = []
        const projectionSamples: number[] = []
        let candStarts = 0
        let candApiCalls = 0
        let candReadCalls = 0
        let candDirectCalls = 0
        let peakT3 = 0
        let bgLoad: BackgroundLoadSample = { observed: false }

        readBatch = async (curServer, threads) => {
          const projGate = await recheckBeforeSample(host.serverId, host.projectId)
          if (!projGate.ok) {
            recordFailure(acc, "refusal", projGate.reason)
            return
          }
          candReadCalls++
          candApiCalls++
          candStarts++
          const proj = await runTimedProjection(curServer, host.projectId, threads)
          execSamples.push(proj.apiWallMs)
          peakT3 = Math.max(peakT3, proj.observedProcs)
          if (proj.bg.observed) bgLoad = proj.bg
          if (proj.ok && proj.payload) {
            projectionSamples.push(proj.payload.elapsedMs)
            return proj.payload
          } else {
            recordFailure(acc, TIMEOUT_RE.test(proj.err) ? "timeout" : "error", "projection_failed")
          }
        }

        const wallStart = performance.now()
        const looks = await runBounded(host.requests, host.concurrency, async req => {
          const gate = await recheckBeforeSample(host.serverId, host.projectId)
          if (!gate.ok) {
            recordFailure(acc, "refusal", gate.reason)
            return undefined
          }
          const curServer = get("server", host.serverId)!
          const runObj = runs.get(req.threadId)!
          try {
            return await poller(curServer, runObj, async () => {
              const directGate = await recheckBeforeSample(host.serverId, host.projectId)
              if (!directGate.ok) {
                recordFailure(acc, "refusal", directGate.reason)
                return { state: "unknown", text: "", link: "" }
              }
              candDirectCalls++
              candApiCalls++
              candStarts++
              if (phase === "warm") recordFailure(acc, "fallback", "direct_fallback")
              const shown = await runTimedShow(curServer, req.threadId)
              execSamples.push(shown.apiWallMs)
              if (shown.cliMs !== null) showSamples.push(shown.cliMs)
              peakT3 = Math.max(peakT3, shown.observedProcs)
              if (!shown.ok || !shown.shown) {
                recordFailure(acc, TIMEOUT_RE.test(shown.err) ? "timeout" : "error", "direct_show_failed")
                return { state: "unknown", text: "", link: "" }
              }
              return shownToLook(shown.shown, "")
            })
          } catch (e) {
            const msg = sanitizeDiagnostic(e instanceof Error ? e.message : String(e))
            recordFailure(acc, TIMEOUT_RE.test(msg) ? "timeout" : "error", "poll_rental_error")
            return undefined
          }
        })
        const fullWall = round2(performance.now() - wallStart)

        let checked = 0
        for (let i = 0; i < host.requests.length; i++) {
          const req = host.requests[i]!
          const look = looks[i]
          const before = authoritativeBefore.get(req.threadId)
          if (!look || !before) continue
          checked++
          const firstCheck = crossCheckObservation(
            { state: look.state, runCount: look.runCount, updatedAt: look.updatedAt, projectId: host.projectId },
            before,
          )
          if (!firstCheck.discrepancy) continue

          // Re-check authoritatively once to distinguish an intervening transition from a true discrepancy.
          const afterGate = await recheckBeforeSample(host.serverId, host.projectId)
          if (!afterGate.ok) {
            recordFailure(acc, "discrepancy", firstCheck.reasons[0])
            continue
          }
          const curServer = get("server", host.serverId)!
          const afterShown = await runTimedShow(curServer, req.threadId)
          if (afterShown.ok && afterShown.shown) {
            const afterLook = shownToLook(afterShown.shown, "")
            const secondCheck = crossCheckObservation(
              { state: look.state, runCount: look.runCount, updatedAt: look.updatedAt, projectId: host.projectId },
              before,
              {
                state: afterLook.state,
                runCount: afterLook.runCount,
                updatedAt: afterLook.updatedAt,
                projectId: host.projectId,
              },
            )
            if (secondCheck.interveningTransition) recordFailure(acc, "interveningTransition")
            else if (secondCheck.discrepancy) recordFailure(acc, "discrepancy", secondCheck.reasons[0])
          } else {
            recordFailure(acc, "discrepancy", firstCheck.reasons[0])
          }
        }

        rawRounds.push({
          round: r,
          phase,
          hostAlias: host.hostAlias,
          projectAlias: host.projectAlias,
          mode: "candidate",
          requests: host.requests.length,
          uniqueThreads: host.threads.length,
          concurrency: host.concurrency,
          timing: {
            projectionMs: percentile(projectionSamples, 50),
            cliListMs: null,
            cliShowMs: summarizeSamples(showSamples),
            execApiWallMs: summarizeSamples(execSamples),
            fullPollingWallMs: fullWall,
          },
          processes: {
            processStarts: candStarts,
            peakConcurrentT3: peakT3,
            backgroundLoad: bgLoad,
          },
          calls: {
            apiCalls: candApiCalls,
            readCalls: candReadCalls,
            directCalls: candDirectCalls,
          },
          accounting: acc,
          authoritativeChecked: checked,
        })
      }
    }

    // 3) Read-only fallback verification on one frozen thread via real `createRentalPoller`.
    if (host.threads.length > 0) {
      const target = host.threads[0]!
      const acc = emptyFailureAccounting()
      const showSamples: number[] = []
      const execSamples: number[] = []
      let fbStarts = 0
      let fbApiCalls = 0
      let fbReadCalls = 0
      let fbDirectCalls = 0
      let peakT3 = 0

      const fallbackPoller = createRentalPoller({
        now: () => Date.now(),
        current: s => s.on && s.rented?.state === "awake" && !s.rented.drain,
        read: async () => {
          fbReadCalls++
          return { elapsedMs: 0, rows: [] }
        },
      })

      const wallStart = performance.now()
      const gate = await recheckBeforeSample(host.serverId, host.projectId)
      if (!gate.ok) {
        recordFailure(acc, "refusal", gate.reason)
      } else {
        const curServer = get("server", host.serverId)!
        const runObj = runs.get(target.threadId)!
        await fallbackPoller(curServer, runObj, async () => {
          const directGate = await recheckBeforeSample(host.serverId, host.projectId)
          if (!directGate.ok) {
            recordFailure(acc, "refusal", directGate.reason)
            return { state: "unknown", text: "", link: "" }
          }
          fbDirectCalls++
          fbApiCalls++
          fbStarts++
          recordFailure(acc, "fallback", "missing_projection_row")
          const shown = await runTimedShow(curServer, target.threadId)
          execSamples.push(shown.apiWallMs)
          if (shown.cliMs !== null) showSamples.push(shown.cliMs)
          peakT3 = Math.max(peakT3, shown.observedProcs)
          if (!shown.ok || !shown.shown) {
            recordFailure(acc, TIMEOUT_RE.test(shown.err) ? "timeout" : "error", "fallback_show_failed")
            return { state: "unknown", text: "", link: "" }
          }
          return shownToLook(shown.shown, "")
        })
      }
      const fullWall = round2(performance.now() - wallStart)

      rawRounds.push({
        round: rounds + 1,
        phase: "warm",
        hostAlias: host.hostAlias,
        projectAlias: host.projectAlias,
        mode: "candidate_fallback",
        requests: 1,
        uniqueThreads: 1,
        concurrency: 1,
        timing: {
          projectionMs: 0,
          cliListMs: null,
          cliShowMs: summarizeSamples(showSamples),
          execApiWallMs: summarizeSamples(execSamples),
          fullPollingWallMs: fullWall,
        },
        processes: {
          processStarts: fbStarts,
          peakConcurrentT3: peakT3,
          backgroundLoad: { observed: false },
        },
        calls: {
          apiCalls: fbApiCalls,
          readCalls: fbReadCalls,
          directCalls: fbDirectCalls,
        },
        accounting: acc,
        authoritativeChecked: fbDirectCalls > 0 ? 1 : 0,
      })
    }
  }

  const { summaries, comparisons } = buildSummariesAndComparisons(rawRounds)
  return {
    kind: "live",
    seed,
    rounds,
    concurrency,
    startedAt,
    finishedAt: new Date().toISOString(),
    ownerReferenceRanges: OWNER_REFERENCE_RANGES,
    ownerReferenceNote: "Owner-reported ranges are external reference bounds only and are never treated as measured results.",
    workloads: workload.hosts.map(h => ({
      hostAlias: h.hostAlias,
      projectAlias: h.projectAlias,
      uniqueThreads: h.threads.length,
      requestsPerRound: h.requests.length,
      duplicateFanout: h.duplicateFanout,
      concurrency: h.concurrency,
      targetBandMet: h.targetBandMet,
    })),
    refusedHosts,
    rawRounds,
    summaries,
    comparisons,
  }
}

export function formatReport(report: BenchmarkReport): string {
  const lines: string[] = []
  lines.push(`Agent 37 status polling benchmark (${report.kind})`)
  lines.push(`Rounds: ${report.rounds} | Concurrency cap: ${report.concurrency} | Seed: ${report.seed}`)
  lines.push(
    `Owner reference ranges (NOT measured here): list ${report.ownerReferenceRanges.t3ListMs.min}–${report.ownerReferenceRanges.t3ListMs.max} ms, show ${report.ownerReferenceRanges.t3ShowMs.min}–${report.ownerReferenceRanges.t3ShowMs.max} ms, peak T3 <= ${report.ownerReferenceRanges.peakConcurrentT3.max}, projection ${report.ownerReferenceRanges.projectionMs.min}–${report.ownerReferenceRanges.projectionMs.max} ms (${report.ownerReferenceRanges.threadsPerHost.min}–${report.ownerReferenceRanges.threadsPerHost.max} threads/host)`,
  )

  if (report.refusedHosts.length) {
    lines.push("Refused hosts:")
    for (const r of report.refusedHosts) lines.push(`  - ${r.hostAlias}: ${r.reason}`)
  }

  lines.push("Frozen workloads:")
  for (const w of report.workloads) {
    lines.push(
      `  - ${w.hostAlias} (${w.projectAlias}): ${w.uniqueThreads} threads, ${w.requestsPerRound} reqs/round (fanout ${w.duplicateFanout}), concurrency ${w.concurrency}, target 7–14 met: ${w.targetBandMet}`,
    )
  }

  lines.push("Summary by host, mode, and phase (median / p95):")
  for (const s of report.summaries) {
    const fmt = (m: MetricSummary) => (m.median === null ? "n/a" : `${m.median}/${m.p95} ms`)
    lines.push(
      `  - ${s.hostAlias} ${s.mode} [${s.phase}, n=${s.sampleSize}]: full=${fmt(s.fullPollingWallMs)} exec=${fmt(s.execApiWallMedianMs)} list=${fmt(s.cliListMs)} show=${fmt(s.cliShowMedianMs)} proj=${fmt(s.projectionMs)} procs=${s.processStarts.median ?? 0} peakT3=${s.peakConcurrentT3.max ?? 0} api=${s.totals.apiCalls} read=${s.totals.readCalls} direct=${s.totals.directCalls} fb=${s.totals.fallbacks} err=${s.totals.errors} to=${s.totals.timeouts} ref=${s.totals.refusals} disc=${s.totals.discrepancies} trans=${s.totals.interveningTransitions}`,
    )
  }

  lines.push("Comparisons vs owner reference ranges:")
  for (const c of report.comparisons) {
    lines.push(
      `  - ${c.hostAlias}: warm speedup=${c.warmSpeedupRatio ?? "n/a"}x, process reduction=${c.warmProcessReductionPct ?? "n/a"}%, api reduction=${c.warmApiCallReductionPct ?? "n/a"}%`,
    )
    lines.push(
      `    list: ${c.vsOwnerRanges.baselineListVsOwner} | show: ${c.vsOwnerRanges.baselineShowVsOwner} | projection: ${c.vsOwnerRanges.candidateProjectionVsOwner} | peakT3: ${c.vsOwnerRanges.peakProcessesVsOwner}`,
    )
  }

  lines.push("Raw anonymized per-round results:")
  for (const r of report.rawRounds) {
    lines.push(
      `  - r${r.round} [${r.phase}] ${r.hostAlias} ${r.mode}: full=${r.timing.fullPollingWallMs}ms proj=${r.timing.projectionMs ?? "n/a"}ms list=${r.timing.cliListMs ?? "n/a"}ms showMed=${r.timing.cliShowMs.median ?? "n/a"}ms execMed=${r.timing.execApiWallMs.median ?? "n/a"}ms starts=${r.processes.processStarts} peakT3=${r.processes.peakConcurrentT3} api=${r.calls.apiCalls} read=${r.calls.readCalls} direct=${r.calls.directCalls} fb=${r.accounting.fallbacks} err=${r.accounting.errors} disc=${r.accounting.discrepancies} trans=${r.accounting.interveningTransitions}`,
    )
  }

  return lines.join("\n")
}

export function parseArgs(argv: readonly string[]): BenchmarkCliOptions {
  const opts: BenchmarkCliOptions = {
    live: false,
    rounds: DEFAULT_ROUNDS,
    concurrency: DEFAULT_CONCURRENCY,
    seed: 6801,
    json: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--live") opts.live = true
    else if (arg === "--json") opts.json = true
    else if (arg === "--help" || arg === "-h") opts.help = true
    else if (arg === "--rounds" && i + 1 < argv.length) opts.rounds = Math.max(1, Number(argv[++i]) || DEFAULT_ROUNDS)
    else if (arg === "--concurrency" && i + 1 < argv.length) {
      opts.concurrency = Math.max(1, Math.min(MAX_SAFE_CONCURRENCY, Number(argv[++i]) || DEFAULT_CONCURRENCY))
    } else if (arg === "--seed" && i + 1 < argv.length) opts.seed = Number(argv[++i]) || 6801
    else if (arg === "--hosts" && i + 1 < argv.length) {
      opts.hosts = argv[++i]!.split(",").map(s => s.trim()).filter(Boolean)
    }
  }
  return opts
}

if (import.meta.main) {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log("Usage: bun deploy/rent-status-benchmark.ts [--live] [--rounds 5] [--concurrency 4] [--seed 6801] [--hosts id1,id2] [--json]")
    process.exit(0)
  }
  const report = opts.live
    ? await runLiveBenchmark({ rounds: opts.rounds, concurrency: opts.concurrency, seed: opts.seed, hosts: opts.hosts })
    : await runOfflineBenchmark({ rounds: opts.rounds, concurrency: opts.concurrency, seed: opts.seed })

  console.log(opts.json ? JSON.stringify(report, null, 2) : formatReport(report))
  if (opts.live && !report.workloads.length) {
    console.error("No eligible awake Agent 37 workers available for live benchmark.")
    process.exit(2)
  }
}
