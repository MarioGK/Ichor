/** A quest deadline isn't evidence that a worker stopped. Use real T3 projection reads and a linked checkout. */
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"

const home = mkdtempSync("/tmp/ichor-terminal-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  await import("../../src/quests.ts")
  const { spyOn } = await import("bun:test")
  const { get, save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { taskStep } = await import("../../src/engine/part.ts")
  const { resetTaskForRetry } = await import("../../src/engine/again.ts")
  const { taskWaits } = await import("../../src/engine/waits.ts")
  const t3 = await import("../../src/t3.ts")
  const model = "codex/gpt-6.3-astra:medium", branch = "ichor/q45-8-36gpu"
  const p = save("project", { id: "p", name: "Retry", url: "https://example.invalid/test", branch: "main", servers: [], rule: "any",
    push: "ask", models: { god: model, leader: model, party: model, judge: model, helper: model } })
  const s = save("server", { id: "one", ssh: "one.invalid", on: true,
    load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 4, totalGb: 8, diskGb: 100 } })
  const q = save("quest", { id: "q", n: 45, title: "Retry", goal: "Work", state: "working", project: p.id, round: 1, at: 1, began: 1 } as Kept)
  const t: KeptTask = { id: "part", n: 8, title: "Part", brief: "Write", quest: q.id, state: "stuck", tries: 1, after: [],
    why: "Not done in time.", run: { server: s.id, thread: "old", model, branch, link: "", started: 1, ended: 2 } }
  const part = () => get("task", t.id) as KeptTask
  const checkout = home + "/ichor/projects/p", tree = home + "/worktree", data = home + "/.t3/userdata"
  mkdirSync(data, { recursive: true })
  const git = (...args: string[]) => execFileSync("git", args, { cwd: home, stdio: "pipe" })
  git("init", "-q", "-b", "main", checkout)
  git("-C", checkout, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Base")
  git("-C", checkout, "worktree", "add", "-qb", branch, tree)
  writeFileSync(tree + "/edit", "keep me")
  const db = new Database(data + "/statev2.sqlite", { create: true })
  db.exec(`CREATE TABLE projection_projects(project_id, workspace_root, deleted_at);
    CREATE TABLE orchestration_v2_projection_threads(thread_id, project_id, deleted_at, payload_json);
    CREATE TABLE orchestration_v2_projection_runs(thread_id, status, run_id);
    CREATE TABLE orchestration_v2_projection_runtime_requests(thread_id, status);
    CREATE TABLE orchestration_v2_projection_provider_threads(thread_id, payload_json);
    INSERT INTO orchestration_v2_projection_runs VALUES('old','failed','first'),('old','queued','second');
    INSERT INTO orchestration_v2_projection_provider_threads VALUES('old','{}');`)
  db.run("INSERT INTO projection_projects VALUES('project',?,NULL)", [checkout])
  db.run("INSERT INTO orchestration_v2_projection_threads VALUES('old','project',NULL,?)", [JSON.stringify({ branch, worktreePath: tree })])
  let reads = 0, parks = 0, pickups = 0, sends = 0, backup = false, enqueue = ""
  const bases: string[] = []
  byAgent.run = async (_, script, env) => {
    if (script.includes("statev2.sqlite")) {
      reads++
      const r = Bun.spawnSync(["bash", "-c", script], { env: { ...process.env, ...env, HOME: home, T3CODE_HOME: home + "/.t3" } })
      return { ok: r.success, out: r.stdout.toString(), err: r.stderr.toString() }
    }
    if (script.includes("list_parked")) {
      pickups++
      bases.push(env.NEW!)
      return { ok: true, out: "@ready\n@from abc123\n", err: "" }
    }
    throw Error("Unexpected command")
  }
  const parking = spyOn(t3, "park").mockImplementation(async () => { parks++; return { ok: backup } })
  spyOn(t3, "start").mockImplementation(async (_, __, x) => {
    if (enqueue) db.run("INSERT INTO orchestration_v2_projection_runs VALUES('old',?,'followup')", [enqueue])
    await x.beforeSubmit!()
    sends++
    return { ...t.run!, branch: x.branch, thread: "replacement", ended: undefined }
  })
  save("task", t)
  resetTaskForRetry(t, { parkWork: true })
  const step = () => taskStep(q.id, t.id)
  const restart = () => save("task", JSON.parse(JSON.stringify(part())))
  const waiting = async () => {
    await step()
    assert.equal(part().state, "waiting")
    assert.equal(part().tries, 0)
    assert.equal(part().workerStart, undefined)
    assert.equal(taskWaits.get(t.id)?.cause, "room")
    assert.ok(!taskWaits.get(t.id)?.owner)
    assert.equal(sends, 0)
  }
  await waiting()
  await waiting()
  assert.deepEqual([reads, parks, pickups], [1, 0, 0])
  for (const status of ["running", "waiting", "unknown"]) {
    db.run("UPDATE orchestration_v2_projection_runs SET status=? WHERE status!='failed'", [status])
    restart()
    await waiting()
  }
  db.exec("UPDATE orchestration_v2_projection_runs SET status='completed'; INSERT INTO orchestration_v2_projection_runtime_requests VALUES('old','pending')")
  restart()
  await waiting()
  db.exec(`DELETE FROM orchestration_v2_projection_runtime_requests; UPDATE orchestration_v2_projection_provider_threads SET payload_json='{"pendingBackgroundTasks":[{}]}'`)
  restart()
  await waiting()
  db.exec("UPDATE orchestration_v2_projection_provider_threads SET payload_json='{}'")
  save("server", { ...s, on: false })
  restart()
  await waiting()
  assert.deepEqual([reads, parks, pickups], [6, 0, 0])
  console.log("Queued, running, waiting, unknown, pending request, background work and offline worker all kept the original checkout.")
  save("server", s)
  restart()
  await waiting()
  assert.deepEqual([parks, pickups], [1, 0])
  backup = true
  enqueue = "queued"
  await waiting()
  assert.deepEqual([parks, pickups], [2, 1])
  db.exec("DELETE FROM orchestration_v2_projection_runs WHERE status='queued'")
  restart()
  enqueue = "completed"
  await waiting()
  restart()
  enqueue = ""
  await step()
  assert.equal(part().run?.thread, "replacement")
  assert.equal(part().tries, 1)
  assert.equal(sends, 1)
  assert.notEqual(bases.at(-1), bases.at(-2), "newly completed work needs a fresh pickup branch")
  assert.equal(readFileSync(tree + "/edit", "utf8"), "keep me")
  console.log("Failed backup and a follow-up queued just before submission blocked replacement. After completion one worker started, with the original edit intact.")

  parking.mockRestore()
  const { recordCopies, protectedDisk } = await import("../../src/worker-backup.ts")
  const { terminalRevision } = await import("../../src/engine/worker-terminal.ts")
  const rental = save("server", { ...s, rented: { instance: "fake", state: "awake", made: 1, project: p.id } })
  save("task", t)
  assert.ok(protectedDisk(s.id))
  git("init", "--bare", "-q", home + "/remote")
  git("-C", checkout, "remote", "add", "origin", home + "/remote")
  git("-C", checkout, "push", "origin", "main")
  db.exec("INSERT INTO orchestration_v2_projection_runs VALUES('old','queued','pending')")
  const blocked = await t3.park(rental)
  assert.equal(blocked.ok, true, blocked.why)
  assert.equal(blocked.copies, undefined, "queued follow-up still owns the work, even after a successful backup")
  db.exec("DELETE FROM orchestration_v2_projection_runs WHERE run_id='pending'")
  const done = await t3.park(rental)
  assert.equal(done.ok, true, done.why)
  assert.equal(done.copies?.length, 1)
  const sleeping = save("server", { ...rental, on: false, load: undefined, rented: { ...rental.rented!, state: "asleep", idle_since: 42 } })
  recordCopies(rental, done.copies!)
  resetTaskForRetry(t)
  const calls = reads
  assert.equal(await terminalRevision(p, part()), done.copies![0]!.commit)
  assert.equal(reads, calls, "a sleeping worker must not be contacted")
  const pickup = (expected: string) => Bun.spawnSync(["bash", "-ec", t3.PICKUP], { cwd: checkout,
    env: { PATH: process.env.PATH!, HOME: home, EXPECTED_COPY: expected, B: "main", NEW: "retry-parked", OLD: branch, PARKED: t3.parkedRef(t.run!) } })
  assert.equal(pickup("a".repeat(40)).success, false)
  const correct = pickup(done.copies![0]!.commit)
  assert.ok(correct.success, correct.stderr.toString())
  assert.equal(execFileSync("git", ["-C", home + "/remote", "show", "retry-parked:edit"], { encoding: "utf8" }), "keep me")
  save("server", { ...sleeping, rented: { ...sleeping.rented!, idle_since: 43 } })
  assert.equal(await terminalRevision(p, part()), undefined, "receipt must not survive another sleep")
  save("task", { ...part(), state: "done" })
  assert.equal(protectedDisk(s.id), false)
  db.close()
  console.log("Saved edits survived sleep without a wake. A queued turn, wrong hash and later sleep each invalidated recovery.")
} finally { rmSync(home, { recursive: true, force: true }) }
process.exit(0)
