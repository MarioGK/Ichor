import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"

const home = mkdtempSync("/tmp/ichor-failed-repair-")
Object.assign(process.env, { ICHOR_HOME: home, HOME: home, T3CODE_HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { resetTaskForRetry } = await import("../../src/quests.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { get, save, remove } = await import("../../src/store.ts")
  const { captureFailedRepair, inspectFailedRepair } = await import("../../src/engine/failed-repair.ts")
  const { hash } = await import("../../src/engine/kept.ts")
  const { beforeRepairSleep, recordRepairSleep, recordRepairRemoval } = await import("../../src/failed-repair-backup.ts")
  const root = join(home, "ichor/git/demo"), checkout = join(home, "ichor/projects/demo")
  const tree = join(home, "repair"), url = join(home, "origin.git")
  for (const dir of [root, checkout, join(home, "userdata")]) mkdirSync(dir, { recursive: true })
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
    ...args], { cwd: root, encoding: "utf8" }).trim()
  git("init", "--bare", "-q", "--object-format=sha256", "-b", "main", url)
  git("init", "-q", "--object-format=sha256", "-b", "main")
  git("remote", "add", "origin", url)
  const commit = (msg: string) => { git("commit", "--allow-empty", "-qm", msg); return git("rev-parse", "HEAD") }
  const author = commit("builder"), base = commit("joined"), saved = commit("repair"), later = commit("later")
  const branch = "ichor/q103-4-36gpu", old = "refs/heads/" + branch, B = "refs/heads/ichor/q103"
  git("push", "-q", "origin", base + ":" + B, saved + ":" + old, later + ":refs/heads/main")
  git("clone", "-q", url, checkout)
  git("-C", checkout, "worktree", "add", "-q", "-b", branch, tree, saved)

  const at = Date.now() - 10_000, iso = (n: number) => new Date(at + n).toISOString()
  const model = "codex/gpt-6.3-astra:medium", thread = "mcp:builder", server = "a37-abcdef"
  const runId = "run:thread:mcp%3Abuilder:ordinal:2", why = "Waiting for the prerequisite."
  const text = JSON.stringify({ done: false, summary: why })
  const db = new Database(join(home, "userdata/statev2.sqlite"), { create: true })
  db.exec(`CREATE TABLE projection_projects(project_id,workspace_root,deleted_at);
    CREATE TABLE orchestration_v2_projection_threads(thread_id,project_id,payload_json,deleted_at);
    CREATE TABLE orchestration_v2_projection_runs(thread_id,ordinal,run_id,status,requested_at,completed_at);
    CREATE TABLE orchestration_v2_projection_runtime_requests(thread_id,status);
    CREATE TABLE orchestration_v2_projection_provider_threads(thread_id,payload_json);`)
  db.run("INSERT INTO projection_projects VALUES ('p',?,NULL)", [checkout])
  db.run("INSERT INTO orchestration_v2_projection_threads VALUES (?,'p',?,NULL)", [thread, JSON.stringify({ branch, worktreePath: tree })])
  for (const n of [1, 2]) db.run("INSERT INTO orchestration_v2_projection_runs VALUES (?,?,?,'completed',?,?)",
    [thread, n, runId.slice(0, -1) + n, iso(n * 100 + 1), iso(n * 100 + 20)])
  const p = save("project", { id: "demo", name: "Demo", url, branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: model, leader: model, party: model, judge: model, helper: model } })
  save("server", { id: "delta", ssh: "worker.invalid", on: true,
    load: { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 8, totalGb: 16, diskGb: 100 } })
  const s = save("server", { id: server, ssh: null, on: true, rented: { project: p.id, instance: "rental", made: at, state: "awake" } })
  const run = { thread, server, model, link: "", branch }
  const first = { ...run, started: at + 100, ended: at + 130 }
  const second = { ...run, started: at + 200, ended: at + 230, seenCount: 1, seen: "previous" }
  const task = { title: "Original", quest: "q", brief: "Check", after: [], tries: 1 }
  const owner = save("task", { ...task, id: "builder", n: 4, state: "done", role: "builder", run: first,
    proved: author, commit: author } as KeptTask)
  const t = save("task", { ...task, id: "repair", n: 11, role: "repair", state: "running", together: true, tested: true,
    run: { ...second, ended: undefined } } as KeptTask) as KeptTask
  const q = save("quest", { id: "q", project: p.id, n: 103, at, title: "Quest", goal: "Check", round: 2, state: "working",
    commit: base, agents: [{ ...first, role: "builder", n: 4, state: "done" }],
    events: [{ at: at + 205, what: "begun", n: 11, server, model }] } as Kept) as Kept
  let latest = runId
  byAgent.run = async (_, script, env) => {
    if (script.includes("thread show")) return { ok: true, err: "", out: JSON.stringify({
      thread: { threadId: thread, branch, status: "completed", latestRunId: latest, runCount: 2, activeRunId: null,
        pendingRequestCount: 0, updatedAt: iso(220), worktreePath: tree },
      messages: [{ role: "assistant", text, runId }],
    }) }
    const proc = Bun.spawn(["bash", "-c", script], { env: { PATH: process.env.PATH!, HOME: home, T3CODE_HOME: home, ...env },
      stdout: "pipe", stderr: "pipe" })
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    return { ok: code === 0, out, err }
  }
  const capture = () => captureFailedRepair(p, q, t, second, text, why)
  latest = runId.slice(0, -1) + "1"
  assert.equal(await capture(), undefined)
  latest = runId
  assert.equal(await captureFailedRepair(p, q, t, second, '{"done":true}', why), undefined)
  const f = await capture()
  assert.ok(f)
  assert.equal(f.saved, saved)
  const read = () => get("task", t.id) as KeptTask
  save("task", { ...t, state: "stuck", why, tried: [why], run: second, failedRepair: f } as KeptTask)
  writeFileSync(join(tree, "local"), "not pushed")
  assert.deepEqual(await beforeRepairSleep(s), [])
  git("-C", tree, "add", "local")
  assert.deepEqual(await beforeRepairSleep(s), [])
  git("-C", tree, "reset", "-q", "HEAD", "--", "local")
  rmSync(join(tree, "local"))
  db.run("INSERT INTO orchestration_v2_projection_runs VALUES (?,3,'later','completed',?,?)", [thread, iso(240), iso(250)])
  assert.deepEqual(await beforeRepairSleep(s), [])
  db.exec("DELETE FROM orchestration_v2_projection_runs WHERE ordinal=3")
  db.close()
  const copies = await beforeRepairSleep(s)
  assert.equal(copies.length, 1)
  const asleep = save("server", { ...s, rented: { ...s.rented!, state: "asleep", idle_since: Date.now() } })
  recordRepairSleep(s, copies)
  save("server", { ...asleep, rented: { ...asleep.rented!, state: "leaving" } })
  recordRepairRemoval(asleep)
  remove("server", s.id)
  const dep = save("quest", { ...q, id: "dep", n: 104, state: "delivered", ended: at + 400, agents: [], events: [] })
  const stuck = save("quest", { ...q, state: "stuck", help: { state: "waiting", afterId: dep.id, n: 1, total: 1, reasons: [] },
    events: [...q.events!, { what: "again", cause: "fault", n: 11, at: at + 231, server, model, why }] }) as Kept
  const reset = resetTaskForRetry(read(), { parkWork: true, dependency: { quest: stuck, starts: 1 } })
  assert.equal(reset.tries, 0)
  assert.equal(reset.why, undefined)
  assert.equal(reset.tried, undefined)
  assert.deepEqual(reset.parked, { thread, branch })
  const resumed = save("quest", { ...stuck, state: "working", starts: 1, help: undefined,
    events: [...stuck.events!, { what: "resumed", at: Date.now() }] }) as Kept
  const inspect = () => inspectFailedRepair(p, get("quest", q.id)!, read())
  const verified = await inspect()
  assert.ok(verified.state === "verified")
  assert.equal(verified.saved, saved)
  assert.equal(verified.runId, runId)
  assert.equal(get("task", owner.id), owner)
  save("task", JSON.parse(JSON.stringify(reset)))
  assert.deepEqual(await inspect(), verified)
  const pickup = B + "-11-" + hash("1 " + thread).slice(0, 5) + "-parked"
  git("--git-dir", url, "update-ref", pickup, saved)
  assert.equal((await inspect()).state, "blocked", "An unclaimed pickup is competing work")
  const claim = { attempts: 1, phase: "waiting" as const, token: "claim", why: "", server, thread, branch,
    runId, started: second.started, saved, failedRepair: verified.fingerprint }
  save("task", { ...reset, providerRecovery: claim } as KeptTask)
  assert.deepEqual(await inspect(), verified)
  git("--git-dir", url, "update-ref", pickup, later)
  assert.equal((await inspect()).state, "blocked")
  git("--git-dir", url, "update-ref", "-d", pickup)
  save("task", reset)
  save("task", { ...owner, id: "sibling", n: 5, run: undefined, commit: later, proved: later } as KeptTask)
  assert.equal((await inspect()).state, "blocked", "The joined branch must contain completed sibling work")
  remove("task", "sibling")
  const receipt = reset.failedRepair!
  for (const change of [
    { failedRepair: undefined }, { failedRepair: { ...receipt, resume: undefined } },
    { failedRepair: { ...receipt, removed: undefined } }, { failedRepair: { ...receipt, saved: base } },
    { failedRepair: { ...receipt, checkout: "0".repeat(64) } }, { failedRepair: { ...receipt, answer: "0".repeat(64) } },
    { run: { ...second, seenCount: 2 } }, { run: { ...second, model: "other" } },
    { run: { ...second, branch: "ichor/q103-11-36gpu" } }, { run: { ...second, ended: at + 300 } },
    { workerStart: { phase: "lookup" } }, { workerStart: { phase: "submit" } },
  ]) {
    save("task", { ...reset, ...change } as KeptTask)
    assert.equal((await inspect()).state, "blocked")
  }
  save("task", { ...reset, failedRepair: undefined, parked: { thread, branch, unsentRepair: true } } as KeptTask)
  assert.equal((await inspect()).state, "other")
  save("task", reset)
  save("quest", { ...resumed, agents: [...resumed.agents!, ...resumed.agents!] })
  assert.equal((await inspect()).state, "blocked")
  save("quest", { ...resumed, events: resumed.events!.filter(e => e.what !== "again") })
  assert.equal((await inspect()).state, "blocked")
  save("quest", resumed)
  save("quest", { ...dep, state: "stopped" })
  assert.equal((await inspect()).state, "blocked")
  save("quest", dep)
  for (const tip of [base, later, ""]) {
    git("--git-dir", url, "update-ref", ...(tip ? [old, tip] : ["-d", old]))
    assert.equal((await inspect()).state, "blocked")
  }
  git("--git-dir", url, "update-ref", old, saved)
  assert.deepEqual(await inspect(), verified)
  console.log("Second-turn failure, clean sleep, confirmed removal, dependency reset, restart and changed refs checked.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
