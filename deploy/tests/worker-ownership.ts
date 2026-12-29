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
const { save } = await import("../../src/store.ts")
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
let solo = false, terminal = false, shows = 0
const turn = (id: string) => id + ":ordinal:1"
const at = Date.now()
const reply = (out: string) => ({ out, err: "", ok: true })
const thread = (r: Run) => ({ threadId: r.thread, title: "[Q30][T4][BUILDER] Build", branch: r.branch,
  projectId: "uuid", worktreePath: folder(r.thread), createdAt: "2026-01-01", updatedAt: "2026-01-02",
  runCount: 1, pendingRequestCount: 0, pendingRequests: [],
  activeRunId: (r === old ? stopped : terminal) ? null : turn(r.thread),
  status: (r === old ? stopped : terminal) ? "interrupted" : "running" })
byAgent.run = async (_, script, env, input) => {
  if (script.includes("thread list")) {
    const rows = (solo || fault === "missing" ? [current] : [old, current]).map(thread)
    if (fault === "new writer" && shows > 0) rows.push(thread(old))
    return reply(JSON.stringify(rows))
  }
  if (script.includes("thread show")) {
    const row = thread(env.ID === "old" ? old : current)
    if (fault === "project") row.projectId = "foreign"
    if (fault === "ownership") save("task", { ...t, run: old })
    if (fault === "resumed" && row.threadId === "old") row.runCount++
    shows++
    if (fault === "changed" && shows > 1) row.activeRunId = turn("replacement")
    if (fault === "mismatched active ID") row.activeRunId = turn("another-thread")
    if (fault === "queued" || (fault === "late queue" && terminal)) row.runCount++
    if (fault === "no active") row.activeRunId = null
    const runId = row.runCount > 1 || fault === "wrong terminal" ? row.threadId + ":ordinal:2" :
      row.activeRunId ?? turn(row.threadId)
    const messages = [{ role: "user", text: "work", runId }]
    if (fault === "other turn") messages[0]!.runId = turn("another-thread")
    if (fault === "stale latest") return reply(JSON.stringify({ thread: { ...row, latestRunId: turn("earlier") }, messages }))
    if (fault === "background") return reply(JSON.stringify({ thread: { ...row, pendingBackgroundTasks: [{}] }, messages }))
    if (fault === "missing active ID") return reply(JSON.stringify({ thread: { ...row, activeRunId: undefined },
      latestRun: { runId, status: row.status }, messages }))
    if (fault === "STOP") return reply(JSON.stringify({ thread: { ...row, queuedMessages: ["STOP"] }, messages }))
    if (fault === "stale") row.updatedAt = "2026-01-01"
    if (fault === "pending") row.pendingRequestCount++
    const signal = { kind: fault === "progress" || (fault === "resuming" && shows > 1) ? "progress" : "stalled",
      runId: fault === "wrong signal" ? turn("other") : row.activeRunId, runCount: row.runCount,
      at, repeats: 3, retryAt: at + 1_799_992 }
    return reply(JSON.stringify({ thread: row, messages, error: null }) +
      (env.PROVIDER_SIGNAL ? "\nICHOR_PROVIDER=" + JSON.stringify(signal) : ""))
  }
  if (script.includes("t3_thread_interrupt")) {
    const request = JSON.parse(input)
    interrupts++
    assert.equal(request.runId, turn(solo ? "current" : "old"))
    assert.equal(request.threadId, solo ? "current" : "old")
    if (fault === "denied") return { ok: false, err: "", out: "@err approval" }
    if (solo) terminal = true
    else stopped = fault !== "uncertain"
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
  const overlap = await inspect()
  assert.equal(overlap.state, "blocked")
  for (const e of overlap.evidence) assert.equal(e.runId, turn(e.thread))
  assert.equal(overlap.evidence.filter(e => e.active).length, 2)
  save("quest", { ...q, questions: [{ id: "ask", n: 1, who: "task", task: t.n, thread: old.thread,
    server: old.server, at: 401, parts: [], about: "other", kind: "asked", state: "open" }] })
  assert.equal((await recover()).state, "blocked")
  save("quest", q)
  assert.equal(backups + interrupts, 0)
  assert.equal(git(origin, "for-each-ref", "refs/ichor"), "")
  for (fault of ["project", "missing", "ownership", "resumed", "backup"]) {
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
  assert.equal(pending.stop, "unconfirmed")
  assert.equal(pending.runId, turn("old"))
  assert.equal(interrupts, 1, pending.why)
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
  const currentFile = join(folder("current"), "file")
  writeFileSync(currentFile, "conflict")
  const conflict = await recover()
  assert.equal(conflict.state, "blocked")
  assert.match(conflict.why, /Divergent/)
  for (const e of conflict.evidence) {
    assert.ok(e.saved)
    assert.equal(git(origin, "show", "refs/ichor/parked/writer-" + e.saved + ":file"),
      e.thread === "old" ? "late" : "conflict")
  }
  writeFileSync(currentFile, "base")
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
  console.log("overlap", result.state, "stops", interrupts, "saved refs", tip, next, "conflict", conflict.state)

  save("server", server)
  solo = true
  const one = { ...q, threads: ["current"], agents: q.agents!.filter(a => a.thread === "current") }
  save("quest", one)
  const before = interrupts
  assert.equal((await reconcileWriter(p, one, t, "recover")).state, "owned")
  assert.equal((await reconcileWriter(p, one, t, "recover-stalled")).state, "blocked")
  const claim: KeptTask = { ...t, providerRecovery: { phase: "preserving", attempts: 0,
    token: "claim", why: "Provider retry", thread: current.thread, started: current.started } }
  save("task", claim)
  const stalled = () => reconcileWriter(p, one, claim, "recover-stalled")
  for (fault of ["queued", "STOP", "missing active ID", "mismatched active ID", "other turn", "stale latest", "background",
    "stale", "pending", "no active", "changed", "progress", "wrong signal", "resuming", "backup", "new writer"]) {
    shows = 0
    const check = await stalled()
    assert.equal(check.state, "blocked", fault)
    if (fault === "queued") assert.equal(check.evidence[0]?.runId, turn("current"))
    assert.equal(interrupts, before, fault)
  }
  const { checkQuiet } = await import("../../src/threads.ts")
  const quiet = checkQuiet({ ...thread(current), status: "completed" },
    { now: Date.now(), minAgeMs: 0, minUpdatedMs: 0, checkSnoozed: true })
  assert.ok(!quiet.ok && /active/.test(quiet.why), "cleanup must never ignore an active run ID")
  console.log("Missing, conflicting and stale active writer evidence blocked every stop. Cleanup retained the active thread.")
  fault = ""
  const stolen = await reconcileWriter(p, one, claim, "recover-stalled", async () => { save("task", t) })
  assert.equal(stolen.state, "blocked")
  assert.equal(interrupts, before)
  save("task", claim)
  fault = "denied"
  const denied = await stalled()
  assert.equal(denied.state, "blocked")
  assert.equal(denied.stop, "unconfirmed")
  assert.match(denied.why, /denied/)
  assert.equal(interrupts, before + 1)
  console.log("denied", denied.state, "stop requests", interrupts - before)
  fault = "late queue"
  assert.equal((await stalled()).stop, "unconfirmed")
  assert.equal(interrupts, before + 2)
  terminal = false
  fault = ""
  const recovered = await stalled()
  assert.equal(recovered.state, "clear", recovered.why)
  assert.equal(interrupts, before + 3)
  console.log("stalled", recovered.state, "confirmed stop", recovered.evidence[0]?.status)

  save("task", t)
  fault = "wrong terminal"
  assert.equal((await reconcileWriter(p, one, t, "recover")).state, "blocked")
  fault = ""
  writeFileSync(currentFile, "finished before polling")
  const reads = backups
  assert.equal((await reconcileWriter(p, one, t, "inspect")).state, "blocked")
  assert.equal(backups, reads)
  const finished = await reconcileWriter(p, one, t, "recover")
  assert.equal(finished.state, "clear", finished.why)
  const saved = finished.evidence[0]?.saved
  assert.ok(saved)
  assert.equal(git(origin, "show", "refs/ichor/parked/writer-" + saved + ":file"), "finished before polling")
  assert.equal((await reconcileWriter(p, one, t, "inspect")).state, "clear")
  const held: KeptTask = { ...claim, providerRecovery: { ...claim.providerRecovery!, runId: turn("current"), stop: "denied" } }
  save("task", held)
  const recheck = () => reconcileWriter(p, one, held, "recover")
  const savedBefore = backups
  terminal = false
  assert.equal((await recheck()).state, "owned")
  terminal = true
  assert.equal((await recheck()).state, "clear")
  writeFileSync(currentFile, "new late edit")
  assert.equal((await recheck()).state, "blocked")
  assert.equal(backups, savedBefore)
  writeFileSync(currentFile, "finished before polling")
  const parked: KeptTask = { ...t, state: "waiting", run: { ...current, ended: Date.now() },
    parked: { thread: current.thread, branch: current.branch, from: server.id, why: "Provider retry" } }
  save("task", parked)
  assert.equal((await reconcileWriter(p, one, parked, "inspect")).state, "clear")
  assert.equal(interrupts, before + 3)
  console.log("unended record", finished.state, "additional stops", interrupts - before - 3, "saved ref", saved)
} finally {
  byAgent.run = undefined
  rmSync(home, { recursive: true, force: true })
}
