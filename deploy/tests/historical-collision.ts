/** The old Husk worker and the new unsent intent have identical names. */
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { WorkerStart } from "../../src/engine/worker-start.ts"
import type { Project } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-history-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  await import("../../src/quests.ts")
  const { get, save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { findWorkerStart, titles, parkedRef } = await import("../../src/t3.ts")
  const { hash } = await import("../../src/engine/kept.ts")
  const { attemptKey } = await import("../../src/engine/worker-start.ts")
  const { originOf, lookupReceipt } = await import("../../src/engine/legacy-start.ts")
  const { historicalCollision } = await import("../../src/engine/historical-collision.ts")
  const root = home + "/ichor/projects/p", url = home + "/origin.git", t3 = home + "/.t3"
  for (const path of [root, t3 + "/userdata"]) mkdirSync(path, { recursive: true })
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    ...args], { cwd: root, encoding: "utf8" })
  git("init", "-q", "--bare", url)
  git("init", "-q", "-b", "main")
  git("commit", "-qm", "initial", "--allow-empty")
  git("remote", "add", "origin", url)
  const p = save("project", { id: "p", name: "Reset", url, branch: "main", rule: "any" } as Project)
  const s = save("server", { id: "husk", ssh: "husk.invalid", on: true, agent: { joined: 1, connected: true },
    load: { at: Date.now(), online: true, cores: 4, load1: 1, freeGb: 3, totalGb: 8, diskGb: 30 } })
  const q: Kept = { id: "new", project: p.id, n: 49, title: "Make skill", goal: "Work", round: 1, starts: 1,
    state: "working", wished: Date.parse("2026-12-27T23:48:00Z"), at: Date.parse("2026-12-27T23:49:00Z"), threads: ["leader"] }
  save("quest", q)
  const task: KeptTask = { id: "task", quest: q.id, n: 1, title: "Build", brief: "Build", role: "builder",
    state: "waiting", tries: 0, after: [] }
  const x: WorkerStart = { phase: "lookup", key: attemptKey(q, task), title: titles.party(q, task),
    branch: "ichor/q49-1-" + hash("1 ").slice(0, 5), server: s.id, base: "origin/ichor/q49", model: "codex/test",
    token: (q.at + 1000).toString(16).padStart(12, "0") + "abc123abc123", origin: originOf(s, p), had: 0 }
  x.lookupReceipt = lookupReceipt(x)
  const t: KeptTask = { ...task, workerStart: x }
  save("task", t)
  const ended = "2026-12-26T06:03:00.000Z"
  const row = { projectId: "checkout", threadId: "old", title: x.title, settled: true, status: "completed",
    createdAt: "2026-12-26T05:00:00.000Z", updatedAt: ended, settledAt: ended, waitingForInput: false,
    pendingBackgroundTasks: [], blockedOnThreadWait: false, latestRunId: "run:thread:old:ordinal:1" }
  const detail = { ...row, activeRunId: null, runCount: 1, pendingRequestCount: 0, branch: x.branch,
    worktreePath: t3 + "/worktrees/checkout/old" }
  const db = new Database(t3 + "/userdata/statev2.sqlite")
  db.exec(`CREATE TABLE projection_projects(project_id,workspace_root,deleted_at,archived_at);
    CREATE TABLE orchestration_v2_projection_threads(project_id,thread_id,title,deleted_at,payload_json);
    CREATE TABLE orchestration_v2_thread_launch_workflows(title,branch);
    CREATE TABLE orchestration_v2_projection_runs(thread_id,status,run_id);
    CREATE TABLE orchestration_v2_projection_runtime_requests(thread_id,status);
    CREATE TABLE orchestration_v2_projection_provider_threads(thread_id,payload_json);`)
  db.run("INSERT INTO projection_projects VALUES ('checkout',?,NULL,NULL)", [root])
  db.run("INSERT INTO orchestration_v2_projection_threads VALUES ('checkout','old',?,NULL,?)",
    [x.title, JSON.stringify({ ...detail, id: "old" })])
  db.run("INSERT INTO orchestration_v2_projection_runs VALUES ('old','completed',?)", [row.latestRunId])
  let listing: unknown[] = [row], shown = {}, last = row.latestRunId, message = "done", current = true
  let invalidate = "", reads = 0
  const unexpected: string[] = []
  byAgent.run = async (host, script, env) => {
    const reply = (value: unknown) => ({ ok: true, out: JSON.stringify(value), err: "" })
    if (host.id !== s.id) unexpected.push(host.id)
    if (invalidate && script.includes(invalidate)) current = false
    if (script.includes("thread list")) return reply(listing)
    if (script.includes("thread show") && env.ID === "old" && env.N === "1")
      return reply({ thread: { ...detail, ...shown }, messages: [{ role: "assistant", text: message, runId: last }] })
    if (!script.includes("@history")) {
      unexpected.push(script)
      throw Error("Unexpected command")
    }
    reads++
    const r = Bun.spawnSync(["bash", "-c", script], { env: { ...process.env, ...env, HOME: home, T3CODE_HOME: t3 } })
    return { ok: r.exitCode === 0, out: r.stdout.toString(), err: r.stderr.toString() }
  }
  const check = (part = t, quest = q) => historicalCollision(s, p, quest, part, part.workerStart!, () => current)
  const blocked = async (why: string) => assert.equal(await check(), undefined, why)
  assert.equal(await findWorkerStart(s, p, x), undefined, "Ordinary settled exact lookup must stay uncertain")
  const proof = await check()
  assert.match(proof ?? "", /^[a-f0-9]{64}$/)
  assert.deepEqual(await Promise.all([check(), check()]), [proof, proof])
  assert.equal(reads, 3)
  const restored = structuredClone(t)
  save("task", restored)
  assert.equal(await check(restored), proof)
  await blocked("obsolete task object")
  save("task", t)
  message = "different answer"
  assert.notEqual(await check(), proof)
  message = "done"
  for (shown of [{ activeRunId: "live" }, { pendingRequestCount: 1 }, { pendingQuestionRequestIds: ["ask"] },
    { queuedMessages: [{}] }, { pendingMessageCount: 1 }, { waitingForInput: true }, { pendingApprovalCount: 1 },
    { status: "running" }, { runCount: 2 }, { settled: false }, { projectId: "elsewhere" }, { branch: "other" },
    { resumable: true }, { pendingRequests: {} }, { updatedAt: row.createdAt }, { worktreePath: undefined }])
    await blocked(JSON.stringify(shown))
  shown = {}
  last = "wrong"
  await blocked("final message belongs to another run")
  last = row.latestRunId
  for (listing of [[], [row,row], [row, null], [row, { ...row, threadId: "another" }],
    [{ ...row, settledAt: undefined }], [{ ...row, pendingBackgroundTasks: ["later"] }],
    [{ ...row, waitingForInput: undefined }], [row, { ...row, threadId: "different", title: "other", branch: x.branch }]])
    await blocked(JSON.stringify(listing))
  listing = [row]
  for (const delta of [{ lookupReceipt: undefined }, { phase: "submit" as const }, { origin: "other" }, { key: "wrong" }]) {
    const part = { ...t, workerStart: { ...x, ...delta } }
    save("task", part)
    assert.equal(await check(part), undefined)
  }
  save("task", t)
  for (const other of [{ ...q, threads: ["old"] }, { ...q, wished: Date.parse(ended) },
    { ...q, lostTasks: [{ n: 1, title: "lost", brief: "", reasons: [], run: { thread: "old", link: "", server: s.id, model: x.model, started: 1 } }] } as Kept]) {
    save("quest", other)
    assert.equal(await check(t, other), undefined)
  }
  save("quest", q)
  save("server", { ...s, ssh: "changed.invalid" })
  await blocked("replaced worker")
  save("server", { ...s, on: false })
  await blocked("offline worker")
  save("server", s)
  const sibling = { ...task, id: "second", n: 2 }
  for (const claim of [{ workerStart: x }, { parked: { thread: "old" } }, { parked: { thread: "other", branch: x.branch } }]) {
    save("task", { ...sibling, ...claim })
    await blocked("competing claim")
  }
  save("task", sibling)
  for (invalidate of ["thread list", "thread show", "@history"]) {
    current = true
    await blocked("intent changed during " + invalidate)
  }
  current = true
  invalidate = ""
  for (const sql of [
    "UPDATE projection_projects SET workspace_root='elsewhere'",
    "INSERT INTO projection_projects SELECT * FROM projection_projects",
    "UPDATE orchestration_v2_projection_runs SET status='queued'",
    "INSERT INTO orchestration_v2_projection_runtime_requests VALUES ('old','pending')",
    `INSERT INTO orchestration_v2_thread_launch_workflows VALUES(NULL,'${x.branch}')`,
    "INSERT INTO orchestration_v2_projection_threads SELECT project_id,'extra','other',NULL,json_set(payload_json,'$.id','extra','$.title','other','$.branch','different') FROM orchestration_v2_projection_threads",
  ]) {
    db.exec(sql)
    await blocked(sql)
    db.exec("DELETE FROM projection_projects; DELETE FROM orchestration_v2_projection_runtime_requests; DELETE FROM orchestration_v2_thread_launch_workflows; DELETE FROM orchestration_v2_projection_threads WHERE thread_id='extra'; UPDATE orchestration_v2_projection_runs SET status='completed'")
    db.run("INSERT INTO projection_projects VALUES ('checkout',?,NULL,NULL)", [root])
  }
  db.run("INSERT INTO orchestration_v2_projection_threads VALUES ('checkout','other','other',NULL,?)",
    [JSON.stringify({ ...detail, id: "other", title: "other" })])
  listing = [row, { ...row, threadId: "other", title: "other" }]
  await blocked("second title hides a competing branch from the CLI listing")
  db.run("DELETE FROM orchestration_v2_projection_threads WHERE thread_id='other'")
  listing = [row]
  db.close()
  mkdirSync(detail.worktreePath, { recursive: true })
  await blocked("retained checkout")
  rmSync(detail.worktreePath, { recursive: true })
  writeFileSync(root + "/edits", "untracked")
  await blocked("saved edits")
  rmSync(root + "/edits")
  git("remote", "set-url", "--push", "origin", url + ".other")
  await blocked("wrong push origin")
  git("config", "--unset-all", "remote.origin.pushurl")
  git("branch", x.branch)
  await blocked("local branch")
  git("branch", "-d", x.branch)
  renameSync(url, url + ".offline")
  await blocked("remote error is not absence")
  renameSync(url + ".offline", url)
  for (const ref of ["refs/heads/" + x.branch, "refs/heads/" + x.branch + "-parked", parkedRef({ thread: "old" })]) {
    git("push", "-q", url, "HEAD:" + ref)
    await blocked(ref)
    git("push", "-q", url, ":" + ref)
  }
  assert.equal(await check(), proof)
  assert.equal(get("task", t.id), t)
  assert.deepEqual(unexpected, [])
  console.log("Husk 26 Dec 06:03 before 27 Dec 23:48: ordinary lookup uncertain, independent historical evidence stable across concurrent and restored reads.")
  console.log("Incomplete, active, claimed, conflicting, changed and unavailable evidence stayed protected.")
} finally { rmSync(home, { recursive: true, force: true }) }
process.exit(0)
