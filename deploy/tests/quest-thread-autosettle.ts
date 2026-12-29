/**
 * Regression proof for recurring auto-settle defects:
 * 1. Fast SQLite inventory: settledOverride="active" must not trigger project-wide fallback.
 * 2. Fast SQLite inventory: active/unsettled subagents (projection_subagents + lineage subagents,
 *    including nested descendants) must remain visible as pendingBackgroundTasks so parents stay protected.
 * 3. Open-quest settlement: superseded failed/stopped/cancelled/interrupted task attempts settle promptly,
 *    while non-superseded done tasks with failed status stay protected.
 * 4. Open-quest settlement: already-settled ended historical threads on the same branch do not block
 *    settling a new eligible thread, while unsettled or active same-branch threads still block.
 * 5. Open-quest settlement: stale preliminary/coalesced inventory refreshes once when live thread show
 *    proves eligibility, while active/mismatched/protected threads never bypass checks.
 * 6. Open-quest settlement: known-offline workers and keep-listed threads skip remote inventories,
 *    and multi-repo superseded agents resolve their secondary repo checkout.
 * 7. Inventory admission: fastListThreads coalesces identical in-flight reads and serializes CLI
 *    fallbacks per host with bounded timeout under startup backlog bursts.
 * 8. Terminal cleanup: transient server/thread/worktree reasons (Checkout unavailable, active-run
 *    during show, Thread details unavailable, repair checkout unavailable, worktree changed/origin
 *    changed, transiently unsettled worktree) use 2s retry backoff, while terminal/protected reasons
 *    keep 10m backoff.
 */
import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/quests.ts"
import type { Listed } from "../../src/t3.ts"
import type { Project, Run, Server } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-autosettle-reg-"))
process.on("exit", () => rmSync(home, { recursive: true, force: true }))
Object.assign(process.env, {
  ICHOR_HOME: join(home, "ichor-store"),
  HOME: home,
  T3CODE_HOME: join(home, ".t3"),
  TS_KEY: "",
  ICHOR_TEST: "1",
})
delete process.env.TS_KEY_FILE
delete process.env.TS_URL
delete process.env.TS_DATABASE

const failures: string[] = []
async function check(name: string, fn: () => Promise<void> | void) {
  try {
    await fn()
    console.log(`PASS ${name}`)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error(`FAIL ${name}: ${msg}`)
    failures.push(`${name}: ${msg}`)
  }
}

const script = readFileSync(new URL("../../src/thread-inventory-fast.py", import.meta.url), "utf8")
const now = Date.now() - 1_000
const stamp = new Date(now).toISOString()
const iso = (deltaSec: number) => new Date(now + deltaSec * 1_000).toISOString()
const commit = "a".repeat(40)

// --- 1 & 2. Fast SQLite inventory: settledOverride="active" + live subagent visibility ---
{
  const projId = "sqlite_proj"
  const checkout = join(home, "ichor", "projects", projId)
  const dataDir = join(home, ".t3", "userdata")
  mkdirSync(join(checkout, ".git"), { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  const dbPath = join(dataDir, "statev2.sqlite")
  const runtimePath = join(dataDir, "server-runtime.json")
  const P = "orchestration_v2_projection_"

  const httpServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(null, { status: 200 }),
  })
  writeFileSync(runtimePath, JSON.stringify({ port: httpServer.port, serverVersion: "fixture", startedAt: iso(-600) }))

  const runPy = async (project: string) => {
    const child = Bun.spawn(["python3", "-I", "-S", "-c", script], {
      env: { PATH: process.env.PATH!, HOME: home, T3CODE_HOME: join(home, ".t3") },
      stdin: Buffer.from(JSON.stringify({ project })),
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    assert.equal(code, 0, stderr)
    return JSON.parse(stdout) as { ok: boolean; reason?: string; threads?: Record<string, unknown>[] }
  }

  const db = new Database(dbPath, { create: true })
  try {
    db.exec(`
      CREATE TABLE projection_projects(project_id TEXT, workspace_root TEXT, deleted_at TEXT, archived_at TEXT);
      CREATE TABLE ${P}metadata(projection_name TEXT, schema_version INTEGER);
      INSERT INTO ${P}metadata VALUES ('thread-projections', 2);
      CREATE TABLE ${P}threads(thread_id TEXT, project_id TEXT, title TEXT, created_at TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT);
      CREATE TABLE ${P}runs(run_id TEXT, thread_id TEXT, ordinal INTEGER, status TEXT, completed_at TEXT);
      CREATE TABLE ${P}runtime_requests(runtime_request_id TEXT, thread_id TEXT, status TEXT);
      CREATE TABLE ${P}subagents(subagent_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, child_thread_id TEXT, status TEXT NOT NULL, completed_at TEXT);
    `)
    const wsId = "ws-sqlite"
    const projOverride = "sqlite_override_proj"
    const checkoutOverride = join(home, "ichor", "projects", projOverride)
    mkdirSync(join(checkoutOverride, ".git"), { recursive: true })
    const wsOverride = "ws-override"
    db.run("INSERT INTO projection_projects VALUES (?, ?, NULL, NULL)", [wsId, checkout])
    db.run("INSERT INTO projection_projects VALUES (?, ?, NULL, NULL)", [wsOverride, checkoutOverride])

    const addThread = (id: string, title: string, payload: Record<string, unknown> = {}, project = wsId) => {
      const createdAt = iso(-300), updatedAt = iso(-60)
      db.run(
        `INSERT INTO ${P}threads VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)`,
        [id, project, title, createdAt, updatedAt, JSON.stringify({ id, projectId: project, title, createdAt, updatedAt, ...payload })],
      )
    }

    // 1. Thread with real T3 settledOverride="active" (isolated project)
    addThread("t-active-override", "[Q1][T1][BUILDER] Active override", {
      branch: "ichor/q1-1-actv1",
      settledAt: null,
      settledOverride: "active",
    }, wsOverride)
    db.run(`INSERT INTO ${P}runs VALUES ('r-ao', 't-active-override', 1, 'completed', ?)`, [iso(-60)])
    addThread("t-stale-archive", "Old handoff", { readOnly: true, movedTo: { threadId: "new" } })

    // 2a. Completed parent with an active native subagent in projection_subagents (runs=[])
    addThread("t-parent-native-sub", "[Q1][T2][BUILDER] Parent native subagent", {
      branch: "ichor/q1-2-nsub1",
    })
    db.run(`INSERT INTO ${P}runs VALUES ('r-pns', 't-parent-native-sub', 1, 'completed', ?)`, [iso(-60)])
    addThread("t-native-sub-child", "Native Subagent", {
      lineage: { parentThreadId: "t-parent-native-sub", relationshipToParent: "subagent", rootThreadId: "t-parent-native-sub" },
    })
    db.run(`INSERT INTO ${P}subagents VALUES ('sub-1', 't-parent-native-sub', 't-native-sub-child', 'running', NULL)`)

    // 2b. Completed parent with a nested unsettled/running grandchild subagent under a settled intermediate subagent
    addThread("t-parent-nested-sub", "[Q1][T3][BUILDER] Parent nested subagent", {
      branch: "ichor/q1-3-nest1",
    })
    db.run(`INSERT INTO ${P}runs VALUES ('r-pne', 't-parent-nested-sub', 1, 'completed', ?)`, [iso(-60)])
    addThread("t-mid-settled-sub", "Settled mid subagent", {
      settledAt: iso(-50),
      settledOverride: "settled",
      lineage: { parentThreadId: "t-parent-nested-sub", relationshipToParent: "subagent", rootThreadId: "t-parent-nested-sub" },
    })
    addThread("t-leaf-running-sub", "Running leaf subagent", {
      lineage: { parentThreadId: "t-mid-settled-sub", relationshipToParent: "subagent", rootThreadId: "t-parent-nested-sub" },
    })
    db.run(`INSERT INTO ${P}runs VALUES ('r-leaf', 't-leaf-running-sub', 1, 'running', NULL)`)

    // 2c. Completed parent whose subagent is completely settled and finished -> MUST NOT be marked busy
    addThread("t-parent-done-sub", "[Q1][T4][BUILDER] Parent finished subagent", {
      branch: "ichor/q1-4-done1",
    })
    db.run(`INSERT INTO ${P}runs VALUES ('r-pdone', 't-parent-done-sub', 1, 'completed', ?)`, [iso(-60)])
    addThread("t-done-sub-child", "Done Subagent", {
      settledAt: iso(-55),
      settledOverride: "settled",
      lineage: { parentThreadId: "t-parent-done-sub", relationshipToParent: "subagent", rootThreadId: "t-parent-done-sub" },
    })
    db.run(`INSERT INTO ${P}runs VALUES ('r-ds', 't-done-sub-child', 1, 'completed', ?)`, [iso(-56)])
    db.run(`INSERT INTO ${P}subagents VALUES ('sub-done', 't-parent-done-sub', 't-done-sub-child', 'completed', ?)`, [iso(-56)])

    const resOverride = await runPy(projOverride)
    const res = await runPy(projId)
    await check("fast-sqlite-readonly-handoff", () => {
      const old = res.threads?.find(r => r.threadId === "t-stale-archive")
      assert(old?.readOnly && old.movedTo, "a handoff copy must remain protected in a fast inventory")
    })
    await check("fast-sqlite-settledOverride-active", () => {
      assert.equal(resOverride.ok, true, `expected ok=true with settledOverride='active', got ${JSON.stringify(resOverride)}`)
      const row = resOverride.threads?.find(r => r.threadId === "t-active-override")
      assert(row, "t-active-override missing from fast inventory")
      assert.equal(row.settled, false)
    })

    await check("fast-sqlite-live-subagents-visible", () => {
      assert.equal(res.ok, true, `fast inventory failed: ${JSON.stringify(res)}`)
      const rows = res.threads!
      // Subagent threads remain excluded from top-level list (matching t3 thread list)
      assert(!rows.some(r => r.threadId === "t-native-sub-child"))
      assert(!rows.some(r => r.threadId === "t-leaf-running-sub"))
      const nativeParent = rows.find(r => r.threadId === "t-parent-native-sub")
      const nestedParent = rows.find(r => r.threadId === "t-parent-nested-sub")
      const doneParent = rows.find(r => r.threadId === "t-parent-done-sub")
      assert(nativeParent && Number(nativeParent.pendingBackgroundTasks) > 0,
        `parent with running projection_subagents must report pendingBackgroundTasks > 0, got ${JSON.stringify(nativeParent?.pendingBackgroundTasks)}`)
      assert(nestedParent && Number(nestedParent.pendingBackgroundTasks) > 0,
        `parent with nested live subagent must report pendingBackgroundTasks > 0, got ${JSON.stringify(nestedParent?.pendingBackgroundTasks)}`)
      assert(doneParent && !doneParent.pendingBackgroundTasks,
        `parent with only settled/completed subagent must not report pendingBackgroundTasks, got ${JSON.stringify(doneParent?.pendingBackgroundTasks)}`)
    })
  } finally {
    httpServer.stop(true)
    db.close()
  }
}

const { save, get, all, remove } = await import("../../src/store.ts")
const { byAgent } = await import("../../src/servers.ts")
const { settleFinishedQuestThreads } = await import("../../src/quest-thread.ts")
const { fastListThreads, readQuestInventory } = await import("../../src/quest-thread-inventory.ts")
const { cleanQuest, cleanupTiming, recoverTerminalThreads } = await import("../../src/cleanup.ts")
const { watchCleanup } = await import("../../src/engine/cleanup-wake.ts")
const { sending } = await import("../../src/thread-sending.ts")
const { takeBackThreads } = await import("../../src/threads.ts")
const { recoverQuestThreads } = await import("../../src/thread-pending.ts")

const p: Project = save("project", {
  id: "regp",
  name: "RegP",
  url: "https://example.invalid/org/main.git",
  branch: "main",
  repos: [{ id: "orch", name: "Orch", url: "https://example.invalid/org/orch.git", branch: "main" }],
  rule: "any",
  servers: [],
  push: "ask",
  models: { god: "", leader: "", party: "", judge: "", helper: "" },
})
const saveQuest = (q: Kept) => save("quest", q)
const schedule = save("schedule", { id: "threads", on: true, tz: "UTC", when: { days: [1], every: 30 }, from: now })
const load = { at: now, online: true, cores: 4, load1: 0, freeGb: 2, totalGb: 4 }
const husk: Server = save("server", { id: "husk", on: true, ssh: "husk.invalid", load })
const offlineSrv: Server = save("server", { id: "dead", on: true, ssh: "dead.invalid", load: { ...load, online: false } })
const mkRun = (thread: string, branch: string, server = "husk", repo?: string): Run => ({
  server, thread, branch, started: now - 200, ended: now - 100, model: "test", link: "", ...(repo ? { repo } : {}),
})
const ok = (out = "") => ({ ok: true, out, err: "" })

type Row = Listed & { branch?: string; worktreePath?: string; activeRunId?: string | null; latestRunId?: string | null; runCount?: number }

// --- 2b. End-to-end: pendingBackgroundTasks from fast inventory blocks open-quest & terminal settlement even when thread show omits it ---
await check("subagent-pendingBackgroundTasks-blocks-settlement-until-cleared", async () => {
  const q: Kept = saveQuest({
    id: "q-sub-e2e", n: 15, project: p.id, title: "SubE2E", goal: "Ship", state: "working", at: now, round: 1,
    threads: ["t-sub-parent"],
  })
  save("task", {
    id: "q-sub-e2e-1", n: 1, quest: q.id, title: "T1", brief: "T1", state: "done", tries: 1, after: [],
    run: mkRun("t-sub-parent", "ichor/q15-1-sub1"), commit, proved: commit,
  } as KeptTask)

  let activeSubagents = 1
  const row: Row = {
    threadId: "t-sub-parent", projectId: "ws", title: "[Q15][T1][BUILDER] Sub parent",
    branch: "ichor/q15-1-sub1", status: "completed", link: "", createdAt: stamp, updatedAt: stamp,
    settled: false, activeRunId: null,
  }
  const settled: string[] = []
  byAgent.run = async (_s, cmd, env) => {
    if (env.FAST_INVENTORY) {
      return ok(JSON.stringify({
        ok: true,
        elapsedMs: 1,
        threads: [{ ...row, ...(activeSubagents > 0 ? { pendingBackgroundTasks: activeSubagents } : {}) }],
      }))
    }
    if (cmd.includes("thread show")) {
      // Mirrors real T3 `t3 thread show`: omits pendingBackgroundTasks even while projection_subagents is running.
      return ok(JSON.stringify({ thread: { ...row, runCount: 1 }, messages: [] }))
    }
    if (cmd.includes("thread settle")) {
      row.settled = true
      settled.push(env.ID!)
      return ok()
    }
    throw new Error("unexpected " + cmd)
  }

  await settleFinishedQuestThreads(q.id)
  assert.deepEqual(settled, [], "parent with active subagent (pendingBackgroundTasks=1) must NOT settle")

  activeSubagents = 0
  await settleFinishedQuestThreads(q.id)
  remove("task", "q-sub-e2e-1")
  remove("quest", q.id)
  assert.deepEqual(settled, ["t-sub-parent"], "parent must settle once active subagents clear")
})

// --- 3. Superseded failed/stopped/cancelled/interrupted task attempts settle; done task with failed status stays protected ---
await check("open-quest-superseded-failed-and-stopped-settle", async () => {
  const q: Kept = saveQuest({
    id: "q-sup", n: 10, project: p.id, title: "Sup", goal: "Ship", state: "working", at: now, round: 1,
    threads: ["sup-fail", "sup-cancel", "sup-cur", "done-bad"],
    agents: [
      { ...mkRun("sup-fail", "ichor/q10-1-old1"), role: "builder", n: 1, state: "failed" },
      { ...mkRun("sup-cancel", "ichor/q10-2-old2"), role: "builder", n: 2, state: "stopped" },
      { ...mkRun("sup-cur", "ichor/q10-1-new1"), role: "builder", n: 1, state: "running", ended: undefined },
      { ...mkRun("done-bad", "ichor/q10-3-bad3"), role: "builder", n: 3, state: "done" },
    ],
  })
  save("task", {
    id: "q-sup-1", n: 1, quest: q.id, title: "T1", brief: "T1", state: "running", tries: 2, after: [],
    run: { ...mkRun("sup-cur", "ichor/q10-1-new1"), ended: undefined },
  } as KeptTask)
  save("task", {
    id: "q-sup-3", n: 3, quest: q.id, title: "T3", brief: "T3", state: "done", tries: 1, after: [],
    run: mkRun("done-bad", "ichor/q10-3-bad3"), commit, proved: commit,
  } as KeptTask)

  const rows: Row[] = [
    { threadId: "sup-fail", projectId: "ws", title: "[Q10][T1][BUILDER] Old fail", branch: "ichor/q10-1-old1", status: "failed", link: "", createdAt: stamp, updatedAt: stamp, settled: false, activeRunId: null },
    { threadId: "sup-cancel", projectId: "ws", title: "[Q10][T2][BUILDER] Old stop", branch: "ichor/q10-2-old2", status: "cancelled", link: "", createdAt: stamp, updatedAt: stamp, settled: false, activeRunId: null },
    { threadId: "sup-cur", projectId: "ws", title: "[Q10][T1][BUILDER] Active", branch: "ichor/q10-1-new1", status: "running", link: "", createdAt: stamp, updatedAt: stamp, settled: false, activeRunId: "r1" },
    { threadId: "done-bad", projectId: "ws", title: "[Q10][T3][BUILDER] Done but failed in T3", branch: "ichor/q10-3-bad3", status: "failed", link: "", createdAt: stamp, updatedAt: stamp, settled: false, activeRunId: null },
  ]
  const settled: string[] = []
  byAgent.run = async (_s, cmd, env) => {
    if (env.FAST_INVENTORY) return ok(JSON.stringify({ ok: true, elapsedMs: 1, threads: rows }))
    if (cmd.includes("thread show")) {
      const r = rows.find(x => x.threadId === env.ID)!
      return ok(JSON.stringify({ thread: { ...r, runCount: 1 }, messages: [] }))
    }
    if (cmd.includes("thread settle")) {
      const r = rows.find(x => x.threadId === env.ID)!
      r.settled = true
      settled.push(r.threadId)
      return ok()
    }
    throw new Error("unexpected " + cmd)
  }

  await settleFinishedQuestThreads(q.id)
  remove("task", "q-sup-1")
  remove("task", "q-sup-3")
  remove("quest", q.id)
  assert(settled.includes("sup-fail"), `superseded failed attempt must settle, got ${JSON.stringify(settled)}`)
  assert(settled.includes("sup-cancel"), `superseded stopped/cancelled attempt must settle, got ${JSON.stringify(settled)}`)
  assert(!settled.includes("done-bad"), "non-superseded done task showing failed status in T3 must stay protected")
  assert(!settled.includes("sup-cur"), "active replacement must stay protected")
})

// --- 4. Already-settled historical same-branch thread does not block; unsettled same-branch thread still blocks ---
await check("open-quest-settled-historical-branch-allows-active-blocks", async () => {
  const q: Kept = saveQuest({
    id: "q-br", n: 11, project: p.id, title: "Branch", goal: "Ship", state: "working", at: now, round: 1,
    threads: ["t-ok-br", "t-conflict-br"],
  })
  save("task", {
    id: "q-br-1", n: 1, quest: q.id, title: "T1", brief: "T1", state: "done", tries: 1, after: [],
    run: mkRun("t-ok-br", "ichor/q11-1-same1"), commit, proved: commit,
  } as KeptTask)
  save("task", {
    id: "q-br-2", n: 2, quest: q.id, title: "T2", brief: "T2", state: "done", tries: 1, after: [],
    run: mkRun("t-conflict-br", "ichor/q11-2-same2"), commit, proved: commit,
  } as KeptTask)

  const rows: Row[] = [
    // Historical already-settled ended thread on same branch (e.g. pre-reset)
    { threadId: "hist-settled", projectId: "ws", title: "[Q11][T1][BUILDER] Pre-reset", branch: "ichor/q11-1-same1", status: "completed", link: "", createdAt: stamp, updatedAt: stamp, settled: true, activeRunId: null },
    { threadId: "t-ok-br", projectId: "ws", title: "[Q11][T1][BUILDER] Current", branch: "ichor/q11-1-same1", status: "completed", link: "", createdAt: stamp, updatedAt: stamp, settled: false, activeRunId: null },
    // Unsettled live competing thread on same branch -> MUST still block!
    { threadId: "other-unsettled", projectId: "ws", title: "[Q11][T2][BUILDER] Competing", branch: "ichor/q11-2-same2", status: "completed", link: "", createdAt: stamp, updatedAt: stamp, settled: false, activeRunId: null },
    { threadId: "t-conflict-br", projectId: "ws", title: "[Q11][T2][BUILDER] Current 2", branch: "ichor/q11-2-same2", status: "completed", link: "", createdAt: stamp, updatedAt: stamp, settled: false, activeRunId: null },
  ]
  const settled: string[] = []
  byAgent.run = async (_s, cmd, env) => {
    if (env.FAST_INVENTORY) return ok(JSON.stringify({ ok: true, elapsedMs: 1, threads: rows }))
    if (cmd.includes("thread show")) {
      const r = rows.find(x => x.threadId === env.ID)!
      return ok(JSON.stringify({ thread: { ...r, runCount: 1 }, messages: [] }))
    }
    if (cmd.includes("thread settle")) {
      const r = rows.find(x => x.threadId === env.ID)!
      r.settled = true
      settled.push(r.threadId)
      return ok()
    }
    throw new Error("unexpected " + cmd)
  }

  await settleFinishedQuestThreads(q.id)
  remove("task", "q-br-1")
  remove("task", "q-br-2")
  remove("quest", q.id)
  assert(settled.includes("t-ok-br"), `historical settled same-branch thread must not block, got ${JSON.stringify(settled)}`)
  assert(!settled.includes("t-conflict-br"), "unsettled same-branch thread must still block")
})

// --- 5. Stale coalesced/preliminary inventory refreshes once when live show proves completion ---
await check("open-quest-stale-preliminary-inventory-refreshes", async () => {
  const qA: Kept = saveQuest({ id: "q-stA", n: 12, project: p.id, title: "A", goal: "G", state: "working", at: now, round: 1, threads: ["t-stA"] })
  const qB: Kept = saveQuest({ id: "q-stB", n: 13, project: p.id, title: "B", goal: "G", state: "working", at: now, round: 1, threads: ["t-stB"] })
  save("task", { id: "q-stA-1", n: 1, quest: qA.id, title: "A", brief: "A", state: "done", tries: 1, after: [], run: mkRun("t-stA", "ichor/q12-1-aaa"), commit, proved: commit } as KeptTask)
  save("task", { id: "q-stB-1", n: 1, quest: qB.id, title: "B", brief: "B", state: "done", tries: 1, after: [], run: mkRun("t-stB", "ichor/q13-1-bbb"), commit, proved: commit } as KeptTask)

  const staleStamp = iso(-30)
  const freshStamp = iso(-1)
  let fastCalls = 0
  const gate = Promise.withResolvers<void>()
  const staleRows: Row[] = [
    { threadId: "t-stA", projectId: "ws", title: "[Q12][T1][BUILDER] A", branch: "ichor/q12-1-aaa", status: "completed", link: "", createdAt: stamp, updatedAt: staleStamp, settled: false, activeRunId: null, latestRunId: "rA1" },
    // In the initial coalesced read, t-stB still appeared as running/old updatedAt!
    { threadId: "t-stB", projectId: "ws", title: "[Q13][T1][BUILDER] B", branch: "ichor/q13-1-bbb", status: "running", link: "", createdAt: stamp, updatedAt: staleStamp, settled: false, activeRunId: "rB1", latestRunId: "rB1" },
  ]
  const freshRows: Row[] = [
    { threadId: "t-stA", projectId: "ws", title: "[Q12][T1][BUILDER] A", branch: "ichor/q12-1-aaa", status: "completed", link: "", createdAt: stamp, updatedAt: staleStamp, settled: false, activeRunId: null, latestRunId: "rA1" },
    { threadId: "t-stB", projectId: "ws", title: "[Q13][T1][BUILDER] B", branch: "ichor/q13-1-bbb", status: "completed", link: "", createdAt: stamp, updatedAt: freshStamp, settled: false, activeRunId: null, latestRunId: "rB2" },
  ]
  const settled: string[] = []
  byAgent.run = async (_s, cmd, env) => {
    if (env.FAST_INVENTORY) {
      fastCalls++
      if (fastCalls === 1) {
        await gate.promise
        return ok(JSON.stringify({ ok: true, elapsedMs: 1, threads: staleRows }))
      }
      return ok(JSON.stringify({ ok: true, elapsedMs: 1, threads: freshRows }))
    }
    if (cmd.includes("thread show")) {
      const r = freshRows.find(x => x.threadId === env.ID)!
      return ok(JSON.stringify({ thread: { ...r, runCount: 2 }, messages: [] }))
    }
    if (cmd.includes("thread settle")) {
      const r = freshRows.find(x => x.threadId === env.ID)!
      r.settled = true
      settled.push(r.threadId)
      return ok()
    }
    throw new Error("unexpected " + cmd)
  }

  const pA = settleFinishedQuestThreads(qA.id)
  const pB = settleFinishedQuestThreads(qB.id)
  await Bun.sleep(10)
  gate.resolve()
  await Promise.all([pA, pB])
  remove("task", "q-stA-1")
  remove("task", "q-stB-1")
  remove("quest", qA.id)
  remove("quest", qB.id)
  assert(settled.includes("t-stA"), "qA must settle")
  assert(settled.includes("t-stB"), `qB must recover from stale coalesced initial inventory via fresh refresh, got ${JSON.stringify(settled)}`)
})

// --- 6. Offline server skipped, keep-listed thread skips inventory, multi-repo superseded agent settles ---
await check("open-quest-offline-keep-and-multirepo-superseded", async () => {
  const q: Kept = saveQuest({
    id: "q-mr", n: 14, project: p.id, title: "MR", goal: "Ship", state: "working", at: now, round: 1,
    threads: ["t-offline", "t-kept", "t-mr-sup", "t-mr-cur"],
    agents: [
      { ...mkRun("t-mr-sup", "ichor/q14-3-old", "husk", "orch"), role: "builder", n: 3, state: "failed" },
      { ...mkRun("t-mr-cur", "ichor/q14-3-new", "husk", "orch"), role: "builder", n: 3, state: "running", ended: undefined },
    ],
  })
  save("task", { id: "q-mr-1", n: 1, quest: q.id, title: "Off", brief: "Off", state: "done", tries: 1, after: [], run: mkRun("t-offline", "ichor/q14-1-off", offlineSrv.id), commit, proved: commit } as KeptTask)
  save("task", { id: "q-mr-2", n: 2, quest: q.id, title: "Kept", brief: "Kept", state: "done", tries: 1, after: [], run: mkRun("t-kept", "ichor/q14-2-kept", "husk"), commit, proved: commit } as KeptTask)
  save("task", { id: "q-mr-3", n: 3, quest: q.id, title: "Orch", brief: "Orch", state: "running", tries: 2, after: [], repo: "orch", run: { ...mkRun("t-mr-cur", "ichor/q14-3-new", "husk", "orch"), ended: undefined } } as KeptTask)
  save("schedule", { ...schedule, keep: ["t-kept"] })

  const orchRow: Row = {
    threadId: "t-mr-sup", projectId: "ws-orch", title: "[Q14][T3][BUILDER] Old orch", branch: "ichor/q14-3-old",
    status: "failed", link: "", createdAt: stamp, updatedAt: stamp, settled: false, activeRunId: null,
  }
  const queried: string[] = []
  const settled: string[] = []
  byAgent.run = async (s, cmd, env, stdin) => {
    if (env.FAST_INVENTORY) {
      const req = JSON.parse(stdin || "{}") as { project?: string }
      queried.push(`${s.id}:${req.project}`)
      return ok(JSON.stringify({ ok: true, elapsedMs: 1, threads: req.project === "regp--orch" ? [orchRow] : [] }))
    }
    if (cmd.includes("thread list")) {
      queried.push(`${s.id}:cli:${env.ID}`)
      return ok("[]")
    }
    if (cmd.includes("thread show")) return ok(JSON.stringify({ thread: { ...orchRow, runCount: 1 }, messages: [] }))
    if (cmd.includes("thread settle")) {
      orchRow.settled = true
      settled.push(env.ID!)
      return ok()
    }
    throw new Error("unexpected " + cmd)
  }

  await settleFinishedQuestThreads(q.id)
  save("schedule", schedule)
  remove("task", "q-mr-1")
  remove("task", "q-mr-2")
  remove("task", "q-mr-3")
  remove("quest", q.id)
  assert(!queried.some(x => x.startsWith("dead:")), `offline server must not be queried, got ${JSON.stringify(queried)}`)
  assert(!queried.includes("husk:regp"), `keep-listed thread must not trigger primary repo inventory, got ${JSON.stringify(queried)}`)
  assert(settled.includes("t-mr-sup"), `multi-repo superseded agent must settle via regp--orch, got settled=${JSON.stringify(settled)} queried=${JSON.stringify(queried)}`)
})

// --- 7. fastListThreads coalescing + per-host CLI serialization under startup backlog ---
await check("fastListThreads-coalesces-and-serializes-cli-fallback", async () => {
  let pyCalls = 0, cliCalls = 0, cliInFlight = 0, cliPeak = 0
  const gate = Promise.withResolvers<void>()
  const sampleRow: Row = {
    threadId: "fl-1", projectId: "ws", title: "[Q1][T1][BUILDER] X", status: "completed",
    link: "", createdAt: stamp, updatedAt: stamp, settled: false,
  }

  // 7a. 6 concurrent identical fastListThreads calls coalesce to 1 fast SQLite read
  byAgent.run = async (_s, _cmd, env) => {
    if (env.FAST_INVENTORY) {
      pyCalls++
      await gate.promise
      return ok(JSON.stringify({ ok: true, elapsedMs: 1, threads: [sampleRow] }))
    }
    throw new Error("should not hit CLI")
  }
  const sameBurst = Promise.all(Array.from({ length: 6 }, () => fastListThreads(husk, p)))
  await Bun.sleep(10)
  gate.resolve()
  const sameRes = await sameBurst
  assert.equal(sameRes.length, 6)
  assert(sameRes.every(r => r?.[0]?.threadId === "fl-1"))
  assert.equal(pyCalls, 1, `6 identical concurrent fastListThreads calls must coalesce to 1 fast read, got ${pyCalls}`)

  // 7b. Distinct projects falling back to CLI on the same host must serialize (peak CLI = 1)
  const p2: Project = { ...p, id: "regp2", repos: undefined }
  const p3: Project = { ...p, id: "regp3", repos: undefined }
  const p4: Project = { ...p, id: "regp4", repos: undefined }
  byAgent.run = async (_s, cmd, env) => {
    if (env.FAST_INVENTORY) return ok(JSON.stringify({ ok: false, reason: "simulated" }))
    if (cmd.includes("thread list")) {
      cliCalls++
      cliInFlight++
      cliPeak = Math.max(cliPeak, cliInFlight)
      await Bun.sleep(25)
      cliInFlight--
      return ok(JSON.stringify([sampleRow]))
    }
    throw new Error("unexpected " + cmd)
  }
  const cliBurst = await Promise.all([
    fastListThreads(husk, p2),
    fastListThreads(husk, p3),
    fastListThreads(husk, p4),
  ])
  assert(cliBurst.every(r => r?.[0]?.threadId === "fl-1"))
  assert.equal(cliCalls, 3)
  assert.equal(cliPeak, 1, `concurrent fastListThreads CLI fallbacks on one host must serialize (peak=1), got peak=${cliPeak}`)

  // 7c. readQuestInventory(..., "fresh") must NOT coalesce with an earlier in-flight call
  let freshCalls = 0
  byAgent.run = async (_s, _cmd, env) => {
    if (env.FAST_INVENTORY) {
      freshCalls++
      await Bun.sleep(10)
      return ok(JSON.stringify({ ok: true, elapsedMs: 1, threads: [sampleRow] }))
    }
    return ok("[]")
  }
  await Promise.all([
    readQuestInventory(husk, p, "fresh"),
    readQuestInventory(husk, p, "fresh"),
  ])
  assert.equal(freshCalls, 2, `fresh inventory reads must not coalesce, got ${freshCalls}`)
})

// --- 8. Terminal cleanup transient vs terminal backoff reasons ---
save("server", { ...offlineSrv, on: false })
await check("cleanup-transient-reasons-2s-and-terminal-reasons-10m", async () => {
  const mkEnded = (n: number) => save("quest", {
    id: `q-cl-${n}`, project: p.id, n, title: `CL ${n}`, goal: "G", round: 1,
    at: now, ended: now, state: "stopped", closed: true, cleaned: false,
  })
  const mkRow = (n: number, overrides: Partial<Row> = {}): Row => ({
    threadId: `cl-t-${n}`, projectId: "ws", title: `[Q${n}][T1][BUILDER] Work`,
    branch: `ichor/q${n}-1-abc`, worktreePath: `${home}/.t3/worktrees/cl-t-${n}`,
    status: "completed", link: "", createdAt: stamp, updatedAt: stamp, settled: false, activeRunId: null,
    ...overrides,
  })

  // 8a. Checkout unavailable (@checkout-busy) -> 2s
  {
    const q = mkEnded(61)
    byAgent.run = async (_s, cmd, env) => {
      if (env.FAST_INVENTORY) return ok(JSON.stringify({ ok: true, elapsedMs: 1, threads: [] }))
      if (env.QN) return { ok: false, out: "@checkout-busy\n", err: "" }
      return ok()
    }
    await cleanQuest(q)
    const cl = get("quest", q.id)!.cleanup!
    remove("quest", q.id)
    assert.equal(cl.left[0]?.why, "Checkout unavailable")
    assert.equal(cl.next! - cl.at, 2_000, `Checkout unavailable must retry in 2000ms, got ${cl.next! - cl.at}`)
  }

  // 8b. thread identity or activity changed (active-run) during show -> 2s
  {
    const q = mkEnded(62)
    const r = mkRow(62)
    byAgent.run = async (_s, cmd, env) => {
      if (env.FAST_INVENTORY) return ok(JSON.stringify({ ok: true, elapsedMs: 1, threads: [r] }))
      if (cmd.includes("thread show")) return ok(JSON.stringify({ thread: { ...r, activeRunId: "live-run", runCount: 1 }, messages: [] }))
      if (env.QN) return ok(`@retry its thread is not settled\t${r.worktreePath}\n@done\n`)
      return ok()
    }
    await cleanQuest(q)
    const cl = get("quest", q.id)!.cleanup!
    remove("quest", q.id)
    assert(cl.left.some(x => x.kind === "thread" && x.why === "thread identity or activity changed (active-run)"), JSON.stringify(cl.left))
    assert.equal(cl.next! - cl.at, 2_000, `active-run during show must retry in 2000ms, got ${cl.next! - cl.at}`)
  }

  // 8c. Thread details unavailable (lost transport on thread show) -> 2s
  {
    const q = mkEnded(63)
    const r = mkRow(63)
    byAgent.run = async (_s, cmd, env) => {
      if (env.FAST_INVENTORY) return ok(JSON.stringify({ ok: true, elapsedMs: 1, threads: [r] }))
      if (cmd.includes("thread show")) return { ok: false, out: "", err: "lost", lost: true }
      if (env.QN) return ok("@done\n")
      return ok()
    }
    await cleanQuest(q)
    const cl = get("quest", q.id)!.cleanup!
    remove("quest", q.id)
    assert(cl.left.some(x => x.kind === "thread" && x.why === "Thread details unavailable"), JSON.stringify(cl.left))
    assert.equal(cl.next! - cl.at, 2_000, `Thread details unavailable must retry in 2000ms, got ${cl.next! - cl.at}`)
  }

  // 8d. Worktree left with @retry worktree changed or is in use / origin history changed -> 2s
  for (const [n, why] of [[64, "worktree changed or is in use"], [65, "origin history changed"]] as const) {
    const q = mkEnded(n)
    byAgent.run = async (_s, _cmd, env) => {
      if (env.FAST_INVENTORY) return ok(JSON.stringify({ ok: true, elapsedMs: 1, threads: [] }))
      if (env.QN) return ok(`@retry ${why}\t${home}/.t3/worktrees/w-${n}\n@done\n`)
      return ok()
    }
    await cleanQuest(q)
    const cl = get("quest", q.id)!.cleanup!
    remove("quest", q.id)
    assert.equal(cl.next! - cl.at, 2_000, `${why} must retry in 2000ms, got ${cl.next! - cl.at}`)
  }

  // 8e. Worktree left with @retry its thread is not settled caused by transient sending hold -> 2s
  {
    const q = mkEnded(66)
    const r = mkRow(66, { settled: true })
    save("task", {
      id: "q-cl-66-1", n: 1, quest: q.id, title: "T", brief: "T", state: "done", tries: 1, after: [],
      run: mkRun(r.threadId, r.branch!), commit, proved: commit,
    } as KeptTask)
    sending.set(r.threadId, Promise.resolve())
    byAgent.run = async (_s, _cmd, env) => {
      if (env.FAST_INVENTORY) return ok(JSON.stringify({ ok: true, elapsedMs: 1, threads: [r] }))
      if (env.QN) return ok(`@retry its thread is not settled\t${r.worktreePath}\n@done\n`)
      return ok()
    }
    await cleanQuest(q)
    sending.delete(r.threadId)
    const cl = get("quest", q.id)!.cleanup!
    remove("task", "q-cl-66-1")
    remove("quest", q.id)
    assert.equal(cl.next! - cl.at, 2_000, `worktree held by transient sending must retry in 2000ms, got ${cl.next! - cl.at}`)
  }

  // 8f. Terminal / protected reasons MUST keep 10m backoff (or clean without retry for final: true)
  {
    // Retained parked rental with worktree "its thread is not settled" -> MUST stay 10m!
    const qRet = mkEnded(67)
    const rRet = mkRow(67)
    save("task", {
      id: "q-cl-67-1", n: 1, quest: qRet.id, title: "Ret", brief: "Ret", state: "done", tries: 1, after: [],
      run: mkRun(rRet.threadId, rRet.branch!),
      parked: { thread: rRet.threadId, branch: rRet.branch!, why: "parked" },
      retainedRental: { server: "rent-1", at: now },
    } as unknown as KeptTask)
    byAgent.run = async (_s, _cmd, env) => {
      if (env.FAST_INVENTORY) return ok(JSON.stringify({ ok: true, elapsedMs: 1, threads: [rRet] }))
      if (env.QN) return ok(`@retry its thread is not settled\t${rRet.worktreePath}\n@done\n`)
      return ok()
    }
    await cleanQuest(qRet)
    const clRet = get("quest", qRet.id)!.cleanup!
    remove("task", "q-cl-67-1")
    remove("quest", qRet.id)
    assert.equal(clRet.next! - clRet.at, cleanupTiming.waits[0],
      `retained rental worktree must stay on 10m backoff, got ${clRet.next! - clRet.at}`)

    // Final kept worktree (@kept has uncommitted changes) -> cleaned=true, no retry!
    const qFin = mkEnded(68)
    byAgent.run = async (_s, _cmd, env) => {
      if (env.FAST_INVENTORY) return ok(JSON.stringify({ ok: true, elapsedMs: 1, threads: [] }))
      if (env.QN) return ok(`@kept has uncommitted changes\t${home}/.t3/worktrees/w-68\n@done\n`)
      return ok()
    }
    await cleanQuest(qFin)
    const savedFin = get("quest", qFin.id)!
    remove("quest", qFin.id)
    assert.equal(savedFin.cleaned, true, "final kept worktree must not schedule retries")
    assert.equal(savedFin.cleanup?.next, undefined)
  }

  // 8g. Ordinary shown busy (status=running) retries in 2s; pinned/snoozed stays 10m
  {
    const qBusy = mkEnded(69)
    const rBusy = mkRow(69)
    byAgent.run = async (_s, cmd, env) => {
      if (env.FAST_INVENTORY) return ok(JSON.stringify({ ok: true, elapsedMs: 1, threads: [rBusy] }))
      if (cmd.includes("thread show")) return ok(JSON.stringify({ thread: { ...rBusy, status: "running", runCount: 1 }, messages: [] }))
      if (env.QN) return ok(`@retry its thread is not settled\t${rBusy.worktreePath}\n@done\n`)
      return ok()
    }
    await cleanQuest(qBusy)
    const clBusy = get("quest", qBusy.id)!.cleanup!
    remove("quest", qBusy.id)
    assert.equal(clBusy.next! - clBusy.at, 2_000, `ordinary running thread on show must retry in 2000ms, got ${clBusy.next! - clBusy.at}`)

    const qPin = mkEnded(70)
    const rPin = mkRow(70)
    byAgent.run = async (_s, cmd, env) => {
      if (env.FAST_INVENTORY) return ok(JSON.stringify({ ok: true, elapsedMs: 1, threads: [rPin] }))
      if (cmd.includes("thread show")) return ok(JSON.stringify({ thread: { ...rPin, pinned: true, runCount: 1 }, messages: [] }))
      if (env.QN) return ok(`@retry its thread is not settled\t${rPin.worktreePath}\n@done\n`)
      return ok()
    }
    await cleanQuest(qPin)
    const clPin = get("quest", qPin.id)!.cleanup!
    remove("quest", qPin.id)
    assert.equal(clPin.next! - clPin.at, cleanupTiming.waits[0], `pinned thread on show must keep 10m backoff, got ${clPin.next! - clPin.at}`)
  }
})

// --- 9. Ordinary terminal cleanup respects disabled schedule, disabled during inspection, re-enable, crash after submit & Take back ---
await check("ordinary-terminal-cleanup-disabled-reenable-and-takeback", async () => {
  const mkTerm = (n: number, state: "delivered" | "stopped") => save("quest", {
    id: `q-dis-${n}`, project: p.id, n, title: `Dis ${n}`, goal: "G", round: 1,
    at: now, ended: now, state, closed: true, cleaned: false,
  })
  const mkRow = (n: number): Row => ({
    threadId: `dis-t-${n}`, projectId: "ws", title: `[Q${n}][T1][BUILDER] Work`,
    branch: `ichor/q${n}-1-abc`, worktreePath: `${home}/.t3/worktrees/dis-t-${n}`,
    status: "completed", link: "", createdAt: stamp, updatedAt: stamp, settled: false, activeRunId: null,
  })

  // 9a. Disabled schedule blocks thread settlement on both delivered and stopped quests while keeping worktree protected
  for (const [n, state] of [[71, "delivered"], [72, "stopped"]] as const) {
    save("schedule", { ...schedule, on: false })
    const q = mkTerm(n, state)
    const r = mkRow(n)
    let settles = 0, folderCalls = 0
    byAgent.run = async (_s, cmd, env) => {
      if (env.FAST_INVENTORY) return ok(JSON.stringify({ ok: true, elapsedMs: 1, threads: [r] }))
      if (cmd.includes("thread show")) return ok(JSON.stringify({ thread: { ...r, runCount: 1 }, messages: [] }))
      if (cmd.includes("thread settle")) { settles++; r.settled = true; return ok() }
      if (env.QN) { folderCalls++; return ok(`@retry its thread is not settled\t${r.worktreePath}\n@done\n`) }
      return ok()
    }
    await cleanQuest(q)
    const saved = get("quest", q.id)!
    assert.equal(settles, 0, `${state}: disabled cleanup must not settle threads`)
    assert.equal(folderCalls, 1, `${state}: Git folder cleanup still runs independently`)
    assert.equal(saved.cleaned, false, `${state}: quest with unsettled thread must remain uncleaned`)
    assert(saved.cleanup?.left.some(x => x.kind === "thread" && x.thread === r.threadId), `${state}: disabled thread must stay in cleanup.left`)

    // Re-enable schedule: settles ONCE with durable receipt, and Take back restores + protects
    save("schedule", { ...schedule, on: true })
    save("quest", { ...saved, cleanup: { ...saved.cleanup!, next: Date.now() - 1 } })
    byAgent.run = async (_s, cmd, env) => {
      if (env.FAST_INVENTORY) return ok(JSON.stringify({ ok: true, elapsedMs: 1, threads: [r] }))
      if (cmd.includes("thread show")) return ok(JSON.stringify({ thread: { ...r, runCount: 1 }, messages: [] }))
      if (cmd.includes("thread settle")) { settles++; r.settled = true; return ok() }
      if (cmd.includes("thread unsettle")) { r.settled = false; return ok() }
      if (env.QN) return ok("@done\n")
      return ok()
    }
    await cleanQuest(get("quest", q.id)!)
    assert.equal(settles, 1, `${state}: re-enabled cleanup must settle exactly once`)
    assert.equal(get("quest", q.id)?.cleaned, true)
    const receipt = all("routine").find(x => x.kind === "threads" && x.threads?.some(t => t.thread === r.threadId))
    assert(receipt, `${state}: terminal settlement must record a durable receipt for Take back`)
    await takeBackThreads(receipt)
    assert.equal(r.settled, false, `${state}: Take back must restore the thread`)
    assert(get("schedule", "threads")?.keep?.includes(r.threadId), `${state}: Take back must add thread to keep`)
    save("schedule", schedule)
    remove("quest", q.id)
  }

  // 9b. Disabled during inspection aborts before t3.settle
  {
    save("schedule", { ...schedule, on: true })
    const q = mkTerm(73, "delivered")
    const r = mkRow(73)
    let settles = 0
    byAgent.run = async (_s, cmd, env) => {
      if (env.FAST_INVENTORY) return ok(JSON.stringify({ ok: true, elapsedMs: 1, threads: [r] }))
      if (cmd.includes("thread show")) {
        save("schedule", { ...schedule, on: false })
        return ok(JSON.stringify({ thread: { ...r, runCount: 1 }, messages: [] }))
      }
      if (cmd.includes("thread settle")) { settles++; r.settled = true; return ok() }
      if (env.QN) return ok(`@retry its thread is not settled\t${r.worktreePath}\n@done\n`)
      return ok()
    }
    await cleanQuest(q)
    save("schedule", schedule)
    remove("quest", q.id)
    assert.equal(settles, 0, "disabling cleanup during inspection must abort before settle")
  }

  // 9c. Interrupted immediately after submission reconciles once without duplicate settle
  {
    save("schedule", { ...schedule, on: true })
    const q = mkTerm(74, "delivered")
    const r = mkRow(74)
    let settles = 0, showCalls = 0
    byAgent.run = async (_s, cmd, env) => {
      if (env.FAST_INVENTORY) return ok(JSON.stringify({ ok: true, elapsedMs: 1, threads: [r] }))
      if (cmd.includes("thread show")) {
        showCalls++
        // First show (pre-settle): open; second show (post-lost-reply ask): unavailable to simulate crash before confirm;
        // third show (recovery): settled=true!
        if (showCalls === 2) return { ok: false, out: "", err: "lost", lost: true }
        return ok(JSON.stringify({ thread: { ...r, runCount: 1 }, messages: [] }))
      }
      if (cmd.includes("thread settle")) {
        settles++
        r.settled = true // Actually settled on worker, but reply lost!
        return { ok: false, out: "", err: "lost", lost: true }
      }
      if (env.QN) return ok(`@retry its thread is not settled\t${r.worktreePath}\n@done\n`)
      return ok()
    }
    await cleanQuest(q)
    assert.equal(settles, 1)
    assert(all("routine").some(x => x.lifecyclePending?.some(t => t.thread === r.threadId)),
      "lost reply after submission must leave durable lifecyclePending intent")
    await recoverQuestThreads()
    assert.equal(settles, 1, "recovery after lost reply must not submit settle twice")
    assert(all("routine").some(x => x.threads?.some(t => t.thread === r.threadId)),
      "recovery must confirm the durable receipt")
    remove("quest", q.id)
  }
})

// --- 10. Busy leftover recovery in cleanup-wake retries held -> idle with no store writes, capped at 3 ---
await check("busy-leftover-recovery-retries-held-to-idle-and-caps-at-3", async () => {
  save("schedule", { ...schedule, on: true })
  const r: Row = {
    threadId: "busy-left-1", projectId: "ws", title: "[Q75][T1][BUILDER] Busy leftover",
    branch: "ichor/q75-1-abc", worktreePath: `${home}/.t3/worktrees/busy-left-1`,
    status: "running", link: "", createdAt: stamp, updatedAt: stamp, settled: false, activeRunId: "run-live",
  }
  const tRun = mkRun(r.threadId, r.branch!)
  save("task", { id: "q-bl-75-1", n: 1, quest: "q-bl-75", title: "T1", brief: "T1", state: "done", tries: 1, after: [], run: tRun, commit, proved: commit } as KeptTask)
  const q = save("quest", {
    id: "q-bl-75", n: 75, project: p.id, title: "BL", goal: "G", state: "delivered", closed: true, cleaned: true,
    at: now, ended: now, round: 1, threads: [r.threadId], agents: [{ ...tRun, n: 1, role: "builder", state: "done" }],
    cleanup: { tries: 7, at: now, left: [{ kind: "thread", server: husk.id, thread: r.threadId, title: r.title, why: "thread is active or protected" }] },
  } as Kept)

  let shows = 0, settles = 0
  byAgent.run = async (_s, cmd, env) => {
    if (env.FAST_INVENTORY) return ok(JSON.stringify({ ok: true, elapsedMs: 1, threads: [r] }))
    if (cmd.includes("thread show")) {
      shows++
      // First inspection sees busy; then becomes idle/completed with NO store writes!
      const busyNow = shows === 1
      if (!busyNow) { r.status = "completed"; r.activeRunId = null }
      return ok(JSON.stringify({ thread: { ...r, runCount: 1 }, messages: [] }))
    }
    if (cmd.includes("thread settle")) { settles++; r.settled = true; return ok() }
    return ok()
  }

  // Test with real watchCleanup timer scheduling (override setTimeout delay 2000 -> 15ms for fast test)
  const origSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = new Proxy(origSetTimeout, {
    apply(target, thisArg, args) {
      if (typeof args[1] === "number" && args[1] >= 2_000) args[1] = 15
      return Reflect.apply(target, thisArg, args)
    },
  })
  const stop = watchCleanup([q], () => {})
  try {
    for (const end = Date.now() + 5_000; !r.settled && Date.now() < end;) await Bun.sleep(10)
  } finally {
    stop()
    globalThis.setTimeout = origSetTimeout
  }
  const settledOk = r.settled
  const leftAfter = get("quest", q.id)?.cleanup?.left ?? []
  remove("task", "q-bl-75-1")
  remove("quest", q.id)
  assert.equal(settledOk, true, `busy leftover becoming idle with no store writes must settle promptly (shows=${shows}, settles=${settles})`)
  assert.equal(settles, 1, "must settle exactly once with no duplicate receipt")
  assert.equal(leftAfter.length, 0, "leftover entry must clear after settlement")

  // 10b. Permanently busy leftover stops durably after 3 meaningful inspections
  const rCap: Row = {
    threadId: "busy-cap-1", projectId: "ws", title: "[Q78][T1][BUILDER] Stays busy",
    branch: "ichor/q78-1-abc", worktreePath: `${home}/.t3/worktrees/busy-cap-1`,
    status: "running", link: "", createdAt: stamp, updatedAt: stamp, settled: false, activeRunId: "run-live",
  }
  const cRun = mkRun(rCap.threadId, rCap.branch!)
  save("task", { id: "q-bl-78-1", n: 1, quest: "q-bl-78", title: "T1", brief: "T1", state: "done", tries: 1, after: [], run: cRun, commit, proved: commit } as KeptTask)
  const qCap = save("quest", {
    id: "q-bl-78", n: 78, project: p.id, title: "Cap", goal: "G", state: "delivered", closed: true, cleaned: true,
    at: now, ended: now, round: 1, threads: [rCap.threadId], agents: [{ ...cRun, n: 1, role: "builder", state: "done" }],
    cleanup: { tries: 7, at: now, left: [{ kind: "thread", server: husk.id, thread: rCap.threadId, title: rCap.title, why: "thread is active or protected" }] },
  } as Kept)
  let capShows = 0
  byAgent.run = async (_s, cmd, env) => {
    if (env.FAST_INVENTORY) return ok(JSON.stringify({ ok: true, elapsedMs: 1, threads: [rCap] }))
    if (cmd.includes("thread show")) { capShows++; return ok(JSON.stringify({ thread: { ...rCap, runCount: 1 }, messages: [] })) }
    return ok()
  }
  globalThis.setTimeout = new Proxy(origSetTimeout, {
    apply(target, thisArg, args) {
      if (typeof args[1] === "number" && args[1] >= 2_000) args[1] = 15
      return Reflect.apply(target, thisArg, args)
    },
  })
  const stopCap = watchCleanup([qCap], () => {})
  try {
    for (const end = Date.now() + 5_000; capShows < 3 && Date.now() < end;) await Bun.sleep(10)
    await Bun.sleep(80)
  } finally {
    stopCap()
    globalThis.setTimeout = origSetTimeout
  }
  const capItem = get("quest", qCap.id)?.cleanup?.left[0]
  remove("task", "q-bl-78-1")
  remove("quest", qCap.id)
  assert.equal(capShows, 3, `permanently busy leftover must stop at 3 inspections, got ${capShows}`)
  assert.equal(capItem?.kind === "thread" ? capItem.repairTries : undefined, 3)
  assert.match(capItem?.why ?? "", /active-run/)
})

// --- 11. Open cleanup: after 6 timers, externally settled child still settles parent via bounded reconciliation; cleared routine run wakes immediately ---
await check("open-cleanup-bounded-reconcile-and-cleared-routine-wake", async () => {
  save("schedule", { ...schedule, on: true })
  // 11a. Exhaust all 6 fast timers while an unsettled child blocks parent, then settle child externally
  const parentRow: Row = {
    threadId: "rec-parent", projectId: "ws", title: "[Q76][T1][BUILDER] Parent",
    branch: "ichor/q76-1-par", status: "completed", link: "", createdAt: stamp, updatedAt: stamp, settled: false, activeRunId: null,
  }
  const childRow: Row = {
    threadId: "rec-child", projectId: "ws", title: "Child", parentThreadId: "rec-parent",
    status: "completed", link: "", createdAt: stamp, updatedAt: stamp, settled: false, activeRunId: null,
  }
  const q1 = save("quest", { id: "q-rec-76", n: 76, project: p.id, title: "Rec", goal: "G", state: "working", at: now, round: 1, threads: ["rec-parent"] } as Kept)
  save("task", { id: "q-rec-76-1", n: 1, quest: q1.id, title: "T1", brief: "T1", state: "done", tries: 1, after: [], run: mkRun("rec-parent", parentRow.branch!), commit, proved: commit } as KeptTask)

  let fastReads = 0, settles = 0
  const scheduledDelays: number[] = []
  byAgent.run = async (_s, cmd, env) => {
    if (env.FAST_INVENTORY) {
      fastReads++
      // After initial + 6 fast retries (7 reads total), settle the child externally with NO store write!
      if (fastReads >= 8) childRow.settled = true
      return ok(JSON.stringify({ ok: true, elapsedMs: 1, threads: [parentRow, childRow] }))
    }
    if (cmd.includes("thread show")) return ok(JSON.stringify({ thread: { ...parentRow, runCount: 1 }, messages: [] }))
    if (cmd.includes("thread settle")) { settles++; parentRow.settled = true; return ok() }
    return ok()
  }

  const origSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = new Proxy(origSetTimeout, {
    apply(target, thisArg, args) {
      if (typeof args[1] === "number" && args[1] >= 2_000) {
        scheduledDelays.push(args[1])
        args[1] = 10
      }
      return Reflect.apply(target, thisArg, args)
    },
  })
  const stop1 = watchCleanup([q1], () => {})
  try {
    for (const end = Date.now() + 5_000; !parentRow.settled && Date.now() < end;) await Bun.sleep(10)
  } finally {
    stop1()
    globalThis.setTimeout = origSetTimeout
  }
  remove("task", "q-rec-76-1")
  remove("quest", q1.id)
  assert.equal(parentRow.settled, true, `parent must settle via bounded reconciliation after 6 timers (reads=${fastReads}, delays=${JSON.stringify(scheduledDelays)})`)
  assert.equal(settles, 1)
  assert(scheduledDelays.includes(300_000), `expected bounded 5-minute reconciliation delay (300000ms), got ${JSON.stringify(scheduledDelays)}`)

  // 11b. Routine run/blocker cleared on a finished leader wakes immediately without restart
  const leaderRow: Row = {
    threadId: "ldr-77", projectId: "ws", title: "[Q77][LEADER] Plan",
    branch: "ichor/q77-plan-1", status: "completed", link: "", createdAt: stamp, updatedAt: stamp, settled: false, activeRunId: null,
  }
  const lRun = mkRun("ldr-77", leaderRow.branch!)
  const q2 = save("quest", {
    id: "q-rec-77", n: 77, project: p.id, title: "Ldr", goal: "G", state: "working", at: now, round: 1,
    threads: ["ldr-77"], leader: lRun, agents: [{ ...lRun, role: "leader", state: "done" }],
  } as Kept)
  const blocker = save("routine", {
    id: "rt-block-77", project: p.id, kind: "tidy", state: "running", at: now,
  })
  let ldrSettled = false
  byAgent.run = async (_s, cmd, env) => {
    if (env.FAST_INVENTORY) return ok(JSON.stringify({ ok: true, elapsedMs: 1, threads: [leaderRow] }))
    if (cmd.includes("thread show")) return ok(JSON.stringify({ thread: { ...leaderRow, runCount: 1 }, messages: [] }))
    if (cmd.includes("thread settle")) { ldrSettled = true; leaderRow.settled = true; return ok() }
    return ok()
  }
  const stop2 = watchCleanup([q2], () => {})
  await Bun.sleep(40)
  assert.equal(ldrSettled, false, "running tidy routine without branch must block leader settlement")
  save("routine", { ...blocker, state: "done", ended: Date.now() })
  for (const end = Date.now() + 4_000; !ldrSettled && Date.now() < end;) await Bun.sleep(10)
  stop2()
  remove("routine", blocker.id)
  remove("quest", q2.id)
  assert.equal(ldrSettled, true, "completing tidy routine must wake blocked leader settlement without listener restart")
})

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed:\n- ${failures.join("\n- ")}`)
  process.exit(1)
}
console.log("\nALL quest-thread-autosettle checks PASSED")
