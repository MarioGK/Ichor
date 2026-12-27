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
const reply = (out: string) => ({ out, err: "", ok: true })
const thread = (r: Run) => ({ threadId: r.thread, title: "[Q30][T4][BUILDER] Build", branch: r.branch,
  projectId: "uuid", worktreePath: folder(r.thread), createdAt: "2026-01-01", updatedAt: "2026-01-02",
  runCount: 1, status: r === old && stopped ? "interrupted" : "running" })
byAgent.run = async (_, script, env, input) => {
  if (script.includes("thread list")) return reply(JSON.stringify((fault === "missing" ? [current] : [old, current]).map(thread)))
  if (script.includes("thread show")) {
    const row = thread(env.ID === "old" ? old : current)
    if (fault === "project") row.projectId = "foreign"
    if (fault === "ownership") save("task", { ...t, run: old })
    if (fault === "resumed" && row.threadId === "old") row.runCount++
    return reply(JSON.stringify({ thread: row, latestRun: { runId: "turn-" + row.threadId, status: row.status } }))
  }
  if (script.includes("t3_thread_interrupt")) {
    const request = JSON.parse(input)
    assert.equal(request.runId, "turn-old")
    assert.equal(request.threadId, "old")
    interrupts++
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
  console.log("Ownership checked across overlapping turns, saved layers, late writes and uncertain stops.")
} finally {
  byAgent.run = undefined
  rmSync(home, { recursive: true, force: true })
}
