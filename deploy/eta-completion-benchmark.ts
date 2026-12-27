/**
 * Repeatable paired completion benchmark comparing delivery workloads under identical seeds.
 *
 * Uses `deploy/tests/eta-retry-fixture.ts` for the new-change / retry-fixture paired comparison
 * and pairs it with explicitly labeled historical existing-repair comparisons (Q19 preflight lookup
 * vs legacy unclaimed hold from `src/engine/legacy-start.ts`; Q17 `builderRounds()` vs legacy
 * quest-order dispatch) and a protected-wait control.
 *
 * Simulated time is kept strictly separate from real wall time; no live performance claim is
 * inferred from simulation.
 */
import { builderRounds } from "../src/engine/builder-rounds.ts"
import { readyTasks } from "../src/engine/ready-tasks.ts"
import { retryWorkload } from "./tests/eta-retry-fixture.ts"

export type Mode = "baseline" | "corrected"

export type RetryWorkloadResult = {
  completionMs: number
  idleMs: number
  starts: number
  delivered: boolean
}

export type RetryWorkloadFn = (mode: Mode, seed: number) => Promise<RetryWorkloadResult>

export type WorkloadCategory = "new-change" | "historical-existing-repair" | "protected-wait-control"

export type PairOrder = "baseline-first" | "corrected-first"

export type PairedSample = {
  rep: number
  seed: number
  order: PairOrder
  baseline: RetryWorkloadResult
  corrected: RetryWorkloadResult
  diffCompletionMs: number
  diffIdleMs: number
  diffStarts: number
  baselineWallMs: number
  correctedWallMs: number
  baselineMeta?: DeliveryRunMeta
  correctedMeta?: DeliveryRunMeta
}

export type MetricSummary = {
  median: number
  min: number
  max: number
}

export type WorkloadReport = {
  id: string
  category: WorkloadCategory
  repairRef?: string
  description: string
  repetitions: number
  pairs: PairedSample[]
  baselineCompletionMs: MetricSummary
  correctedCompletionMs: MetricSummary
  diffCompletionMs: MetricSummary
  baselineIdleMs: MetricSummary
  correctedIdleMs: MetricSummary
  diffIdleMs: MetricSummary
  baselineStarts: MetricSummary
  correctedStarts: MetricSummary
  diffStarts: MetricSummary
  baselineDelivered: number
  correctedDelivered: number
  baselineWallMs: MetricSummary
  correctedWallMs: MetricSummary
  neutral: boolean
  outcome: "faster" | "neutral" | "slower"
  fairness?: {
    baselineMedianFirstBuilderDelayMs: number
    correctedMedianFirstBuilderDelayMs: number
    diffFirstBuilderDelayMs: number
    baselinePeakConcurrentQuests: number
    correctedPeakConcurrentQuests: number
    diffPeakConcurrentQuests: number
  }
}

export type BenchmarkReport = {
  simulatedOnly: true
  disclaimer: string
  fixtureNeutral: boolean
  totalWallMs: number
  workloads: WorkloadReport[]
}

type RetrySignal = "none" | "eligible-preflight-lookup" | "protected-submit-wait"

type DeliveryTaskSpec = {
  n: number
  durationMs: number
  after: readonly number[]
  retrySignal: RetrySignal
  lookupProbeMs?: number
  protectedWaitMs?: number
}

type DeliveryQuestSpec = {
  id: string
  readyAtMs: number
  tasks: readonly DeliveryTaskSpec[]
  proofMs: number
  reviewMs: number
  releaseMs: number
}

type DeliveryWorkloadSpec = {
  id: string
  category: "historical-existing-repair" | "protected-wait-control"
  repairRef?: string
  description: string
  slots: number
  policyKind: "q19-retry" | "q17-contention" | "protected-wait"
  quests: readonly DeliveryQuestSpec[]
}

type DeliveryRunMeta = {
  completedIds: string[]
  wastedSlotEvents: number
  maxSimultaneousTasks: number
  peakConcurrentQuests: number
  medianFirstBuilderDelayMs: number
  firstBuilderDelayMs: Record<string, number>
}

type DeliveryRunResult = RetryWorkloadResult & DeliveryRunMeta

type SimTask = {
  id: string
  quest: string
  n: number
  durationMs: number
  after: number[]
  retrySignal: RetrySignal
  lookupProbeMs: number
  protectedWaitMs: number
  retryHandled: boolean
  heldUntil?: number
  state: "waiting" | "running" | "done" | "stuck"
  startedAt?: number
  finishedAt?: number
}

type SimQuest = {
  spec: DeliveryQuestSpec
  stage: "working" | "proof" | "review" | "release" | "delivered"
  stageEndsAt?: number
  deliveredAt?: number
  idleMs: number
}

type RunningTask = {
  taskId: string
  quest: string
  endsAt: number
}

type BuilderGroup = { quest: string; active: number; tasks: readonly string[] }

/**
 * Authentic legacy unclaimed-launch wait constants from `src/engine/legacy-start.ts`:
 * pre-phase records require >= 300_000ms age plus two clean checkout probes >= 15_000ms apart.
 */
export const LEGACY_UNCLAIMED_AGE_MS = 300_000
export const LEGACY_SECOND_PROBE_GAP_MS = 15_000
export const LEGACY_UNCLAIMED_HOLD_MS = LEGACY_UNCLAIMED_AGE_MS + LEGACY_SECOND_PROBE_GAP_MS

export const DEFAULT_FIXTURE_REPETITIONS = 5
export const DEFAULT_SIMULATED_REPETITIONS = 7
export const BASE_SEED = 20261227

const DISCLAIMER =
  "Simulated delivery clock only; real wall time is reported separately and no live provider or deployment performance claim is inferred."

const SIMULATED_WORKLOADS: readonly DeliveryWorkloadSpec[] = [
  {
    id: "historical-q19-eligible-retry",
    category: "historical-existing-repair",
    repairRef: "Q19 (d3995b84e)",
    description:
      "Historical existing repair: Q19 verified preflight lookup retry vs pre-Q19 legacy unclaimed hold (315s) under full build, dependency, proof, Angel review and verified release gates",
    slots: 3,
    policyKind: "q19-retry",
    quests: [
      {
        id: "Q-retry-main",
        readyAtMs: 0,
        proofMs: 14_000,
        reviewMs: 11_000,
        releaseMs: 6_000,
        tasks: [
          { n: 1, durationMs: 36_000, after: [], retrySignal: "eligible-preflight-lookup", lookupProbeMs: 3_500 },
          { n: 2, durationMs: 28_000, after: [], retrySignal: "none" },
          { n: 3, durationMs: 24_000, after: [1], retrySignal: "none" },
        ],
      },
      {
        id: "Q-retry-follow",
        readyAtMs: 10_000,
        proofMs: 12_000,
        reviewMs: 9_000,
        releaseMs: 5_000,
        tasks: [
          { n: 1, durationMs: 30_000, after: [], retrySignal: "eligible-preflight-lookup", lookupProbeMs: 4_000 },
          { n: 2, durationMs: 22_000, after: [1], retrySignal: "none" },
        ],
      },
    ],
  },
  {
    id: "historical-q17-contention",
    category: "historical-existing-repair",
    repairRef: "Q17 (eeda56728)",
    description:
      "Historical existing repair: Q17 builderRounds() fair slot sharing vs pre-Q17 quest-order draining under 4 scarce slots with full proof, Angel review and verified release costs",
    slots: 4,
    policyKind: "q17-contention",
    quests: [
      {
        id: "Q-wide",
        readyAtMs: 0,
        proofMs: 18_000,
        reviewMs: 12_000,
        releaseMs: 7_000,
        tasks: [
          { n: 1, durationMs: 50_000, after: [], retrySignal: "none" },
          { n: 2, durationMs: 45_000, after: [], retrySignal: "none" },
          { n: 3, durationMs: 55_000, after: [], retrySignal: "none" },
          { n: 4, durationMs: 40_000, after: [], retrySignal: "none" },
          { n: 5, durationMs: 50_000, after: [], retrySignal: "none" },
          { n: 6, durationMs: 45_000, after: [], retrySignal: "none" },
          { n: 7, durationMs: 35_000, after: [1], retrySignal: "none" },
          { n: 8, durationMs: 30_000, after: [2], retrySignal: "none" },
        ],
      },
      {
        id: "Q-small-1",
        readyAtMs: 0,
        proofMs: 12_000,
        reviewMs: 9_000,
        releaseMs: 5_000,
        tasks: [
          { n: 1, durationMs: 30_000, after: [], retrySignal: "none" },
          { n: 2, durationMs: 28_000, after: [], retrySignal: "none" },
          { n: 3, durationMs: 22_000, after: [1], retrySignal: "none" },
        ],
      },
      {
        id: "Q-small-2",
        readyAtMs: 5_000,
        proofMs: 10_000,
        reviewMs: 8_000,
        releaseMs: 5_000,
        tasks: [
          { n: 1, durationMs: 34_000, after: [], retrySignal: "none" },
          { n: 2, durationMs: 30_000, after: [], retrySignal: "none" },
        ],
      },
      {
        id: "Q-small-3",
        readyAtMs: 10_000,
        proofMs: 10_000,
        reviewMs: 8_000,
        releaseMs: 5_000,
        tasks: [
          { n: 1, durationMs: 25_000, after: [], retrySignal: "none" },
          { n: 2, durationMs: 26_000, after: [], retrySignal: "none" },
        ],
      },
      {
        id: "Q-small-4",
        readyAtMs: 15_000,
        proofMs: 11_000,
        reviewMs: 8_000,
        releaseMs: 5_000,
        tasks: [
          { n: 1, durationMs: 28_000, after: [], retrySignal: "none" },
          { n: 2, durationMs: 24_000, after: [1], retrySignal: "none" },
        ],
      },
    ],
  },
  {
    id: "control-protected-wait",
    category: "protected-wait-control",
    description:
      "Protected-wait control: unacknowledged submit phase stays protected in both baseline and corrected paths (expected 0ms difference; verifies safeguards are preserved)",
    slots: 3,
    policyKind: "protected-wait",
    quests: [
      {
        id: "Q-protected-1",
        readyAtMs: 0,
        proofMs: 14_000,
        reviewMs: 10_000,
        releaseMs: 6_000,
        tasks: [
          { n: 1, durationMs: 32_000, after: [], retrySignal: "protected-submit-wait", protectedWaitMs: 120_000 },
          { n: 2, durationMs: 26_000, after: [], retrySignal: "none" },
          { n: 3, durationMs: 20_000, after: [1, 2], retrySignal: "none" },
        ],
      },
      {
        id: "Q-protected-2",
        readyAtMs: 8_000,
        proofMs: 11_000,
        reviewMs: 9_000,
        releaseMs: 5_000,
        tasks: [
          { n: 1, durationMs: 28_000, after: [], retrySignal: "none" },
          { n: 2, durationMs: 24_000, after: [1], retrySignal: "none" },
        ],
      },
    ],
  },
]

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

/** Deterministic PRNG (mulberry32) so every paired repetition uses identical seeded inputs. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function seedFor(workloadIndex: number, rep: number): number {
  return (BASE_SEED + (workloadIndex + 1) * 100_003 + rep * 7_919) >>> 0
}

export function summarize(values: readonly number[]): MetricSummary {
  need(values.length > 0, "Cannot summarize an empty sample")
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
  return { median, min: sorted[0]!, max: sorted[sorted.length - 1]! }
}

function jitter(baseMs: number, rng: () => number, minMs = 1_000): number {
  const factor = 0.88 + rng() * 0.24
  return Math.max(minMs, Math.round(baseMs * factor))
}

function materialize(base: DeliveryWorkloadSpec, seed: number, rep: number): DeliveryWorkloadSpec {
  if (rep === 0) return base
  const rng = mulberry32(seed)
  return {
    ...base,
    quests: base.quests.map(q => ({
      ...q,
      readyAtMs: q.readyAtMs === 0 ? 0 : jitter(q.readyAtMs, rng, 500),
      proofMs: jitter(q.proofMs, rng, 1_000),
      reviewMs: jitter(q.reviewMs, rng, 1_000),
      releaseMs: jitter(q.releaseMs, rng, 1_000),
      tasks: q.tasks.map(t => ({
        ...t,
        durationMs: jitter(t.durationMs, rng, 1_000),
        ...(t.lookupProbeMs !== undefined && { lookupProbeMs: jitter(t.lookupProbeMs, rng, 500) }),
        ...(t.protectedWaitMs !== undefined && { protectedWaitMs: jitter(t.protectedWaitMs, rng, 10_000) }),
      })),
    })),
  }
}

/** Authentic pre-Q17 dispatch order: exhaust each quest's readyTasks list in quest order. */
function legacyOrder(groups: readonly BuilderGroup[]): string[] {
  return groups.flatMap(g => g.tasks)
}

function validateResult(label: string, r: RetryWorkloadResult): void {
  need(Number.isFinite(r.completionMs) && r.completionMs >= 0, `${label}: invalid completionMs (${r.completionMs})`)
  need(Number.isFinite(r.idleMs) && r.idleMs >= 0, `${label}: invalid idleMs (${r.idleMs})`)
  need(Number.isSafeInteger(r.starts) && r.starts > 0, `${label}: invalid starts (${r.starts})`)
  need(typeof r.delivered === "boolean", `${label}: delivered must be boolean`)
}

export function simulateDelivery(workload: DeliveryWorkloadSpec, mode: Mode): DeliveryRunResult {
  const tasksById = new Map<string, SimTask>()
  const tasksByQuest = new Map<string, SimTask[]>()
  const questsById = new Map<string, SimQuest>()

  for (const q of workload.quests) {
    questsById.set(q.id, { spec: q, stage: "working", idleMs: 0 })
    const list: SimTask[] = []
    for (const t of q.tasks) {
      const id = `${q.id}#${t.n}`
      const task: SimTask = {
        id,
        quest: q.id,
        n: t.n,
        durationMs: t.durationMs,
        after: [...t.after],
        retrySignal: t.retrySignal,
        lookupProbeMs: t.lookupProbeMs ?? 3_000,
        protectedWaitMs: t.protectedWaitMs ?? 120_000,
        retryHandled: false,
        state: "waiting",
      }
      tasksById.set(id, task)
      list.push(task)
    }
    tasksByQuest.set(q.id, list)
  }

  const running: RunningTask[] = []
  const firstBuilderAt = new Map<string, number>()
  const completedIds: string[] = []
  let now = 0
  let starts = 0
  let peakConcurrentQuests = 0
  let maxSimultaneousTasks = 0
  let wastedSlotEvents = 0

  for (let steps = 0; ; steps++) {
    need(steps < 20_000, `${workload.id} (${mode}): simulator exceeded step guard`)

    // 1. Complete running builder tasks finishing at or before `now`.
    for (let i = running.length - 1; i >= 0; i--) {
      const r = running[i]!
      if (r.endsAt <= now) {
        const task = tasksById.get(r.taskId)!
        task.state = "done"
        task.finishedAt = now
        completedIds.push(task.id)
        running.splice(i, 1)
      }
    }

    // 2. Release retry holds whose timer has expired.
    for (const task of tasksById.values()) {
      if (task.heldUntil !== undefined && task.heldUntil <= now) {
        task.heldUntil = undefined
        if (task.state === "stuck") task.state = "waiting"
      }
    }

    // 3. Advance quest post-builder stages (proof -> Angel review -> verified release -> delivered).
    for (const q of questsById.values()) {
      if (q.stage === "working") {
        const qTasks = tasksByQuest.get(q.spec.id)!
        if (qTasks.every(t => t.state === "done")) {
          q.stage = "proof"
          q.stageEndsAt = now + q.spec.proofMs
        }
      }
      if (q.stage === "proof" && q.stageEndsAt !== undefined && q.stageEndsAt <= now) {
        q.stage = "review"
        q.stageEndsAt = now + q.spec.reviewMs
      }
      if (q.stage === "review" && q.stageEndsAt !== undefined && q.stageEndsAt <= now) {
        q.stage = "release"
        q.stageEndsAt = now + q.spec.releaseMs
      }
      if (q.stage === "release" && q.stageEndsAt !== undefined && q.stageEndsAt <= now) {
        q.stage = "delivered"
        q.stageEndsAt = undefined
        q.deliveredAt = now
      }
    }

    // 4. Dispatch available builder slots.
    const freeSlots = workload.slots - running.length
    need(freeSlots >= 0, `${workload.id} (${mode}): capacity exceeded (${running.length}/${workload.slots})`)

    if (freeSlots > 0) {
      const groups: BuilderGroup[] = []
      const eligibleSet = new Set<string>()
      for (const qSpec of workload.quests) {
        const q = questsById.get(qSpec.id)!
        if (q.stage !== "working" || qSpec.readyAtMs > now) continue
        const qTasks = tasksByQuest.get(qSpec.id)!
        const eligible = readyTasks(qTasks)
        if (!eligible.length) continue
        const active = running.filter(r => r.quest === qSpec.id).length
        const ids = eligible.map(t => t.id)
        for (const id of ids) eligibleSet.add(id)
        groups.push({ quest: qSpec.id, active, tasks: ids })
      }

      if (groups.length > 0) {
        const useLegacyContention = workload.policyKind === "q17-contention" && mode === "baseline"
        const ordered = useLegacyContention ? legacyOrder(groups) : builderRounds(groups)
        const seen = new Set(ordered)
        need(
          ordered.length === eligibleSet.size && seen.size === eligibleSet.size && ordered.every(id => eligibleSet.has(id)),
          `${workload.id} (${mode}): scheduler returned invalid task permutation`,
        )

        let slotsLeft = freeSlots
        let startedThisTick = 0
        let heldThisTick = 0

        for (const id of ordered) {
          if (slotsLeft <= 0) break
          const task = tasksById.get(id)!
          const q = questsById.get(task.quest)!
          const qTasks = tasksByQuest.get(task.quest)!
          need(task.state === "waiting", `${workload.id} (${mode}): task ${id} started in state ${task.state}`)
          need(now >= q.spec.readyAtMs, `${workload.id} (${mode}): task ${id} started before arrival (${now} < ${q.spec.readyAtMs})`)
          for (const depN of task.after) {
            const dep = qTasks.find(x => x.n === depN)
            need(
              dep && dep.state === "done" && dep.finishedAt !== undefined && dep.finishedAt <= now,
              `${workload.id} (${mode}): task ${id} started before dependency #${depN} completed`,
            )
          }

          // First launch attempt encounters any seeded retry signal before the builder actually starts.
          if (!task.retryHandled && task.retrySignal !== "none") {
            task.retryHandled = true
            const holdMs =
              task.retrySignal === "protected-submit-wait"
                ? task.protectedWaitMs
                : workload.policyKind === "q19-retry" && mode === "baseline"
                  ? LEGACY_UNCLAIMED_HOLD_MS
                  : task.lookupProbeMs
            task.state = "stuck"
            task.heldUntil = now + holdMs
            heldThisTick++
            continue
          }

          task.state = "running"
          task.startedAt = now
          starts++
          startedThisTick++
          slotsLeft--
          if (!firstBuilderAt.has(task.quest)) firstBuilderAt.set(task.quest, now)
          running.push({ taskId: task.id, quest: task.quest, endsAt: now + task.durationMs })
        }

        const immediatelyStartable = eligibleSet.size - heldThisTick
        const expectedStarts = Math.min(freeSlots, immediatelyStartable)
        if (startedThisTick < expectedStarts) wastedSlotEvents++

        need(running.length <= workload.slots, `${workload.id} (${mode}): exceeded slot cap ${workload.slots}`)
        maxSimultaneousTasks = Math.max(maxSimultaneousTasks, running.length)
        peakConcurrentQuests = Math.max(peakConcurrentQuests, new Set(running.map(r => r.quest)).size)
      }
    }

    const allDelivered = [...questsById.values()].every(q => q.stage === "delivered")
    if (allDelivered) break

    let nextEvent = Infinity
    for (const r of running) if (r.endsAt < nextEvent) nextEvent = r.endsAt
    for (const t of tasksById.values()) if (t.heldUntil !== undefined && t.heldUntil < nextEvent) nextEvent = t.heldUntil
    for (const q of questsById.values()) {
      if (q.stageEndsAt !== undefined && q.stageEndsAt < nextEvent) nextEvent = q.stageEndsAt
      if (q.spec.readyAtMs > now && q.spec.readyAtMs < nextEvent) nextEvent = q.spec.readyAtMs
    }
    need(Number.isFinite(nextEvent) && nextEvent > now, `${workload.id} (${mode}): simulation stalled at ${now}ms`)

    const dt = nextEvent - now
    for (const q of questsById.values()) {
      if (q.spec.readyAtMs <= now && q.stage !== "delivered") {
        const hasRunningTask = running.some(r => r.quest === q.spec.id)
        const inPostStage = q.stage === "proof" || q.stage === "review" || q.stage === "release"
        if (!hasRunningTask && !inPostStage) q.idleMs += dt
      }
    }
    now = nextEvent
  }

  need(completedIds.length === tasksById.size, `${workload.id} (${mode}): incomplete builder work`)
  const firstBuilderDelayMs: Record<string, number> = {}
  let totalIdleMs = 0
  for (const qSpec of workload.quests) {
    const q = questsById.get(qSpec.id)!
    need(q.stage === "delivered" && q.deliveredAt !== undefined, `${workload.id} (${mode}): quest ${qSpec.id} not delivered`)
    const started = firstBuilderAt.get(qSpec.id)
    need(started !== undefined, `${workload.id} (${mode}): quest ${qSpec.id} never received a builder`)
    firstBuilderDelayMs[qSpec.id] = started - qSpec.readyAtMs
    totalIdleMs += q.idleMs
  }

  return {
    completionMs: now,
    idleMs: totalIdleMs,
    starts,
    delivered: true,
    completedIds: [...completedIds].sort(),
    wastedSlotEvents,
    maxSimultaneousTasks,
    peakConcurrentQuests,
    medianFirstBuilderDelayMs: summarize(Object.values(firstBuilderDelayMs)).median,
    firstBuilderDelayMs,
  }
}

function buildReport(
  id: string,
  category: WorkloadCategory,
  description: string,
  pairs: PairedSample[],
  repairRef?: string,
  fairness?: WorkloadReport["fairness"],
): WorkloadReport {
  const diffCompletionMs = summarize(pairs.map(p => p.diffCompletionMs))
  const neutral = pairs.every(p => p.diffCompletionMs === 0 && p.diffIdleMs === 0)
  const outcome: WorkloadReport["outcome"] =
    diffCompletionMs.median < 0 ? "faster" : diffCompletionMs.median > 0 ? "slower" : "neutral"
  return {
    id,
    category,
    ...(repairRef && { repairRef }),
    description,
    repetitions: pairs.length,
    pairs,
    baselineCompletionMs: summarize(pairs.map(p => p.baseline.completionMs)),
    correctedCompletionMs: summarize(pairs.map(p => p.corrected.completionMs)),
    diffCompletionMs,
    baselineIdleMs: summarize(pairs.map(p => p.baseline.idleMs)),
    correctedIdleMs: summarize(pairs.map(p => p.corrected.idleMs)),
    diffIdleMs: summarize(pairs.map(p => p.diffIdleMs)),
    baselineStarts: summarize(pairs.map(p => p.baseline.starts)),
    correctedStarts: summarize(pairs.map(p => p.corrected.starts)),
    diffStarts: summarize(pairs.map(p => p.diffStarts)),
    baselineDelivered: pairs.filter(p => p.baseline.delivered).length,
    correctedDelivered: pairs.filter(p => p.corrected.delivered).length,
    baselineWallMs: summarize(pairs.map(p => p.baselineWallMs)),
    correctedWallMs: summarize(pairs.map(p => p.correctedWallMs)),
    neutral,
    outcome,
    ...(fairness && { fairness }),
  }
}

export async function runPairedFixture(
  fn: RetryWorkloadFn,
  repetitions: number,
  workloadIndex = 0,
): Promise<WorkloadReport> {
  need(Number.isSafeInteger(repetitions) && repetitions >= 1, `repetitions must be a positive integer, got ${repetitions}`)
  const pairs: PairedSample[] = []

  for (let rep = 0; rep < repetitions; rep++) {
    const seed = seedFor(workloadIndex, rep)
    const order: PairOrder = rep % 2 === 0 ? "baseline-first" : "corrected-first"
    let baseline: RetryWorkloadResult
    let corrected: RetryWorkloadResult
    let baselineWallMs: number
    let correctedWallMs: number

    if (order === "baseline-first") {
      const t0 = performance.now()
      baseline = await fn("baseline", seed)
      baselineWallMs = performance.now() - t0
      const t1 = performance.now()
      corrected = await fn("corrected", seed)
      correctedWallMs = performance.now() - t1
    } else {
      const t0 = performance.now()
      corrected = await fn("corrected", seed)
      correctedWallMs = performance.now() - t0
      const t1 = performance.now()
      baseline = await fn("baseline", seed)
      baselineWallMs = performance.now() - t1
    }

    validateResult(`eligible-retry-fixture rep ${rep} baseline`, baseline)
    validateResult(`eligible-retry-fixture rep ${rep} corrected`, corrected)
    need(
      baseline.delivered && corrected.delivered,
      `eligible-retry-fixture rep ${rep} (seed=${seed}): both baseline and corrected must satisfy delivery obligations (baseline=${baseline.delivered}, corrected=${corrected.delivered})`,
    )
    need(
      corrected.starts === baseline.starts,
      `eligible-retry-fixture rep ${rep} (seed=${seed}): starts changed between baseline (${baseline.starts}) and corrected (${corrected.starts})`,
    )

    pairs.push({
      rep,
      seed,
      order,
      baseline,
      corrected,
      diffCompletionMs: corrected.completionMs - baseline.completionMs,
      diffIdleMs: corrected.idleMs - baseline.idleMs,
      diffStarts: corrected.starts - baseline.starts,
      baselineWallMs,
      correctedWallMs,
    })
  }

  return buildReport(
    "eligible-retry-fixture",
    "new-change",
    "Paired retry workload from deploy/tests/eta-retry-fixture.ts under identical seeds and alternating order",
    pairs,
  )
}

export function runSimulatedWorkload(spec: DeliveryWorkloadSpec, repetitions: number, workloadIndex: number): WorkloadReport {
  need(Number.isSafeInteger(repetitions) && repetitions >= 1, `repetitions must be a positive integer, got ${repetitions}`)
  const totalTasks = spec.quests.reduce((sum, q) => sum + q.tasks.length, 0)
  const pairs: PairedSample[] = []

  for (let rep = 0; rep < repetitions; rep++) {
    const seed = seedFor(workloadIndex, rep)
    const instance = materialize(spec, seed, rep)
    const order: PairOrder = rep % 2 === 0 ? "baseline-first" : "corrected-first"
    let baseline: DeliveryRunResult
    let corrected: DeliveryRunResult
    let baselineWallMs: number
    let correctedWallMs: number

    if (order === "baseline-first") {
      const t0 = performance.now()
      baseline = simulateDelivery(instance, "baseline")
      baselineWallMs = performance.now() - t0
      const t1 = performance.now()
      corrected = simulateDelivery(instance, "corrected")
      correctedWallMs = performance.now() - t1
    } else {
      const t0 = performance.now()
      corrected = simulateDelivery(instance, "corrected")
      correctedWallMs = performance.now() - t0
      const t1 = performance.now()
      baseline = simulateDelivery(instance, "baseline")
      baselineWallMs = performance.now() - t1
    }

    validateResult(`${spec.id} rep ${rep} baseline`, baseline)
    validateResult(`${spec.id} rep ${rep} corrected`, corrected)
    need(baseline.delivered && corrected.delivered, `${spec.id} rep ${rep}: delivery gate failed`)
    need(
      baseline.starts === totalTasks && corrected.starts === totalTasks,
      `${spec.id} rep ${rep}: expected ${totalTasks} starts, got baseline=${baseline.starts}, corrected=${corrected.starts}`,
    )
    need(
      baseline.completedIds.length === totalTasks && baseline.completedIds.join(",") === corrected.completedIds.join(","),
      `${spec.id} rep ${rep}: baseline and corrected did not complete identical required tasks`,
    )
    need(
      baseline.wastedSlotEvents === 0 && corrected.wastedSlotEvents === 0,
      `${spec.id} rep ${rep}: idle usable slots detected (baseline=${baseline.wastedSlotEvents}, corrected=${corrected.wastedSlotEvents})`,
    )

    if (spec.policyKind === "q19-retry") {
      need(
        corrected.completionMs < baseline.completionMs && corrected.idleMs < baseline.idleMs,
        `${spec.id} rep ${rep}: expected historical Q19 lookup retry to reduce completion and idle time vs 315s legacy hold`,
      )
    }

    if (spec.policyKind === "protected-wait") {
      need(
        corrected.completionMs === baseline.completionMs && corrected.idleMs === baseline.idleMs,
        `${spec.id} rep ${rep}: protected-wait control must be neutral (completion diff=${corrected.completionMs - baseline.completionMs}ms, idle diff=${corrected.idleMs - baseline.idleMs}ms)`,
      )
    }

    pairs.push({
      rep,
      seed,
      order,
      baseline: {
        completionMs: baseline.completionMs,
        idleMs: baseline.idleMs,
        starts: baseline.starts,
        delivered: baseline.delivered,
      },
      corrected: {
        completionMs: corrected.completionMs,
        idleMs: corrected.idleMs,
        starts: corrected.starts,
        delivered: corrected.delivered,
      },
      diffCompletionMs: corrected.completionMs - baseline.completionMs,
      diffIdleMs: corrected.idleMs - baseline.idleMs,
      diffStarts: corrected.starts - baseline.starts,
      baselineWallMs,
      correctedWallMs,
      baselineMeta: {
        completedIds: baseline.completedIds,
        wastedSlotEvents: baseline.wastedSlotEvents,
        maxSimultaneousTasks: baseline.maxSimultaneousTasks,
        peakConcurrentQuests: baseline.peakConcurrentQuests,
        medianFirstBuilderDelayMs: baseline.medianFirstBuilderDelayMs,
        firstBuilderDelayMs: baseline.firstBuilderDelayMs,
      },
      correctedMeta: {
        completedIds: corrected.completedIds,
        wastedSlotEvents: corrected.wastedSlotEvents,
        maxSimultaneousTasks: corrected.maxSimultaneousTasks,
        peakConcurrentQuests: corrected.peakConcurrentQuests,
        medianFirstBuilderDelayMs: corrected.medianFirstBuilderDelayMs,
        firstBuilderDelayMs: corrected.firstBuilderDelayMs,
      },
    })
  }

  let fairness: WorkloadReport["fairness"]
  if (spec.policyKind === "q17-contention") {
    const bDelay = summarize(pairs.map(p => p.baselineMeta!.medianFirstBuilderDelayMs)).median
    const cDelay = summarize(pairs.map(p => p.correctedMeta!.medianFirstBuilderDelayMs)).median
    const bConc = summarize(pairs.map(p => p.baselineMeta!.peakConcurrentQuests)).median
    const cConc = summarize(pairs.map(p => p.correctedMeta!.peakConcurrentQuests)).median
    need(cDelay < bDelay, `${spec.id}: expected lower median first-builder delay under Q17 (${cDelay}ms vs ${bDelay}ms)`)
    need(cConc > bConc, `${spec.id}: expected higher peak concurrent quests under Q17 (${cConc} vs ${bConc})`)
    fairness = {
      baselineMedianFirstBuilderDelayMs: bDelay,
      correctedMedianFirstBuilderDelayMs: cDelay,
      diffFirstBuilderDelayMs: cDelay - bDelay,
      baselinePeakConcurrentQuests: bConc,
      correctedPeakConcurrentQuests: cConc,
      diffPeakConcurrentQuests: cConc - bConc,
    }
  }

  return buildReport(spec.id, spec.category, spec.description, pairs, spec.repairRef, fairness)
}

export async function runBenchmark(opts: {
  fixtureFn?: RetryWorkloadFn
  fixtureRepetitions?: number
  simulatedRepetitions?: number
} = {}): Promise<BenchmarkReport> {
  const started = performance.now()
  const fn = opts.fixtureFn ?? retryWorkload
  const fixtureReps = opts.fixtureRepetitions ?? DEFAULT_FIXTURE_REPETITIONS
  const simReps = opts.simulatedRepetitions ?? DEFAULT_SIMULATED_REPETITIONS

  const fixtureReport = await runPairedFixture(fn, fixtureReps, 0)
  const simReports = SIMULATED_WORKLOADS.map((spec, idx) => runSimulatedWorkload(spec, simReps, idx + 1))

  return {
    simulatedOnly: true,
    disclaimer: DISCLAIMER,
    fixtureNeutral: fixtureReport.neutral,
    totalWallMs: performance.now() - started,
    workloads: [fixtureReport, ...simReports],
  }
}

function fmtSigned(value: number, unit: string, decimals = 0): string {
  const sign = value > 0 ? "+" : ""
  return `${sign}${value.toFixed(decimals)}${unit}`
}

function fmtSummary(s: MetricSummary, unit: string, signed = false, decimals = 0): string {
  const fmt = (v: number) => (signed ? fmtSigned(v, unit, decimals) : `${v.toFixed(decimals)}${unit}`)
  return `median=${fmt(s.median)} (range ${fmt(s.min)}..${fmt(s.max)})`
}

function categoryTag(w: WorkloadReport): string {
  if (w.category === "new-change") return "[NEW CHANGE: deploy/tests/eta-retry-fixture.ts]"
  if (w.category === "historical-existing-repair") return `[HISTORICAL EXISTING REPAIR: ${w.repairRef ?? "recorded"}]`
  return "[CONTROL: protected-wait]"
}

export function formatBenchmarkReport(report: BenchmarkReport): string {
  const lines: string[] = [
    "=== Paired Delivery Completion Benchmark (SIMULATED CLOCK) ===",
    `Note: ${report.disclaimer}`,
    `Total real wall time [WALL]: ${report.totalWallMs.toFixed(1)}ms`,
  ]

  if (report.fixtureNeutral) {
    lines.push(
      "Status: deploy/tests/eta-retry-fixture.ts measured 0ms difference across all pairs (neutral / no new production retry delay removed). Historical existing-repair comparisons are labeled explicitly below.",
    )
  }

  for (const w of report.workloads) {
    lines.push("")
    lines.push(`${categoryTag(w)} ${w.id} (pairs=${w.repetitions}, outcome=${w.outcome})`)
    lines.push(`  Description: ${w.description}`)
    lines.push(
      `  [SIMULATED] Completion: baseline ${fmtSummary(w.baselineCompletionMs, "ms")}, corrected ${fmtSummary(w.correctedCompletionMs, "ms")}, diff ${fmtSummary(w.diffCompletionMs, "ms", true)}`,
    )
    lines.push(
      `  [SIMULATED] Idle time:  baseline ${fmtSummary(w.baselineIdleMs, "ms")}, corrected ${fmtSummary(w.correctedIdleMs, "ms")}, diff ${fmtSummary(w.diffIdleMs, "ms", true)}`,
    )
    lines.push(
      `  [WORK]      Starts:     baseline ${fmtSummary(w.baselineStarts, "")}, corrected ${fmtSummary(w.correctedStarts, "")}, diff ${fmtSummary(w.diffStarts, "", true)}`,
    )
    lines.push(
      `  [GATE]      Delivered:  baseline ${w.baselineDelivered}/${w.repetitions}, corrected ${w.correctedDelivered}/${w.repetitions}`,
    )
    lines.push(
      `  [WALL]      Run time:   baseline ${fmtSummary(w.baselineWallMs, "ms", false, 1)}, corrected ${fmtSummary(w.correctedWallMs, "ms", false, 1)}`,
    )
    if (w.fairness) {
      lines.push(
        `  [FAIRNESS]  First-builder delay (simulated): baseline=${w.fairness.baselineMedianFirstBuilderDelayMs.toFixed(0)}ms, corrected=${w.fairness.correctedMedianFirstBuilderDelayMs.toFixed(0)}ms, diff=${fmtSigned(w.fairness.diffFirstBuilderDelayMs, "ms")}; peak concurrent quests: baseline=${w.fairness.baselinePeakConcurrentQuests.toFixed(0)}, corrected=${w.fairness.correctedPeakConcurrentQuests.toFixed(0)}, diff=${fmtSigned(w.fairness.diffPeakConcurrentQuests, "")}`,
      )
    }
    lines.push("  Pairs (alternating order):")
    for (const p of w.pairs) {
      lines.push(
        `    rep=${p.rep} seed=${p.seed} order=${p.order} | [SIMULATED] completion=${p.baseline.completionMs}->${p.corrected.completionMs}ms (${fmtSigned(p.diffCompletionMs, "ms")}) idle=${p.baseline.idleMs}->${p.corrected.idleMs}ms (${fmtSigned(p.diffIdleMs, "ms")}) starts=${p.baseline.starts}->${p.corrected.starts} delivered=${p.baseline.delivered}/${p.corrected.delivered} | [WALL] ${p.baselineWallMs.toFixed(1)}ms/${p.correctedWallMs.toFixed(1)}ms`,
      )
    }
  }

  lines.push("")
  lines.push(
    `PASS eta-completion-benchmark (${report.workloads.length} workloads, ${report.workloads.reduce((n, w) => n + w.repetitions, 0)} matched pairs, simulated clock separated from wall time)`,
  )
  return lines.join("\n")
}

if (import.meta.main) {
  let jsonOut = false
  let reps: number | undefined
  for (let i = 0; i < process.argv.length; i++) {
    const arg = process.argv[i]
    if (i < 2) continue
    if (arg === "--json") jsonOut = true
    else if (arg === "--reps" && process.argv[i + 1]) {
      reps = Number(process.argv[++i])
      need(Number.isSafeInteger(reps) && reps >= 5, "--reps must be an integer >= 5")
    } else {
      console.error("Usage: bun deploy/eta-completion-benchmark.ts [--reps N>=5] [--json]")
      process.exit(2)
    }
  }

  const report = await runBenchmark({
    fixtureRepetitions: reps ?? DEFAULT_FIXTURE_REPETITIONS,
    simulatedRepetitions: reps ?? DEFAULT_SIMULATED_REPETITIONS,
  })
  console.log(jsonOut ? JSON.stringify(report, null, 2) : formatBenchmarkReport(report))
}
