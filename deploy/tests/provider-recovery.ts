/** Exercise the real projection, ownership, preservation and launch barrier.
 * Only the external worker transport is replaced. No worker or login is used. */
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Question } from "../../src/types.ts"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"

const home = mkdtempSync("/tmp/ichor-provider-recovery-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", T3CODE_HOME: home })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
// Initialize the engine through its entry point before loading individual steps.
const { resetTaskForRetry } = await import("../../src/quests.ts")
const { get, save } = await import("../../src/store.ts")
const { byAgent } = await import("../../src/servers.ts")
const { taskStep } = await import("../../src/engine/part.ts")
const { attemptKey, clearProbeBackoffs, workerSlot } = await import("../../src/engine/worker-start.ts")
const { originOf } = await import("../../src/engine/legacy-start.ts")
const { recoverProvider } = await import("../../src/engine/provider-recovery.ts")
const { looks } = await import("../../src/engine/threads.ts")
const { currentWait, taskWaits } = await import("../../src/engine/waits.ts")
const { look, titles, PICKUP, interruptWriter, terminalWriter } = await import("../../src/t3.ts")
const { atCapacity } = await import("../../src/model-capacity.ts")
const { atLimit, clearLimits, pick } = await import("../../src/models.ts")
const root = join(home, "ichor/projects/demo"), origin = join(home, "origin.git")
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture",
  "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim()
mkdirSync(join(home, "userdata"))
const db = new Database(join(home, "userdata/statev2.sqlite"), { create: true })
const prefix = "orchestration_v2_projection_"
db.exec(`
  CREATE TABLE projection_projects(project_id, workspace_root, deleted_at);
  CREATE TABLE ${prefix}threads(thread_id, project_id, deleted_at, payload_json);
  CREATE TABLE ${prefix}runtime_requests(thread_id, status);
  CREATE TABLE ${prefix}provider_threads(thread_id, payload_json);
  CREATE TABLE ${prefix}runs(thread_id,run_id,ordinal,status);
  CREATE TABLE ${prefix}run_attempts(thread_id,run_id,attempt_id,root_node_id,status,provider_turn_id);
  CREATE TABLE ${prefix}provider_turns(thread_id,run_attempt_id,node_id,provider_turn_id,status);
  CREATE TABLE ${prefix}turn_items(thread_id,run_id,provider_turn_id,turn_item_id,ordinal,type,status,updated_at,payload_json);
`)
db.run("INSERT INTO projection_projects VALUES('project',?,NULL)", [root])
const model = "codex/gpt-6.3-astra:medium"
const server = save("server", { id: "one", ssh: "worker.invalid", on: true,
  load: { online: true, at: Date.now(), cores: 8, load1: 0, freeGb: 12, totalGb: 16, diskGb: 100 } })
const p = save("project", { id: "demo", name: "Demo", url: origin, branch: "main", rule: "only",
  servers: [server.id], push: "ask", models: { god: model, leader: model, party: model, judge: model, helper: model } })
const at = Date.now() - 10_000, started = at - 60_000
const read = () => get("task", "task") as KeptTask
const quest = () => get("quest", "quest") as Kept
const restart = (task = read()) => {
  const path = join(home, "checkpoint.json")
  writeFileSync(path, JSON.stringify([p, server, quest(), task]))
  looks.clear()
  taskWaits.clear()
  const [project, worker, q, t] = JSON.parse(readFileSync(path, "utf8"))
  save("project", project)
  // This fake server has no background load monitor. Report its current load on each restart.
  save("server", { ...worker, load: { ...worker.load, at: Date.now() } })
  save("quest", q)
  save("task", t)
  return read()
}
const tick = () => taskStep("quest", "task")
const concurrent = () => Promise.all([tick(), tick()])
const reply = (out: string) => ({ ok: true, out, err: "" })
const turn = (id: string, ordinal = 1) => id + ":ordinal:" + ordinal
let queued = false, terminal = false, denied = false, rival = false, wrongModel = false
let interrupts = 0, dispatches = 0, saves = 0
let submitted: KeptTask | undefined
let thread = "", title = "", branch = "", work = ""
function row(id: string) {
  const active = id !== thread || !terminal
  return { threadId: id, title, branch, projectId: "project", worktreePath: work, link: "",
    createdAt: new Date(started).toISOString(), updatedAt: new Date(at).toISOString(),
    status: active ? "running" : "interrupted", activeRunId: active ? turn(id) : null,
    settled: false, runCount: queued ? 2 : 1, waitingForInput: false, blockedOnThreadWait: false,
    pendingRequestCount: 0, pendingRequests: [], pendingApprovalRequestIds: [], pendingQuestionRequestIds: [],
    pendingBackgroundTasks: [] }
}
// Exercise the exact embedded programs without contacting MCP or issuing credentials.
let mcp = "", runtime = process.execPath, response: unknown, helperOnly = false
function parseHelper(input: string) {
  const tag = runtime === "python3" ? "PY" : "JS"
  const source = mcp.split("<<'" + tag + "'\n")[1]!.split("\n" + tag + "\n")[0]!
  const path = join(home, tag === "PY" ? "helper.py" : "helper.cjs")
  writeFileSync(path, source)
  writeFileSync(join(home, "req.json"), input)
  execFileSync(runtime, [path, "final_req", home, ""])
  const body = JSON.parse(readFileSync(join(home, "body.json"), "utf8"))
  const status = JSON.parse(input).mode === "status"
  assert.equal(body.params.name, status ? "t3_thread_read" : "t3_thread_interrupt")
  writeFileSync(join(home, "res.out"), JSON.stringify({ jsonrpc: "2.0", id: 500, result: response }))
  const result = spawnSync(runtime, [path, "final_parse", home], { encoding: "utf8" })
  return { ok: result.status === 0, out: (result.status === 0 ? "@ichor-mcp-ok " : "@err ") + result.stdout, err: "" }
}

byAgent.run = async (_, script, env, input) => {
  if (script.includes("project add")) return reply("")
  if (script.includes("thread list")) return reply(JSON.stringify([row(thread), ...(rival ? [row("rival")] : [])]))
  if (script.includes("thread configure")) return reply(JSON.stringify({ instanceId: "codex",
    model: wrongModel ? "other" : "gpt-6.3-astra", options: [{ id: "reasoningEffort", value: "medium" }] }))
  if (script.includes("thread show")) {
    const th = row(env.ID!)
    const messages = [{ role: "user", runId: turn(th.threadId, th.runCount), text: queued ? (denied ? "STOP" : "follow-up") : "work" }]
    const raw = JSON.stringify({ thread: th, messages, error: null })
    const marker = env.PROVIDER_SIGNAL ? execFileSync("python3", ["-I", "-c", env.PROVIDER_SIGNAL],
      { encoding: "utf8", env: { ...process.env, ...env, T3CODE_HOME: home } }) : ""
    return reply(raw + marker)
  }
  if (script.includes("t3_thread_interrupt")) {
    mcp = script
    if (helperOnly) return parseHelper(input)
    interrupts++
    assert.equal(JSON.parse(input).runId, turn(thread))
    assert.equal(read().providerRecovery?.phase, "preserving")
    assert.ok(read().providerRecovery?.token)
    assert.equal(resetTaskForRetry(read()), read())
    if (denied) return parseHelper(input)
    terminal = true
    db.run(`UPDATE ${prefix}runs SET status='interrupted' WHERE thread_id=?`, [thread])
    return reply('@ichor-mcp-ok {"ok":true}')
  }
  if (script.includes("thread start")) {
    submitted = read()
    dispatches++
    assert.equal(terminal, true)
    assert.equal(read().workerStart?.phase, "submit")
    assert.equal(read().workerStart?.branch, env.BRANCH)
    assert.equal(git(origin, "show", env.BASE!.replace(/^origin\//, "") + ":file"), "edit " + thread)
    return reply(JSON.stringify({ threadId: "replacement" }))
  }
  assert.ok(script.includes("@writer") || script.includes(PICKUP) || script.includes("statev2.sqlite"), script.slice(-150))
  if (env.SAVE) saves++
  const proc = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { ...process.env, ...env, HOME: home } })
  assert.equal(proc.status, 0, proc.stderr)
  return reply(proc.stdout)
}
function retry(attempt: number, delay = 1_800_000, resetAt?: number) {
  db.run(`UPDATE ${prefix}turn_items SET payload_json=? WHERE thread_id=?`, [JSON.stringify({
    failure: { code: 429, resetAt }, retry: { attempt, maxAttempts: null, retryDelayMs: delay },
  }), thread])
  looks.clear()
}
function setup(n: number, task: number, attempt: number, delay = 1_800_000, pending = false, follow = false) {
  thread = "worker" + n
  branch = `ichor/q${n}-${task}-abc`
  work = join(home, thread)
  queued = follow
  terminal = denied = rival = wrongModel = false
  interrupts = dispatches = saves = 0
  git(root, "worktree", "add", "-q", "-b", branch, work)
  git(root, "push", "-q", "origin", "HEAD:refs/heads/ichor/q" + n)
  writeFileSync(join(work, "file"), "edit " + thread)
  const q: Kept = { id: "quest", n, project: p.id, title: "Build", goal: "Build", at: started, began: started,
    round: 1, state: "working", words: ["original"], threads: pending ? [] : [thread] }
  const t: KeptTask = { id: "task", n: task, quest: q.id, state: pending ? "waiting" : "running",
    tries: pending ? 0 : 1, title: "Build", brief: "Build", role: "builder", after: [] }
  title = titles.party(q, t)
  if (pending) t.workerStart = { title, branch, server: server.id, model, had: 1, phase: "submit",
    origin: originOf(server, p), key: attemptKey(q, t), base: "origin/ichor/q" + n,
    token: started.toString(16).padStart(12, "0") + "123456789abc" }
  else t.run = { thread, server: server.id, model, started, branch, link: "", heard: 1 }
  save("quest", q)
  restart(t)
  db.run(`INSERT INTO ${prefix}threads VALUES (?,'project',NULL,?)`, [thread, JSON.stringify({ branch, worktreePath: work })])
  db.run(`INSERT INTO ${prefix}runs VALUES (?,?,1,'running')`, [thread, turn(thread)])
  if (queued) db.run(`INSERT INTO ${prefix}runs VALUES (?,?,2,'queued')`, [thread, turn(thread, 2)])
  db.run(`INSERT INTO ${prefix}run_attempts VALUES (?,?,?,'root','running',?)`, [thread, turn(thread), thread, thread])
  db.run(`INSERT INTO ${prefix}provider_turns VALUES (?,?,'root',?,'running')`, [thread, thread, thread])
  if (attempt) {
    db.run(`INSERT INTO ${prefix}turn_items VALUES (?,?,?,?,1,'error','completed',?,'{}')`,
      [thread, turn(thread), thread, thread, new Date(at).toISOString()])
    retry(attempt, delay)
  }
  return t
}
async function proof(expected: number | undefined) {
  const signal = (await look(read().run!, true)).provider
  assert.equal(signal?.repeats, expected)
  return signal
}
function report(signal?: Awaited<ReturnType<typeof proof>>) {
  console.log(`Q${quest().n} T${read().n}`, { attempt: signal?.repeats ?? null,
    delay: signal?.retryAt && signal.retryAt - signal.at, saved: read().parked?.snapshot, saves,
    pending: queued ? turn(thread, 2) : null, heard: read().run?.heard, interrupts, dispatches, why: read().providerRecovery?.why })
}
try {
  mkdirSync(root, { recursive: true })
  git(home, "init", "--bare", "-q", "-b", "main", origin)
  git(root, "init", "-q", "-b", "main")
  git(root, "remote", "add", "origin", origin)
  writeFileSync(join(root, "file"), "base")
  git(root, "add", "file")
  git(root, "commit", "-qm", "base")
  git(root, "push", "-q", "origin", "main")

  setup(44, 6, 4, 1_800_000, true, true)
  const intent = read().workerStart
  wrongModel = true
  await tick()
  assert.deepEqual(read().workerStart, intent)
  wrongModel = false
  clearProbeBackoffs()
  await concurrent()
  assert.equal(read().workerStart, undefined)
  assert.equal(read().run?.started, started)
  assert.equal(read().run?.heard, 1)
  assert.equal(read().tries, 1)
  assert.match(read().providerRecovery!.why, /queued/i)
  assert.equal(interrupts + dispatches, 0)
  report(await proof(4))

  setup(45, 8, 0, 0, false, true)
  await tick()
  assert.equal(read().providerRecovery, undefined)
  assert.equal(interrupts + dispatches, 0)
  report(await proof(undefined))

  setup(50, 5, 2, 1_799_995)
  response = { isError: true, content: [{ type: "text", text: JSON.stringify({
    code: "runtime_mode_escalation_denied",
    message: "Thread private runs in full-access/default, above this caller's approval-required/default limit.",
  }) }] }
  denied = true
  const deniedSignal = await proof(2)
  await concurrent()
  assert.equal(read().state, "running")
  assert.match(currentWait(p, quest())!.wait, /denied|uncertain/i)
  restart({ ...read(), providerRecovery: { ...read().providerRecovery!, retryAt: 1 } })
  await concurrent()
  assert.equal(interrupts, 1)
  assert.equal(dispatches, 0)
  assert.match(currentWait(p, quest())!.wait, /denied|uncertain/i)
  report(deniedSignal)

  for (const stop of ["denied", "unconfirmed"] as const) {
    setup(stop === "denied" ? 71 : 72, 3, 2)
    denied = true
    if (stop === "unconfirmed") response = { isError: true, content: [{ type: "text", text: "private" }] }
    db.run(`UPDATE ${prefix}turn_items SET payload_json=? WHERE thread_id=?`, [JSON.stringify({
      failure: { class: "usage_limit" }, retry: { attempt: 2, maxAttempts: null, retryDelayMs: 1_800_000 },
    }), thread])
    await concurrent()
    const held = restart().providerRecovery!
    assert.equal(held.stop, stop, held.why)
    assert.equal(held.runId, turn(thread))
    assert.equal(held.providerRetryAt, at + 1_800_000)
    assert.ok(held.retryAt! < held.providerRetryAt!)
    assert.match(held.why, /usage_limit.*30 minutes.*No provider retry limit/)
    assert.match(held.why, stop === "denied" ? /runtime_mode_escalation_denied.*approval-required.*full-access/ : /unconfirmed/)
    assert.ok(held.why.includes(new Date(at + 1_800_000).toISOString()))
    assert.doesNotMatch(held.why, /private/)
    assert.equal(currentWait(p, quest())?.wait, held.why)
    assert.equal(quest().why, held.why)
    console.log(held.why)
    const due = () => restart({ ...read(), providerRecovery: { ...read().providerRecovery!, retryAt: 1 } })
    queued = true
    due()
    await concurrent()
    assert.equal(read().providerRecovery?.stop, stop)
    assert.equal(read().providerRecovery?.attempts, 0)
    assert.equal(interrupts, 1)
    assert.equal(dispatches, 0)
    queued = false
    terminal = true
    db.run(`UPDATE ${prefix}runs SET status='interrupted' WHERE thread_id=?`, [thread])
    due()
    await concurrent()
    assert.equal(read().state, "waiting", read().providerRecovery?.why)
    assert.equal(read().providerRecovery?.attempts, 1)
    assert.equal(read().providerRecovery?.stop, undefined)
    due()
    await concurrent()
    assert.equal(interrupts, 1)
    assert.equal(dispatches, 1)
    assert.equal(read().run?.thread, "replacement")
  }
  helperOnly = true
  const code = "runtime_mode_escalation_denied"
  for (runtime of [process.execPath, "python3"]) {
    const message = "Thread private runs in full-access/default, above this caller's approval-required/default limit."
    response = { isError: true, content: [{ type: "text", text: JSON.stringify({ code, message }) }] }
    const refused = await interruptWriter(server, thread, turn(thread))
    assert.equal(refused.state, "denied", runtime)
    assert.match(refused.reason!, /approval-required.*full-access/)
    assert.doesNotMatch(refused.reason!, /private/)
    response = { isError: true, structuredContent: { code, message: "private" } }
    assert.deepEqual(await interruptWriter(server, thread, turn(thread)), { state: "denied", reason: code })
    response = { isError: true, content: [{ type: "text", text: "private" }] }
    assert.deepEqual(await interruptWriter(server, thread, turn(thread)), { state: "unknown" })
    const run = { runId: turn(thread), status: "interrupted", ordinal: 1, completedAt: "2026-01-02" }
    response = { structuredContent: { thread: row(thread), recentRuns: [run] } }
    assert.equal(await terminalWriter(server, thread, 1, "interrupted"), run.runId)
    response = { structuredContent: { thread: row(thread), recentRuns: [run, run] } }
    assert.equal(await terminalWriter(server, thread, 1, "interrupted"), undefined)
  }
  helperOnly = false

  setup(30, 4, 1, 1_799_992)
  await tick()
  assert.equal(read().providerRecovery?.attempts, 0)
  // Transient HTTP 429 burst must mark model overloaded so pick() stops piling quests onto it,
  // and must attach model + server metadata to the waits event.
  assert.ok(atCapacity(model), "transient HTTP 429 must mark model overloaded")
  assert.ok("wait" in pick(p, "party"), "pick() must avoid 429-overloaded model")
  const waitsEv = [...(quest().events ?? [])].reverse().find(e => e.what === "waits")
  assert.equal(waitsEv?.model, model, "waits event must record model")
  assert.equal(waitsEv?.server, server.id, "waits event must record server")
  clearLimits()
  retry(3, 1_799_992)
  const signal = await proof(3)
  await concurrent()
  const waiting = restart()
  assert.equal(waiting.state, "waiting", waiting.providerRecovery?.why)
  assert.equal(waiting.providerRecovery?.attempts, 1)
  assert.equal(interrupts, 1)
  report(signal)
  const ref = "refs/ichor/parked/writer-" + waiting.parked?.snapshot
  assert.equal(git(origin, "show", ref + ":file"), "edit " + thread)
  await tick()
  assert.equal(dispatches, 0)
  restart({ ...waiting, providerRecovery: { ...waiting.providerRecovery!, retryAt: 1 } })
  const ready = await recoverProvider(p, quest(), read(), "Checking the previous worker.")
  assert.ok(ready)
  const submission = workerSlot(p, quest(), ready).submission({ title: "Replacement", branch: "new",
    model, server: server.id, base: "origin/main", had: 1 }, () => true)
  const original = quest()
  const answer: Question = { id: "question", n: 1, who: "task", task: ready.n, thread, server: server.id,
    at, parts: [], about: "other", kind: "asked", state: "answered", answer: "Continue" }
  const correction: Question = { ...answer, sent: true, by: "owner", correction: { note: "edit", text: "Keep edits", revision: 2 },
    repeat: { version: 1, source: "quest", sourceId: original.id, revision: "1", project: p.id, quest: original.id,
      scope: "report", decision: "report-layout-v1", parts: [], answer: "Continue", reason: "Answered" } }
  for (const question of [answer, correction, { ...answer, kind: "approval" as const, state: "open" as const }]) {
    save("quest", { ...original, questions: [question] })
    await assert.rejects(submission.beforeSubmit())
    assert.deepEqual(quest().questions, [question])
    assert.equal(read().workerStart, undefined)
  }
  save("quest", { ...original, words: ["original", "Keep edits"] })
  await assert.rejects(submission.beforeSubmit())
  assert.equal(read().run?.heard, 1)
  assert.equal(quest().words?.at(-1), "Keep edits")
  console.log("Pending delivery", quest().words?.at(-1), "heard", read().run?.heard, "dispatches", dispatches)
  save("quest", original)
  rival = true
  await assert.rejects(submission.beforeSubmit())
  assert.equal(read().workerStart, undefined)
  rival = false
  await concurrent()
  assert.equal(dispatches, 1, read().modelWhy)
  assert.equal(read().run?.thread, "replacement")
  assert.equal(read().providerRecovery?.attempts, 1)
  assert.equal(git(origin, "show", ref + ":file"), "edit " + thread)
  report(signal)
  assert.ok(submitted)
  restart(submitted)
  await concurrent()
  assert.equal(read().workerStart?.phase, "submit")
  assert.equal(dispatches, 1)

  for (const phase of ["checking", "preserving"] as const) {
    const task = setup(phase === "checking" ? 51 : 52, 1, 2)
    terminal = true
    db.run(`UPDATE ${prefix}runs SET status='interrupted' WHERE thread_id=?`, [thread])
    const claim: KeptTask = { ...task, providerRecovery: { phase, attempts: 2, thread, started, why: "429", token: "claim" } }
    restart(claim)
    await concurrent()
    assert.equal(read().providerRecovery?.attempts, 3)
    assert.equal(read().state, "waiting")
    assert.equal(saves, 1)
    restart(claim)
    await concurrent()
    assert.equal(read().providerRecovery?.attempts, 3)
    assert.equal(saves, 1)
    assert.equal(interrupts + dispatches, 0)
    report()
  }
  setup(53, 1, 3, 1_800_000, true)
  await tick()
  assert.equal(read().state, "waiting")
  assert.equal(interrupts, 1)
  assert.equal(read().providerRecovery?.attempts, 1)
  assert.equal(read().run?.heard, 1)
  report()

  setup(56, 1, 3, 1_800_000, true)
  db.run(`UPDATE ${prefix}turn_items SET updated_at=? WHERE thread_id=?`, [new Date(started - 1).toISOString(), thread])
  await tick()
  assert.equal(read().state, "running")
  assert.equal(read().providerRecovery, undefined)
  assert.equal(interrupts + dispatches, 0)

  const exhausted = setup(54, 1, 4)
  restart({ ...exhausted, providerRecovery: { attempts: 3, phase: "waiting", thread, started, why: "" } })
  await concurrent()
  restart()
  await tick()
  assert.match(currentWait(p, quest())!.wait, /three attempts/)
  assert.equal(interrupts + dispatches, 0)
  report(await proof(4))

  setup(55, 1, 3)
  const reset = Date.now() + 3_600_000
  retry(3, 1_800_000, reset)
  await tick()
  assert.equal(restart().providerRecovery?.retryAt, reset)
  assert.ok(atLimit(model), "explicit resetAt quota wait must mark model limited via spent()")
  retry(4)
  await tick()
  assert.equal(read().providerRecovery?.retryAt, reset)
  db.run(`UPDATE ${prefix}turn_items SET type='command_execution', updated_at=? WHERE thread_id=?`, [new Date(at + 1).toISOString(), thread])
  looks.clear()
  await tick()
  assert.equal(read().providerRecovery, undefined)
  assert.equal(quest().why, undefined)
  assert.equal(interrupts + dispatches, 0)
  clearLimits()
  console.log("Quota deadline retained, then cleared on progress", reset)
  // A connected rental returned a plain string error for a failed T3 turn.
  // An unrelated, settled thread on another host reused even the branch name.
  const failed = setup(62, 1, 0)
  terminal = true
  db.run(`UPDATE ${prefix}runs SET status='failed' WHERE thread_id=?`, [thread])
  const savedTransport = byAgent.run!
  const earlier = save("server", { ...server, id: "earlier" })
  const past = new Date(started - 10_000).toISOString()
  let issue = "", lists = 0
  const history = () => ({ ...row("earlier"), title: "[Q62][T1][BUILDER] Another wish",
    status: "completed", settled: true, createdAt: past, updatedAt: past, settledAt: past,
    activeRunId: null, latestRunId: turn("earlier", 4), runCount: 4, worktreePath: "/old" })
  const failedRow = () => ({ ...row(thread), status: "failed", latestRunId: turn(thread) })
  byAgent.run = async (s, script, env, ...rest) => {
    if (s.id === earlier.id) {
      const prior = history()
      if (issue === "recent") prior.updatedAt = new Date(at).toISOString()
      if (issue === "pending") prior.pendingRequestCount = 1
      if (issue === "unsettled" || (issue === "reopened" && lists > 0)) prior.settled = false
      if (script.includes("thread list")) {
        lists++
        if (issue === "list pending") prior.pendingRequestCount = 1
        if (issue === "list mismatch") prior.runCount++
        return reply(JSON.stringify([prior]))
      }
      if (script.includes("thread show")) return reply(JSON.stringify({ thread: prior, messages: [{ runId: prior.latestRunId }] }))
      return { ok: false, out: "", err: "No access to historical checkout" }
    }
    if (script.includes("thread list")) return reply(JSON.stringify([failedRow()]))
    if (script.includes("thread show")) {
      const th = failedRow()
      if (issue === "wrong turn") th.latestRunId = turn("other")
      const response = reply(JSON.stringify({ thread: th, error: "HTTP 429: provider quota",
        messages: [{ runId: turn(thread), role: "user", text: "work" }] }))
      if (issue === "CLI failure") response.ok = false
      return response
    }
    return savedTransport(s, script, env, ...rest)
  }
  const claim: KeptTask = { ...failed, providerRecovery: { phase: "checking", attempts: 0, thread, started,
    why: "Quota", runId: turn(thread), server: server.id, branch, token: "claim" } }
  for (issue of ["recent", "pending", "list pending", "list mismatch", "unsettled", "reopened", "wrong turn", "CLI failure"]) {
    lists = 0
    restart(claim)
    await concurrent()
    assert.equal(read().state, "running", issue)
    assert.equal(interrupts + dispatches, 0)
  }
  issue = ""
  restart(claim)
  await concurrent()
  const parked = restart()
  assert.equal(parked.state, "waiting", parked.providerRecovery?.why)
  assert.equal(parked.providerRecovery?.attempts, 1)
  assert.equal(git(origin, "show", "refs/ichor/parked/writer-" + parked.parked!.snapshot + ":file"), "edit " + thread)
  restart({ ...parked, providerRecovery: { ...parked.providerRecovery!, retryAt: 1 } })
  await concurrent()
  assert.equal(dispatches, 1, read().providerRecovery?.why)
  assert.equal(interrupts, 0)
  assert.equal(read().run?.thread, "replacement")
  console.log("Failed T3 turn with a text error and a reused quest number: edits preserved, 1 replacement, 0 interrupts.")
  byAgent.run = savedTransport
  save("server", { ...earlier, on: false })

  // A worker continued to a second ordinal before reporting its failure. Ichor
  // already read that answer and charged the try before the process restarted.
  const first = setup(86, 1, 0)
  const why = "The proof command uses an outdated base."
  const ended = at + 26, runId = turn(thread, 2)
  terminal = true
  db.run(`UPDATE ${prefix}runs SET status='completed' WHERE thread_id=?`, [thread])
  db.run(`INSERT INTO ${prefix}runs VALUES (?,?,2,'completed')`, [thread, runId])
  const waitingRetry: KeptTask = { ...first, state: "waiting", run: { ...first.run!, ended }, tried: [why], why,
    providerRecovery: { attempts: 0, thread, server: server.id, branch, started, phase: "blocked",
      why: "Current turn or safe stop cannot be verified." } }
  save("quest", { ...quest(), agents: [{ n: 1, role: "builder", thread, branch, server: server.id, model,
    started, ended, state: "done" }], events: [{ what: "again", n: 1, server: server.id, model, cause: "fault", why, at: ended + 3 }] })
  let issue86 = "", reads = 0
  byAgent.run = async (s, script, env, ...rest) => {
    const th = { ...row(thread), runCount: 2, status: "completed", latestRunId: runId,
      updatedAt: new Date(issue86 === "later" ? ended + 1 : at).toISOString(),
      pendingRequestCount: issue86 === "pending" ? 1 : 0 }
    if (script.includes("thread list")) return reply(JSON.stringify([th]))
    if (script.includes("thread show")) {
      reads++
      const text = JSON.stringify({ done: issue86 === "success", summary: issue86 === "different" ||
        (issue86 === "changed" && reads > 1) ? "Other work" : why })
      return reply(JSON.stringify({ thread: th, messages: [{ role: issue86 === "user" ? "user" : "assistant", text, runId }] }))
    }
    if (script.includes("thread start")) {
      assert.equal(read().workerStart?.phase, "submit")
      assert.equal(read().providerRecovery?.runId, runId)
      assert.equal(env.BASE, "origin/ichor/q86")
      dispatches++
      return reply(JSON.stringify({ threadId: "replacement" }))
    }
    return savedTransport(s, script, env, ...rest)
  }
  for (issue86 of ["later", "pending", "success", "different", "user", "changed", "queued"]) {
    reads = 0
    if (issue86 === "queued") db.run(`INSERT INTO ${prefix}runs VALUES (?,?,3,'queued')`, [thread, turn(thread, 3)])
    restart(waitingRetry)
    await concurrent()
    assert.equal(read().state, "waiting", issue86)
    assert.equal(interrupts + dispatches, 0, issue86)
  }
  db.run(`DELETE FROM ${prefix}runs WHERE thread_id=? AND ordinal=3`, [thread])
  issue86 = ""
  restart(waitingRetry)
  await concurrent()
  assert.equal(dispatches, 1, read().providerRecovery?.why)
  assert.equal(read().run?.thread, "replacement")
  assert.equal(read().tries, 2)
  assert.equal(interrupts, 0)
  console.log("Q86: second-ordinal fault consumed, 1 replacement, 0 interrupts. Later answers and queued work blocked.")
  byAgent.run = savedTransport

  // A completed assistant response can be a pure quota error. Re-read the
  // exact message, inventory, terminal state and files before releasing it.
  const t = setup(57, 2, 0)
  const run = t.run!, q = quest(), revision = "a".repeat(16)
  const draining = save("server", { ...get("server", run.server)!, on: false, agent: { joined: 1, connected: true },
    rented: { project: p.id, instance: "draining", state: "awake", made: 1, drain: true } })
  const observed = "You hit your usage limit."
  let fault = "", copies = 0, confirmations = 0
  const quotaRow = { threadId: run.thread, projectId: "workspace", title,
    worktreePath: "/work", status: "completed", runCount: 1, latestRunId: turn(thread), activeRunId: null,
    branch: run.branch, createdAt: "2026-01-01", updatedAt: "2026-01-02", pendingRequestCount: 0 }
  const ok = (out: string) => ({ ok: true, out, err: "" })
  byAgent.run = async (s, script, env) => {
    assert.equal(s.id, run.server)
    if (script.includes("thread list")) return ok(JSON.stringify([quotaRow]))
    if (script.includes("thread show")) {
      const first = !!env.PROVIDER_SIGNAL
      const text = !first && (fault === "answer" || (fault === "late" && copies))
        ? '{"done":true}' : observed
      const message = { role: !first && fault === "user" ? "user" : "assistant", text,
        runId: !first && fault === "old" ? "older" : turn(thread) }
      return ok(JSON.stringify({ thread: { ...quotaRow,
        ...(!first && fault === "pending" && { pendingApprovalCount: 1 }),
        ...(!first && fault === "active" && { activeRunId: "other" }),
        ...(!first && fault === "rerun" && { runCount: 2 }) }, messages: [message] }))
    }
    if (script.includes("statev2.sqlite")) {
      confirmations++
      if (fault === "queued") return ok("")
      return ok("@terminal " + (fault === "revision" && copies ? "f".repeat(16) : revision))
    }
    if (script.includes("@writer")) {
      if (env.SAVE) {
        copies++
        return ok(fault === "backup" ? "" : "@saved " + "b".repeat(40))
      }
      return ok("@writer " + "c".repeat(64) + " changed " + (copies ? "b".repeat(40) : "none"))
    }
    throw Error("Recovery must not dispatch or interrupt a worker")
  }
  const checkQuota = async () => {
    copies = confirmations = 0
    looks.delete(run.thread)
    save("task", t)
    await tick()
    return read()
  }
  for (fault of ["old", "user", "answer", "active", "pending", "rerun", "backup", "late", "queued", "revision"]) {
    const task = await checkQuota()
    assert.equal(task.state, "running", fault)
    assert.equal(task.providerRecovery?.attempts, 0, fault)
  }
  fault = ""
  save("quest", { ...q, words: ["original", "Keep the new requirement"] })
  const released = await checkQuota()
  assert.equal(released.run?.heard, 1, "only the replacement can acknowledge the additional words")
  assert.equal(quest().words?.at(-1), "Keep the new requirement")
  save("quest", q)
  assert.equal(released.state, "waiting", released.providerRecovery?.why)
  assert.equal(released.providerRecovery?.attempts, 1)
  assert.equal(released.parked?.verifyTerminal, true)
  assert.equal(copies, 1)
  assert.equal(confirmations, 3)
  assert.equal(workerSlot(p, q, released).eligible(draining, model), false)
  save("server", { ...draining, agent: { ...draining.agent!, connected: false } })
  assert.equal((await checkQuota()).state, "running")
  assert.equal(copies, 0)
  save("server", { ...draining, on: true, rented: undefined, agent: undefined })
  assert.equal((await checkQuota()).state, "waiting")
  assert.equal(copies, 1)
  save("quest", { ...q, words: ["original", "Keep the new requirement"] })
  const owned = await checkQuota()
  assert.equal(owned.state, "waiting", "owned worker must preserve a terminal quota turn with pending instructions")
  assert.equal(owned.run?.heard, 1)
  assert.equal(quest().words?.at(-1), "Keep the new requirement")
  assert.equal(copies, 1)
  console.log("Owned worker saved the terminal turn once and left the new instruction unread.")
  console.log("A completed quota-only turn on a connected draining worker was saved and requeued once. Changed answers, pending work and disconnects stayed protected.")
} finally {
  byAgent.run = undefined
  db.close()
  rmSync(home, { recursive: true, force: true })
}
