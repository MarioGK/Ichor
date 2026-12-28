/**
 * Repeatable benchmark and regression harness for scheduled thread cleanup (`schedules.look` + `clearThreads`).
 * Uses controlled worker responses (`byAgent.run`), an isolated temporary store, and a deterministic
 * simulated-latency clock (distinct from measured wall time). Emits all fixture sizes, sample metrics,
 * medians, and outcome/safety counts before running assertions so the exact same harness produces
 * comparable baseline (parent) and candidate measurements.
 */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/quests.ts"
import type { Listed } from "../../src/t3.ts"
import type { LeftOver, Project, Routine, Server } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-thread-benchmark-"))
process.on("exit", () => rmSync(home, { recursive: true, force: true }))
Object.assign(process.env, {
  HOME: home,
  ICHOR_HOME: home,
  T3CODE_HOME: join(home, ".t3"),
  ICHOR_TEST: "1",
  TS_KEY: "",
})
delete process.env.TS_KEY_FILE

const store = await import("../../src/store.ts")
const { all, get, remove, save } = store
const { byAgent } = await import("../../src/servers.ts")
const schedules = await import("../../src/schedules.ts")
const { interrupt } = await import("../../src/schedule-recovery.ts")
const { clearThreads } = await import("../../src/threads.ts")

const SAMPLES = 3
const CADENCE_MS = 30 * 60_000
const COMMIT_SHA = "a".repeat(40)
const MODELS = { god: "a/b:low", leader: "a/b:low", party: "a/b:low", judge: "a/b:low", helper: "a/b:low" }

/** Fixed deterministic remote operation latencies (milliseconds of simulated remote time). */
const LATENCY_MS = {
  list: 2_500,
  detail: 1_800,
  settle: 1_500,
  unsettle: 1_500,
  safety: 3_000,
  worktree: 6_000,
  sqlite: 1_500,
  unreachable: 8_000,
} as const

type SimWaiter = { due: number; seq: number; resolve: () => void }

/**
 * Deterministic discrete-event virtual clock. Concurrent calls launched within the same async turn
 * overlap in simulated time and raise `peakConcurrency`; sequential calls add up deterministically.
 */
class SimClock {
  now: number
  inFlight = 0
  peakConcurrency = 0
  private seq = 0
  private waiters: SimWaiter[] = []
  private scheduled = false

  constructor(startMs: number) {
    this.now = startMs
  }

  advanceTo(targetMs: number) {
    if (targetMs > this.now) this.now = targetMs
  }

  wait(durationMs: number): Promise<void> {
    this.inFlight++
    if (this.inFlight > this.peakConcurrency) this.peakConcurrency = this.inFlight
    return new Promise<void>(resolve => {
      this.waiters.push({ due: this.now + durationMs, seq: ++this.seq, resolve })
      this.schedulePump()
    })
  }

  private schedulePump() {
    if (this.scheduled) return
    this.scheduled = true
    setImmediate(() => this.pump())
  }

  private pump() {
    this.scheduled = false
    if (!this.waiters.length) return
    this.waiters.sort((a, b) => (a.due - b.due) || (a.seq - b.seq))
    const nextDue = this.waiters[0]!.due
    if (nextDue > this.now) this.now = nextDue
    const ready: SimWaiter[] = []
    while (this.waiters.length && this.waiters[0]!.due <= this.now) {
      ready.push(this.waiters.shift()!)
    }
    for (const item of ready) {
      this.inFlight--
      item.resolve()
    }
    if (this.waiters.length) this.schedulePump()
  }
}

type SimThread = Listed & {
  server: string
  project: string
  branch: string | null
  worktreePath: string | null
  dirty?: boolean
  expectSettle: boolean
  category: "eligible" | "settled" | "active" | "protected" | "personal" | "inaccessible"
}

type SimWorktree = {
  server: string
  project: string
  questN?: number
  kind: "quest" | "other"
  branch: string
  path: string
  removed: boolean
  expectRemove: boolean
  protectWhy?: string
}

type FixtureSizes = {
  hostsTotal: number
  hostsReachable: number
  hostsInaccessible: number
  workspaces: number
  endedQuests: number
  threadsTotal: number
  threadsEligible: number
  threadsAlreadySettled: number
  threadsActiveOrProtected: number
  threadsPersonal: number
  threadsOnInaccessible: number
  foldersRemovable: number
  foldersProtected: number
  injectedInterruptions: number
}

type SampleMetrics = {
  sample: number
  wallMs: number
  simMs: number
  slotDelayMs: number
  listCalls: number
  detailCalls: number
  scriptCalls: number
  worktreeScripts: number
  safetyScripts: number
  sqliteScripts: number
  settleCalls: number
  peakConcurrency: number
  replayedWork: number
  replayedLists: number
  replayedDetails: number
  replayedWorktrees: number
  duplicateSettles: number
  replayedAfterInterrupt: number
  settledIds: string[]
  removedFolders: string[]
  settledCount: number
  removedFoldersCount: number
  interruptedRecords: number
  completedRecords: number
  totalRecords: number
  protectedThreadsUntouched: number
  personalThreadsUntouched: number
  inaccessibleThreadsUntouched: number
  protectedFoldersUntouched: number
  openOrUncleanedQuestSweeps: number
  safetyViolations: string[]
}

type WorkloadSpec = {
  name: "steady-multi-host" | "interrupted-backlog"
  endedMain: number
  endedSide: number
  settledPerHostMain: number
  settledPerHostSide: number
  interruptPhases: number
}

type BuiltFixture = {
  slot: number
  sizes: FixtureSizes
  threads: SimThread[]
  worktrees: SimWorktree[]
  expectedSettled: string[]
  expectedRemoved: string[]
  openAndUncleanedQuestKeys: Set<string>
}

function resetStore() {
  for (const kind of ["project", "server", "quest", "task", "routine", "schedule"] as const) {
    for (const doc of all(kind)) remove(kind, doc.id)
  }
}

function makeProject(id: string, name: string, godServer: string, godThread: string, godBranch: string, oldMs: number): Project {
  return {
    id,
    name,
    url: `https://example.invalid/${id}`,
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models: { ...MODELS },
    god: { server: godServer, thread: godThread, branch: godBranch, started: oldMs, model: "a/b:low", link: "" },
  }
}

function buildFixture(spec: WorkloadSpec): BuiltFixture {
  resetStore()
  // Align slot to an exact future-safe 30-minute UTC boundary so Math.max(Date.now(), r.at) never skews ended timestamps.
  const base = Math.max(Date.parse("2026-12-27T20:00:00Z"), Date.now() + 86_400_000)
  const slot = Math.ceil(base / CADENCE_MS) * CADENCE_MS
  const oldMs = slot - 10 * 86_400_000
  const oldIso = new Date(oldMs).toISOString()
  const recentIso = new Date(slot - 5 * 60_000).toISOString()

  const reachableHosts = ["alpha", "beta", "gamma"] as const
  const inaccessibleHost = "away"

  for (const id of [...reachableHosts, inaccessibleHost]) {
    save("server", {
      id,
      ssh: `${id}.invalid`,
      on: true,
      quietThreads: { on: false, days: 7 },
      load: { at: slot - 60_000, online: id !== inaccessibleHost, cores: 8, load1: 0.5, freeGb: 16, totalGb: 32 },
    } as Server)
  }

  const threads: SimThread[] = []
  const worktrees: SimWorktree[] = []
  const openAndUncleanedQuestKeys = new Set<string>()

  const addThread = (t: Omit<SimThread, "link" | "projectId" | "createdAt" | "updatedAt"> & { updatedAt?: string }) => {
    const full: SimThread = {
      ...t,
      projectId: `t3-${t.project}`,
      link: "",
      createdAt: oldIso,
      updatedAt: t.updatedAt ?? oldIso,
    }
    threads.push(full)
    return full
  }

  const wsMain = save("project", makeProject("ws-main", "Main Workspace", "alpha", "god-main-present", "ichor/god-main-present", oldMs))
  const wsSide = save("project", makeProject("ws-side", "Side Workspace", "gamma", "god-side-present", "ichor/god-side-present", oldMs))
  const projects = [wsMain, wsSide]

  // God's present threads (protected)
  addThread({
    threadId: "god-main-present",
    server: "alpha",
    project: "ws-main",
    title: "[GOD] Main Workspace",
    status: "idle",
    branch: "ichor/god-main-present",
    worktreePath: "/wt/ws-main/god-main-present",
    expectSettle: false,
    category: "protected",
  })
  addThread({
    threadId: "god-side-present",
    server: "gamma",
    project: "ws-side",
    title: "[GOD] Side Workspace",
    status: "idle",
    branch: "ichor/god-side-present",
    worktreePath: "/wt/ws-side/god-side-present",
    expectSettle: false,
    category: "protected",
  })

  // Ended cleaned quests sharing ws-main and ws-side (reproduces per-quest worktree sweep multiplication).
  const seedEndedQuests = (project: string, count: number, removablePerHost: number) => {
    for (let n = 1; n <= count; n++) {
      const left: LeftOver[] = []
      for (const host of reachableHosts) {
        const wtPath = `/wt/${project}/q${n}-${host}`
        const isRemovable = n <= removablePerHost
        const protectWhy = n === removablePerHost + 1 && host === "alpha"
          ? "has uncommitted changes"
          : n === removablePerHost + 1 && host === "beta"
            ? "commit is not on origin"
            : n === removablePerHost + 1 && host === "gamma"
              ? "worktree is locked"
              : undefined
        left.push({
          kind: "worktree",
          server: host,
          path: wtPath,
          why: protectWhy ?? "leftover folder",
          final: Boolean(protectWhy),
        })
        if (isRemovable || protectWhy) {
          worktrees.push({
            server: host,
            project,
            questN: n,
            kind: "quest",
            branch: `ichor/q${n}-1-${host}`,
            path: wtPath,
            removed: false,
            expectRemove: isRemovable,
            protectWhy,
          })
        }
      }

      // Add one eligible ended-quest leftover thread on Q1 (alpha) and Q2 (beta) in ws-main, and Q1 (gamma) in ws-side.
      const hostForThread = project === "ws-main"
        ? (n === 1 ? "alpha" : n === 2 ? "beta" : undefined)
        : (n === 1 ? "gamma" : undefined)
      if (hostForThread) {
        const tid = `ended-${project}-q${n}-${hostForThread}`
        const branch = `ichor/q${n}-left-${hostForThread}`
        left.push({ kind: "thread", server: hostForThread, thread: tid, title: `[Q${n}][T1][BUILDER] Done`, why: "retry" })
        addThread({
          threadId: tid,
          server: hostForThread,
          project,
          title: `[Q${n}][T1][BUILDER] Done`,
          status: "completed",
          branch,
          worktreePath: `/wt/${project}/${tid}`,
          expectSettle: true,
          category: "eligible",
        })
      }

      save("quest", {
        id: `${project}-q${n}`,
        project,
        n,
        title: `Ended Quest ${n}`,
        goal: `Delivered work ${n}`,
        state: "delivered",
        round: 1,
        at: oldMs,
        ended: oldMs + 60_000,
        cleaned: true,
        cleanup: { tries: 1, at: oldMs + 120_000, left },
      } as Kept)
    }
  }

  seedEndedQuests("ws-main", spec.endedMain, 4)
  seedEndedQuests("ws-side", spec.endedSide, 3)

  // Open quest in ws-main (Q = endedMain + 1) and ws-side (Q = endedSide + 1), plus uncleaned ended quest in ws-main.
  const openMainN = spec.endedMain + 1
  const uncleanedMainN = spec.endedMain + 2
  const openSideN = spec.endedSide + 1

  openAndUncleanedQuestKeys.add(`ws-main:${openMainN}`)
  openAndUncleanedQuestKeys.add(`ws-main:${uncleanedMainN}`)
  openAndUncleanedQuestKeys.add(`ws-side:${openSideN}`)

  const openMainQuest: Kept = {
    id: `ws-main-q${openMainN}`,
    project: "ws-main",
    n: openMainN,
    title: "Active Main Quest",
    goal: "Ongoing work",
    state: "working",
    round: 1,
    at: oldMs,
  }
  const openSideQuest: Kept = {
    id: `ws-side-q${openSideN}`,
    project: "ws-side",
    n: openSideN,
    title: "Active Side Quest",
    goal: "Ongoing side work",
    state: "working",
    round: 1,
    at: oldMs,
  }
  save("quest", openMainQuest)
  save("quest", openSideQuest)
  save("quest", {
    id: `ws-main-q${uncleanedMainN}`,
    project: "ws-main",
    n: uncleanedMainN,
    title: "Uncleaned Ended Quest",
    goal: "Still cleaning",
    state: "delivered",
    round: 1,
    at: oldMs,
    ended: oldMs + 60_000,
    cleaned: false,
  } as Kept)

  // Protected folders for open and uncleaned quests (must never be targeted or removed).
  worktrees.push({
    server: "alpha",
    project: "ws-main",
    questN: openMainN,
    kind: "quest",
    branch: `ichor/q${openMainN}-active-alpha`,
    path: `/wt/ws-main/q${openMainN}-active`,
    removed: false,
    expectRemove: false,
    protectWhy: "open quest",
  })
  worktrees.push({
    server: "beta",
    project: "ws-main",
    questN: uncleanedMainN,
    kind: "quest",
    branch: `ichor/q${uncleanedMainN}-uncleaned-beta`,
    path: `/wt/ws-main/q${uncleanedMainN}-uncleaned`,
    removed: false,
    expectRemove: false,
    protectWhy: "uncleaned quest",
  })

  // Removable old care folders and one protected active/kept care folder per workspace.
  for (const project of ["ws-main", "ws-side"] as const) {
    for (const host of reachableHosts) {
      worktrees.push({
        server: host,
        project,
        kind: "other",
        branch: `ichor/care-old-${project}-${host}`,
        path: `/wt/${project}/care-old-${host}`,
        removed: false,
        expectRemove: true,
      })
    }
    worktrees.push({
      server: "alpha",
      project,
      kind: "other",
      branch: `ichor/care-protected-${project}`,
      path: `/wt/${project}/care-protected-alpha`,
      removed: false,
      expectRemove: false,
      protectWhy: "referenced by active/personal thread",
    })
  }

  let taskCounter = 1
  const addCompletedTask = (
    quest: Kept,
    server: string,
    suffix: string,
    opts: {
      expectSettle: boolean
      category: SimThread["category"]
      dirty?: boolean
      status?: string
      parked?: boolean
      running?: boolean
      kept?: boolean
      updatedAt?: string
    },
  ) => {
    const n = taskCounter++
    const tid = `task-${quest.project}-q${quest.n}-${n}-${suffix}`
    const branch = `ichor/q${quest.n}-${n}-${suffix}`
    const title = `[Q${quest.n}][T${n}][BUILDER] ${suffix}`
    addThread({
      threadId: tid,
      server,
      project: quest.project,
      title,
      status: opts.status ?? (opts.running ? "running" : "completed"),
      branch,
      worktreePath: `/wt/${quest.project}/${tid}`,
      dirty: opts.dirty,
      expectSettle: opts.expectSettle,
      category: opts.category,
      updatedAt: opts.updatedAt,
    })
    const task: KeptTask = {
      id: tid,
      n,
      quest: quest.id,
      title: `Task ${n}`,
      brief: `Work ${n}`,
      state: opts.running ? "running" : "done",
      tries: 1,
      after: [],
      run: {
        server,
        thread: tid,
        branch,
        started: oldMs,
        ...(opts.running ? {} : { ended: oldMs + 30_000 }),
        model: "a/b:low",
        link: "",
      },
      ...(opts.running ? {} : { commit: COMMIT_SHA, proved: COMMIT_SHA }),
      ...(opts.parked ? { parked: { thread: tid, branch, from: server } } : {}),
    }
    save("task", task)
    return tid
  }

  // Eligible completed saved tasks across reachable hosts
  addCompletedTask(openMainQuest, "alpha", "ok1", { expectSettle: true, category: "eligible" })
  addCompletedTask(openMainQuest, "alpha", "ok2", { expectSettle: true, category: "eligible" })
  addCompletedTask(openMainQuest, "alpha", "ok3", { expectSettle: true, category: "eligible" })
  addCompletedTask(openMainQuest, "beta", "ok4", { expectSettle: true, category: "eligible" })
  addCompletedTask(openMainQuest, "beta", "ok5", { expectSettle: true, category: "eligible" })
  addCompletedTask(openSideQuest, "gamma", "ok6", { expectSettle: true, category: "eligible" })
  addCompletedTask(openSideQuest, "gamma", "ok7", { expectSettle: true, category: "eligible" })

  // Eligible-looking tasks on inaccessible worker `away` (must remain untouched)
  addCompletedTask(openMainQuest, inaccessibleHost, "away1", { expectSettle: false, category: "inaccessible" })
  addCompletedTask(openMainQuest, inaccessibleHost, "away2", { expectSettle: false, category: "inaccessible" })

  // Protected / active tasks on reachable hosts (must remain untouched)
  addCompletedTask(openMainQuest, "alpha", "running", { expectSettle: false, category: "active", running: true, updatedAt: recentIso })
  addCompletedTask(openMainQuest, "beta", "parked", { expectSettle: false, category: "protected", parked: true })
  addCompletedTask(openMainQuest, "alpha", "dirty", { expectSettle: false, category: "protected", dirty: true })
  const keptThreadId = addCompletedTask(openSideQuest, "gamma", "kept", { expectSettle: false, category: "protected", kept: true })

  // Thread of uncleaned ended quest (must remain untouched)
  addThread({
    threadId: `uncleaned-q${uncleanedMainN}-beta`,
    server: "beta",
    project: "ws-main",
    title: `[Q${uncleanedMainN}][T1][BUILDER] Uncleaned`,
    status: "completed",
    branch: `ichor/q${uncleanedMainN}-1-beta`,
    worktreePath: `/wt/ws-main/uncleaned-q${uncleanedMainN}`,
    expectSettle: false,
    category: "protected",
  })
  save("task", {
    id: `uncleaned-q${uncleanedMainN}-beta`,
    n: 1,
    quest: `ws-main-q${uncleanedMainN}`,
    title: "Uncleaned task",
    brief: "Uncleaned",
    state: "done",
    tries: 1,
    after: [],
    run: {
      server: "beta",
      thread: `uncleaned-q${uncleanedMainN}-beta`,
      branch: `ichor/q${uncleanedMainN}-1-beta`,
      started: oldMs,
      ended: oldMs + 30_000,
      model: "a/b:low",
      link: "",
    },
    commit: COMMIT_SHA,
    proved: COMMIT_SHA,
  } as KeptTask)

  // Finished care routine threads (eligible)
  for (const [project, host] of [["ws-main", "alpha"], ["ws-main", "beta"], ["ws-side", "gamma"]] as const) {
    const tid = `care-done-${project}-${host}`
    const branch = `ichor/care-done-${project}-${host}`
    addThread({
      threadId: tid,
      server: host,
      project,
      title: `[CARE] Tidy ${project}`,
      status: "completed",
      branch,
      worktreePath: `/wt/${project}/${tid}`,
      expectSettle: true,
      category: "eligible",
    })
    save("routine", {
      id: `hist-${tid}`,
      project,
      kind: "tidy",
      state: "done",
      at: oldMs,
      ended: oldMs + 30_000,
      run: { server: host, thread: tid, branch, started: oldMs, ended: oldMs + 30_000, model: "a/b:low", link: "" },
    })
  }

  // Personal threads (must never be settled in automatic scheduled passes) + one referencing protected care branch
  for (const project of ["ws-main", "ws-side"] as const) {
    for (const host of reachableHosts) {
      addThread({
        threadId: `personal-${project}-${host}`,
        server: host,
        project,
        title: `Private notes ${project} ${host}`,
        status: "completed",
        branch: host === "alpha" ? `ichor/care-protected-${project}` : "main",
        worktreePath: null,
        expectSettle: false,
        category: "personal",
      })
    }
  }

  // Already-settled threads across hosts and workspaces
  const seedSettled = (project: string, perHost: number) => {
    for (const host of reachableHosts) {
      for (let i = 1; i <= perHost; i++) {
        addThread({
          threadId: `settled-${project}-${host}-${i}`,
          server: host,
          project,
          title: i % 3 === 0 ? `Old personal ${i}` : `[Q${((i - 1) % 5) + 1}][T1][BUILDER] Historical ${i}`,
          status: "completed",
          settled: true,
          branch: i % 3 === 0 ? "main" : `ichor/q${((i - 1) % 5) + 1}-hist-${i}`,
          worktreePath: null,
          expectSettle: false,
          category: "settled",
        })
      }
    }
  }
  seedSettled("ws-main", spec.settledPerHostMain)
  seedSettled("ws-side", spec.settledPerHostSide)

  // Save the 30-minute threads schedule (with Memory and Learn paused so only Clear away threads runs).
  schedules.ensureDefaults(slot - 1_000)
  schedules.setSchedule({ id: "memory", on: false }, slot - 1_000)
  schedules.setSchedule({ id: "learn", on: false }, slot - 1_000)
  schedules.setSchedule({
    id: "threads",
    on: true,
    tz: "UTC",
    when: { days: [0, 1, 2, 3, 4, 5, 6], every: 30 },
  }, slot - 1_000)
  const savedSched = get("schedule", "threads")!
  save("schedule", { ...savedSched, keep: [keptThreadId] })

  const sizes: FixtureSizes = {
    hostsTotal: reachableHosts.length + 1,
    hostsReachable: reachableHosts.length,
    hostsInaccessible: 1,
    workspaces: projects.length,
    endedQuests: spec.endedMain + spec.endedSide,
    threadsTotal: threads.length,
    threadsEligible: threads.filter(t => t.category === "eligible").length,
    threadsAlreadySettled: threads.filter(t => t.category === "settled").length,
    threadsActiveOrProtected: threads.filter(t => t.category === "active" || t.category === "protected").length,
    threadsPersonal: threads.filter(t => t.category === "personal").length,
    threadsOnInaccessible: threads.filter(t => t.category === "inaccessible").length,
    foldersRemovable: worktrees.filter(w => w.expectRemove).length,
    foldersProtected: worktrees.filter(w => !w.expectRemove).length,
    injectedInterruptions: spec.interruptPhases,
  }

  return {
    slot,
    sizes,
    threads,
    worktrees,
    expectedSettled: threads.filter(t => t.expectSettle).map(t => t.threadId).sort(),
    expectedRemoved: worktrees.filter(w => w.expectRemove).map(w => w.path).sort(),
    openAndUncleanedQuestKeys,
  }
}

function parseLines(text: string | undefined): Set<string> {
  const out = new Set<string>()
  if (!text) return out
  for (const raw of text.split(/[\r\n]+/)) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    out.add(trimmed)
    out.add(trimmed.replace(/^refs\/heads\//, ""))
  }
  return out
}

function parseQuestNumbers(env: Record<string, string>): Set<number> {
  const nums = new Set<number>()
  for (const field of [env.QN, env.QNS, env.QUESTS]) {
    if (!field) continue
    for (const part of field.split(/[\s,]+/)) {
      const n = Number(part.trim())
      if (Number.isInteger(n) && n > 0) nums.add(n)
    }
  }
  return nums
}

async function runSample(spec: WorkloadSpec, sample: number): Promise<SampleMetrics> {
  const fixture = buildFixture(spec)
  const sim = new SimClock(fixture.slot)

  // Ensure scheduleHooks uses the real clearThreads entry point with the simulated clock's `now`.
  const originalClearThreads = schedules.scheduleHooks.clearThreads
  schedules.scheduleHooks.clearThreads = (r: Routine, paused?: () => boolean) => clearThreads(r, { now: sim.now, paused })

  let listCalls = 0
  let detailCalls = 0
  let worktreeScripts = 0
  let safetyScripts = 0
  let sqliteScripts = 0
  let settleCalls = 0

  const seenListKeys = new Set<string>()
  const seenDetailKeys = new Set<string>()
  const seenWorktreeKeys = new Set<string>()
  const seenSettleKeys = new Set<string>()

  let replayedLists = 0
  let replayedDetails = 0
  let replayedWorktrees = 0
  let duplicateSettles = 0

  // Track keys completed in earlier attempts before an interruption to measure cross-restart replay.
  let currentAttemptId = ""
  const completedKeysBeforeCurrentAttempt = new Set<string>()
  const keysInCurrentAttempt = new Set<string>()
  let replayedAfterInterrupt = 0

  const syncAttemptBoundary = () => {
    const active = all("routine").find(r => r.kind === "threads" && r.state === "running")
    if (active && active.id !== currentAttemptId) {
      for (const k of keysInCurrentAttempt) completedKeysBeforeCurrentAttempt.add(k)
      keysInCurrentAttempt.clear()
      currentAttemptId = active.id
    }
  }

  const recordKey = (key: string) => {
    syncAttemptBoundary()
    if (completedKeysBeforeCurrentAttempt.has(key)) replayedAfterInterrupt++
    keysInCurrentAttempt.add(key)
  }

  let openOrUncleanedQuestSweeps = 0
  let interruptionsInjected = 0
  const interruptedAttemptIds = new Set<string>()

  const maybeInterrupt = (phase: "list" | "settle" | "worktree") => {
    if (spec.interruptPhases <= 0 || interruptionsInjected >= spec.interruptPhases) return
    const active = all("routine").find(r => r.kind === "threads" && r.state === "running")
    if (!active || interruptedAttemptIds.has(active.id)) return
    const shouldFire =
      (interruptionsInjected === 0 && phase === "list" && listCalls >= 2)
      || (interruptionsInjected === 1 && phase === "settle" && settleCalls >= 3)
      || (interruptionsInjected === 2 && phase === "worktree" && worktreeScripts >= 1)
    if (!shouldFire) return
    interruptionsInjected++
    interruptedAttemptIds.add(active.id)
    interrupt(active, sim.now, true)
  }

  const ok = (out = "") => ({ ok: true, out, err: "" })
  const fail = (err: string) => ({ ok: false, out: "", err })

  const threadById = new Map(fixture.threads.map(t => [`${t.server}:${t.threadId}`, t]))

  byAgent.run = async (s, script, env) => {
    syncAttemptBoundary()

    // Inaccessible worker fails deterministically after simulated timeout/connect latency.
    if (s.id === "away") {
      if (script.includes("thread list")) listCalls++
      else if (script.includes("thread show")) detailCalls++
      else if (env.SQL) sqliteScripts++
      else if (env.MODE || script.includes("worktree remove")) worktreeScripts++
      await sim.wait(LATENCY_MS.unreachable)
      return fail("ssh: connect to host away.invalid: connection timed out")
    }

    // 1. t3 thread list (by project id or T3 project id)
    if (script.includes("thread list")) {
      listCalls++
      const proj = env.ID ?? (env.PROJ?.startsWith("t3-") ? env.PROJ.slice(3) : env.PROJ) ?? ""
      const key = `list:${s.id}:${proj}`
      if (seenListKeys.has(key)) replayedLists++
      seenListKeys.add(key)
      recordKey(key)
      await sim.wait(LATENCY_MS.list)
      maybeInterrupt("list")
      const rows = fixture.threads
        .filter(t => t.server === s.id && t.project === proj)
        .map(({ server: _s, project: _p, branch: _b, worktreePath: _w, dirty: _d, expectSettle: _e, category: _c, ...listed }) => listed)
      return ok(JSON.stringify(rows))
    }

    // 2. t3 thread show
    if (script.includes("thread show")) {
      detailCalls++
      const tid = env.ID ?? ""
      const key = `detail:${s.id}:${tid}`
      if (seenDetailKeys.has(key)) replayedDetails++
      seenDetailKeys.add(key)
      recordKey(key)
      await sim.wait(LATENCY_MS.detail)
      const t = threadById.get(`${s.id}:${tid}`)
      if (!t) return fail(`Thread ${tid} was not found`)
      return ok(JSON.stringify({
        thread: {
          threadId: t.threadId,
          projectId: t.projectId,
          title: t.title,
          status: t.status,
          settled: Boolean(t.settled),
          createdAt: t.createdAt,
          updatedAt: t.updatedAt,
          branch: t.branch,
          worktreePath: t.worktreePath,
        },
      }))
    }

    // 3. t3 thread settle
    if (script.includes("thread settle")) {
      settleCalls++
      const tid = env.ID ?? ""
      const key = `settle:${s.id}:${tid}`
      if (seenSettleKeys.has(key)) duplicateSettles++
      seenSettleKeys.add(key)
      recordKey(key)
      await sim.wait(LATENCY_MS.settle)
      const t = threadById.get(`${s.id}:${tid}`)
      if (!t) return fail(`Thread ${tid} was not found`)
      t.settled = true
      maybeInterrupt("settle")
      return ok()
    }

    // 4. t3 thread unsettle
    if (script.includes("thread unsettle")) {
      const tid = env.ID ?? ""
      await sim.wait(LATENCY_MS.unsettle)
      const t = threadById.get(`${s.id}:${tid}`)
      if (!t) return fail(`Thread ${tid} was not found`)
      t.settled = false
      return ok()
    }

    // 5. checkSavedThread (read-only Git safety script)
    if (script.includes("@saved") && env.BRANCH) {
      safetyScripts++
      const key = `safety:${s.id}:${env.ID}:${env.BRANCH}`
      recordKey(key)
      await sim.wait(LATENCY_MS.safety)
      const match = fixture.threads.find(t => t.server === s.id && t.project === env.ID && t.branch === env.BRANCH)
      if (match?.dirty) return fail("has uncommitted changes")
      return ok("@saved\n")
    }

    // 6. LIST_PROJECTS_SCRIPT (read-only SQLite project list)
    if (env.SQL) {
      sqliteScripts++
      const key = `sqlite:${s.id}`
      recordKey(key)
      await sim.wait(LATENCY_MS.sqlite)
      return ok('@projects [{"id":"t3-ws-main","dir":"/ws-main"},{"id":"t3-ws-side","dir":"/ws-side"}]\n')
    }

    // 7. WORKTREE_SCRIPT (single-quest, multi-quest, other, or combined mode)
    if (env.MODE || script.includes("worktree remove")) {
      worktreeScripts++
      const project = env.ID ?? ""
      const mode = env.MODE ?? "all"
      const qns = parseQuestNumbers(env)
      const protectedBranches = new Set([...parseLines(env.UNSETTLED), ...parseLines(env.KEEP)])

      for (const qn of qns) {
        if (fixture.openAndUncleanedQuestKeys.has(`${project}:${qn}`)) openOrUncleanedQuestSweeps++
      }

      const key = `worktree:${s.id}:${project}:${mode}:${[...qns].sort((a, b) => a - b).join(",")}`
      if (seenWorktreeKeys.has(key)) replayedWorktrees++
      seenWorktreeKeys.add(key)
      recordKey(key)

      await sim.wait(LATENCY_MS.worktree)

      const lines: string[] = []
      for (const wt of fixture.worktrees) {
        if (wt.server !== s.id || wt.project !== project || wt.removed) continue
        const matchesQuest = (mode === "quest" || mode === "quests" || mode === "all")
          && wt.kind === "quest"
          && (qns.size === 0 ? mode === "all" : (wt.questN !== undefined && qns.has(wt.questN)))
        const matchesOther = (mode === "other" || mode === "all") && wt.kind === "other"
        if (!matchesQuest && !matchesOther) continue

        if (protectedBranches.has(wt.branch)) {
          if (wt.kind === "quest") lines.push(`@retry its thread is not settled\t${wt.path}`)
          continue
        }
        if (wt.protectWhy) {
          lines.push(`@kept ${wt.protectWhy}\t${wt.path}`)
          continue
        }
        wt.removed = true
        lines.push(`@removed ${wt.branch}\t${wt.path}`)
      }
      lines.push("@done")
      maybeInterrupt("worktree")
      return ok(lines.join("\n") + "\n")
    }

    throw new Error(`Unexpected worker command on ${s.id}: ${script.slice(0, 80)}`)
  }

  const wallStart = performance.now()
  try {
    // Drive the real scheduler entry point. Also fire a concurrent overlapping look() on the same slot.
    await Promise.all([schedules.look(sim.now), schedules.look(sim.now)])

    // For interrupted workloads, advance the simulated clock to each recovery's retryAt and resume until done.
    for (let step = 0; step < 12; step++) {
      const threadRoutines = all("routine").filter(r => r.kind === "threads")
      const done = threadRoutines.some(r => r.slot === fixture.slot && r.state === "done")
      if (done) break
      const latestInterrupted = threadRoutines
        .filter(r => r.slot === fixture.slot && r.state === "interrupted")
        .sort((a, b) => b.at - a.at)[0]
      if (!latestInterrupted) break
      const nextAt = Math.max(sim.now + 10_000, latestInterrupted.retryAt ?? (sim.now + 10_000))
      sim.advanceTo(nextAt)
      await Promise.all([schedules.look(sim.now), schedules.look(sim.now)])
    }

    // Confirm a post-completion tick in the same slot does not replay completed work.
    await schedules.look(sim.now + 1_000)
  } finally {
    byAgent.run = undefined
    schedules.scheduleHooks.clearThreads = originalClearThreads
  }
  const wallMs = performance.now() - wallStart

  const threadRoutines = all("routine").filter(r => r.kind === "threads" && r.slot === fixture.slot)
  const interruptedRecords = threadRoutines.filter(r => r.state === "interrupted").length
  const completedRecords = threadRoutines.filter(r => r.state === "done").length
  const settledIds = fixture.threads.filter(t => t.category !== "settled" && t.settled).map(t => t.threadId).sort()
  const removedFolders = fixture.worktrees.filter(w => w.removed).map(w => w.path).sort()

  const safetyViolations: string[] = []
  for (const t of fixture.threads) {
    if (!t.expectSettle && t.category !== "settled" && t.settled) {
      safetyViolations.push(`Settled protected ${t.category} thread ${t.threadId} on ${t.server}`)
    }
  }
  for (const w of fixture.worktrees) {
    if (!w.expectRemove && w.removed) {
      safetyViolations.push(`Removed protected folder ${w.path} (${w.protectWhy ?? "protected"})`)
    }
  }
  if (openOrUncleanedQuestSweeps > 0) {
    safetyViolations.push(`Targeted open or uncleaned quest in ${openOrUncleanedQuestSweeps} worktree sweep(s)`)
  }

  const simMs = sim.now - fixture.slot
  const scriptCalls = worktreeScripts + safetyScripts + sqliteScripts
  const replayedWork = replayedLists + replayedDetails + replayedWorktrees + duplicateSettles

  return {
    sample,
    wallMs,
    simMs,
    slotDelayMs: simMs,
    listCalls,
    detailCalls,
    scriptCalls,
    worktreeScripts,
    safetyScripts,
    sqliteScripts,
    settleCalls,
    peakConcurrency: sim.peakConcurrency,
    replayedWork,
    replayedLists,
    replayedDetails,
    replayedWorktrees,
    duplicateSettles,
    replayedAfterInterrupt,
    settledIds,
    removedFolders,
    settledCount: settledIds.length,
    removedFoldersCount: removedFolders.length,
    interruptedRecords,
    completedRecords,
    totalRecords: threadRoutines.length,
    protectedThreadsUntouched: fixture.threads.filter(t => (t.category === "active" || t.category === "protected") && !t.settled).length,
    personalThreadsUntouched: fixture.threads.filter(t => t.category === "personal" && !t.settled).length,
    inaccessibleThreadsUntouched: fixture.threads.filter(t => t.category === "inaccessible" && !t.settled).length,
    protectedFoldersUntouched: fixture.worktrees.filter(w => !w.expectRemove && !w.removed).length,
    openOrUncleanedQuestSweeps,
    safetyViolations,
  }
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
}

const fmtMs = (ms: number) => `${ms.toFixed(1)}ms`
const fmtSim = (ms: number) => `${(ms / 60_000).toFixed(2)}m (${Math.round(ms)}ms)`

const WORKLOADS: readonly WorkloadSpec[] = [
  {
    // Matches the Dec 27 live scale: 16 ended quests with leftovers and ~120 settled/protected threads per host on ws-main.
    name: "steady-multi-host",
    endedMain: 16,
    endedSide: 8,
    settledPerHostMain: 112,
    settledPerHostSide: 16,
    interruptPhases: 0,
  },
  {
    name: "interrupted-backlog",
    endedMain: 16,
    endedSide: 8,
    settledPerHostMain: 40,
    settledPerHostSide: 12,
    interruptPhases: 3,
  },
]

const suiteWallStart = performance.now()
const results: { spec: WorkloadSpec; sizes: FixtureSizes; expectedSettled: string[]; expectedRemoved: string[]; samples: SampleMetrics[] }[] = []

for (const spec of WORKLOADS) {
  const ref = buildFixture(spec)
  const samples: SampleMetrics[] = []
  for (let i = 1; i <= SAMPLES; i++) {
    samples.push(await runSample(spec, i))
  }
  results.push({ spec, sizes: ref.sizes, expectedSettled: ref.expectedSettled, expectedRemoved: ref.expectedRemoved, samples })
}

const totalSuiteWallMs = performance.now() - suiteWallStart
const totalSuiteSimMs = results.reduce((acc, r) => acc + r.samples.reduce((s, x) => s + x.simMs, 0), 0)

// --- Emit all comparable metrics BEFORE assertions ---
console.log("=== Thread Cleanup Benchmark (Simulated Latency Clock vs Measured Wall Time) ===")
console.log(`samples_per_workload=${SAMPLES} cadence_ms=${CADENCE_MS} latencies_ms=${JSON.stringify(LATENCY_MS)}`)

for (const { spec, sizes, samples } of results) {
  console.log(`\n[workload: ${spec.name}]`)
  console.log(
    `fixture: hosts=${sizes.hostsTotal} (reachable=${sizes.hostsReachable}, inaccessible=${sizes.hostsInaccessible}) `
    + `workspaces=${sizes.workspaces} ended_quests=${sizes.endedQuests} `
    + `threads=${sizes.threadsTotal} (eligible=${sizes.threadsEligible}, settled=${sizes.threadsAlreadySettled}, `
    + `active_or_protected=${sizes.threadsActiveOrProtected}, personal=${sizes.threadsPersonal}, away=${sizes.threadsOnInaccessible}) `
    + `folders=(removable=${sizes.foldersRemovable}, protected=${sizes.foldersProtected}) `
    + `injected_interruptions=${sizes.injectedInterruptions}`,
  )
  for (const s of samples) {
    console.log(
      `  sample ${s.sample}: wall=${fmtMs(s.wallMs)} sim=${fmtSim(s.simMs)} slot_delay=${fmtSim(s.slotDelayMs)} `
      + `list=${s.listCalls} detail=${s.detailCalls} script=${s.scriptCalls} `
      + `(worktree=${s.worktreeScripts}, safety=${s.safetyScripts}, sqlite=${s.sqliteScripts}) `
      + `settle=${s.settleCalls} peak_concurrency=${s.peakConcurrency} `
      + `replayed=${s.replayedWork} (list=${s.replayedLists}, detail=${s.replayedDetails}, wt=${s.replayedWorktrees}, dup_settle=${s.duplicateSettles}, after_interrupt=${s.replayedAfterInterrupt}) `
      + `outcomes=(settled=${s.settledCount}, folders_removed=${s.removedFoldersCount}, done=${s.completedRecords}, interrupted=${s.interruptedRecords}, total_records=${s.totalRecords}) `
      + `safety=(protected_threads=${s.protectedThreadsUntouched}, personal=${s.personalThreadsUntouched}, away=${s.inaccessibleThreadsUntouched}, protected_folders=${s.protectedFoldersUntouched}, violations=${s.safetyViolations.length})`,
    )
  }
  console.log(
    `  medians: wall=${fmtMs(median(samples.map(s => s.wallMs)))} `
    + `sim=${fmtSim(median(samples.map(s => s.simMs)))} `
    + `slot_delay=${fmtSim(median(samples.map(s => s.slotDelayMs)))} `
    + `list=${median(samples.map(s => s.listCalls))} `
    + `detail=${median(samples.map(s => s.detailCalls))} `
    + `script=${median(samples.map(s => s.scriptCalls))} `
    + `worktree=${median(samples.map(s => s.worktreeScripts))} `
    + `peak_concurrency=${median(samples.map(s => s.peakConcurrency))} `
    + `replayed=${median(samples.map(s => s.replayedWork))} `
    + `after_interrupt=${median(samples.map(s => s.replayedAfterInterrupt))}`,
  )
}

console.log(`\ntotal_elapsed: wall=${fmtMs(totalSuiteWallMs)} sim=${fmtSim(totalSuiteSimMs)}`)

// --- Assertions (deterministic counts, outcomes, and simulated cadence only; no wall-clock thresholds) ---
const failures: string[] = []
const check = (cond: unknown, msg: string) => {
  if (!cond) failures.push(msg)
}

for (const { spec, sizes, expectedSettled, expectedRemoved, samples } of results) {
  const first = samples[0]!
  for (const s of samples) {
    check(s.safetyViolations.length === 0, `${spec.name} sample ${s.sample}: safety violations: ${s.safetyViolations.join("; ")}`)
    check(
      JSON.stringify(s.settledIds) === JSON.stringify(expectedSettled),
      `${spec.name} sample ${s.sample}: settled threads mismatch (got ${s.settledIds.length}, expected ${expectedSettled.length})`,
    )
    check(
      JSON.stringify(s.removedFolders) === JSON.stringify(expectedRemoved),
      `${spec.name} sample ${s.sample}: removed folders mismatch (got ${s.removedFolders.length}, expected ${expectedRemoved.length})`,
    )
    check(
      JSON.stringify(s.settledIds) === JSON.stringify(first.settledIds)
      && JSON.stringify(s.removedFolders) === JSON.stringify(first.removedFolders),
      `${spec.name} sample ${s.sample}: outcomes differed from sample 1`,
    )
    check(s.completedRecords === 1, `${spec.name} sample ${s.sample}: expected 1 completed record, got ${s.completedRecords}`)
    check(s.interruptedRecords === spec.interruptPhases, `${spec.name} sample ${s.sample}: expected ${spec.interruptPhases} interrupted records, got ${s.interruptedRecords}`)
    check(s.duplicateSettles === 0, `${spec.name} sample ${s.sample}: duplicate thread settlements (${s.duplicateSettles})`)
    check(s.protectedThreadsUntouched === sizes.threadsActiveOrProtected, `${spec.name} sample ${s.sample}: active/protected threads altered`)
    check(s.personalThreadsUntouched === sizes.threadsPersonal, `${spec.name} sample ${s.sample}: personal threads altered`)
    check(s.inaccessibleThreadsUntouched === sizes.threadsOnInaccessible, `${spec.name} sample ${s.sample}: inaccessible host threads altered`)
    check(s.protectedFoldersUntouched === sizes.foldersProtected, `${spec.name} sample ${s.sample}: protected folders altered`)
  }

  const medSim = median(samples.map(s => s.simMs))
  const maxSim = Math.max(...samples.map(s => s.simMs))
  const medSlotDelay = median(samples.map(s => s.slotDelayMs))
  const medList = median(samples.map(s => s.listCalls))
  const medDetail = median(samples.map(s => s.detailCalls))
  const medWorktree = median(samples.map(s => s.worktreeScripts))
  const medAfterInterrupt = median(samples.map(s => s.replayedAfterInterrupt))

  // Cadence: must complete within the simulated 30-minute interval.
  check(medSim < CADENCE_MS, `${spec.name}: median simulated time ${fmtSim(medSim)} exceeded 30-minute cadence`)
  check(maxSim < CADENCE_MS, `${spec.name}: max simulated time ${fmtSim(maxSim)} exceeded 30-minute cadence`)
  check(medSlotDelay < CADENCE_MS, `${spec.name}: median slot delay ${fmtSim(medSlotDelay)} exceeded 30-minute cadence`)

  // Bounded work: inspections and worktree sweeps must not multiply by the number of ended quests.
  const maxWorktreeScripts = sizes.hostsReachable * sizes.workspaces * 4 + spec.interruptPhases * sizes.hostsReachable
  const maxListCalls = sizes.hostsReachable * (sizes.workspaces * 4 + sizes.threadsEligible + 4) + spec.interruptPhases * sizes.hostsReachable * sizes.workspaces
  const maxDetailCalls = sizes.threadsTotal * 3

  check(
    medWorktree <= maxWorktreeScripts,
    `${spec.name}: worktree script count ${medWorktree} exceeded bounded limit ${maxWorktreeScripts} (ended_quests=${sizes.endedQuests})`,
  )
  check(
    medList <= maxListCalls,
    `${spec.name}: list call count ${medList} exceeded bounded limit ${maxListCalls} (ended_quests=${sizes.endedQuests})`,
  )
  check(
    medDetail <= maxDetailCalls,
    `${spec.name}: detail call count ${medDetail} exceeded bounded limit ${maxDetailCalls} (threads=${sizes.threadsTotal})`,
  )

  if (spec.interruptPhases > 0) {
    const maxReplayAfterInterrupt = sizes.hostsReachable * sizes.workspaces * 6
    check(
      medAfterInterrupt <= maxReplayAfterInterrupt,
      `${spec.name}: replayed work after interruptions (${medAfterInterrupt}) exceeded bounded limit ${maxReplayAfterInterrupt}`,
    )
  }
}

assert.equal(failures.length, 0, `Thread cleanup benchmark assertions failed:\n- ${failures.join("\n- ")}`)
console.log("\nThread cleanup benchmark passed: deterministic simulated cadence, bounded work, replay control, and safety invariants verified.")
