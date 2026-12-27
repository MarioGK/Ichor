/**
 * Fast unit tests for pure thread classification, quietness checks, God/quest protection,
 * Schedule.keep merging, quest.cleanup.left pruning, SQLite project parsing, and concurrency pooling.
 */
import type { Kept, KeptTask } from "../../src/quests.ts"
import type { Listed } from "../../src/t3.ts"
import {
  checkQuiet,
  chooseIchorThread,
  classifyThreads,
  collectStoreThreads,
  DAY_MS,
  isIchorTitle,
  mergeKeep,
  MIN_AGE_MS,
  parseSqliteProjects,
  poolLimit,
  protectedGodIds,
  pruneQuestCleanupLeft,
  questNumberFromThread,
} from "../../src/threads.ts"
import type { LeftOver, Project, Routine } from "../../src/types.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const NOW = Date.parse("2026-05-01T12:00:00Z")
const OLD_ISO = new Date(NOW - 2 * 3_600_000).toISOString()
const YOUNG_ISO = new Date(NOW - 10 * 60_000).toISOString()
const VERY_OLD_ISO = new Date(NOW - 10 * DAY_MS).toISOString()

const baseModels: Project["models"] = {
  god: "a/b:low",
  leader: "a/b:low",
  party: "a/b:low",
  judge: "a/b:low",
  helper: "a/b:low",
}

const mkProject = (overrides: Partial<Project> = {}): Project => ({
  id: "p1",
  name: "Ichor",
  url: "https://example.invalid/ichor.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "alone",
  models: baseModels,
  ...overrides,
})

const mkThread = (overrides: Partial<Listed> = {}): Listed => ({
  threadId: "thr-1",
  title: "[Q1][T1][BUILDER] Task",
  status: "completed",
  link: "t3://t/thr-1",
  createdAt: OLD_ISO,
  updatedAt: OLD_ISO,
  settled: false,
  snoozed: false,
  pinned: false,
  blockedOnThreadWait: false,
  pendingBackgroundTasks: [],
  waitingForInput: false,
  parentThreadId: null,
  ...overrides,
})

// 1. Title and quest number extraction
need(isIchorTitle("[Q1][T1][BUILDER] Build"), "Should match [Q1]")
need(isIchorTitle("[Q42][ANGEL R1] Judge"), "Should match [Q42]")
need(isIchorTitle("[GOD] Ichor"), "Should match [GOD]")
need(isIchorTitle("[CARE] Ichor: Tidy up"), "Should match [CARE]")
need(!isIchorTitle("Fix login bug"), "Plain title must not match")
need(!isIchorTitle("[Q] missing number"), "[Q] without digits must not match")
need(questNumberFromThread("[Q10][T1] Foo") === 10, "Extract Q10 from title")
need(questNumberFromThread("Child", "ichor/q7-1-abc") === 7, "Extract Q7 from branch")
need(questNumberFromThread("Owner thread", "main") === undefined, "Non-quest returns undefined")

// 2. classifyThreads: store IDs, lost starts ([Q/GOD/CARE] + ichor/), owner lookalikes, child & grandchild chains, unknown branches
{
  const list: Listed[] = [
    mkThread({ threadId: "t-known", title: "Anything" }),
    mkThread({ threadId: "t-lost", title: "[Q5][T1][BUILDER] Lost start" }),
    mkThread({ threadId: "t-owner-lookalike", title: "[Q5] Owner notes" }),
    mkThread({ threadId: "t-unknown-lost", title: "[CARE] Maybe lost" }),
    mkThread({ threadId: "t-owner", title: "My own thread" }),
    mkThread({ threadId: "t-child-of-known", title: "Subagent", parentThreadId: "t-known" }),
    mkThread({ threadId: "t-grandchild-of-lost", title: "Sub-subagent", parentThreadId: "t-child-of-lost" }),
    mkThread({ threadId: "t-child-of-lost", title: "Subagent", parentThreadId: "t-lost" }),
    mkThread({ threadId: "t-child-of-owner", title: "Owner child", parentThreadId: "t-owner" }),
    mkThread({ threadId: "t-child-of-unknown", title: "Unknown child", parentThreadId: "t-unknown-lost" }),
    mkThread({ threadId: "t-cycle-a", title: "Cycle A", parentThreadId: "t-cycle-b" }),
    mkThread({ threadId: "t-cycle-b", title: "Cycle B", parentThreadId: "t-cycle-a" }),
  ]
  const branches = new Map<string, string | null | undefined>([
    ["t-lost", "ichor/q5-1-xyz"],
    ["t-owner-lookalike", "main"],
    ["t-unknown-lost", undefined],
  ])
  const cls = classifyThreads(list, branches, new Set(["t-known"]))
  need(cls.get("t-known") === "ichor", "Known ID must be ichor")
  need(cls.get("t-lost") === "ichor", "Lost start with ichor/ branch must be ichor")
  need(cls.get("t-owner-lookalike") === "own", "Title [Q5] on non-ichor branch must be own")
  need(cls.get("t-unknown-lost") === "unknown", "Ichor-like title with unknown branch must be unknown")
  need(cls.get("t-owner") === "own", "Plain title must be own")
  need(cls.get("t-child-of-known") === "ichor", "Child of known must be ichor")
  need(cls.get("t-child-of-lost") === "ichor", "Child of lost start must be ichor")
  need(cls.get("t-grandchild-of-lost") === "ichor", "Grandchild of lost start must be ichor")
  need(cls.get("t-child-of-owner") === "own", "Child of owner must be own")
  need(cls.get("t-child-of-unknown") === "unknown", "Child of unknown must be unknown")
  need(cls.get("t-cycle-a") === "own" && cls.get("t-cycle-b") === "own", "Cycle must not hang")
}

// 3. checkQuiet: every status, flag, null/non-zero background tasks, age, snoozed, keep, activeRunIds, unknown fields
{
  const opts = { now: NOW, minAgeMs: MIN_AGE_MS, minUpdatedMs: MIN_AGE_MS, checkSnoozed: false }
  for (const status of ["completed", "idle", "failed", "stopped", "interrupted", "cancelled"]) {
    const t = mkThread({ status })
    need(checkQuiet(t, opts).ok, `Status ${status} should be quiet`)
    need(!checkQuiet(t, { ...opts, activeRunIds: new Set([t.threadId]) }).ok, `${status} with an active run`)
    need(!checkQuiet({ ...t, pendingBackgroundTasks: 1 }, opts).ok, `${status} with work left`)
    need(!checkQuiet({ ...t, updatedAt: YOUNG_ISO }, opts).ok, `${status} changed recently`)
  }
  for (const status of ["running", "starting", "queued", "preparing", "waiting", "weird"]) {
    need(!checkQuiet(mkThread({ status }), opts).ok, `Status ${status} must NOT be quiet`)
  }
  need(!checkQuiet(mkThread({ settled: true }), opts).ok, "Settled must skip")
  need(!checkQuiet(mkThread({ waitingForInput: true }), opts).ok, "waitingForInput must skip")
  need(!checkQuiet(mkThread({ blockedOnThreadWait: true }), opts).ok, "blockedOnThreadWait must skip")
  need(!checkQuiet({ ...mkThread(), pendingRequestCount: 1 }, opts).ok, "pendingRequestCount > 0 must skip")
  need(checkQuiet({ ...mkThread(), pendingRequestCount: 0 }, opts).ok, "pendingRequestCount = 0 is ok")
  need(checkQuiet(mkThread({ pendingBackgroundTasks: [] }), opts).ok, "pendingBackgroundTasks = [] (real T3 shape) must be quiet")
  const nonEmptyBg = checkQuiet(mkThread({ pendingBackgroundTasks: [{ id: "bg-1" }] }), opts)
  need(!nonEmptyBg.ok && !nonEmptyBg.unknown && nonEmptyBg.why === "background tasks are still running", `non-empty pendingBackgroundTasks array must skip as running, got ${JSON.stringify(nonEmptyBg)}`)
  need(checkQuiet(mkThread({ pendingBackgroundTasks: 0 }), opts).ok, "pendingBackgroundTasks = 0 is ok")
  const numBg = checkQuiet(mkThread({ pendingBackgroundTasks: 2 }), opts)
  need(!numBg.ok && !numBg.unknown && numBg.why === "background tasks are still running", `pendingBackgroundTasks > 0 must skip as running, got ${JSON.stringify(numBg)}`)
  need(checkQuiet(mkThread({ pendingBackgroundTasks: null }), opts).ok, "pendingBackgroundTasks = null is ok")
  need(checkQuiet(mkThread({ pendingBackgroundTasks: undefined }), opts).ok, "pendingBackgroundTasks = undefined is ok")
  for (const badBg of ["bogus", {}, -1, Number.NaN] as unknown[]) {
    const r = checkQuiet({ ...mkThread(), pendingBackgroundTasks: badBg }, opts)
    need(!r.ok && r.unknown === true, `Malformed pendingBackgroundTasks (${JSON.stringify(badBg)}) must be flagged unknown, got ${JSON.stringify(r)}`)
  }
  need(!checkQuiet(mkThread({ pinned: true }), opts).ok, "pinned must skip")
  need(checkQuiet(mkThread({ snoozed: true }), opts).ok, "Ichor check ignores snoozed")
  need(!checkQuiet(mkThread({ snoozed: true, updatedAt: VERY_OLD_ISO, createdAt: VERY_OLD_ISO }), { ...opts, minUpdatedMs: 7 * DAY_MS, checkSnoozed: true }).ok, "Owner check skips snoozed")
  need(!checkQuiet(mkThread({ createdAt: YOUNG_ISO, updatedAt: OLD_ISO }), opts).ok, "Created < 30m must skip")
  need(!checkQuiet(mkThread({ createdAt: OLD_ISO, updatedAt: YOUNG_ISO }), opts).ok, "Updated < 30m must skip")
  const boundary = new Date(NOW - MIN_AGE_MS).toISOString()
  const recent = new Date(NOW - MIN_AGE_MS + 1).toISOString()
  need(checkQuiet(mkThread({ createdAt: boundary, updatedAt: boundary }), opts).ok, "Exactly 30m is eligible")
  need(!checkQuiet(mkThread({ createdAt: recent }), opts).ok, "Created one millisecond too recently")
  need(!checkQuiet(mkThread({ updatedAt: recent }), opts).ok, "Updated one millisecond too recently")
  need(!checkQuiet(mkThread({ threadId: "t-keep" }), { ...opts, keepIds: new Set(["t-keep"]) }).ok, "Keep ID must skip")
  need(!checkQuiet(mkThread({ threadId: "t-act" }), { ...opts, activeRunIds: new Set(["t-act"]) }).ok, "Active run ID must skip")

  const badUpdated = checkQuiet(mkThread({ updatedAt: "not-a-date" }), opts)
  need(!badUpdated.ok && badUpdated.unknown === true, "Invalid updatedAt must be flagged unknown")
  const badCreated = checkQuiet(mkThread({ createdAt: undefined }), opts)
  need(!badCreated.ok && badCreated.unknown === true, "Missing createdAt must be flagged unknown")
  const badStatus = checkQuiet({ ...mkThread(), status: "" }, opts)
  need(!badStatus.ok && badStatus.unknown === true, "Missing status must be flagged unknown")

  // Owner quiet days boundary
  const ownerOpts = { now: NOW, minAgeMs: MIN_AGE_MS, minUpdatedMs: 7 * DAY_MS, checkSnoozed: true }
  need(checkQuiet(mkThread({ createdAt: VERY_OLD_ISO, updatedAt: VERY_OLD_ISO }), ownerOpts).ok, "10-day old owner thread is quiet")
  need(!checkQuiet(mkThread({ createdAt: VERY_OLD_ISO, updatedAt: new Date(NOW - 6 * DAY_MS).toISOString() }), ownerOpts).ok, "6-day old owner thread is too recent")
}

// 4. protectedGodIds: with project.god + memberGod, and without project.god (newest unsettled [GOD] of that title)
{
  const pWithGod = mkProject({
    god: { server: "alpha", thread: "thr-god-cur", link: "", model: "a/b", started: 1, ended: 2 },
    memberGod: { server: "alpha", thread: "thr-hall-1", link: "", model: "a/b", started: 1, ended: 2 },
  })
  const list = [
    mkThread({ threadId: "thr-god-old", title: "[GOD] Ichor", updatedAt: new Date(NOW - 5 * 3_600_000).toISOString() }),
    mkThread({ threadId: "thr-god-new", title: "[GOD] Ichor", updatedAt: new Date(NOW - 2 * 3_600_000).toISOString() }),
    mkThread({ threadId: "thr-god-settled", title: "[GOD] Ichor", settled: true, updatedAt: new Date(NOW - 1_000).toISOString() }),
  ]
  const prot1 = protectedGodIds(pWithGod, list)
  need(prot1.has("thr-god-cur") && prot1.has("thr-hall-1"), "Must protect project.god and memberGod even when ended")
  need(!prot1.has("thr-god-new") && !prot1.has("thr-god-old"), "When project.god exists, other [GOD] threads are not fallback-protected")

  const pNoGod = mkProject({ god: undefined, memberGod: undefined, members: ["u-mem"] })
  const hallList = [
    ...list,
    mkThread({ threadId: "thr-room-old", title: "[GOD] Ichor · members", updatedAt: new Date(NOW - 4 * 3_600_000).toISOString() }),
    mkThread({ threadId: "thr-room-new", title: "[GOD] Ichor · members", updatedAt: new Date(NOW - 2 * 3_600_000).toISOString() }),
  ]
  const prot2 = protectedGodIds(pNoGod, hallList)
  need(prot2.has("thr-god-new") && !prot2.has("thr-god-old") && !prot2.has("thr-god-settled"), "Without project.god, newest unsettled [GOD] of title is protected")
  need(prot2.has("thr-room-new") && !prot2.has("thr-room-old"), "Without memberGod run, newest unsettled members [GOD] is protected")
}

// 5. collectStoreThreads + chooseIchorThread: ended cleaned, ended uncleaned, open quest (named vs replaced), care, old God, lost start
{
  const p = mkProject({
    god: { server: "alpha", thread: "thr-god-present", link: "", model: "a/b", branch: "ichor/god-cur", started: 1, ended: 2 },
    memberGod: { server: "alpha", thread: "thr-hall-present", link: "", model: "a/b", branch: "ichor/god-hall", started: 1, ended: 2 },
  })
  const quests: Kept[] = [
    // Q1: ended and cleaned -> clearable
    { id: "q1", n: 1, project: "p1", title: "Done", goal: "g", state: "delivered", round: 1, at: 1, ended: 2, cleaned: true, threads: ["thr-q1-late"] },
    // Q2: ended and NOT cleaned -> cleanQuest still works on it, leave alone!
    { id: "q2", n: 2, project: "p1", title: "Cleaning", goal: "g", state: "delivered", round: 1, at: 1, ended: 2, cleaned: false, threads: ["thr-q2-wait"] },
    // Q3: open quest -> named threads stay, replaced thread in q.threads can settle!
    {
      id: "q3", n: 3, project: "p1", title: "Open", goal: "g", state: "working", round: 1, at: 1,
      leader: { server: "alpha", thread: "thr-q3-leader", link: "", model: "a/b", started: 1, ended: 2 },
      threads: ["thr-q3-leader", "thr-q3-old-leader", "thr-q3-t1"],
    },
  ]
  const tasks: KeptTask[] = [
    {
      id: "t1", quest: "q3", n: 1, title: "T1", brief: "b", after: [], state: "done", tries: 1,
      run: { server: "alpha", thread: "thr-q3-t1", link: "", model: "a/b", started: 1, ended: 2 },
    },
  ]
  const routines: Routine[] = [
    { id: "r1", project: "p1", kind: "tidy", state: "done", at: 1, ended: 2, run: { server: "alpha", thread: "thr-care-done", link: "", model: "a/b", branch: "ichor/care-old", started: 1, ended: 2 } },
    { id: "r2", project: "p1", kind: "improve", state: "running", at: 1, run: { server: "alpha", thread: "thr-care-live", link: "", model: "a/b", branch: "ichor/care-live", started: 1 } },
  ]

  const snap = collectStoreThreads({ projects: [p], quests, tasks, routines })
  need(snap.activeBranchesByProject.get("p1")?.has("ichor/god-cur"), "Present God branch must be kept even when ended")
  need(snap.activeBranchesByProject.get("p1")?.has("ichor/god-hall"), "Hall branch must be kept even when ended")
  need(snap.activeBranchesByProject.get("p1")?.has("ichor/care-live"), "Running care branch must be kept")
  need(!snap.activeBranchesByProject.get("p1")?.has("ichor/care-old"), "Ended care branch need not be kept")

  const list = [
    mkThread({ threadId: "thr-q1-late", title: "[Q1][T1][BUILDER] Done" }),
    mkThread({ threadId: "thr-q2-wait", title: "[Q2][T1][BUILDER] Uncleaned" }),
    mkThread({ threadId: "thr-q2-child", title: "Subagent", parentThreadId: "thr-q2-wait" }),
    mkThread({ threadId: "thr-q3-leader", title: "[Q3][LEADER] Open" }),
    mkThread({ threadId: "thr-q3-t1", title: "[Q3][T1][BUILDER] Named task" }),
    mkThread({ threadId: "thr-q3-old-leader", title: "[Q3][LEADER] Replaced" }),
    mkThread({ threadId: "thr-care-done", title: "[CARE] Ichor: Tidy up" }),
    mkThread({ threadId: "thr-care-live", title: "[CARE] Ichor: Improve" }),
    mkThread({ threadId: "thr-god-present", title: "[GOD] Ichor" }),
    mkThread({ threadId: "thr-hall-present", title: "[GOD] Ichor · Room" }),
    mkThread({ threadId: "thr-god-old", title: "[GOD] Ichor #old" }),
    mkThread({ threadId: "thr-lost-99", title: "[Q99][T1][BUILDER] Lost" }),
  ]
  const byId = new Map(list.map(t => [t.threadId, t]))
  const branches = new Map<string, string | null | undefined>([
    ["thr-god-old", "ichor/god-old"],
    ["thr-lost-99", "ichor/q99-1-abc"],
  ])
  const godProt = protectedGodIds(p, list)
  const decide = (id: string) => chooseIchorThread(byId.get(id)!, {
    now: NOW, project: p, byId, branches, snapshot: snap, godProtected: godProt, keepIds: new Set(),
  })

  const dQ1 = decide("thr-q1-late")
  need(dQ1.action === "settle" && dQ1.category === "ended-quest" && dQ1.questN === 1, `Expected ended-quest settle, got ${JSON.stringify(dQ1)}`)
  need(decide("thr-q2-wait").action === "skip", "Uncleaned quest thread must be left alone")
  need(decide("thr-q2-child").action === "skip", "Child of uncleaned quest thread must be left alone")
  need(decide("thr-q3-leader").action === "skip", "Open quest named leader must stay")
  need(decide("thr-q3-t1").action === "skip", "Open quest named task run must stay")
  const dQ3Old = decide("thr-q3-old-leader")
  need(dQ3Old.action === "settle" && dQ3Old.category === "open-quest", `Replaced thread of open quest must settle, got ${JSON.stringify(dQ3Old)}`)
  const dCare = decide("thr-care-done")
  need(dCare.action === "settle" && dCare.category === "care", `Ended care must settle, got ${JSON.stringify(dCare)}`)
  need(decide("thr-care-live").action === "skip", "Running care must skip")
  need(decide("thr-god-present").action === "skip", "Present God must skip")
  need(decide("thr-hall-present").action === "skip", "Present hall must skip")
  const dGodOld = decide("thr-god-old")
  need(dGodOld.action === "settle" && dGodOld.category === "god", `Old God must settle, got ${JSON.stringify(dGodOld)}`)
  const dLost = decide("thr-lost-99")
  need(dLost.action === "settle" && dLost.category === "lost", `Lost start must settle, got ${JSON.stringify(dLost)}`)
}

// 6. mergeKeep: deduplication, ordering, newest-500 cap
{
  const initial = Array.from({ length: 499 }, (_, i) => `old-${i}`)
  const merged = mergeKeep(initial, ["old-0", "new-1", "new-2", "new-1"])
  need(merged.length === 500, `Expected cap 500, got ${merged.length}`)
  need(merged[0] === "old-2", `Expected oldest surviving to be old-2, got ${merged[0]}`)
  need(merged.at(-2) === "new-1" && merged.at(-1) === "new-2" && merged.at(-3) === "old-0", "Re-added ID moves to newest end")
}

// 7. pruneQuestCleanupLeft
{
  const left: LeftOver[] = [
    { kind: "thread", server: "alpha", thread: "t-settled", why: "busy" },
    { kind: "thread", server: "alpha", thread: "t-still", why: "busy" },
    { kind: "worktree", server: "alpha", path: "/wt/removed", why: "not settled", final: false },
    { kind: "worktree", server: "alpha", path: "/wt/dirty", why: "has uncommitted changes", final: true },
    { kind: "worktree", server: "gamma", path: "/wt/other-host", why: "not settled", final: false },
  ]
  const pruned = pruneQuestCleanupLeft(left, new Set(["alpha", "beta"]), new Set(["t-settled"]), new Set(["/wt/removed"]), new Set(["/wt/dirty"]))
  need(pruned.length === 3, `Expected 3 remaining, got ${JSON.stringify(pruned)}`)
  need(pruned.some(x => x.kind === "thread" && x.thread === "t-still"), "Unsettled thread stays")
  need(pruned.some(x => x.kind === "worktree" && x.path === "/wt/dirty"), "Still-kept worktree stays")
  need(pruned.some(x => x.kind === "worktree" && x.server === "gamma"), "Other host entry stays")
}

// 8. parseSqliteProjects: handles stray python warnings before @projects, deduplicates, parses @err
{
  const ok = parseSqliteProjects('In /some/.pth: skipping\n@projects [{"id":"p1","dir":"/a"},{"id":"p1","dir":"/a"},{"id":"p2","dir":""}]\n')
  need(ok.ok && ok.projects.length === 2 && ok.projects[0]!.id === "p1" && ok.projects[1]!.id === "p2", `Bad parse: ${JSON.stringify(ok)}`)
  for (const reason of ["T3 Code database was not found.", "The list of projects was not found."]) {
    const err = parseSqliteProjects(`@err ${reason}\n`)
    need(!err.ok && err.why === "The list of projects was not found.", "Missing project list")
  }
  for (const out of [
    "@projects {}", "@projects [", "", "@err T3 Code database cannot be read.",
    "@err Neither python3, sqlite3 nor node could read the T3 Code database.",
    "@err sqlite3.OperationalError: no such table: projection_projects",
    "SQLITE_BUSY: database is locked at /private/statev2.sqlite",
  ]) {
    const err = parseSqliteProjects(out)
    need(!err.ok && err.why === "Could not read the list of projects.", `Unsafe project error: ${JSON.stringify(err)}`)
  }
}

// 9. poolLimit: enforces max concurrency of 4 and preserves order
{
  let inFlight = 0
  let maxInFlight = 0
  const items = Array.from({ length: 12 }, (_, i) => i)
  const out = await poolLimit(items, 4, async n => {
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    await Bun.sleep(10)
    inFlight--
    return n * 2
  })
  need(maxInFlight <= 4 && maxInFlight >= 2, `Expected max concurrency 2..4, got ${maxInFlight}`)
  need(JSON.stringify(out) === JSON.stringify(items.map(n => n * 2)), "poolLimit must preserve order")
}

console.log("threads unit tests passed.")
