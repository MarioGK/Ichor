/** Real placement, Git pickup and persisted launch records. Only the worker transport is simulated. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Project, Server } from "../../src/types.ts"
import { fakeTs } from "../fake-ts.ts"

const phase = process.argv[2], home = phase ? process.argv[3]! : mkdtempSync("/tmp/ichor-pickup-engine-")
const model = "codex/gpt-6.3-astra:medium", B = "ichor/q8", OLD = B + "-2-old"
const project: Project = { id: "p", name: "Work", url: home + "/origin.git", branch: "main", rule: "any", servers: [],
  push: "ask", models: { god: model, leader: model, party: model, judge: model, helper: model } }
const server: Server = { id: "one", ssh: "one.invalid", on: true,
  load: { online: true, at: Date.now(), cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100 } }
const q: Kept = { id: "q", n: 8, project: project.id, title: "Work", goal: "Write", state: "working", round: 1, began: 1, at: 1 }
const task: KeptTask = { id: "part", quest: q.id, n: 2, title: "Edit", brief: "Write", role: "builder",
  state: "waiting", tries: 0, after: [1], parked: { thread: "previous", branch: OLD } }
const log = home + "/events"
const git = (...args: string[]) => execFileSync("git", args, { cwd: home, encoding: "utf8", stdio: "pipe" }).trim()
const remote = (...args: string[]) => git("--git-dir=" + project.url, ...args)
if (!phase) {
  const ts = fakeTs()
  try {
    git("init", "-b", "main")
    git("config", "user.name", "Fixture")
    git("config", "user.email", "fixture@example.invalid")
    git("init", "--bare", project.url)
    git("remote", "add", "origin", project.url)
    const edit = (text: string) => {
      writeFileSync(home + "/file", text)
      git("add", "file")
      git("-c", "commit.gpgsign=false", "commit", "-m", text)
      return git("rev-parse", "HEAD")
    }
    const base = edit("base")
    git("push", "origin", "main", "HEAD:refs/heads/" + B)
    const old = edit("old branch")
    git("push", "origin", "HEAD:refs/heads/" + OLD)
    git("checkout", "--detach", base)
    const snapshot = edit("saved edit"), ref = "refs/ichor/parked/writer-" + snapshot
    git("push", "origin", "HEAD:" + ref)
    writeFileSync(home + "/file", "uncommitted")
    const done: KeptTask = { ...task, id: "done", n: 1, state: "done", after: [], parked: undefined,
      commit: base, proved: base, summary: "Passed", result: "Kept" }
    const sibling: KeptTask = { ...task, id: "sibling", n: 3, state: "running", after: [], parked: undefined,
      run: { server: server.id, model, thread: "sibling", branch: B + "-3-live", started: 1, link: "" } }
    ts.seed("project", project)
    ts.seed("server", server)
    ts.seed("quest", q)
    for (const t of [done, sibling, { ...task, parked: { ...task.parked!, snapshot } }]) ts.seed("task", t)
    const evidence = () => ["done", "sibling"].map(id => ts.get("task", id))
    const before = evidence()
    const part = () => ts.get<KeptTask>("task", task.id)!
    const child = async (name: string, code = 0) => {
      const proc = Bun.spawn([process.execPath, import.meta.path, name, home], { stdout: "inherit", stderr: "inherit",
        env: { ...process.env, ...ts.env, HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1" } })
      assert.equal(await proc.exited, code, name)
    }
    await child("negative")
    ts.seed("quest", q)
    ts.seed("task", { ...task, parked: { ...task.parked!, snapshot } })
    await child("published", 42)
    const published = remote("for-each-ref", "--format=%(refname:short)", "refs/heads/*/*-parked")
    assert.equal(remote("rev-parse", published), snapshot)
    assert.equal(part().workerStart, undefined)
    await child("unconfirmed")
    const repairs = part().workerRepairs!
    assert.equal(repairs.count, 1)
    assert.ok(repairs.pickup!.retryAt > 0)
    ts.seed("task", { ...part(), workerRepairs: { ...repairs, pickup: { ...repairs.pickup!, retryAt: 1 } } })
    await child("lost")
    const intent = part().workerStart
    assert.equal(intent?.phase, "submit")
    assert.equal(intent?.base, "origin/" + published)
    await child("absent")
    assert.deepEqual(part().workerStart, intent)
    await child("visible")
    assert.equal(part().run?.thread, "replacement")
    assert.equal(part().workerStart, undefined)
    assert.equal(part().providerRecovery?.attempts, 1)
    await child("progress")
    assert.equal(part().tries, 1)
    assert.equal(part().providerRecovery, undefined)
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["prepare", "prepare", "prepare", "send", "adopt", "progress"])
    assert.deepEqual(evidence(), before)
    assert.equal(remote("rev-parse", OLD), old)
    assert.equal(remote("rev-parse", ref), snapshot)
    assert.equal(remote("show", published + ":file"), "saved edit")
    assert.equal(readFileSync(home + "/file", "utf8"), "uncommitted")
    console.log(published, snapshot, "one publication, three preparations, one send, one adoption and progress. Both conflicting refs and sibling evidence survived.")
  } finally {
    await ts.close()
    rmSync(home, { recursive: true, force: true })
  }
  process.exit(0)
}

delete process.env.TS_KEY_FILE
await import("../../src/quests.ts")
const { spyOn } = await import("bun:test")
const { get, save, openStore, confirmWrite } = await import("../../src/store.ts")
const { taskStep } = await import("../../src/engine/part.ts")
const { byAgent } = await import("../../src/servers.ts")
const t3 = await import("../../src/t3.ts")
await openStore()
const read = () => get("task", task.id) as KeptTask
const ticks = () => Promise.all(Array.from({ length: 4 }, () => taskStep(q.id, task.id)))
const note = (event: string) => appendFileSync(log, event + "\n")
let preparations = 0, sends = 0, response = "", change: () => void = () => {}
let sentBase = "", sentPrompt = ""
byAgent.run = async (_, script, env) => {
  assert.ok(script.includes(t3.PICKUP))
  preparations++
  if (phase === "negative") {
    change()
    return { ok: true, out: "@ready\n" + response, err: "" }
  }
  note("prepare")
  const result = Bun.spawnSync(["bash", "-c", script], { env: { ...process.env, ...env, HOME: home } })
  assert.equal(result.exitCode, 0, result.stderr.toString())
  if (phase === "published") process.exit(42)
  return { ok: true, lost: phase === "unconfirmed", out: result.stdout.toString(), err: "" }
}
spyOn(t3, "start").mockImplementation(async (_, __, x) => {
  await x.beforeSubmit!()
  sends++
  note("send")
  sentBase = x.base
  sentPrompt = x.message
  throw new Error("Reply lost after submission")
})
spyOn(t3, "findWorkerStart").mockImplementation(async (s, _, x) => phase === "visible"
  ? { server: s.id, thread: "replacement", branch: x.branch, model, started: 2, link: "" } : null)
spyOn(t3, "look").mockImplementation(async () => ({ state: "busy" as const, text: "", link: "",
  provider: { kind: "progress" as const, at: Date.now(), runCount: 1 } }))
if (phase === "negative") {
  const initial = read()
  const from = "@from " + initial.parked!.snapshot
  for (response of ["@none", "", "@from abc", from + "\n@none", from + "\n@conflict wrong", from + "\n" + from]) {
    save("task", initial)
    await ticks()
    assert.equal(sends, 0, response)
    assert.equal(read().workerRepairs?.count, 1)
  }
  const before = preparations
  await ticks()
  assert.equal(preparations, before)
  for (let i = 0; i < 3; i++) {
    const repairs = read().workerRepairs!
    save("task", { ...read(), workerRepairs: { ...repairs, pickup: { ...repairs.pickup!, retryAt: 1 } } } as KeptTask)
    await ticks()
  }
  assert.equal(preparations, before + 2)
  assert.equal(read().workerRepairs?.count, 3)
  response = from
  save("task", { ...initial, after: [3] })
  await ticks()
  assert.equal(preparations, before + 2)
  for (change of [
    () => save("task", { ...initial, parked: { ...initial.parked!, snapshot: "b".repeat(40) } } as KeptTask),
    () => save("quest", { ...q, state: "paused" }),
    () => save("quest", { ...q, behind: [9] }),
    () => save("quest", { ...q, words: ["Change scope"] }),
    () => save("task", { ...initial, after: [3] }),
  ]) {
    save("quest", q)
    save("task", initial)
    await ticks()
    assert.equal(sends, 0)
    assert.equal(read().workerStart, undefined)
  }
  assert.equal(preparations, before + 7)
  const ownership = await import("../../src/engine/worker-ownership.ts")
  const terminal = await import("../../src/engine/worker-terminal.ts")
  const run = { thread: "previous", server: server.id, branch: OLD, started: 1, ended: 2, link: "", model }
  const writer = { ...run, status: "completed", ownership: "Ended task run", active: false,
    runId: "previous:ordinal:1", saved: initial.parked!.snapshot }
  let latest = writer, parks = 0
  spyOn(ownership, "reconcileWriter").mockImplementation(async () => ({ state: "clear" as const, why: "", evidence: [latest] }))
  spyOn(terminal, "terminalRevision").mockResolvedValue("a".repeat(16))
  spyOn(t3, "park").mockImplementation(async () => { parks++; return { ok: false } })
  save("task", { ...task, run })
  await ticks()
  assert.equal(parks, 1)
  assert.equal(preparations, before + 7, "failed re-park must stop before Git")
  save("task", { ...initial, run })
  change = () => { latest = { ...writer, saved: "c".repeat(40) } }
  await ticks()
  assert.equal(preparations, before + 8)
  assert.equal(read().workerStart, undefined)
  assert.equal(sends, 0)
  console.log("Missing and malformed saves, failed re-park, exhausted retries, changed ownership, pause and dependencies sent zero workers.")
} else {
  await ticks()
  if (phase === "lost") {
    assert.equal(sends, 1)
    assert.ok(sentPrompt.includes("Conflicting commits on origin/" + OLD))
    assert.equal(remote("show", sentBase.slice(7) + ":file"), "saved edit")
  } else assert.equal(sends, 0)
  if (phase === "visible") {
    assert.equal(read().tries, 1)
    assert.equal(read().run?.thread, "replacement")
    note("adopt")
  }
  if (phase === "progress") {
    assert.equal(read().state, "running")
    assert.equal(read().providerRecovery, undefined)
    note("progress")
  }
}
await confirmWrite("task", task.id)
await confirmWrite("quest", q.id)
process.exit(0)
