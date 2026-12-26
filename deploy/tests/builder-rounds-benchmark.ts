/**
 * Deterministic paired benchmark comparing builder allocation before and after builderRounds().
 * Uses a simulated event-driven clock (not live provider performance) across identical workloads.
 * Picked up automatically by `bun run check` via deploy/tests.ts.
 */
import { builderRounds } from "../../src/engine/builder-rounds.ts"
import { readyTasks } from "../../src/engine/ready-tasks.ts"

type BuilderGroup = { quest: string; active: number; tasks: readonly string[] }
type Policy = "before" | "after"

type TaskSpec = {
  n: number
  durationMs: number
  after: readonly number[]
}

type QuestSpec = {
  id: string
  readyAtMs: number
  tasks: readonly TaskSpec[]
}

type WorkloadSpec = {
  name: string
  description: string
  slots: number
  quests: readonly QuestSpec[]
}

type SimTask = {
  id: string
  quest: string
  n: number
  durationMs: number
  after: number[]
  state: "waiting" | "running" | "done"
  startedAt?: number
  finishedAt?: number
}

type RunningTask = {
  taskId: string
  quest: string
  endsAt: number
}

type RunResult = {
  completedIds: string[]
  totalElapsedMs: number
  peakConcurrentQuests: number
  firstBuilderDelayMs: Record<string, number>
  medianQuestDelayMs: number
  wastedSlotEvents: number
  maxSimultaneousTasks: number
}

const REPETITIONS = 7

const WORKLOADS: readonly WorkloadSpec[] = [
  {
    name: "wide-vs-small-contention",
    description: "One wide quest competing with four smaller quests under 4 scarce builder slots",
    slots: 4,
    quests: [
      {
        id: "Q-wide",
        readyAtMs: 0,
        tasks: [
          { n: 1, durationMs: 50_000, after: [] },
          { n: 2, durationMs: 45_000, after: [] },
          { n: 3, durationMs: 55_000, after: [] },
          { n: 4, durationMs: 40_000, after: [] },
          { n: 5, durationMs: 50_000, after: [] },
          { n: 6, durationMs: 45_000, after: [] },
          { n: 7, durationMs: 35_000, after: [1] },
          { n: 8, durationMs: 30_000, after: [2] },
        ],
      },
      {
        id: "Q-small-1",
        readyAtMs: 0,
        tasks: [
          { n: 1, durationMs: 30_000, after: [] },
          { n: 2, durationMs: 28_000, after: [] },
          { n: 3, durationMs: 22_000, after: [1] },
        ],
      },
      {
        id: "Q-small-2",
        readyAtMs: 0,
        tasks: [
          { n: 1, durationMs: 34_000, after: [] },
          { n: 2, durationMs: 30_000, after: [] },
        ],
      },
      {
        id: "Q-small-3",
        readyAtMs: 0,
        tasks: [
          { n: 1, durationMs: 25_000, after: [] },
          { n: 2, durationMs: 26_000, after: [] },
        ],
      },
      {
        id: "Q-small-4",
        readyAtMs: 0,
        tasks: [
          { n: 1, durationMs: 28_000, after: [] },
          { n: 2, durationMs: 24_000, after: [1] },
        ],
      },
    ],
  },
  {
    name: "successive-arrivals-scarcity",
    description: "An early wide quest saturates 3 slots before three later quests arrive under scarcity",
    slots: 3,
    quests: [
      {
        id: "Q-early",
        readyAtMs: 0,
        tasks: [
          { n: 1, durationMs: 42_000, after: [] },
          { n: 2, durationMs: 46_000, after: [] },
          { n: 3, durationMs: 50_000, after: [] },
          { n: 4, durationMs: 44_000, after: [] },
          { n: 5, durationMs: 48_000, after: [] },
          { n: 6, durationMs: 30_000, after: [1, 2] },
        ],
      },
      {
        id: "Q-mid-1",
        readyAtMs: 15_000,
        tasks: [
          { n: 1, durationMs: 30_000, after: [] },
          { n: 2, durationMs: 26_000, after: [] },
        ],
      },
      {
        id: "Q-mid-2",
        readyAtMs: 25_000,
        tasks: [
          { n: 1, durationMs: 28_000, after: [] },
          { n: 2, durationMs: 24_000, after: [] },
        ],
      },
      {
        id: "Q-late",
        readyAtMs: 35_000,
        tasks: [
          { n: 1, durationMs: 22_000, after: [] },
        ],
      },
    ],
  },
  {
    name: "excess-capacity",
    description: "Three quests with 6 initial ready tasks under 8 builder slots (immediate spare-slot use)",
    slots: 8,
    quests: [
      {
        id: "Q-alpha",
        readyAtMs: 0,
        tasks: [
          { n: 1, durationMs: 30_000, after: [] },
          { n: 2, durationMs: 26_000, after: [] },
          { n: 3, durationMs: 20_000, after: [1] },
        ],
      },
      {
        id: "Q-beta",
        readyAtMs: 0,
        tasks: [
          { n: 1, durationMs: 25_000, after: [] },
          { n: 2, durationMs: 32_000, after: [] },
        ],
      },
      {
        id: "Q-gamma",
        readyAtMs: 0,
        tasks: [
          { n: 1, durationMs: 35_000, after: [] },
          { n: 2, durationMs: 22_000, after: [] },
        ],
      },
    ],
  },
]

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

/** Deterministic PRNG (mulberry32) so every paired repetition is reproducible. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function median(values: readonly number[]): number {
  need(values.length > 0, "Cannot compute median of empty sample")
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

function materialize(base: WorkloadSpec, workloadIndex: number, rep: number): WorkloadSpec {
  if (rep === 0) return base
  const rng = mulberry32((workloadIndex + 1) * 100_003 + rep * 7_919)
  return {
    ...base,
    quests: base.quests.map(q => ({
      ...q,
      tasks: q.tasks.map(t => {
        const factor = 0.88 + rng() * 0.24
        return { ...t, durationMs: Math.max(1_000, Math.round(t.durationMs * factor)) }
      }),
    })),
  }
}

/** Legacy working() behavior: exhaust each quest's readyTasks list in quest order. */
function legacyOrder(groups: readonly BuilderGroup[]): string[] {
  return groups.flatMap(g => g.tasks)
}

function simulate(workload: WorkloadSpec, policy: Policy): RunResult {
  const tasksById = new Map<string, SimTask>()
  const tasksByQuest = new Map<string, SimTask[]>()
  const questById = new Map<string, QuestSpec>()

  for (const q of workload.quests) {
    questById.set(q.id, q)
    const list: SimTask[] = []
    for (const t of q.tasks) {
      const id = `${q.id}#${t.n}`
      const task: SimTask = {
        id,
        quest: q.id,
        n: t.n,
        durationMs: t.durationMs,
        after: [...t.after],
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
  let peakConcurrentQuests = 0
  let maxSimultaneousTasks = 0
  let wastedSlotEvents = 0

  for (let steps = 0; ; steps++) {
    need(steps < 10_000, `${workload.name} (${policy}): simulator exceeded step guard`)

    // Complete all tasks finishing at or before `now`.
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

    // Dispatch available builder slots in established quest order.
    const freeSlots = workload.slots - running.length
    need(freeSlots >= 0, `${workload.name} (${policy}): capacity exceeded (${running.length}/${workload.slots})`)

    if (freeSlots > 0) {
      const groups: BuilderGroup[] = []
      const eligibleSet = new Set<string>()
      for (const q of workload.quests) {
        if (q.readyAtMs > now) continue
        const qTasks = tasksByQuest.get(q.id)!
        const eligible = readyTasks(qTasks)
        if (!eligible.length) continue
        const active = running.filter(r => r.quest === q.id).length
        const ids = eligible.map(t => t.id)
        for (const id of ids) eligibleSet.add(id)
        groups.push({ quest: q.id, active, tasks: ids })
      }

      if (groups.length > 0) {
        const ordered = policy === "after" ? builderRounds(groups) : legacyOrder(groups)
        const seen = new Set(ordered)
        need(
          ordered.length === eligibleSet.size && seen.size === eligibleSet.size && ordered.every(id => eligibleSet.has(id)),
          `${workload.name} (${policy}): policy returned invalid task permutation`,
        )

        const toStart = ordered.slice(0, freeSlots)
        const expectedStarts = Math.min(freeSlots, eligibleSet.size)
        if (toStart.length < expectedStarts) wastedSlotEvents++

        for (const id of toStart) {
          const task = tasksById.get(id)!
          const qSpec = questById.get(task.quest)!
          const qTasks = tasksByQuest.get(task.quest)!
          need(task.state === "waiting", `${workload.name} (${policy}): task ${id} started in state ${task.state}`)
          need(now >= qSpec.readyAtMs, `${workload.name} (${policy}): task ${id} started before quest readyAt (${now} < ${qSpec.readyAtMs})`)
          for (const depN of task.after) {
            const dep = qTasks.find(x => x.n === depN)
            need(
              dep && dep.state === "done" && dep.finishedAt !== undefined && dep.finishedAt <= now,
              `${workload.name} (${policy}): task ${id} started before dependency #${depN} completed`,
            )
          }
          task.state = "running"
          task.startedAt = now
          if (!firstBuilderAt.has(task.quest)) firstBuilderAt.set(task.quest, now)
          running.push({ taskId: task.id, quest: task.quest, endsAt: now + task.durationMs })
        }

        need(running.length <= workload.slots, `${workload.name} (${policy}): exceeded slot cap ${workload.slots}`)
        maxSimultaneousTasks = Math.max(maxSimultaneousTasks, running.length)
        peakConcurrentQuests = Math.max(peakConcurrentQuests, new Set(running.map(r => r.quest)).size)
      }
    }

    if (completedIds.length === tasksById.size) break

    const nextFinish = running.length ? Math.min(...running.map(r => r.endsAt)) : Infinity
    const nextArrival = workload.quests.reduce((min, q) => (q.readyAtMs > now && q.readyAtMs < min ? q.readyAtMs : min), Infinity)
    const nextEvent = Math.min(nextFinish, nextArrival)
    need(Number.isFinite(nextEvent) && nextEvent > now, `${workload.name} (${policy}): simulation stalled at ${now}ms`)
    now = nextEvent
  }

  need(completedIds.length === tasksById.size, `${workload.name} (${policy}): incomplete work`)
  const firstBuilderDelayMs: Record<string, number> = {}
  for (const q of workload.quests) {
    const started = firstBuilderAt.get(q.id)
    need(started !== undefined, `${workload.name} (${policy}): quest ${q.id} never received a builder`)
    firstBuilderDelayMs[q.id] = started - q.readyAtMs
  }

  return {
    completedIds: [...completedIds].sort(),
    totalElapsedMs: now,
    peakConcurrentQuests,
    firstBuilderDelayMs,
    medianQuestDelayMs: median(Object.values(firstBuilderDelayMs)),
    wastedSlotEvents,
    maxSimultaneousTasks,
  }
}

function fmtSigned(delta: number, unit: string): string {
  const sign = delta > 0 ? "+" : ""
  return `${sign}${delta.toFixed(0)}${unit}`
}

console.log("=== Simulated Builder Allocation Benchmark (simulated clock, NOT live provider performance) ===")

let totalPairs = 0

for (let wi = 0; wi < WORKLOADS.length; wi++) {
  const spec = WORKLOADS[wi]!
  const totalTasks = spec.quests.reduce((sum, q) => sum + q.tasks.length, 0)
  const beforeRuns: RunResult[] = []
  const afterRuns: RunResult[] = []

  for (let rep = 0; rep < REPETITIONS; rep++) {
    const instance = materialize(spec, wi, rep)
    const before = simulate(instance, "before")
    const after = simulate(instance, "after")

    // Assert identical complete work and immediate spare-slot usage on every paired repetition.
    need(
      before.completedIds.length === totalTasks && before.completedIds.join(",") === after.completedIds.join(","),
      `${spec.name} rep ${rep}: policies did not complete identical tasks`,
    )
    need(before.wastedSlotEvents === 0 && after.wastedSlotEvents === 0, `${spec.name} rep ${rep}: idle usable slots detected`)

    beforeRuns.push(before)
    afterRuns.push(after)
    totalPairs++
  }

  const beforeDelayMed = median(beforeRuns.map(r => r.medianQuestDelayMs))
  const afterDelayMed = median(afterRuns.map(r => r.medianQuestDelayMs))
  const delayDiff = afterDelayMed - beforeDelayMed

  const beforeConcMed = median(beforeRuns.map(r => r.peakConcurrentQuests))
  const afterConcMed = median(afterRuns.map(r => r.peakConcurrentQuests))
  const concDiff = afterConcMed - beforeConcMed

  const beforeElapsedMed = median(beforeRuns.map(r => r.totalElapsedMs))
  const afterElapsedMed = median(afterRuns.map(r => r.totalElapsedMs))
  const elapsedDiff = afterElapsedMed - beforeElapsedMed

  console.log(`\n[SIMULATED] Workload: ${spec.name}`)
  console.log(`  Description: ${spec.description}`)
  console.log(`  Parameters: slots=${spec.slots}, quests=${spec.quests.length}, tasks=${totalTasks}, pairedSamples=${REPETITIONS}`)
  console.log(`  Median quest first-builder delay (simulated): before=${beforeDelayMed.toFixed(0)}ms, after=${afterDelayMed.toFixed(0)}ms, diff=${fmtSigned(delayDiff, "ms")}`)
  console.log(`  Median peak distinct concurrent quests (simulated): before=${beforeConcMed.toFixed(0)}, after=${afterConcMed.toFixed(0)}, diff=${fmtSigned(concDiff, "")}`)
  console.log(`  Median overall elapsed completion time (simulated): before=${beforeElapsedMed.toFixed(0)}ms, after=${afterElapsedMed.toFixed(0)}ms, diff=${fmtSigned(elapsedDiff, "ms")}`)
  console.log("  Per-quest first-builder delay medians (simulated):")
  for (const q of spec.quests) {
    const bMed = median(beforeRuns.map(r => r.firstBuilderDelayMs[q.id]!))
    const aMed = median(afterRuns.map(r => r.firstBuilderDelayMs[q.id]!))
    console.log(`    - ${q.id} (readyAt=${q.readyAtMs}ms, tasks=${q.tasks.length}): before=${bMed.toFixed(0)}ms, after=${aMed.toFixed(0)}ms, diff=${fmtSigned(aMed - bMed, "ms")}`)
  }

  const pct = beforeElapsedMed > 0 ? ((elapsedDiff / beforeElapsedMed) * 100).toFixed(1) : "0.0"
  const tradeoff = elapsedDiff > 0
    ? `Overall completion time increased by ${fmtSigned(elapsedDiff, "ms")} (${pct}%) in exchange for faster first-builder access and higher concurrent quest progress.`
    : elapsedDiff < 0
      ? `Overall completion time improved by ${fmtSigned(elapsedDiff, "ms")} (${pct}%) alongside first-builder access and concurrency.`
      : "Overall completion time was unchanged (0ms difference)."
  console.log(`  Completion trade-off (simulated): ${tradeoff}`)

  if (spec.name === "wide-vs-small-contention") {
    need(
      afterDelayMed < beforeDelayMed,
      `${spec.name}: expected lower median first-builder delay after builderRounds (${afterDelayMed}ms vs ${beforeDelayMed}ms)`,
    )
    need(
      afterConcMed > beforeConcMed,
      `${spec.name}: expected higher peak concurrent quests after builderRounds (${afterConcMed} vs ${beforeConcMed})`,
    )
    need(afterConcMed === spec.slots, `${spec.name}: expected all ${spec.slots} scarce slots filled by distinct quests, got ${afterConcMed}`)
  }

  if (spec.name === "successive-arrivals-scarcity") {
    need(
      afterDelayMed < beforeDelayMed,
      `${spec.name}: expected lower median first-builder delay for successive arrivals (${afterDelayMed}ms vs ${beforeDelayMed}ms)`,
    )
    need(
      afterConcMed > beforeConcMed,
      `${spec.name}: expected higher peak concurrent quests under successive arrivals (${afterConcMed} vs ${beforeConcMed})`,
    )
    need(
      afterRuns.every(r => r.maxSimultaneousTasks === spec.slots),
      `${spec.name}: expected immediate spare-slot use of all ${spec.slots} slots when only Q-early is ready`,
    )
  }

  if (spec.name === "excess-capacity") {
    const initialReady = spec.quests.reduce((sum, q) => sum + q.tasks.filter(t => t.after.length === 0).length, 0)
    need(
      afterRuns.every(r => r.maxSimultaneousTasks === initialReady),
      `${spec.name}: expected all ${initialReady} ready tasks to run immediately under ${spec.slots} slots`,
    )
    need(afterDelayMed === 0 && beforeDelayMed === 0, `${spec.name}: expected 0ms first-builder delay under excess capacity`)
    need(afterConcMed === spec.quests.length, `${spec.name}: expected all ${spec.quests.length} quests building concurrently`)
    need(elapsedDiff === 0, `${spec.name}: expected identical completion time under excess capacity, got diff=${elapsedDiff}ms`)
  }
}

console.log(`\nPASS builder-rounds-benchmark (simulated clock, ${totalPairs} paired runs across ${WORKLOADS.length} workloads)`)
