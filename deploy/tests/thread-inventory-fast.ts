/** Fast read-only SQLite thread inventory: fixture correctness, safety fallbacks, and TS fallback queue tests. */
import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project, Server } from "../../src/types.ts"

const script = readFileSync(new URL("../../src/thread-inventory-fast.py", import.meta.url), "utf8")
const home = mkdtempSync(join(tmpdir(), "ichor-inv-fast-"))
Object.assign(process.env, { ICHOR_HOME: join(home, "ichor-store"), ICHOR_TEST: "1", TS_KEY: "" })
delete process.env.TS_KEY_FILE
process.on("exit", () => rmSync(home, { recursive: true, force: true }))

const projectId = "proj_alpha"
const checkout = join(home, "ichor", "projects", projectId)
const t3Home = join(home, "t3home")
const dataDir = join(t3Home, "userdata")
mkdirSync(join(checkout, ".git"), { recursive: true })
mkdirSync(dataDir, { recursive: true })

const dbPath = join(dataDir, "statev2.sqlite")
const runtimePath = join(dataDir, "server-runtime.json")
const P = "orchestration_v2_projection_"
const now = Date.now()
const iso = (deltaSeconds: number) => new Date(now + deltaSeconds * 1000).toISOString()

let healthy = true
const httpServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const ok = healthy && req.method === "HEAD" && new URL(req.url).pathname === "/"
    return new Response(null, { status: ok ? 200 : 503 })
  },
})

writeFileSync(runtimePath, JSON.stringify({ port: httpServer.port, serverVersion: "fixture", startedAt: iso(-600) }))

async function runPy(input: string, envHome = home, envT3 = t3Home) {
  const child = Bun.spawn(["python3", "-I", "-S", "-c", script], {
    env: { PATH: process.env.PATH!, HOME: envHome, T3CODE_HOME: envT3 },
    stdin: Buffer.from(input),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  assert.equal(code, 0, stderr)
  assert.equal(stderr, "")
  const parsed = JSON.parse(stdout) as { ok: boolean; reason?: string; elapsedMs: number; threads?: Record<string, unknown>[] }
  assert.ok(Number.isFinite(parsed.elapsedMs) && parsed.elapsedMs >= 0)
  return parsed
}

const db = new Database(dbPath, { create: true })
try {
  db.exec(`
    CREATE TABLE projection_projects(
      project_id TEXT, workspace_root TEXT, deleted_at TEXT, archived_at TEXT
    );
    CREATE TABLE projection_threads(
      thread_id TEXT, project_id TEXT, deleted_at TEXT
    );
    CREATE TABLE ${P}metadata(
      projection_name TEXT, schema_version INTEGER
    );
    INSERT INTO ${P}metadata VALUES ('thread-projections', 2);
    CREATE TABLE ${P}threads(
      thread_id TEXT, project_id TEXT, title TEXT, created_at TEXT, updated_at TEXT,
      archived_at TEXT, deleted_at TEXT, payload_json TEXT
    );
    CREATE TABLE ${P}runs(
      run_id TEXT, thread_id TEXT, ordinal INTEGER, status TEXT, completed_at TEXT
    );
    CREATE TABLE ${P}runtime_requests(
      runtime_request_id TEXT, thread_id TEXT, status TEXT
    );
  `)

  const wsId = "ws-uuid-1"
  db.run("INSERT INTO projection_projects VALUES (?, ?, NULL, NULL)", [wsId, checkout])
  db.run("INSERT INTO projection_projects VALUES ('ws-deleted', ?, '2026-01-01T00:00:00Z', NULL)", [checkout])
  db.run("INSERT INTO projection_projects VALUES ('ws-other', ?, NULL, NULL)", [checkout + "-other"])

  function addThread(opts: {
    id: string
    projectId?: string
    title?: string
    createdAt?: string
    updatedAt?: string
    archivedAt?: string | null
    deletedAt?: string | null
    payload?: Record<string, unknown>
  }) {
    const createdAt = opts.createdAt ?? iso(-300)
    const updatedAt = opts.updatedAt ?? iso(-60)
    const payload = {
      id: opts.id,
      projectId: opts.projectId ?? wsId,
      title: opts.title ?? opts.id,
      createdAt,
      updatedAt,
      ...(opts.payload ?? {}),
    }
    db.run(
      `INSERT INTO ${P}threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [opts.id, opts.projectId ?? wsId, opts.title ?? opts.id, createdAt, updatedAt,
        opts.archivedAt ?? null, opts.deletedAt ?? null, JSON.stringify(payload)],
    )
  }

  // 1. Active running thread with pending request, pin, future snooze, branch, worktree
  addThread({
    id: "t-running",
    title: "Running thread",
    updatedAt: iso(-5),
    payload: {
      branch: "ichor/q1-1-abc",
      worktreePath: join(home, "wt-running"),
      pinnedAt: iso(-100),
      snoozedUntil: iso(3600),
      lineage: { parentThreadId: "t-parent", relationshipToParent: null, rootThreadId: "t-parent" },
    },
  })
  db.run(`INSERT INTO ${P}runs VALUES ('r1', 't-running', 1, 'completed', ?)`, [iso(-200)])
  db.run(`INSERT INTO ${P}runs VALUES ('r2', 't-running', 2, 'running', NULL)`)
  db.run(`INSERT INTO ${P}runtime_requests VALUES ('req1', 't-running', 'pending'), ('req2', 't-running', 'resolved'), ('req3', 't-running', 'cancelled'), ('req4', 't-running', NULL)`)

  // 2. Older non-ended run even though latest run is completed
  addThread({
    id: "t-overlap",
    title: "Overlapping run",
    updatedAt: iso(-10),
    payload: { snoozedUntil: iso(-10) },
  })
  db.run(`INSERT INTO ${P}runs VALUES ('ro1', 't-overlap', 1, 'queued', NULL)`)
  db.run(`INSERT INTO ${P}runs VALUES ('ro2', 't-overlap', 2, 'completed', ?)`, [iso(-15)])

  // 3. Settled completed thread
  addThread({
    id: "t-settled",
    title: "Settled thread",
    updatedAt: iso(-20),
    payload: { settledAt: iso(-18), settledOverride: "settled" },
  })
  db.run(`INSERT INTO ${P}runs VALUES ('rs1', 't-settled', 1, 'completed', ?)`, [iso(-19)])

  // 4. Thread with settledAt but settledOverride = 'unsettled'
  addThread({
    id: "t-override-unsettled",
    title: "Override unsettled",
    updatedAt: iso(-25),
    payload: { settledAt: iso(-22), settledOverride: "unsettled" },
  })

  // 5. Thread with 0 runs -> idle
  addThread({ id: "t-idle", title: "Idle thread", updatedAt: iso(-30) })

  // 6. Excluded threads: subagent, archived, deleted, foreign project
  addThread({
    id: "t-subagent",
    title: "Subagent child",
    updatedAt: iso(-1),
    payload: { lineage: { parentThreadId: "t-running", relationshipToParent: "subagent", rootThreadId: "t-running" } },
  })
  addThread({ id: "t-archived", title: "Archived", archivedAt: iso(-50) })
  addThread({ id: "t-deleted", title: "Deleted", deletedAt: iso(-50) })
  addThread({ id: "t-foreign", projectId: "ws-other", title: "Foreign" })

  // Mirror an existing v2 thread in legacy table (should NOT trigger fallback)
  db.run("INSERT INTO projection_threads VALUES ('t-settled', ?, NULL)", [wsId])

  const bytesBefore = readFileSync(dbPath)
  const req = JSON.stringify({ project: projectId })
  const res = await runPy(req)
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.deepEqual(readFileSync(dbPath), bytesBefore, "SQLite file must remain untouched")

  const rows = res.threads!
  assert.deepEqual(
    rows.map(r => r.threadId),
    ["t-running", "t-overlap", "t-settled", "t-override-unsettled", "t-idle"],
  )

  const running = rows[0]!
  assert.equal(running.projectId, wsId)
  assert.equal(running.title, "Running thread")
  assert.equal(running.status, "running")
  assert.equal(running.link, "")
  assert.equal(running.settled, false)
  assert.equal(running.settledAt, null)
  assert.equal(running.snoozed, true)
  assert.equal(running.pinned, true)
  assert.equal(running.parentThreadId, "t-parent")
  assert.equal(running.activeRunId, "r2")
  assert.equal(running.latestRunId, "r2")
  assert.equal(running.runCount, 2)
  assert.equal(running.waitingForInput, true)
  assert.equal(running.pendingRequestCount, 2)
  assert.equal(running.branch, "ichor/q1-1-abc")
  assert.equal(running.worktreePath, join(home, "wt-running"))

  const overlap = rows[1]!
  assert.equal(overlap.status, "queued")
  assert.equal(overlap.activeRunId, "ro1")
  assert.equal(overlap.latestRunId, "ro2")
  assert.equal(overlap.runCount, 2)
  assert.equal(overlap.snoozed, false)

  const settled = rows[2]!
  assert.equal(settled.status, "completed")
  assert.equal(settled.settled, true)
  assert.equal(settled.activeRunId, null)
  assert.equal(settled.latestRunId, "rs1")
  assert.equal(settled.waitingForInput, false)
  assert.equal(settled.pendingRequestCount, 0)

  assert.equal(rows[3]!.settled, false)
  assert.equal(rows[4]!.status, "idle")
  assert.equal(rows[4]!.runCount, 0)
  assert.equal(rows[4]!.latestRunId, null)

  // Fallback cases
  assert.equal((await runPy(JSON.stringify({ project: "../escape" }))).ok, false)
  assert.equal((await runPy(JSON.stringify({ project: "does-not-exist" }))).reason, "missing_project")
  assert.equal((await runPy("{not-json")).ok, false)

  // Missing .git directory
  const noGitDir = join(home, "ichor", "projects", "no-git")
  mkdirSync(noGitDir, { recursive: true })
  assert.equal((await runPy(JSON.stringify({ project: "no-git" }))).reason, "missing_project")

  // Unhealthy HTTP server
  healthy = false
  assert.equal((await runPy(req)).reason, "server_unhealthy")
  healthy = true

  // Missing runtime file
  assert.equal((await runPy(req, home, join(home, "missing-t3"))).reason, "missing_runtime")

  // Legacy projection_threads row absent from v2
  db.run("INSERT INTO projection_threads VALUES ('legacy-only', ?, NULL)", [wsId])
  assert.equal((await runPy(req)).reason, "legacy_threads")
  db.run("DELETE FROM projection_threads WHERE thread_id='legacy-only'")

  // Ambiguous project match
  db.run("INSERT INTO projection_projects VALUES ('ws-dup', ?, NULL, NULL)", [checkout])
  assert.equal((await runPy(req)).reason, "ambiguous_project")
  db.run("DELETE FROM projection_projects WHERE project_id='ws-dup'")

  // Wrong schema_version
  db.run(`UPDATE ${P}metadata SET schema_version = 3`)
  assert.equal((await runPy(req)).reason, "schema_version")
  db.run(`UPDATE ${P}metadata SET schema_version = 2`)

  // Verify TS wrapper and quest-thread-inventory fallback + queue cap
  const { byAgent } = await import("../../src/servers.ts")
  const { fastListThreads, readQuestInventory } = await import("../../src/quest-thread-inventory.ts")

  const server: Server = { id: "srv-test", on: true, ssh: "fake.invalid" }
  const project: Project = {
    id: projectId,
    name: "Alpha",
    branch: "main",
    url: "https://example.com/alpha.git",
    push: "ask",
    rule: "any",
    servers: [],
    models: { leader: "", party: "", judge: "", helper: "", god: "" },
  }

  let pyCalls = 0
  let cliCalls = 0
  let pyShouldSucceed = true
  let cliDelayMs = 0
  const fakeCliRows = [{
    threadId: "cli-1",
    projectId: wsId,
    title: "From CLI",
    status: "completed",
    link: "",
    updatedAt: iso(-1),
    settled: false,
  }]

  byAgent.run = async (_s, cmd) => {
    if (cmd.includes("python3 -I -c")) {
      pyCalls++
      if (!pyShouldSucceed) return { ok: true, out: JSON.stringify({ ok: false, reason: "simulated" }), err: "" }
      return { ok: true, out: JSON.stringify({ ok: true, elapsedMs: 1.5, threads: rows }), err: "" }
    }
    if (cmd.includes("thread list")) {
      cliCalls++
      if (cliDelayMs) await Bun.sleep(cliDelayMs)
      return { ok: true, out: JSON.stringify(fakeCliRows), err: "" }
    }
    return { ok: false, out: "", err: "unexpected" }
  }

  // Fast path succeeds without invoking CLI
  const fastResult = await fastListThreads(server, project)
  assert.equal(fastResult?.length, 5)
  assert.equal(pyCalls, 1)
  assert.equal(cliCalls, 0)

  const invFast = await readQuestInventory(server, project, "fresh")
  assert.equal(invFast?.length, 5)
  assert.equal(pyCalls, 2)
  assert.equal(cliCalls, 0)

  // Fallback path when SQLite helper returns ok: false
  pyShouldSucceed = false
  const fallbackFast = await fastListThreads(server, project)
  assert.deepEqual(fallbackFast, fakeCliRows)
  assert.equal(cliCalls, 1)

  // Burst queue cap raised from 3 to 16: 10 concurrent fallback reads must all succeed
  cliDelayMs = 15
  const burst = await Promise.all(
    Array.from({ length: 10 }, () => readQuestInventory(server, project, "fresh")),
  )
  assert.equal(burst.length, 10)
  assert.ok(burst.every(b => Array.isArray(b) && b[0]?.threadId === "cli-1"), "all 10 burst callers must be admitted")

  console.log("ok  thread-inventory-fast fixture, safety fallbacks, fast path, CLI fallback, and burst queue cap=16 verified")
} finally {
  httpServer.stop(true)
  db.close()
}
