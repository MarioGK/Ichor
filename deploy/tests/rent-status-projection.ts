/** A worker with its own checkout, T3 home, runtime and projection database. */
import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const script = readFileSync(new URL("../../src/rent-status.py", import.meta.url), "utf8")
const home = mkdtempSync(join(tmpdir(), "ichor-status-"))
const checkout = join(home, "ichor/projects/work")
const t3 = join(home, "T3 #1")
const data = join(t3, "userdata")
mkdirSync(checkout, { recursive: true })
mkdirSync(data, { recursive: true })
const file = join(data, "statev2.sqlite")
const db = new Database(file, { create: true })
const P = "orchestration_v2_projection_"
const now = Date.now()
const ago = (seconds: number) => new Date(now - seconds * 1000).toISOString()
let healthy = true
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch(req) {
    return new Response(null, { status: healthy && req.method === "HEAD" && new URL(req.url).pathname === "/" ? 200 : 503 })
  },
})
const runtime = join(data, "server-runtime.json")
writeFileSync(runtime, JSON.stringify({ port: server.port, serverVersion: "fixture", startedAt: ago(300) }))

async function check(input: string, expected: unknown[] = []) {
  const before = readFileSync(file)
  // Skip host site-packages startup hooks so stderr belongs to the helper.
  const child = Bun.spawn(["python3", "-I", "-S", "-c", script], {
    env: { PATH: process.env.PATH!, HOME: home, T3CODE_HOME: t3 },
    stdin: Buffer.from(input), stdout: "pipe", stderr: "pipe",
  })
  const [code, output, errors] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ])
  assert.equal(code, 0)
  assert.equal(errors, "")
  assert.deepEqual(readFileSync(file), before)
  const result = JSON.parse(output)
  assert.ok(Number.isFinite(result.elapsedMs) && result.elapsedMs >= 0)
  assert.deepEqual(result, { elapsedMs: result.elapsedMs, rows: expected })
}

try {
  db.exec(`
    CREATE TABLE projection_projects(project_id TEXT, workspace_root TEXT, deleted_at TEXT, archived_at TEXT);
    CREATE TABLE ${P}metadata(projection_name TEXT, schema_version INTEGER);
    INSERT INTO ${P}metadata VALUES ('thread-projections', 2);
    CREATE TABLE ${P}threads(thread_id TEXT, project_id TEXT, active_provider_thread_id TEXT,
      updated_at TEXT, archived_at TEXT, deleted_at TEXT, fork_run_ids_json TEXT);
    CREATE TABLE ${P}runs(thread_id TEXT, ordinal INTEGER, run_id TEXT, status TEXT,
      provider_thread_id TEXT, requested_at TEXT, completed_at TEXT);
    CREATE TABLE ${P}runtime_requests(thread_id TEXT, status TEXT);
    CREATE TABLE ${P}provider_threads(thread_id TEXT, provider_thread_id TEXT, status TEXT,
      last_run_ordinal INTEGER, payload_json TEXT);
    CREATE TABLE ${P}run_attempts(thread_id TEXT, run_id TEXT, status TEXT, provider_thread_id TEXT, attempt_ordinal INTEGER);
    CREATE TABLE ${P}turn_items(thread_id TEXT, ordinal INTEGER, run_id TEXT, type TEXT,
      status TEXT, updated_at TEXT, payload_json TEXT);
  `)
  db.run("INSERT INTO projection_projects VALUES ('local', ?, NULL, NULL), ('old', ?, 'deleted', NULL), ('work', ?, NULL, NULL)",
    [checkout, checkout, checkout + "-other"])
  const threads: string[] = []
  function add(id: string, at = ago(8), count = 1) {
    threads.push(id)
    db.run(`INSERT INTO ${P}threads VALUES (?, 'local', ?, ?, NULL, NULL, NULL)`, [id, id, at])
    for (let n = 1; n <= count; n++) {
      db.run(`INSERT INTO ${P}runs VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [id, n, id + n, n === count ? "running" : "completed", id, ago(120), n === count ? null : ago(110)])
    }
    db.run(`INSERT INTO ${P}provider_threads VALUES (?, ?, 'active', ?, ?)`,
      [id, id, count, JSON.stringify({ pendingBackgroundTasks: id === "background" ? ["secret"] : [] })])
    db.run(`INSERT INTO ${P}run_attempts VALUES (?, ?, 'running', ?, 1)`, [id, id + count, id])
    db.run(`INSERT INTO ${P}turn_items VALUES (?, 1, ?, 'reasoning', 'running', ?, ?)`,
      [id, id + count, at, JSON.stringify({ text: "secret" })])
  }
  add("one")
  add("two", ago(4), 3)
  add("stale", ago(90))
  add("future", ago(-90))
  add("invalid", "2026-02-30T00:00:00Z")
  add("overlap", ago(6), 2)
  for (const id of ["foreign", "pending", "background", "duplicate", "missing", "quiet", "wrong", "ended", "archived", "starting", "retry"]) add(id)
  db.exec(`
    INSERT INTO ${P}run_attempts VALUES ('retry','retry1','failed','retry',2);
    UPDATE ${P}threads SET project_id='work' WHERE thread_id='foreign';
    INSERT INTO ${P}runtime_requests VALUES ('pending','pending'), ('one','resolved');
    UPDATE ${P}runs SET status='completed' WHERE thread_id='background';
    INSERT INTO ${P}threads SELECT * FROM ${P}threads WHERE thread_id='duplicate';
    DELETE FROM ${P}turn_items WHERE thread_id='missing';
    UPDATE ${P}turn_items SET run_id='one1' WHERE thread_id='wrong';
    UPDATE ${P}runs SET status='running' WHERE thread_id='overlap';
    UPDATE ${P}runs SET completed_at='ended' WHERE thread_id='ended';
    UPDATE ${P}threads SET archived_at='archived' WHERE thread_id='archived';
    UPDATE ${P}runs SET status='starting' WHERE thread_id='starting';
  `)
  db.run(`UPDATE ${P}turn_items SET updated_at=? WHERE thread_id='quiet'`, [ago(90)])
  const batch = JSON.stringify({ project: "work", threads: [...threads, "one", "absent"] })
  const one = { thread: "one", state: "busy", runs: 1, updatedAt: ago(8) }
  const two = { thread: "two", state: "busy", runs: 3, updatedAt: ago(4) }
  await check(batch, [one, two])
  db.exec(`INSERT INTO ${P}runtime_requests VALUES ('one','pending');
    UPDATE ${P}runs SET status='completed' WHERE thread_id='two';`)
  await check(batch)
  db.exec(`UPDATE ${P}runtime_requests SET status='resolved' WHERE thread_id='one'`)
  await check(batch, [one])
  await check("{")
  await check(JSON.stringify({ project: "../work", threads: ["one"] }))
  await check(JSON.stringify({ project: "work", threads: Array(129).fill("one") }))
  healthy = false
  await check(batch)
  healthy = true
  db.run("INSERT INTO projection_projects VALUES ('another', ?, NULL, NULL)", [checkout])
  await check(batch)
  db.exec(`DELETE FROM projection_projects WHERE project_id='another'; UPDATE ${P}metadata SET schema_version=3;`)
  await check(batch)
  db.exec(`UPDATE ${P}metadata SET schema_version=2; DROP TABLE ${P}runtime_requests;`)
  await check(batch)
  console.log("ok  read-only worker snapshot preserves times and counts, rejects uncertain activity and schema drift")
} finally {
  server.stop(true)
  db.close()
  rmSync(home, { recursive: true, force: true })
}
