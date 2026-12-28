/** Reused Husk title AND branch. Restart at the durable queue and inside transport. */
import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { WorkerStart } from "../../src/engine/worker-start.ts"
import { fakeTs } from "../fake-ts.ts"

const phase = process.argv[2]
const home = phase ? process.argv[3]! : mkdtempSync("/tmp/ichor-exact-reset-")
const root = home + "/ichor/projects/demo", url = home + "/origin.git", sends = home + "/sends"
// /proc is shared with other proofs. Keep all three process matches unique
// to this fixture and stable across its restarts.
const questNumber = Number(Bun.hash(home).toString().slice(0, 9))
const base = "ichor/q" + questNumber
const thread = "exact-reset-" + questNumber
// The worker probe rejects even a Git warning. Use the same isolated Git
// configuration for the fixture repository and every read on the fake host.
const gitEnv = { PATH: process.env.PATH!, HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_ALLOW_PROTOCOL: "file" }
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
  "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8", env: gitEnv })
const proof = [{ run: "echo proof", why: "Preserve the original check" }]
if (!phase) {
  const db = fakeTs()
  try {
    mkdirSync(root, { recursive: true })
    git("init", "-q", "--bare", url)
    git("init", "-q", "-b", "main")
    git("remote", "add", "origin", url)
    writeFileSync(root + "/edit", "historical edits\n")
    git("add", "edit")
    git("commit", "-qm", "initial", "--allow-empty")
    git("push", "-q", "origin", "HEAD:refs/heads/" + base)
    writeFileSync(sends, "")
    const child = async (name: string, code = 0) => {
      const proc = Bun.spawn([process.execPath, import.meta.path, name, home], { stdout: "inherit", stderr: "inherit",
        env: { ...process.env, ...db.env, ICHOR_HOME: home, ICHOR_TEST: "1" } })
      assert.equal(await proc.exited, code, name)
    }
    const read = () => db.get<KeptTask>("task", "part")!
    await child("recover")
    assert.equal(read().workerStart, undefined, "Husk remains pending on the exact settled match")
    const history = readFileSync(home + "/.t3/userdata/statev2.sqlite")
    assert.equal(read().branchRetry, 1)
    assert.equal(read().workerRepairs?.count, 3)
    await child("launch", 42)
    const submitted = read().workerStart!
    assert.equal(submitted.phase, "submit")
    assert.equal(submitted.key, read().workerRepairs?.key)
    assert.equal(read().tries, 0)
    await child("invisible")
    assert.deepEqual(read().workerStart, submitted)
    await child("visible")
    await child("adopted")
    assert.equal(read().run?.thread, "fresh")
    assert.equal(read().tries, 1)
    assert.deepEqual(read().prove, proof)
    assert.equal(readFileSync(sends, "utf8"), submitted.branch + "\n")
    assert.equal(readFileSync(root + "/edit", "utf8"), "historical edits\n")
    assert.deepEqual(readFileSync(home + "/.t3/userdata/statev2.sqlite"), history)
    console.log("Husk exact reset: one fresh launch, one adoption across restarts, edits and proof intact")
  } finally {
    await db.close()
    rmSync(home, { recursive: true, force: true })
  }
  process.exit(0)
}

delete process.env.TS_KEY_FILE
await import("../../src/quests.ts")
const { get, save, openStore, confirmWrite } = await import("../../src/store.ts")
const { byAgent } = await import("../../src/servers.ts")
const { taskStep } = await import("../../src/engine/part.ts")
const { attemptKey, clearProbeBackoffs, recoverWorker } = await import("../../src/engine/worker-start.ts")
const { lookupReceipt, originOf } = await import("../../src/engine/legacy-start.ts")
const { hash } = await import("../../src/engine/kept.ts")
const { findWorkerStart } = await import("../../src/t3.ts")
await openStore()
const model = "codex/gpt-6.3-astra:medium"
const p = save("project", { id: "demo", name: "Demo", url, branch: "main", rule: "only", servers: ["husk"], push: "ask",
  models: { party: model, leader: model, judge: model, helper: model, god: model } })
const s = save("server", { id: "husk", on: true, ssh: "husk.invalid",
  load: { at: Date.now(), online: true, cores: 8, freeGb: 8, totalGb: 16, diskGb: 100, load1: 0 } })
const wished = Date.parse("2026-12-27T23:48:00Z")
const initial: Kept = { id: "q", n: questNumber, project: p.id, state: "working", round: 1, starts: 2,
  at: wished, wished, began: wished, goal: "Write", title: "Write", threads: ["leader"] }
const q = (get("quest", initial.id) ?? save("quest", initial)) as Kept
const task: KeptTask = { id: "part", quest: q.id, n: 1, title: "Write", brief: "Write", role: "builder",
  tries: 0, after: [], state: "waiting", prove: proof }
const read = () => get("task", task.id) as KeptTask
const step = () => taskStep(q.id, task.id)
const branch = base + "-1-" + hash("2 ").slice(0, 5)
const target = base + "-1-" + hash("2  part 1").slice(0, 5)
const x: WorkerStart = { server: s.id, title: `[Q${questNumber}][T1][BUILDER] Write`, branch, base: "origin/" + base, had: 0,
  key: attemptKey(q, task), token: (wished + 1000).toString(16).padStart(12, "0") + "abcdef123456",
  model, phase: "lookup", origin: originOf(s, p) }
x.lookupReceipt = lookupReceipt(x)
const updatedAt = "2026-12-26T06:03:00.000Z"
const old = { threadId: thread, projectId: "checkout", title: x.title, branch, status: "completed", link: "old-link",
  settled: true, archived: false, itemCount: 16, createdAt: "2026-12-26T05:00:00.000Z", settledAt: updatedAt, updatedAt, activeRunId: null,
  latestRunId: `run:thread:${thread}:ordinal:1`, runCount: 1, waitingForInput: false, blockedOnThreadWait: false,
  parentThreadId: null, pinned: false, snoozed: false, pendingBackgroundTasks: [],
  worktreePath: home + "/.t3/worktrees/demo/" + branch.replace("/", "-") + "-a2546c28f3da4373",
  pendingApprovalCount: 0, pendingApprovalRequestIds: null, pendingQuestionRequestIds: null, pendingRequests: [],
  pendingRequestCount: 0, pendingMessageCount: 0, queuedMessageCount: 0, pendingMessages: [], queuedMessages: [] }
const messages = ["start", "working", "old proof"].map((text, i) =>
  ({ runId: old.latestRunId, role: i ? "assistant" : "user", text }))
if (phase === "recover") {
  mkdirSync(home + "/.t3/userdata", { recursive: true })
  const db = new Database(home + "/.t3/userdata/statev2.sqlite")
  db.exec(`CREATE TABLE projection_projects(project_id,workspace_root,deleted_at,archived_at);
    CREATE TABLE orchestration_v2_projection_threads(project_id,thread_id,title,deleted_at,archived_at,payload_json);
    CREATE TABLE orchestration_v2_thread_launch_workflows(title,branch,thread_id,worktree_path);
    CREATE TABLE orchestration_v2_projection_runs(thread_id,status,run_id,ordinal,requested_at,completed_at);
    CREATE TABLE orchestration_v2_projection_run_attempts(thread_id,run_id,attempt_ordinal,status);
    CREATE TABLE orchestration_v2_projection_turn_items(thread_id,run_id,ordinal,status);
    CREATE TABLE orchestration_v2_projection_messages(thread_id,run_id,role,streaming,created_at,updated_at,payload_json);
    CREATE TABLE projection_thread_messages(thread_id);
    CREATE TABLE workflow_steps(thread_id);
    CREATE TABLE pending_settle_scripts(thread_id);
    CREATE TABLE orchestration_v2_effect_outbox(thread_id,status);
    CREATE TABLE orchestration_v2_projection_runtime_requests(thread_id,status);
    CREATE TABLE orchestration_v2_projection_provider_threads(thread_id,status,payload_json);`)
  db.run("INSERT INTO projection_projects VALUES ('checkout',?,NULL,NULL)", [root])
  db.run("INSERT INTO orchestration_v2_projection_threads VALUES ('checkout',?,?,NULL,NULL,?)",
    [thread, x.title, JSON.stringify({ ...old, id: thread, pendingApprovalRequestIds: [], pendingQuestionRequestIds: [],
      pinnedAt: null, snoozedAt: null,
      archivedAt: null, deletedAt: null, lineage: { parentThreadId: null } })])
  db.run("INSERT INTO orchestration_v2_projection_runs VALUES (?,'completed',?,1,?,?)", [thread, old.latestRunId, old.createdAt, updatedAt])
  db.run("INSERT INTO orchestration_v2_projection_run_attempts VALUES (?,?,1,'completed')", [thread, old.latestRunId])
  db.run("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?,'idle',?)",
    [thread, JSON.stringify({ status: "idle", pendingBackgroundTasks: [] })])
  for (let i = 1; i <= old.itemCount; i++) db.run("INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?,'completed')", [thread, old.latestRunId, i])
  for (const m of messages) db.run("INSERT INTO orchestration_v2_projection_messages VALUES (?,?,?,0,?,?,?)",
    [thread, m.runId, m.role, old.createdAt, updatedAt,
      JSON.stringify({ ...m, threadId: old.threadId, streaming: false, createdAt: old.createdAt, updatedAt })])
  db.close()
}
const fresh = { threadId: "fresh", projectId: old.projectId, title: x.title, branch: target, status: "running",
  link: "fresh-link", settled: false, activeRunId: "new-run", updatedAt: new Date().toISOString() }
let change = {}, duplicate = false, lateClaim = false, answer = "old proof"
let lastGate = "lookup", live = false
const ok = (v: unknown) => ({ ok: true, out: JSON.stringify(v), err: "" })
byAgent.run = async (_, script, env) => {
  if (script.includes("git clone")) return ok({})
  if (script.includes("@history")) {
    // As on the worker, send the unmodified probe over stdin. Its process
    // inventory must see the host's arguments, not the test driver script.
    const exports = Object.entries(env).map(([key, value]) => {
      assert.match(key, /^[A-Z_][A-Z_0-9]*$/)
      return `export ${key}='${value.replaceAll("'", "'\\''")}'\n`
    }).join("")
    const args = live ? ["bash", "-s", "--", thread] : ["bash", "-s"]
    const result = Bun.spawnSync(args, { cwd: root, stdin: Buffer.from(exports + script + "\n"),
      env: { ...gitEnv, T3CODE_HOME: home + "/.t3" } })
    const gates = result.stdout.toString().match(/^@gate [a-z]+$/gm)
    lastGate = `repository exit ${result.exitCode}, ${gates?.at(-1) ?? "before origin"}`
    if (result.stderr.length) lastGate += result.stderr.includes("PermissionError:") ? ", permission denied" : ", unexpected stderr"
    if (lateClaim && read().workerStart?.phase === "submit") {
      lateClaim = false
      save("quest", { ...q, threads: [thread] } as Kept)
    }
    return { ok: result.exitCode === 0, out: result.stdout.toString(), err: result.stderr.toString() }
  }
  if (script.includes("thread list")) lastGate = "list"
  if (script.includes("thread show")) lastGate = "show " + env.N
  const row = { ...old, ...change }
  if (script.includes("thread list")) return ok([row, ...(duplicate ? [{ ...row, threadId: "second" }] : []),
    ...(phase === "visible" ? [fresh] : [])])
  if (script.includes("thread show")) return env.ID === fresh.threadId ? ok({ thread: fresh }) :
    ok({ error: null, thread: row, latestRun: { runId: old.latestRunId, status: "completed" },
      messages: [...(env.N === "100" ? messages.slice(0, -1) : []), { ...messages.at(-1)!, text: answer }] })
  if (script.includes("thread configure") && env.ID === fresh.threadId)
    return ok({ instanceId: "codex", model: "gpt-6.3-astra", options: [{ id: "reasoningEffort", value: "medium" }] })
  if (script.includes("thread start")) {
    appendFileSync(sends, env.BRANCH + "\n")
    assert.equal(phase, "launch")
    assert.equal(env.BRANCH, target)
    assert.notEqual(env.BRANCH, branch)
    assert.equal(read().workerStart?.phase, "submit")
    assert.notEqual(read().workerStart?.token, x.token)
    process.exit(42) // Lost reply after transport accepted the command.
  }
  throw Error("Unexpected worker operation")
}

if (phase === "recover") {
  assert.equal(await findWorkerStart(s, p, x), undefined)
  assert.equal(git("ls-remote", "origin", "refs/heads/" + branch), "")
  const pending = (patch = {}, intent = x) => save("task", { ...task, workerStart: intent, ...patch } as KeptTask)
  const probe = (t: KeptTask) => { clearProbeBackoffs(); return recoverWorker(p, q, t.workerStart!, t) }
  for (const patch of [{ phase: undefined }, { phase: "submit" as const }, { lookupReceipt: undefined },
    { lookupReceipt: "wrong" }, { origin: "wrong" }, { token: "" }, { base: "origin/main" }]) {
    const intent = { ...x, ...patch }
    if ("token" in patch || "base" in patch) intent.lookupReceipt = lookupReceipt(intent)
    await probe(pending({}, intent))
    assert.deepEqual(read().workerStart, intent)
  }
  for (const patch of [{ workerRepairs: { key: x.key, count: 3 } }, { after: [9] }, { commit: "saved" },
    { parked: { thread: "saved" } }, { tries: 1 }]) {
    await probe(pending(patch))
    assert.deepEqual(read().workerStart, x)
  }
  for (change of [{ activeRunId: "live" }, { updatedAt: new Date(wished).toISOString() }, { runCount: 2 },
    { pendingRequestCount: 1 }, { settledAt: undefined }]) {
    await probe(pending())
    assert.deepEqual(read().workerStart, x)
  }
  change = {}
  duplicate = true
  await probe(pending())
  assert.deepEqual(read().workerStart, x)
  duplicate = false
  // A real same-user shell holding this thread must block the exact match.
  live = true
  await probe(pending())
  assert.equal(lastGate, "repository exit 1, @gate processes")
  assert.deepEqual(read().workerStart, x)
  assert.equal(read().collisionRetry, undefined)
  live = false
  const stale = probe(pending())
  const replacement = pending({ workerRepairs: { key: x.key, count: 2 } })
  await stale
  assert.equal(read(), replacement)
  lastGate = "lookup"
  await Promise.all([probe(replacement), probe(replacement)])
  assert.ok(read().collisionRetry, "Exact collision did not queue, last worker observation " + lastGate)
  await Promise.all([confirmWrite("task", task.id), confirmWrite("quest", q.id)])
} else if (phase === "launch") {
  save("quest", { ...q, threads: [thread] } as Kept)
  await step()
  save("quest", q)
  change = { updatedAt: "2026-12-26T06:04:00Z" }
  await step()
  change = {}
  answer = "changed historical proof"
  await step()
  answer = "old proof"
  save("server", { ...s, ssh: "changed.invalid" })
  await step()
  save("server", s)
  lateClaim = true
  await step()
  assert.equal(lateClaim, false, "A claim must be checked again after persistence")
  assert.equal(read().workerStart, undefined)
  save("quest", q)
  for (const ref of [branch, target]) {
    git("push", "-q", url, "HEAD:refs/heads/" + ref)
    await step()
    git("push", "-q", url, ":refs/heads/" + ref)
  }
  assert.equal(readFileSync(sends, "utf8"), "")
  assert.equal(read().tries, 0)
  await Promise.all([step(), step()])
  throw Error("The verified replacement did not reach transport")
} else if (phase === "adopted") {
  assert.deepEqual(q.threads, ["leader", "fresh"])
  assert.equal(read().workerStart, undefined)
} else {
  await Promise.all([step(), step()])
  await Promise.all([confirmWrite("task", task.id), confirmWrite("quest", q.id)])
}
process.exit(0)
