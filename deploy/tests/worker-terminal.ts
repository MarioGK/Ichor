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
  const p = save("project", { id: "p", name: "Retry", url: home + "/remote", branch: "main", servers: [], rule: "any",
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
  git("init", "--bare", "-q", home + "/remote")
  git("-C", checkout, "remote", "add", "origin", home + "/remote")
  git("-C", checkout, "push", "origin", "main")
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
  let reads = 0, parks = 0, pickups = 0, sends = 0, backup = false, enqueue = "", commit = ""
  const bases: string[] = []
  let asleep = false, sleepingCalls = 0, unexpected = false, status = "completed", errorTurn = "old:ordinal:2"
  byAgent.run = async (server, script, env) => {
    if (asleep && server.id === s.id) { sleepingCalls++; throw Error("Sleeping server") }
    const runCount = 2, latestRunId = "old:ordinal:2"
    const row = { threadId: "old", title: "[Q45][T8][BUILDER] Part", projectId: "project", worktreePath: tree, branch,
      createdAt: "2026-01-01", updatedAt: "2026-01-02", status, latestRunId, runCount, activeRunId: status === "running" ? latestRunId : null }
    if (script.includes("thread list")) return { ok: true, out: JSON.stringify(asleep && !unexpected ? [] : [row]), err: "" }
    if (script.includes("thread show")) return { ok: true, out: JSON.stringify({ thread: row, messages: [{ role: "assistant", text: "", runId: latestRunId }],
      ...(status === "failed" && { error: { runId: errorTurn, message: "Provider quota reached" } }) }), err: "" }
    if (script.includes("statev2.sqlite") || script.includes("@writer")) {
      if (script.includes("statev2.sqlite")) reads++
      const r = Bun.spawnSync(["bash", "-c", script], { env: { ...process.env, ...env, HOME: home, T3CODE_HOME: home + "/.t3" } })
      return { ok: r.success, out: r.stdout.toString(), err: r.stderr.toString() }
    }
    if (script.includes(t3.PICKUP)) {
      pickups++
      if (!asleep) assert.equal(env.EXPECTED_COPY, commit)
      bases.push(env.NEW!)
      return { ok: true, out: "@ready\n@from " + env.EXPECTED_COPY + "\n", err: "" }
    }
    throw Error("Unexpected command")
  }
  const parking = spyOn(t3, "park").mockImplementation(async (_, __, ___, verify) => {
    parks++
    assert.equal(verify?.project, p.id)
    assert.match(verify!.revision, /^[a-f0-9]{16}$/)
    return { ok: backup, commit }
  })
  spyOn(t3, "start").mockImplementation(async (host, __, x) => {
    if (enqueue) db.run("INSERT INTO orchestration_v2_projection_runs VALUES('old',?,'followup')", [enqueue])
    await x.beforeSubmit!()
    sends++
    return { ...t.run!, server: host.id, branch: x.branch, thread: asleep ? "awake-replacement" : "replacement", ended: undefined }
  })
  save("task", t)
  resetTaskForRetry(t, { parkWork: true })
  const step = () => {
    // Simulate the active worker reporting its load even when Git and the T3 probes take over a minute.
    const host = get("server", asleep ? "awake" : s.id)
    if (host?.on && host.load) save("server", { ...host, load: { ...host.load, at: Date.now() } })
    return taskStep(q.id, t.id)
  }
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
  assert.match(taskWaits.get(t.id)!.wait, /queued turn/)
  assert.equal(get("quest", q.id)?.wait?.key, "worker:checking")
  console.log("A queued turn was identified separately from capacity without opening an owner question.")
  for (const status of ["running", "waiting", "unknown"]) {
    db.run("UPDATE orchestration_v2_projection_runs SET status=? WHERE status!='failed'", [status])
    restart()
    await waiting()
    assert.doesNotMatch(taskWaits.get(t.id)!.wait, /queued turn/)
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
  const expire = () => {
    const task = part(), repairs = task.workerRepairs!
    save("task", { ...task, workerRepairs: { ...repairs, pickup: { ...repairs.pickup!, retryAt: 1 } } } as KeptTask)
  }
  expire()
  backup = true
  await waiting()
  assert.deepEqual([parks, pickups], [2, 0], "a successful backup without a verified commit cannot release the checkout")
  expire()
  commit = "b".repeat(40)
  enqueue = "queued"
  await waiting()
  assert.deepEqual([parks, pickups], [3, 1])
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

  const { recoverProvider } = await import("../../src/engine/provider-recovery.ts")
  const { fresh } = await import("../../src/engine/kept.ts")
  status = "running"
  const running = save("task", { ...t, state: "running", run: { ...t.run!, ended: undefined, seenCount: 1 } })
  await recoverProvider(p, fresh(q)!, running, "Provider retry")
  assert.equal(part().state, "running")
  assert.equal(part().providerRecovery?.phase, "blocked")
  status = "failed"
  errorTurn = "first"
  save("task", { ...part(), providerRecovery: { ...part().providerRecovery!, retryAt: 1 } } as KeptTask)
  await recoverProvider(p, fresh(q)!, part(), "Provider retry")
  assert.equal(part().state, "running", "a different turn’s error cannot release a writer")
  errorTurn = "old:ordinal:2"
  writeFileSync(tree + "/edit", "late change")
  save("task", { ...part(), providerRecovery: { ...part().providerRecovery!, retryAt: 1 } } as KeptTask)
  await recoverProvider(p, fresh(q)!, part(), "Provider retry")
  assert.equal(part().state, "waiting", part().providerRecovery?.why)
  assert.equal(part().providerRecovery?.attempts, 1)
  assert.equal(part().parked?.verifyTerminal, true)
  assert.equal(readFileSync(tree + "/edit", "utf8"), "late change")
  writeFileSync(tree + "/edit", "keep me")
  status = "completed"
  console.log("The running turn stayed owned. Once failed, its late edit was preserved and one retry was queued.")
  parking.mockRestore()
  const { backupBeforeSleep, recordCopies, protectedDisk } = await import("../../src/worker-backup.ts")
  const { queuedWait, terminalRevision } = await import("../../src/engine/worker-terminal.ts")
  const rental = save("server", { ...s, rented: { instance: "fake", state: "awake", made: 1, project: p.id } })
  save("task", t)
  assert.ok(protectedDisk(s.id))
  db.exec("INSERT INTO orchestration_v2_projection_runs VALUES('old','queued','pending')")
  const blocked = await t3.park(rental)
  assert.equal(blocked.ok, true, blocked.why)
  assert.equal(blocked.copies, undefined, "queued follow-up still owns the work, even after a successful backup")
  db.exec("DELETE FROM orchestration_v2_projection_runs WHERE run_id='pending'")
  let callsToSave = 0
  const saveWork = () => ++callsToSave === 1 ? Promise.resolve(blocked) : t3.park(rental)
  assert.equal(await backupBeforeSleep(rental, saveWork, () => false), blocked)
  assert.equal(callsToSave, 1, "forced sleep never waits for a queued provider")
  callsToSave = 0
  const done = await backupBeforeSleep(rental, saveWork, () => true)
  assert.equal(callsToSave, 2)
  callsToSave = 0
  assert.equal(await backupBeforeSleep(rental, async () => { callsToSave++; return blocked }, () => true), blocked)
  assert.equal(callsToSave, 2, "a stuck queue must not keep a paid machine awake")
  assert.equal(done.ok, true, done.why)
  assert.equal(done.copies?.length, 1)
  const sleeping = save("server", { ...rental, on: false, load: undefined, rented: { ...rental.rented!, state: "asleep", idle_since: 42 } })
  resetTaskForRetry(t)
  assert.match(queuedWait(part())!.wait, /asleep without a verified backup/)
  assert.ok(protectedDisk(s.id))
  recordCopies(rental, done.copies!)
  assert.equal(queuedWait(part()), undefined)
  console.log("One bounded idle recheck. Forced sleep never delayed. Missing receipt kept the disk and exposed the wait.")
  asleep = true
  const calls = reads
  assert.equal(await terminalRevision(p, part()), done.copies![0]!.commit)
  assert.equal(reads, calls, "a sleeping worker must not be contacted")
  const pickup = (expected: string) => Bun.spawnSync(["bash", "-ec", t3.PICKUP], { cwd: checkout,
    env: { PATH: process.env.PATH!, HOME: home, EXPECTED_COPY: expected, B: "main", NEW: "retry-parked", OLD: branch, PARKED: t3.parkedRef(t.run!) } })
  assert.equal(pickup("a".repeat(40)).success, false)
  const correct = pickup(done.copies![0]!.commit)
  assert.ok(correct.success, correct.stderr.toString())
  assert.equal(execFileSync("git", ["-C", home + "/remote", "show", "retry-parked:edit"], { encoding: "utf8" }), "keep me")
  const queued = part()
  // Reproduce the stale initial reading from a 97.5-second suite run without sleeping.
  save("server", { ...s, load: { ...s.load!, at: Date.now() - 97_500 }, id: "awake", ssh: "awake.invalid" })
  const { reconcileWriter } = await import("../../src/engine/worker-ownership.ts")
  unexpected = true
  assert.equal((await reconcileWriter(p, q, queued, "inspect")).state, "blocked", "same thread on the wrong server")
  unexpected = false
  save("task", { ...t, id: "other", n: 9 })
  assert.equal((await reconcileWriter(p, q, queued, "inspect")).state, "blocked", "another task owns the same run")
  save("task", { ...t, id: "other", n: 9, state: "done", run: undefined })
  // The provider recovery path already knows the failed turn's ID before
  // the rental sleeps. A sleep receipt identifies its files, not a live run.
  const beforeRetry = get("quest", q.id)!
  const retry: KeptTask = { ...queued, parked: { ...queued.parked!, snapshot: done.copies![0]!.commit },
    providerRecovery: { attempts: 1, phase: "waiting", why: "", thread: "old", server: s.id, branch,
      started: t.run!.started, token: "prior", runId: "old:ordinal:2" } }
  save("task", { ...retry, sleepCopy: { ...retry.sleepCopy!, commit: "a".repeat(40) } } as KeptTask)
  await step()
  assert.equal(sends, 1, "a different sleep snapshot must not launch")
  save("task", retry)
  await step()
  assert.equal(part().run?.thread, "awake-replacement", part().modelWhy)
  assert.equal(sends, 2)
  assert.equal(sleepingCalls, 0)
  console.log("A provider retry with an existing run ID used the exact sleep receipt. No wake or duplicate launch.")
  save("quest", beforeRetry)
  save("task", queued)
  await step()
  assert.equal(part().run?.thread, "awake-replacement")
  assert.equal(sleepingCalls, 0)
  assert.equal(sends, 3)
  save("task", queued)
  save("server", { ...sleeping, rented: { ...sleeping.rented!, idle_since: 43 } })
  assert.equal(await terminalRevision(p, part()), undefined, "receipt must not survive another sleep")
  save("task", { ...part(), state: "done" })
  assert.equal(protectedDisk(s.id), false)
  const { clearedBuilder } = await import("../../src/worker-terminal-probe.ts")
  const tip = git("-C", checkout, "rev-parse", branch).toString().trim()
  const cleared = (commit = tip) => Bun.spawnSync(["bash", "-c", clearedBuilder], {
    env: { ...process.env, HOME: home, T3CODE_HOME: home + "/.t3", THREAD: "old", ID: "p",
      BRANCH: branch, COMMIT: commit, WORK: tree },
  }).stdout.toString().trim()
  db.exec("DELETE FROM orchestration_v2_projection_runtime_requests; UPDATE orchestration_v2_projection_runs SET status='completed'; UPDATE orchestration_v2_projection_provider_threads SET payload_json='{}'")
  const settle = (settledAt: string | null) => db.run("UPDATE orchestration_v2_projection_threads SET payload_json=? WHERE thread_id='old'",
    [JSON.stringify({ branch, worktreePath: tree, settledAt })])
  settle("2026-01-02")
  assert.equal(cleared(), "", "Never skip an existing checkout")
  git("-C", checkout, "worktree", "remove", "--force", tree)
  settle(null)
  assert.equal(cleared(), "", "A missing checkout alone is insufficient")
  settle("2026-01-02")
  assert.equal(cleared("a".repeat(tip.length)), "")
  assert.match(cleared(), /^@cleared [a-f0-9]{16}$/)
  db.run("INSERT INTO orchestration_v2_projection_runs VALUES('old','queued','late')")
  assert.equal(cleared(), "", "Late queued work invalidates the receipt")
  console.log("Verified the retained Git branch after cleanup. Wrong tips, missing settlement and queued work stayed blocked.")
  db.close()
  console.log("Saved edits survived sleep without a wake. A queued turn, wrong hash and later sleep each invalidated recovery.")
} finally { rmSync(home, { recursive: true, force: true }) }
process.exit(0)
