/** Run the actual checkout and SQLite probes on a disposable worker. */
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"

const home = mkdtempSync("/tmp/ichor-obstruction-")
Object.assign(process.env, { T3CODE_HOME: home + "/.t3", ICHOR_HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  await import("../../src/quests.ts")
  const { save, get } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { attemptKey, recoverWorker, checking } = await import("../../src/engine/worker-start.ts")
  const { hash } = await import("../../src/engine/kept.ts")
  const { wanted } = await import("../../src/agent37.ts")
  const model = "codex/test", title = "[Q4][T1][BUILDER] Write", thread = "old"
  const root = home + "/ichor/projects/demo", work = home + "/work", url = home + "/origin.git"
  const original = "ichor/q4-1-abcde", target = "ichor/q4-1-" + hash("3 " + thread).slice(0,5)
  const at = Date.parse("2026-12-27T00:30:00Z"), iso = (offset: number) => new Date(at + offset).toISOString()
  mkdirSync(root, { recursive: true })
  mkdirSync(home + "/.t3/userdata", { recursive: true })
  mkdirSync(home + "/ichor/git", { recursive: true })
  symlinkSync(root, home + "/ichor/git/demo")
  const git = (...args: string[]) => execFileSync("git", ["-c","user.name=Fixture","-c","user.email=test@example.invalid", ...args], { cwd: root })
  git("init", "-q", "--bare", url)
  git("init", "-q", "-b", "main")
  git("remote", "add", "origin", url)
  git("commit", "-qm", "initial", "--allow-empty")
  git("worktree", "add", "-q", "-b", original, work)
  const file = home + "/.t3/userdata/statev2.sqlite"
  const db = new Database(file)
  db.exec(`CREATE TABLE projection_projects(project_id,workspace_root,deleted_at);
    CREATE TABLE orchestration_v2_projection_threads(project_id,thread_id,payload_json,deleted_at);
    CREATE TABLE orchestration_v2_projection_runs(thread_id,run_id,status);
    CREATE TABLE orchestration_v2_projection_provider_threads(thread_id,payload_json);
    CREATE TABLE orchestration_v2_projection_runtime_requests(thread_id,status);
    CREATE TABLE orchestration_v2_thread_launch_workflows(title,branch);
    CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY,stream_id,event_type,occurred_at,payload_json);
    CREATE TABLE orchestration_command_receipts(aggregate_id,command_type,status,accepted_at);`)
  const meta = { id: thread, projectId: "proj", branch: original, title, settledAt: null, worktreePath: work }
  db.run("INSERT INTO projection_projects VALUES ('proj', ?,NULL)", [root])
  db.run("INSERT INTO orchestration_v2_projection_threads VALUES ('proj','old',?,NULL)", [JSON.stringify(meta)])
  db.run("INSERT INTO orchestration_v2_projection_runs VALUES ('old','r1','failed'),('old','r2','cancelled')")
  const event = (n: number, kind: string, dt: number, data: object, id = thread) =>
    db.run("INSERT INTO orchestration_events VALUES (?,?,?,?,?)", [n,id,kind,iso(dt),JSON.stringify(data)])
  event(1, "thread.created", -8000, meta)
  event(2, "run.updated", -5000, { threadId: thread, id: "r1", startedAt: iso(-5000), status: "running" })
  event(3, "run.updated", 9000, { threadId: thread, id: "r1", completedAt: iso(9000), status: "failed" })
  db.run("INSERT INTO orchestration_command_receipts VALUES ('old','thread.create','accepted',?),('old','checkpoint.capture','accepted',?)",
    [iso(-8000),iso(9100)])
  const clean = db.serialize()
  db.close()
  const p = save("project", { id: "demo", name: "Test", branch: "main", url, rule: "any", servers: [],
    push: "ask", models: { god: model, leader: model, party: model, helper: model, judge: model } })
  const load = { at: Date.now(), online: true, cores: 4, load1: 1, freeGb: 4, totalGb: 8, diskGb: 32 }
  save("server", { id: "own", on: true, ssh: "own.invalid", load })
  const s = save("server", { id: "rental", on: false, ssh: null, load, agent: { joined: 1, connected: true },
    rented: { project: p.id, state: "awake", drain: true, instance: "original", made: at - 10000 } })
  const run = { started: at - 7900, ended: at - 1000, branch: original, server: s.id, model, thread, link: "" }
  const q: Kept = { id: "q", project: p.id, n: 4, title: "Plan", goal: "Work", state: "working", at: at - 9000,
    round: 1, starts: 3, began: at - 8500, threads: [thread], agents: [{ ...run, state: "done", n: 1, role: "builder" }],
    events: [{ what: "waits", at: at + 1000, why: checking(s.id).wait }] }
  save("quest", q)
  const task: KeptTask = { id: "t", quest: q.id, n: 1, title: "Write", brief: "Build", role: "builder", tries: 0,
    state: "waiting", after: [], run, parked: { thread, branch: original } }
  const intent = { server: s.id, title, model, branch: target, base: "origin/ichor/q4", had: 0,
    key: attemptKey(q, task), token: at.toString(16).padStart(12,"0") + "abcdeffedcba" }
  const read = () => get("task", task.id) as KeptTask
  let race = false, changed = false
  const python = execFileSync("python3", ["-I", "-S", "-c", "import sys;print(sys.executable)"], { encoding: "utf8" }).trim()
  const seen: string[] = []
  byAgent.run = async (server, script, env) => {
    if (script.includes("thread list")) return { ok: true, out: JSON.stringify([{ title, threadId: thread, projectId: "proj", status: "failed" }]), err: "" }
    if (script.includes("thread show")) return { ok: true, out: JSON.stringify({ thread: { ...meta, threadId: thread, status: "failed" } }), err: "" }
    const remote = script.includes("@absent")
    if (!remote && !script.includes("@terminal") && !script.includes("@obstructed")) throw Error("Unexpected command")
    seen.push(server.id)
    script = script.replace("python3 -I -S", '"$PYTHON" -I -S')
    const child = Bun.spawn(["bash","-c",script], { cwd: root, env: { ...process.env, HOME: home, PYTHON: python, ...env }, stdout: "pipe", stderr: "pipe" })
    const [code,out,err] = await Promise.all([child.exited,new Response(child.stdout).text(),new Response(child.stderr).text()])
    if (script.includes("@obstructed")) {
      if (race) save("task", { ...read(), workerStart: { ...intent, token: "new" } } as KeptTask)
      if (changed) await Bun.write(work + "/new-file", "a late edit")
    }
    return { ok: code === 0, out, err }
  }
  const attempt = async (patch = {}) => {
    const workerStart = { ...intent, ...patch }
    const t = save("task", { ...task, workerStart } as KeptTask)
    await recoverWorker(p,q,workerStart,t)
    return read().workerStart
  }
  assert.equal(await attempt(), undefined, "A historically obstructed lookup stayed pinned")
  assert.deepEqual(read().parked, { thread, branch: original, from: s.id, verifyTerminal: true })
  assert.deepEqual(read().run, run)
  assert.equal(read().tries, 0)
  assert.equal(read().workerRepairs?.count, 1)
  assert.deepEqual(seen, [s.id,"own",s.id,s.id])
  // Agent 37 keeps the project URL in .git/config and rewrites both directions through Ichor.
  const { obstructionProbe } = await import("../../src/engine/legacy-obstruction.ts")
  const upstream = "https://github.com/fixture/demo", relay = "https://ichor.example/relay/git/fixture/demo"
  const probe = () => Bun.spawnSync(["bash","-c",obstructionProbe.replace("python3 -I -S", '"$PYTHON" -I -S')], {
    cwd: root, env: { ...process.env, PYTHON:python, HOME:home, ID:p.id, URL:upstream, RELAY:relay,
      TARGET:target, ORIGINAL:original, TITLE:title, THREAD:thread, SINCE:iso(0), UNTIL:iso(1000) },
  }).exitCode
  git("remote","set-url","origin",upstream)
  git("config","url."+relay+".insteadOf",upstream)
  assert.equal(probe(),0,"The exact Ichor relay rewrite blocked recovery")
  git("remote","set-url","--push","origin","https://elsewhere.invalid/demo")
  assert.notEqual(probe(),0,"A changed push destination must block recovery")
  git("config","--unset-all","remote.origin.pushurl")
  git("remote","set-url","origin",relay)
  assert.notEqual(probe(),0,"A raw relay URL cannot stand in for the stored project URL")
  git("config","--unset-all","url."+relay+".insteadOf")
  git("remote","set-url","origin",url)
  console.log("The exact Git relay rewrite passed. A different push destination and substituted origin stayed blocked.")
  for (const patch of [{ branch: "ichor/q4-1-fghij" }, { phase: "submit" }, { phase: "lookup" }, { token: "ffffffffffffabcdeffedcba" }, { origin: "changed" }])
    assert.ok(await attempt(patch))
  for (const sql of [
    "DELETE FROM orchestration_events WHERE sequence=2",
    "UPDATE orchestration_v2_projection_runs SET status='queued' WHERE run_id='r2'",
    "UPDATE orchestration_v2_projection_runs SET status='running' WHERE run_id='r1'",
    "UPDATE orchestration_events SET occurred_at='2026-12-27T00:29:59Z' WHERE sequence=3",
    "UPDATE orchestration_events SET payload_json=json_set(payload_json,'$.settledAt','prior') WHERE sequence=1",
    `INSERT INTO orchestration_v2_thread_launch_workflows VALUES ('old','${target}')`,
    "INSERT INTO orchestration_command_receipts VALUES ('other','thread.create','accepted','2026-12-27T00:30:00.200Z')",
  ]) {
    const dirty = new Database(file)
    dirty.exec(sql)
    dirty.close()
    assert.ok(await attempt(), sql)
    writeFileSync(file, clean)
  }
  const late = new Database(file)
  late.run("INSERT INTO orchestration_events VALUES (4,'later','thread.created',?,?)",
    [iso(2000),JSON.stringify({ ...meta, id: "later", branch: target })])
  late.close()
  assert.ok(await attempt(), "A target launch in the journal must block even after its checkout is gone")
  writeFileSync(file, clean)
  race = true
  assert.equal((await attempt())?.token, "new", "A slow check overwrote a newer launch")
  race = false
  changed = true
  assert.ok(await attempt(), "Late edits invalidated the terminal evidence")
  changed = false
  git("branch", target)
  assert.ok(await attempt(), "An existing destination must block")
  save("server", { ...s, rented: { ...s.rented!, state: "asleep" } })
  assert.ok(await attempt())
  assert.equal(wanted.has("original"), false)
  console.log("A historical preflight obstruction retained the original checkout for verified pickup.")
  console.log("Missing history, queued work, changed edits, a new launch, occupied branches and sleep all blocked release.")
} finally { rmSync(home, { recursive: true, force: true }) }
process.exit(0)
