import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Project, Run, Server } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "writer-"))
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
const { get, save } = await import("../../src/store.ts")
const { interruptWriter, terminalWriter } = await import("../../src/t3.ts")
const { byAgent } = await import("../../src/servers.ts")
const ownership = await Bun.file(join(import.meta.dir, "../../src/engine/worker-ownership.ts")).exists()
  ? await import("../../src/engine/worker-ownership.ts") : undefined
const root = join(home, "ichor/projects/demo"), origin = join(home, "origin.git")
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture",
  "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim()
const p: Project = { id: "demo", name: "Demo", url: origin, branch: "main", rule: "any", servers: [], push: "ask",
  models: { god: "", leader: "", judge: "", party: "", helper: "" } }
const server: Server = { id: "one", on: true, ssh: "one.invalid" }
const run = (thread: string, started: number): Run => ({ thread, started, branch: "ichor/q30-4-" + thread,
  server: server.id, link: "", model: "fixture" })
const old = run("old", 300), current = run("current", 100)
const q: Kept = { id: "quest", n: 30, project: p.id, title: "Build", goal: "Build", state: "working", at: 1,
  round: 1, threads: ["old", "current"], agents: [{ ...old, role: "builder", n: 4, ended: 400, state: "lost" },
    { ...current, role: "builder", n: 4, state: "running" }] }
const t: KeptTask = { id: "task", n: 4, quest: q.id, state: "running", title: "Build", role: "builder",
  tries: 2, after: [], brief: "Build", run: current }
const folder = (id: string) => join(home, id)
const file = join(folder("old"), "file")
let fault = "", stopped = false, interrupts = 0, backups = 0
const reply = (out: string) => ({ out, err: "", ok: true })
let mcp = "", solo = false, ended = false, reads = 0
const thread = (r: Run) => {
  const terminal = r === old ? stopped : ended
  const id = "turn-" + r.thread
  return { threadId: r.thread, title: "[Q30][T4][BUILDER] Build", branch: r.branch,
    projectId: "uuid", worktreePath: folder(r.thread), createdAt: "2026-01-01", updatedAt: "2026-01-02",
    runCount: 1, status: terminal ? "interrupted" : "running", activeRunId: fault === "missing active ID" ? undefined : terminal ? null : id,
    latestRunId: fault === "active ID only" ? undefined : id, pendingRequestCount: 0, settled: false }
}
byAgent.run = async (_, script, env, input) => {
  if (script.includes("thread list")) return reply(JSON.stringify((solo || fault === "missing" ? [current] : [old, current]).map(thread)))
  if (script.includes("thread show")) {
    const row = thread(env.ID === "old" ? old : current)
    if (fault === "project") row.projectId = "foreign"
    if (fault === "ownership") save("task", { ...t, run: old })
    if (fault === "resumed" && row.threadId === "old") row.runCount++
    if (fault === "changed" && row.threadId === "old" && ++reads > 1) row.activeRunId = row.latestRunId = "successor"
    if (fault === "inactive") row.activeRunId = null
    if (fault === "stale") row.updatedAt = "2026-01-01"
    if (fault === "pending") row.pendingRequestCount++
    if (fault === "successor") row.activeRunId = "successor"
    if (fault === "wrong" && row.status === "interrupted") row.latestRunId = "wrong"
    if (fault === "unavailable" || fault === "history") row.latestRunId = undefined
    if (fault === "missing active ID") return reply(JSON.stringify({ thread: row,
      latestRun: { runId: row.latestRunId, status: row.status }, messages: [{ role: "assistant", runId: row.latestRunId }] }))
    const messages = fault === "queued" ? [{ role: "user", text: "STOP", runId: "next" }] : []
    return reply(JSON.stringify({ thread: row, messages, error: null }))
  }
  if (script.includes("t3_thread_interrupt")) {
    mcp = script
    const request = JSON.parse(input)
    if (fault === "helper") return parseHelper(input)
    if (request.mode === "status") {
      if (fault !== "history") return { ok: false, out: "", err: "unavailable" }
      return reply('@ichor-mcp-ok {"ok":true,"count":1,"status":"interrupted","runId":"turn-current"}')
    }
    assert.equal(request.mode, "interrupt")
    assert.equal(request.runId, "turn-old")
    assert.equal(request.threadId, "old")
    interrupts++
    if (fault === "denied") return parseHelper(input)
    stopped = fault !== "uncertain"
    if (fault === "late") writeFileSync(file, "late")
    return reply('@ichor-mcp-ok {"ok":true}')
  }
  assert.ok(script.includes("@writer"))
  if (env.SAVE) {
    backups++
    if (fault === "backup") return { ok: false, err: "unavailable", out: "" }
  }
  const proc = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { ...process.env, HOME: home, ...env } })
  return { ok: proc.status === 0, out: proc.stdout, err: proc.stderr }
}

// Exercise the exact embedded programs without contacting MCP or issuing credentials.
let runtime = "", response: unknown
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

try {
  mkdirSync(root, { recursive: true })
  git(home, "init", "--bare", "-q", origin)
  git(root, "init", "-q", "-b", "main")
  git(root, "remote", "add", "origin", origin)
  writeFileSync(join(root, "file"), "base")
  git(root, "add", "file")
  git(root, "commit", "-qm", "base")
  git(root, "push", "-q", "origin", "main")
  for (const r of [old, current]) git(root, "worktree", "add", "-q", "-b", r.branch!, folder(r.thread))
  writeFileSync(file, "commit")
  git(folder("old"), "commit", "-qam", "private commit")
  writeFileSync(file, "index")
  git(folder("old"), "add", "file")
  writeFileSync(file, "disk")
  writeFileSync(join(folder("old"), "new"), "new")
  save("project", p)
  save("server", server)
  save("quest", q)
  save("task", t)
  assert.ok(ownership?.reconcileWriter, "The engine must expose writer reconciliation for overlapping attempts.")
  const { reconcileWriter } = ownership
  const inspect = () => reconcileWriter(p, q, t, "inspect")
  const recover = () => reconcileWriter(p, q, t, "recover")
  fault = "active ID only"
  const overlap = await inspect()
  assert.equal(overlap.state, "blocked")
  assert.equal(overlap.evidence.filter(e => e.active).length, 2)
  for (const e of overlap.evidence) assert.equal(e.runId, "turn-" + e.thread)
  fault = "missing active ID"
  const ambiguous = await recover()
  assert.equal(ambiguous.state, "blocked")
  assert.ok(ambiguous.evidence.every(e => !e.runId), "History cannot identify a running writer")
  fault = ""
  save("quest", { ...q, questions: [{ id: "ask", n: 1, who: "task", task: t.n, thread: old.thread,
    server: old.server, at: 401, parts: [], about: "other", kind: "asked", state: "open" }] })
  assert.equal((await recover()).state, "blocked")
  save("quest", q)
  assert.equal(backups + interrupts, 0)
  assert.equal(git(origin, "for-each-ref", "refs/ichor"), "")
  for (fault of ["project", "missing", "ownership", "resumed", "backup", "stale", "inactive", "changed", "queued", "pending"]) {
    assert.equal((await recover()).state, "blocked", fault)
    assert.equal(interrupts, 0)
    save("task", t)
  }
  fault = ""
  writeFileSync(file, "ghp_" + "a".repeat(40))
  git(folder("old"), "add", "file")
  writeFileSync(file, "disk")
  assert.equal((await recover()).state, "blocked")
  assert.equal(git(origin, "for-each-ref", "refs/ichor"), "")
  assert.equal(interrupts, 0)
  writeFileSync(file, "index")
  git(folder("old"), "add", "file")
  writeFileSync(file, "disk")
  fault = "uncertain"
  const pending = await recover()
  assert.equal(pending.state, "blocked", pending.why)
  assert.equal(interrupts, 1, pending.why)
  assert.equal(pending.stop, "unconfirmed")
  assert.equal(pending.runId, "turn-old")
  fault = "denied"
  runtime = process.execPath
  response = { isError: true, content: [{ type: "text", text: JSON.stringify({
    code: "runtime_mode_escalation_denied",
    message: "Thread private runs in full-access/default, above this caller's approval-required/default limit.",
  }) }] }
  // Drive the real provider path, including the embedded MCP parser and durable wait.
  await import("../../src/quests.ts")
  const { tooSlow } = await import("../../src/engine/part.ts")
  const { currentWait, taskWaits } = await import("../../src/engine/waits.ts")
  const signal = { kind: "stalled" as const, at: Date.now(), runCount: 1, repeats: 2,
    failureClass: "usage_limit" as const, retryDelayMs: 1_800_000, maxAttempts: null }
  await tooSlow(q, t, current, signal)
  const held = get("task", t.id) as KeptTask
  const denied = held.providerRecovery
  assert.ok(denied)
  assert.equal(denied.stop, "denied", denied.why)
  assert.equal(denied.runId, "turn-current")
  assert.equal(denied.attempts, 0)
  assert.equal(denied.providerRetryAt, signal.at + signal.retryDelayMs)
  assert.match(denied.why, /usage_limit.*30 minutes.*runtime_mode_escalation_denied.*approval-required.*full-access/)
  assert.doesNotMatch(denied.why, /private/)
  assert.equal(get("quest", q.id)?.why, denied.why)
  assert.equal(held.run?.ended, undefined)
  assert.equal(held.workerStart, undefined)
  taskWaits.clear()
  const restored = save("task", JSON.parse(JSON.stringify({ ...held, providerRecovery: { ...denied, retryAt: 1 } })))
  assert.equal(currentWait(p, q)?.wait, denied.why)
  await tooSlow(q, restored, current, signal)
  assert.equal((get("task", t.id) as KeptTask).providerRecovery?.stop, "denied")
  assert.equal(currentWait(p, q)?.wait, denied.why)
  assert.equal(interrupts, 2)
  console.log(denied.why)
  save("task", t)
  save("quest", q)
  fault = "wrong"
  assert.equal((await recover()).stop, "unconfirmed")
  stopped = false
  const tip = pending.evidence.find(e => e.thread === "old")!.saved!
  const ref = "refs/ichor/parked/writer-" + tip
  assert.equal(git(origin, "rev-parse", ref), tip)
  assert.equal(git(origin, "show", ref + "~3:file"), "commit")
  assert.equal(git(origin, "show", ref + "~2:file"), "index")
  assert.equal(git(origin, "show", ref + "~1:file"), "disk")
  assert.equal(git(origin, "show", ref + ":new"), "new")
  fault = "late"
  assert.equal((await recover()).state, "blocked")
  assert.equal(readFileSync(file, "utf8"), "late")
  assert.equal(git(folder("old"), "show", ":file"), "index")
  fault = ""
  stopped = false
  const [result, race] = await Promise.all([recover(), recover()])
  assert.equal(race.state, "blocked")
  assert.equal(result.state, "owned", result.why)
  assert.deepEqual(result.evidence.filter(e => e.active).map(e => e.thread), ["current"])
  const next = result.evidence.find(e => e.thread === "old")!.saved!
  assert.notEqual(next, tip)
  assert.equal(git(origin, "show", next + ":file"), "late")
  assert.equal(git(origin, "show", ref + ":file"), "disk")
  const copies = backups
  const reopened = await inspect()
  assert.equal(reopened.state, "owned", reopened.why)
  assert.equal(reopened.evidence.find(e => e.thread === "old")?.saved, next)
  assert.equal(backups, copies)
  writeFileSync(file, "after recovery")
  assert.equal((await inspect()).state, "blocked")
  save("server", { ...server, on: false })
  assert.equal((await recover()).state, "blocked")
  assert.equal(backups, copies)
  save("server", server)
  solo = true
  const only = { ...q, agents: q.agents?.filter(a => a.thread === current.thread), threads: [current.thread] }
  const claim = { attempts: 0, phase: "preserving" as const, thread: current.thread, started: current.started,
    runId: "turn-current", why: "usage_limit" }
  const task = { ...t, providerRecovery: claim }
  save("quest", only)
  save("task", task)
  const check = (mode: "inspect" | "recover") => reconcileWriter(p, only, task, mode)
  const before = interrupts
  assert.equal((await check("recover")).state, "owned")
  ended = true
  const edit = join(folder("current"), "file")
  writeFileSync(edit, "exact current edits")
  for (fault of ["queued", "pending", "successor", "wrong", "unavailable"])
    assert.equal((await check("recover")).state, "blocked", fault)
  fault = "history"
  assert.equal((await check("inspect")).state, "blocked")
  const cleared = await check("recover")
  assert.equal(cleared.state, "clear", cleared.why)
  assert.equal(cleared.runId, claim.runId)
  assert.equal(git(origin, "show", cleared.evidence[0]!.saved + ":file"), "exact current edits")
  assert.equal((await check("inspect")).state, "clear")
  const deniedTask = { ...task, providerRecovery: { ...claim, stop: "denied" as const } }
  save("task", deniedTask)
  const recheck = () => reconcileWriter(p, only, deniedTask, "recover")
  const savedBefore = backups
  ended = false
  assert.equal((await recheck()).state, "owned")
  ended = true
  assert.equal((await recheck()).state, "clear")
  writeFileSync(edit, "new late edit")
  assert.equal((await recheck()).state, "blocked")
  assert.equal(backups, savedBefore)
  assert.equal(interrupts, before)

  fault = "helper"
  const code = "runtime_mode_escalation_denied"
  for (runtime of [process.execPath, "python3"]) {
    const message = "Thread private runs in full-access/default, above this caller's approval-required/default limit."
    response = { isError: true, content: [{ type: "text", text: JSON.stringify({ code, message }) }] }
    const refused = await interruptWriter(server, old.thread, "turn-old")
    assert.equal(refused.state, "denied", runtime)
    assert.match(refused.reason!, /approval-required.*full-access/)
    assert.doesNotMatch(refused.reason!, /private/)
    response = { isError: true, structuredContent: { code, message: "private" } }
    assert.deepEqual(await interruptWriter(server, old.thread, "turn-old"), { state: "denied", reason: code })
    response = { isError: true, content: [{ type: "text", text: "private" }] }
    assert.deepEqual(await interruptWriter(server, old.thread, "turn-old"), { state: "unknown" })
    const run = { runId: "turn-current", status: "interrupted", ordinal: 1, completedAt: "2026-01-02" }
    response = { structuredContent: { thread: thread(current), recentRuns: [run] } }
    assert.equal(await terminalWriter(server, current.thread, 1, "interrupted"), run.runId)
    response = { structuredContent: { thread: thread(current), recentRuns: [run, run] } }
    assert.equal(await terminalWriter(server, current.thread, 1, "interrupted"), undefined)
  }
  console.log("Ownership checked across overlapping turns, saved layers, late writes and uncertain stops.")
} finally {
  byAgent.run = undefined
  rmSync(home, { recursive: true, force: true })
}
