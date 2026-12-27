/**
 * Repeatable isolated benchmark for worker dispatch through the engine `agent()` entry point.
 * Uses fake worker and T3 CLI boundaries (`servers.byAgent.run`), an isolated temporary home,
 * and controlled simulated timings — no live servers, SSH, or paid model calls.
 *
 * Uses only public interfaces present on the starting revision so the identical file runs
 * before and after changes to produce directly comparable baseline and candidate numbers.
 */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { Load, Project, Quest, Run, Server, Task } from "../../src/types.ts"

const MODEL = "codex/gpt-6.3-astra:medium"
const SERVER_IDS = ["w1", "w2", "w3"] as const
type ServerId = (typeof SERVER_IDS)[number]

const SEED = 20261226
const QUEST_COUNT = 3
const TASKS_PER_QUEST = 4
const BATCH_SIZE = QUEST_COUNT * TASKS_PER_QUEST
const WARMUP_RUNS = 1
const REPETITIONS = 5
const RETRY_DELAY_MS = 25
const MAX_RETRIES = 20
const MAX_REP_MS = 10_000
const LIST_SHOW_MS = 1

type JobSpec = {
  index: number
  questIndex: number
  taskNumber: number
  arrivalOffsetMs: number
  serviceMs: number
}

type WorkerBehavior = {
  online: boolean
  cores: number
  load1: number
  freeGb: number
  totalGb: number
  diskGb: number
  startDelayMs: number
  refuseStart?: string
}

type ScenarioSpec = {
  id: "healthy-control" | "unequal-capacity" | "slow-worker" | "unavailable-worker" | "confirmed-refusal"
  label: string
  workers: Record<ServerId, WorkerBehavior>
}

type RepResult = {
  scenario: ScenarioSpec["id"]
  rep: number
  stalled: boolean
  simElapsedMs: number
  simQueueMedianMs: number
  simQueueP95Ms: number
  simUniquePerMin: number
  uniqueCompletions: number
  expectedJobs: number
  retries: number
  sameDispatchFailovers: number
  duplicateStarts: number
  lostJobs: number
  leakedReservations: number
  perServer: Record<ServerId, number>
  maxConcurrentByServer: Record<ServerId, number>
}

type ScenarioSummary = {
  scenario: ScenarioSpec["id"]
  repetitions: number
  simElapsedMedianMs: number
  simQueueP50MedianMs: number
  simQueueP95MedianMs: number
  simUniquePerMinMedian: number
  retriesMedian: number
  sameDispatchFailoversMedian: number
  duplicateStartsTotal: number
  lostJobsTotal: number
  stalledCount: number
  perServerMedian: Record<ServerId, number>
  runs: RepResult[]
}

/** Deterministic PRNG (Mulberry32) so every scenario and revision drives the exact same seeded workload. */
function mulberry32(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function buildSeededBatch(seed: number): JobSpec[] {
  const rand = mulberry32(seed)
  const jobs: JobSpec[] = []
  let index = 0
  for (let taskNumber = 1; taskNumber <= TASKS_PER_QUEST; taskNumber++) {
    for (let questIndex = 1; questIndex <= QUEST_COUNT; questIndex++) {
      // Concurrent burst arrivals (0..15ms) with controlled simulated service durations (25..55ms).
      const arrivalOffsetMs = index < 6 ? 0 : Math.floor(rand() * 16)
      const serviceMs = 25 + Math.floor(rand() * 31)
      jobs.push({ index, questIndex, taskNumber, arrivalOffsetMs, serviceMs })
      index++
    }
  }
  return jobs
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return +(sorted[rank]!).toFixed(2)
}

function median(values: number[]): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const val = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
  return +val.toFixed(2)
}

function formatDist(dist: Record<ServerId, number>): string {
  return SERVER_IDS.map(id => `${id}:${dist[id]}`).join(",")
}

const SCENARIOS: ScenarioSpec[] = [
  {
    id: "healthy-control",
    label: "3 equal healthy workers (4 slots each)",
    workers: {
      w1: { online: true, cores: 8, load1: 1, freeGb: 6, totalGb: 16, diskGb: 100, startDelayMs: 6 },
      w2: { online: true, cores: 8, load1: 1, freeGb: 6, totalGb: 16, diskGb: 100, startDelayMs: 6 },
      w3: { online: true, cores: 8, load1: 1, freeGb: 6, totalGb: 16, diskGb: 100, startDelayMs: 6 },
    },
  },
  {
    id: "unequal-capacity",
    label: "unequal memory/core capacity (10, 4, 2 slots)",
    workers: {
      w1: { online: true, cores: 16, load1: 1, freeGb: 10.2, totalGb: 20, diskGb: 120, startDelayMs: 6 },
      w2: { online: true, cores: 8, load1: 1, freeGb: 5.0, totalGb: 12, diskGb: 100, startDelayMs: 6 },
      w3: { online: true, cores: 4, load1: 1, freeGb: 3.0, totalGb: 8, diskGb: 80, startDelayMs: 6 },
    },
  },
  {
    id: "slow-worker",
    label: "one slow high-headroom worker (95ms start) + two fast workers (6ms)",
    workers: {
      w1: { online: true, cores: 16, load1: 0, freeGb: 24, totalGb: 32, diskGb: 120, startDelayMs: 95 },
      w2: { online: true, cores: 8, load1: 1, freeGb: 8.2, totalGb: 16, diskGb: 100, startDelayMs: 6 },
      w3: { online: true, cores: 8, load1: 1, freeGb: 8.2, totalGb: 16, diskGb: 100, startDelayMs: 6 },
    },
  },
  {
    id: "unavailable-worker",
    label: "one offline worker + two healthy workers (4 slots each)",
    workers: {
      w1: { online: false, cores: 8, load1: 0, freeGb: 0, totalGb: 16, diskGb: 100, startDelayMs: 6 },
      w2: { online: true, cores: 8, load1: 1, freeGb: 6, totalGb: 16, diskGb: 100, startDelayMs: 6 },
      w3: { online: true, cores: 8, load1: 1, freeGb: 6, totalGb: 16, diskGb: 100, startDelayMs: 6 },
    },
  },
  {
    id: "confirmed-refusal",
    label: "top-scored worker gives confirmed non-retryable start refusal + two healthy workers",
    workers: {
      w1: {
        online: true, cores: 16, load1: 0, freeGb: 24, totalGb: 32, diskGb: 120, startDelayMs: 4,
        refuseStart: "worker refused launch: worktree setup denied. No thread was created.",
      },
      w2: { online: true, cores: 8, load1: 1, freeGb: 8.2, totalGb: 16, diskGb: 100, startDelayMs: 6 },
      w3: { online: true, cores: 8, load1: 1, freeGb: 8.2, totalGb: 16, diskGb: 100, startDelayMs: 6 },
    },
  },
]

const home = mkdtempSync(join(tmpdir(), "ichor-worker-dispatch-bench-"))
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"

try {
  const catalogAt = Date.now()
  writeFileSync(join(home, "models.json"), JSON.stringify({
    v: 1,
    servers: SERVER_IDS.map(id => ({
      id,
      at: catalogAt,
      ok: true,
      more: 0,
      providers: [{
        id: "codex",
        driver: "codex",
        canRun: true,
        more: 0,
        models: [{
          id: "gpt-6.3-astra",
          key: "codex/gpt-6.3-astra",
          name: "Astra",
          maker: "OpenAI",
          levels: ["medium"],
          favorite: false,
        }],
      }],
    })),
  }))

  await import("../../src/quests.ts")
  const { agent } = await import("../../src/engine/threads.ts")
  const { byAgent, crowd } = await import("../../src/servers.ts")
  const { all, get, remove, save } = await import("../../src/store.ts")

  const batch = buildSeededBatch(SEED)
  let seq = 0

  async function runRepetition(scenario: ScenarioSpec, rep: number): Promise<RepResult> {
    const runTag = `${scenario.id}-r${rep}-${++seq}`
    const projectId = `bench-${runTag}`
    const now = Date.now()

    // Reset worker load snapshots and clear any prior ill marks for a clean repetition.
    for (const id of SERVER_IDS) {
      const cfg = scenario.workers[id]
      const load: Load = {
        at: now,
        online: cfg.online,
        cores: cfg.cores,
        load1: cfg.load1,
        freeGb: cfg.freeGb,
        totalGb: cfg.totalGb,
        diskGb: cfg.diskGb,
        ...(!cfg.online && { error: "The server does not answer." }),
      }
      save("server", { id, ssh: `${id}.invalid`, on: true, load } satisfies Server)
    }

    const project = save("project", {
      id: projectId,
      name: `Bench ${scenario.id}`,
      url: `https://example.invalid/${projectId}.git`,
      branch: "main",
      rule: "only",
      servers: [...SERVER_IDS],
      push: "ask",
      models: { god: MODEL, leader: MODEL, party: MODEL, judge: MODEL, helper: MODEL },
    } satisfies Project)

    const questIds: string[] = []
    const questsByIndex = new Map<number, Quest>()
    for (let qi = 1; qi <= QUEST_COUNT; qi++) {
      const qid = `${projectId}-q${qi}`
      const q = save("quest", {
        id: qid,
        n: seq * 10 + qi,
        project: project.id,
        title: `Bench quest ${qi}`,
        goal: `Measure worker dispatch (${scenario.id})`,
        state: "working",
        round: 1,
        at: now,
        began: now, // Builders become eligible after the quest has begun.
      } satisfies Kept)
      questIds.push(qid)
      questsByIndex.set(qi, q)
    }

    const taskIds: string[] = []
    const tasksByJobIndex = new Map<number, Task>()
    const branchByJobIndex = new Map<number, string>()
    for (const job of batch) {
      const q = questsByIndex.get(job.questIndex)!
      const tid = `${q.id}-t${job.taskNumber}`
      const task = save("task", {
        id: tid,
        quest: q.id,
        n: job.taskNumber,
        title: `Task ${job.taskNumber} of Q${job.questIndex}`,
        brief: `Simulated task ${job.index}`,
        role: "builder",
        after: [],
        state: "waiting",
        tries: 0,
      } satisfies Task)
      taskIds.push(tid)
      tasksByJobIndex.set(job.index, task)
      branchByJobIndex.set(job.index, `bench/${runTag}/q${job.questIndex}-t${job.taskNumber}`)
    }

    // Fake T3 worker state scoped to this repetition.
    type FakeThread = { projectId: string; threadId: string; title: string; branch: string; link: string; status: string; updatedAt: string }
    const threadsByServer = new Map<ServerId, FakeThread[]>(SERVER_IDS.map(id => [id, []]))
    const threadById = new Map<string, FakeThread>()
    const successfulStartsByBranch = new Map<string, number>()
    const startEventsByBranch = new Map<string, { server: ServerId; ok: boolean }[]>()
    let threadCounter = 0

    const perServer: Record<ServerId, number> = { w1: 0, w2: 0, w3: 0 }
    const activeByServer: Record<ServerId, number> = { w1: 0, w2: 0, w3: 0 }
    const maxConcurrentByServer: Record<ServerId, number> = { w1: 0, w2: 0, w3: 0 }

    const ok = (out = "") => ({ ok: true, out, err: "" })

    byAgent.run = async (server, script, env) => {
      const sid = server.id as ServerId
      const cfg = scenario.workers[sid]
      if (!cfg) throw new Error(`Unexpected server in benchmark: ${server.id}`)
      if (!cfg.online) return { ok: false, out: "", err: "The server does not answer." }

      if (script.includes("git clone")) {
        if (LIST_SHOW_MS > 0) await Bun.sleep(LIST_SHOW_MS)
        return ok()
      }
      if (script.includes("thread list")) {
        if (LIST_SHOW_MS > 0) await Bun.sleep(LIST_SHOW_MS)
        return ok(JSON.stringify(threadsByServer.get(sid) ?? []))
      }
      if (script.includes("thread show")) {
        if (LIST_SHOW_MS > 0) await Bun.sleep(LIST_SHOW_MS)
        const found = env.ID ? threadById.get(env.ID) : undefined
        if (!found) return { ok: false, out: "", err: `Thread ${env.ID ?? ""} was not found.` }
        return ok(JSON.stringify({ thread: found }))
      }
      if (script.includes("thread start")) {
        const branch = env.BRANCH ?? ""
        const events = startEventsByBranch.get(branch) ?? []
        startEventsByBranch.set(branch, events)
        if (cfg.startDelayMs > 0) await Bun.sleep(cfg.startDelayMs)
        if (cfg.refuseStart) {
          events.push({ server: sid, ok: false })
          return { ok: false, out: "", err: cfg.refuseStart }
        }
        const threadId = `thr-${runTag}-${sid}-${++threadCounter}`
        const created: FakeThread = {
          projectId,
          threadId,
          title: env.TITLE ?? "",
          branch,
          link: `t3://bench/${threadId}`,
          status: "running",
          updatedAt: new Date().toISOString(),
        }
        threadsByServer.get(sid)!.push(created)
        threadById.set(threadId, created)
        events.push({ server: sid, ok: true })
        successfulStartsByBranch.set(branch, (successfulStartsByBranch.get(branch) ?? 0) + 1)
        return ok(JSON.stringify({ threadId }))
      }
      if (script.includes("thread stop") || script.includes("thread interrupt")) {
        return ok()
      }
      throw new Error(`Unexpected transport command on ${server.id}: ${script.slice(0, 120)}`)
    }

    const queueTimesMs: number[] = []
    const completedJobIds = new Set<number>()
    let retries = 0
    let sameDispatchFailovers = 0
    let stalled = false

    const repStart = performance.now()
    const deadline = repStart + MAX_REP_MS

    const runJob = async (job: JobSpec) => {
      if (job.arrivalOffsetMs > 0) await Bun.sleep(job.arrivalOffsetMs)
      const readyAt = performance.now()
      const q = questsByIndex.get(job.questIndex)!
      const task = tasksByJobIndex.get(job.index)!
      const branch = branchByJobIndex.get(job.index)!
      const title = `[Q${q.n}][T${task.n}][BUILDER] ${task.title}`

      let startedRun: Run | undefined
      for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        if (performance.now() >= deadline) {
          stalled = true
          return
        }
        const eventsBefore = (startEventsByBranch.get(branch) ?? []).length
        try {
          const currentTask = get("task", task.id) ?? task
          const res = await agent(project, "party", q.id, {
            title,
            base: "origin/main",
            branch,
            model: MODEL,
            task: currentTask,
            n: task.n,
            message: () => `Simulated benchmark task ${task.id}`,
          })
          if ("thread" in res) {
            startedRun = res
            const callEvents = (startEventsByBranch.get(branch) ?? []).slice(eventsBefore)
            const refusedInCall = callEvents.some(e => !e.ok)
            const succeededElsewhereInCall = callEvents.some(e => e.ok && e.server !== callEvents.find(x => !x.ok)?.server)
            if (refusedInCall && succeededElsewhereInCall) sameDispatchFailovers++
            break
          }
        } catch {
          // A refusal thrown out of agent() counts as a failed dispatch attempt to be retried safely.
        }
        retries++
        const remaining = deadline - performance.now()
        if (remaining <= 0) {
          stalled = true
          return
        }
        await Bun.sleep(Math.min(RETRY_DELAY_MS, Math.max(1, remaining)))
      }

      if (!startedRun) {
        stalled = true
        return
      }

      const confirmedAt = performance.now()
      queueTimesMs.push(Math.max(0, confirmedAt - readyAt))

      const sid = startedRun.server as ServerId
      perServer[sid]++
      activeByServer[sid]++
      if (activeByServer[sid] > maxConcurrentByServer[sid]) maxConcurrentByServer[sid] = activeByServer[sid]

      const latestTask = get("task", task.id) ?? task
      save("task", { ...latestTask, state: "running", run: startedRun })

      const remainingService = Math.min(job.serviceMs, Math.max(0, deadline - performance.now()))
      if (remainingService > 0) await Bun.sleep(remainingService)

      activeByServer[sid]--
      const doneTask = get("task", task.id) ?? latestTask
      save("task", { ...doneTask, state: "done", run: { ...startedRun, ended: Date.now() } })
      completedJobIds.add(job.index)
    }

    try {
      await Promise.all(batch.map(job => runJob(job)))
    } finally {
      byAgent.run = undefined
    }

    const finishedAt = performance.now()
    const simElapsedMs = +Math.max(1, finishedAt - repStart).toFixed(2)
    const uniqueCompletions = completedJobIds.size
    const lostJobs = batch.length - uniqueCompletions
    let duplicateStarts = 0
    for (const count of successfulStartsByBranch.values()) {
      if (count > 1) duplicateStarts += count - 1
    }
    const leakedReservations = SERVER_IDS.reduce((sum, id) => sum + crowd(id).agents, 0)
    const simUniquePerMin = +(uniqueCompletions / (simElapsedMs / 60_000)).toFixed(1)

    // Remove this repetition's documents so store size stays constant across repetitions.
    for (const tid of taskIds) remove("task", tid)
    for (const qid of questIds) remove("quest", qid)
    remove("project", project.id)
    for (const s of all("server")) if (s.ill?.[project.id]) {
      const { [project.id]: _, ...ill } = s.ill
      save("server", { ...s, ill: Object.keys(ill).length ? ill : undefined })
    }

    return {
      scenario: scenario.id,
      rep,
      stalled,
      simElapsedMs,
      simQueueMedianMs: percentile(queueTimesMs, 50),
      simQueueP95Ms: percentile(queueTimesMs, 95),
      simUniquePerMin,
      uniqueCompletions,
      expectedJobs: batch.length,
      retries,
      sameDispatchFailovers,
      duplicateStarts,
      lostJobs,
      leakedReservations,
      perServer,
      maxConcurrentByServer,
    }
  }

  console.log("WORKER DISPATCH BENCHMARK (SIMULATED TIMINGS — ISOLATED FAKE WORKERS & T3 BOUNDARY, NO PAID CALLS)")
  console.log(`CONFIG seed=${SEED} quests=${QUEST_COUNT} tasks_per_quest=${TASKS_PER_QUEST} batch=${BATCH_SIZE} warmup=${WARMUP_RUNS} reps=${REPETITIONS} retry_delay_ms=${RETRY_DELAY_MS} max_rep_ms=${MAX_REP_MS}`)

  const summaries: ScenarioSummary[] = []

  for (const scenario of SCENARIOS) {
    console.log(`\nSCENARIO ${scenario.id}: ${scenario.label}`)
    for (let w = 1; w <= WARMUP_RUNS; w++) {
      const warm = await runRepetition(scenario, 0)
      console.log(
        `  WARMUP scenario=${warm.scenario} sim_elapsed_ms=${warm.simElapsedMs.toFixed(1)} `
        + `sim_queue_p50_ms=${warm.simQueueMedianMs.toFixed(1)} sim_queue_p95_ms=${warm.simQueueP95Ms.toFixed(1)} `
        + `sim_unique_per_min=${warm.simUniquePerMin.toFixed(1)} unique=${warm.uniqueCompletions}/${warm.expectedJobs} `
        + `retries=${warm.retries} failover=${warm.sameDispatchFailovers} dup=${warm.duplicateStarts} lost=${warm.lostJobs} `
        + `dist=${formatDist(warm.perServer)}`,
      )
    }

    const runs: RepResult[] = []
    for (let rep = 1; rep <= REPETITIONS; rep++) {
      const res = await runRepetition(scenario, rep)
      runs.push(res)
      console.log(
        `  RUN scenario=${res.scenario} rep=${rep}/${REPETITIONS} sim_elapsed_ms=${res.simElapsedMs.toFixed(1)} `
        + `sim_queue_p50_ms=${res.simQueueMedianMs.toFixed(1)} sim_queue_p95_ms=${res.simQueueP95Ms.toFixed(1)} `
        + `sim_unique_per_min=${res.simUniquePerMin.toFixed(1)} unique=${res.uniqueCompletions}/${res.expectedJobs} `
        + `retries=${res.retries} failover=${res.sameDispatchFailovers} dup=${res.duplicateStarts} lost=${res.lostJobs} `
        + `stalled=${res.stalled ? 1 : 0} dist=${formatDist(res.perServer)}`,
      )
    }

    const perServerMedian: Record<ServerId, number> = {
      w1: median(runs.map(r => r.perServer.w1)),
      w2: median(runs.map(r => r.perServer.w2)),
      w3: median(runs.map(r => r.perServer.w3)),
    }
    const summary: ScenarioSummary = {
      scenario: scenario.id,
      repetitions: runs.length,
      simElapsedMedianMs: median(runs.map(r => r.simElapsedMs)),
      simQueueP50MedianMs: median(runs.map(r => r.simQueueMedianMs)),
      simQueueP95MedianMs: median(runs.map(r => r.simQueueP95Ms)),
      simUniquePerMinMedian: median(runs.map(r => r.simUniquePerMin)),
      retriesMedian: median(runs.map(r => r.retries)),
      sameDispatchFailoversMedian: median(runs.map(r => r.sameDispatchFailovers)),
      duplicateStartsTotal: runs.reduce((s, r) => s + r.duplicateStarts, 0),
      lostJobsTotal: runs.reduce((s, r) => s + r.lostJobs, 0),
      stalledCount: runs.filter(r => r.stalled).length,
      perServerMedian,
      runs,
    }
    summaries.push(summary)
    console.log(
      `  MEDIAN scenario=${summary.scenario} reps=${summary.repetitions} `
      + `sim_elapsed_ms=${summary.simElapsedMedianMs.toFixed(1)} `
      + `sim_queue_p50_ms=${summary.simQueueP50MedianMs.toFixed(1)} `
      + `sim_queue_p95_ms=${summary.simQueueP95MedianMs.toFixed(1)} `
      + `sim_unique_per_min=${summary.simUniquePerMinMedian.toFixed(1)} `
      + `retries=${summary.retriesMedian.toFixed(1)} `
      + `failover=${summary.sameDispatchFailoversMedian.toFixed(1)} `
      + `dup_total=${summary.duplicateStartsTotal} lost_total=${summary.lostJobsTotal} `
      + `stalled=${summary.stalledCount} dist_median=${formatDist(summary.perServerMedian)}`,
    )
  }

  console.log("\nBENCHMARK_SUMMARY_JSON " + JSON.stringify({
    simulated: true,
    seed: SEED,
    batchSize: BATCH_SIZE,
    quests: QUEST_COUNT,
    repetitions: REPETITIONS,
    scenarios: summaries.map(({ runs: _, ...rest }) => rest),
  }))

  // --- Assertions (emitted strictly after all comparable measurements) ---
  for (const summary of summaries) {
    assert.equal(summary.stalledCount, 0, `${summary.scenario}: benchmark stalled`)
    assert.equal(summary.duplicateStartsTotal, 0, `${summary.scenario}: duplicate starts detected`)
    assert.equal(summary.lostJobsTotal, 0, `${summary.scenario}: lost jobs detected`)
    for (const run of summary.runs) {
      assert.equal(run.uniqueCompletions, BATCH_SIZE, `${summary.scenario} rep ${run.rep}: every job must complete once`)
      assert.equal(run.leakedReservations, 0, `${summary.scenario} rep ${run.rep}: reservations must not leak`)
      assert.equal(
        run.perServer.w1 + run.perServer.w2 + run.perServer.w3,
        BATCH_SIZE,
        `${summary.scenario} rep ${run.rep}: per-server counts must sum to batch size`,
      )
    }
  }

  const byId = new Map(summaries.map(s => [s.scenario, s]))

  // Healthy control: work spreads across all three healthy servers with zero retries.
  const healthy = byId.get("healthy-control")!
  for (const run of healthy.runs) {
    assert.equal(run.retries, 0, `healthy-control rep ${run.rep}: healthy operation must not need retries`)
    assert.ok(run.perServer.w1 > 0 && run.perServer.w2 > 0 && run.perServer.w3 > 0, `healthy-control rep ${run.rep}: all healthy workers should share work`)
  }

  // Unequal capacity: honor w3's 2-slot memory ceiling and give larger worker at least as much work as smallest.
  const unequal = byId.get("unequal-capacity")!
  for (const run of unequal.runs) {
    assert.ok(run.maxConcurrentByServer.w3 <= 2, `unequal-capacity rep ${run.rep}: w3 exceeded 2-slot memory ceiling (${run.maxConcurrentByServer.w3})`)
    assert.ok(run.perServer.w1 >= run.perServer.w3, `unequal-capacity rep ${run.rep}: largest worker should not receive fewer jobs than smallest`)
  }

  // Unavailable worker: offline server receives zero starts; remaining workers share the batch.
  const unavailable = byId.get("unavailable-worker")!
  for (const run of unavailable.runs) {
    assert.equal(run.perServer.w1, 0, `unavailable-worker rep ${run.rep}: offline worker received work`)
    assert.ok(run.perServer.w2 > 0 && run.perServer.w3 > 0, `unavailable-worker rep ${run.rep}: both healthy workers should share work`)
  }

  // Confirmed refusal: refusing server receives zero confirmed starts, AND safe same-dispatch failover must succeed
  // within the same engine `agent()` call (deterministic regression check: fails on starting revision, passes after failover).
  const refusal = byId.get("confirmed-refusal")!
  for (const run of refusal.runs) {
    assert.equal(run.perServer.w1, 0, `confirmed-refusal rep ${run.rep}: refusing worker must have zero confirmed starts`)
  }
  assert.ok(
    refusal.sameDispatchFailoversMedian >= 1,
    `confirmed-refusal: expected deterministic same-dispatch failover inside agent() (median=${refusal.sameDispatchFailoversMedian}, retries_median=${refusal.retriesMedian})`,
  )
} finally {
  rmSync(home, { recursive: true, force: true })
}
