/** Real failure reader, dependency wake, durable recovery, Git pickup and adoption.
 * Only the worker transport and removed rental's lifecycle are fixtures. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import { fakeTs } from "../fake-ts.ts"

const phase = process.argv[2], home = phase ? process.argv[3]! : mkdtempSync("/tmp/ichor-failed-repair-")
const url = home + "/origin.git", log = home + "/sends", B = "ichor/q103", branch = B + "-4-36gpu"
const model = "codex/gpt-6.3-astra:medium", server = "a37-abcdef", thread = "mcp:author", runId = "run:thread:mcp%3Aauthor:ordinal:2"
const summary = "Cannot check Snooze until the Inbox impact ships.", text = JSON.stringify({ done: false, summary })
const git = (...args: string[]) => execFileSync("git", args, { cwd: home, encoding: "utf8", stdio: "pipe" }).trim()
const remote = (...args: string[]) => git("--git-dir=" + url, ...args)
const ref = (name: string) => "refs/heads/" + name
if (!phase) {
  const ts = fakeTs()
  try {
    git("init", "--object-format=sha256", "-b", "main")
    git("config", "user.name", "Fixture")
    git("config", "user.email", "fixture@example.invalid")
    git("init", "--bare", "--object-format=sha256", "-b", "main", url)
    git("remote", "add", "origin", url)
    const edit = (path: string) => {
      writeFileSync(home + "/" + path, path)
      git("add", path)
      git("-c", "commit.gpgsign=false", "commit", "-m", path)
      return git("rev-parse", "HEAD")
    }
    const author = edit("author"), quest = edit("joined"), saved = edit("inbox-snooze-live.ts")
    git("push", "origin", quest + ":" + ref("main"), quest + ":" + ref(B), saved + ":" + ref(branch))
    git("clone", "-q", url, home + "/ichor/git/p")
    writeFileSync(log, "")
    const at = Date.now() - 20_000, run = { server, thread, branch, model, link: "", heard: 0 }
    const load = { at: Date.now(), online: true, cores: 8, freeGb: 16, totalGb: 32, load1: 0, diskGb: 100 }
    ts.seed("project", { id: "p", name: "Inbox", url, branch: "main", rule: "any", servers: [], push: "ask",
      models: { god: model, leader: model, party: model, helper: model, judge: model } })
    ts.seed("server", { id: "delta", ssh: "delta.invalid", on: true, load })
    ts.seed("server", { id: server, ssh: "removed.invalid", on: true, load,
      rented: { state: "awake", instance: "fixture", made: at - 1, project: "p" } })
    const original = { ...run, started: at + 10, ended: at + 100 }
    ts.seed("quest", { id: "q", project: "p", n: 103, title: "Snooze", goal: "Keep the change", round: 2,
      state: "working", at, began: at, starts: 1, commit: quest, threads: [thread],
      agents: [{ ...original, n: 4, role: "builder", state: "done" }],
      events: [{ at: at + 501, what: "begun", n: 11, server, model }] })
    const task = { quest: "q", title: "Snooze", brief: "Check Inbox", tries: 1, after: [], model }
    ts.seed("task", { ...task, id: "author", n: 4, role: "builder", state: "done", run: original,
      commit: author, proved: author, summary: "Complete", proofs: [{ state: "ok", what: { run: "true" }, out: "kept" }] })
    ts.seed("task", { ...task, id: "repair", n: 11, role: "repair", state: "running", together: true,
      tested: true, after: [4], run: { ...run, started: at + 500, seen: "first", seenCount: 1 } })
    const before = ts.get("task", "author")
    const read = () => ts.get<KeptTask>("task", "repair")!
    const child = async (name: string, code = 0) => {
      const proc = Bun.spawn([process.execPath, import.meta.path, name, home], { stdout: "inherit", stderr: "inherit",
        env: { ...process.env, ...ts.env, HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1", T3CODE_HOME: home } })
      assert.equal(await proc.exited, code, name + " " + (read().providerRecovery?.why ?? ""))
    }
    await child("resume")
    const resumed = read(), q = ts.get<Kept>("quest", "q")!
    assert.equal(resumed.tries, 0)
    assert.deepEqual(resumed.parked, { thread, branch })
    assert.equal(resumed.sleepCopy, undefined)
    await child("publish", 42)
    const published = remote("for-each-ref", "--format=%(refname:short)", "refs/heads/*/*-parked")
    assert.equal(remote("rev-parse", published), saved)
    assert.equal(read().workerStart, undefined)
    const reserved = read()
    assert.equal(reserved.providerRecovery?.saved, saved)
    assert.equal(reserved.providerRecovery?.runId, runId)
    assert.equal(reserved.providerRecovery?.attempts, 1)
    await child("intentCrash", 44)
    const interrupted = read().workerStart
    assert.equal(interrupted?.phase, "submit")
    await child("absent")
    assert.deepEqual(read().workerStart, interrupted)
    assert.equal(readFileSync(log, "utf8"), "")
    for (const scenario of ["legacy", "claim", "live", "denied", "approval", "words", "inventory", "queued", "pickupRef", "pickupOwner",
      "submitRef", "intentOwner", "intentRef", "backoff", "budget"]) {
      ts.seed("task", reserved)
      ts.seed("quest", q)
      await child(scenario)
      assert.equal(readFileSync(log, "utf8"), "", scenario)
      assert.equal(read().workerStart, undefined, scenario)
      assert.deepEqual(ts.get("task", "author"), before)
      ts.remove("task", "competing")
      remote("update-ref", ref(branch), saved)
      remote("update-ref", ref(published), saved)
    }
    ts.seed("task", reserved)
    ts.seed("quest", q)
    await child("lost", 43)
    const intent = read().workerStart
    assert.equal(intent?.phase, "submit")
    assert.equal(intent?.base, "origin/" + published)
    await child("absent")
    assert.deepEqual(read().workerStart, intent)
    await child("adopt")
    assert.equal(read().run?.thread, "replacement")
    assert.equal(read().workerStart, undefined)
    assert.equal(read().tries, 1)
    assert.equal(read().providerRecovery?.attempts, 1)
    assert.equal(readFileSync(log, "utf8"), "send\n")
    assert.deepEqual(ts.get("task", "author"), before)
    for (const [name, tip] of [[B, quest], [branch, saved]] as const) {
      assert.equal(remote("rev-parse", name), tip)
      remote("merge-base", "--is-ancestor", tip, published)
    }
    assert.equal(remote("show", published + ":inbox-snooze-live.ts"), "inbox-snooze-live.ts")
    console.log("T11 resumed at zero tries. One send and adoption across restarts. T4 proof and both source refs intact.", published, saved)
  } finally {
    await ts.close()
    rmSync(home, { recursive: true, force: true })
  }
  process.exit(0)
}

delete process.env.TS_KEY_FILE
const { resetTaskForRetry } = await import("../../src/quests.ts")
const { openStore, get, save, remove, confirmWrite } = await import("../../src/store.ts")
const { taskStep } = await import("../../src/engine/part.ts")
const { stuckTick } = await import("../../src/stuck.ts")
const { admitLine } = await import("../../src/engine/line.ts")
const { byAgent } = await import("../../src/servers.ts")
const { taskWaits } = await import("../../src/engine/waits.ts")
const { attemptKey } = await import("../../src/engine/worker-start.ts")
const { spyOn } = await import("bun:test")
const t3 = await import("../../src/t3.ts")
await openStore()
const read = () => get("task", "repair") as KeptTask
const quest = () => get("quest", "q") as Kept
const ticks = () => Promise.all(Array.from({ length: 4 }, () => taskStep("q", "repair")))
const saved = remote("rev-parse", branch), joined = remote("rev-parse", B)
const work = home + "/work", updatedAt = new Date(Date.now() - 100).toISOString()
let lists = 0, pickups = 0, raced = false
const compete = () => save("task", { ...get("task", "author")!, id: "competing", n: 12, state: "running",
  run: { ...read().run!, ended: undefined } })
spyOn(t3, "look").mockImplementation(async () => phase === "resume"
  ? { state: "done" as const, link: "", text, runCount: 2, updatedAt }
  : { state: "busy" as const, link: "", text: "" })
spyOn(t3, "writerDetails").mockImplementation(async () => ({
  thread: { threadId: thread, branch, status: "completed", link: "", updatedAt, worktreePath: work,
    activeRunId: null, latestRunId: runId, runCount: 2, pendingRequestCount: 0, pendingApprovalCount: 0,
    waitingForInput: false, blockedOnThreadWait: false, pendingMessages: [], queuedMessages: [] },
  messages: [{ role: "assistant", text, runId }],
}))
spyOn(t3, "listThreads").mockImplementation(async () => {
  lists++
  if (phase === "inventory" && lists > 1) return undefined
  if (phase === "queued") return [{ threadId: "other", title: "[Q103][T11][REPAIR] Snooze", status: "queued", projectId: "p", link: "", updatedAt }]
  return []
})
byAgent.run = async (s, script, env) => {
  if (s.id === server) return { ok: true, out: "@clean " + saved + " " + createHash("sha256").update(work).digest("hex") + " " + "a".repeat(64), err: "" }
  const result = Bun.spawnSync(["bash", "-c", script], { env: { ...process.env, ...env, HOME: home } })
  if (script.includes(t3.PICKUP)) {
    pickups++
    if (phase === "publish" && !result.exitCode) process.exit(42)
    if (phase === "pickupRef") { raced = true; remote("update-ref", ref(branch), joined) }
    if (phase === "pickupOwner") { raced = true; compete() }
  }
  const intent = read().workerStart
  if (intent?.phase === "submit" && !raced) {
    if (phase === "intentCrash") process.exit(44)
    if (phase === "intentOwner") { raced = true; compete() }
    if (phase === "intentRef") { raced = true; remote("update-ref", ref(intent.branch + "-parked"), joined) }
  }
  return { ok: result.exitCode === 0, out: result.stdout.toString(), err: result.stderr.toString() }
}
spyOn(t3, "findWorkerStart").mockImplementation(async (s, _, x) => phase === "adopt"
  ? { server: s.id, thread: "replacement", branch: x.branch, model, started: Date.now(), link: "" } : null)
spyOn(t3, "start").mockImplementation(async (_, __, x) => {
  if (phase === "submitRef") { raced = true; remote("update-ref", ref(branch), joined) }
  await x.beforeSubmit!()
  appendFileSync(log, "send\n")
  return process.exit(43)
})
if (phase === "resume") {
  await ticks()
  const task = read()
  assert.equal(task.state, "stuck")
  assert.equal(task.why, summary)
  assert.equal(quest().events?.at(-1)?.what, "again")
  const now = Date.now()
  // The old engine has no receipt. It must still reach its unavailable-worker guard.
  if (task.failedRepair) save("task", { ...task, failedRepair: { ...task.failedRepair, asleep: now, removed: now } } as KeptTask)
  remove("server", server)
  save("quest", { id: "impact", project: "p", n: 104, state: "delivered", at: now, ended: now,
    title: "Impact", goal: "Prerequisite", round: 1, commit: joined })
  const stuck = save("quest", { ...quest(), state: "stuck", help: { state: "waiting", n: 1, total: 1, reasons: [], after: 104, afterId: "impact" } })
  stuckTick(stuck)
  admitLine()
  assert.equal(quest().state, "working")
  assert.ok(!quest().resuming)
  await confirmWrite("server", server)
  await confirmWrite("quest", "impact")
} else {
  const task = read(), claim = task.providerRecovery!
  if (phase === "legacy") save("task", { ...task, failedRepair: undefined, providerRecovery: undefined } as KeptTask)
  if (phase === "live") compete()
  if (phase === "claim") save("task", { ...get("task", "author")!, id: "competing", n: 12 })
  if (phase === "approval") save("quest", { ...quest(), questions: [{ id: "approval", n: 1, at: Date.now(),
    who: "leader", thread: "leader", server: "delta", parts: [], about: "live", kind: "approval", state: "open" }] })
  if (phase === "words") save("quest", { ...quest(), words: ["Wait for the owner."] })
  if (phase === "denied") save("task", { ...task, providerRecovery: { ...claim, stop: "denied" } } as KeptTask)
  if (phase === "backoff" || phase === "budget") {
    save("task", { ...task, workerRepairs: { key: attemptKey(quest(), task), count: phase === "budget" ? 2 : 1,
      pickup: { retryAt: Date.now() + 60_000, why: "Waiting for pickup." } } } as KeptTask)
    resetTaskForRetry(read())
  }
  if (phase === "lost") {
    const concurrent = ticks()
    resetTaskForRetry(read())
    await concurrent
  } else await ticks()
  if (phase === "publish") assert.fail(read().providerRecovery?.why || taskWaits.get(task.id)?.wait || "Pickup never ran")
  if (phase === "live") assert.equal(pickups, 0)
  if (phase === "denied") {
    assert.equal(read().providerRecovery?.stop, "denied")
    assert.match(taskWaits.get(task.id)?.wait ?? "", /denied/)
  }
  if (["claim", "approval", "legacy"].includes(phase)) {
    // Local holds precede a new provider check. Preserve any existing reservation.
    assert.deepEqual(read().providerRecovery, phase === "legacy" ? undefined : claim)
    assert.match(taskWaits.get(task.id)?.wait ?? "", phase === "legacy" ? /failed turn|receipt/i :
      phase === "approval" ? /approval/ : /original builder|claims the repair/)
    assert.equal(pickups, 0)
  }
  if (["words", "inventory", "queued"].includes(phase)) {
    assert.equal(read().providerRecovery?.phase, "blocked")
    assert.ok(read().providerRecovery?.why)
    assert.equal(pickups, 0)
  }
  if (/Owner|Ref/.test(phase)) assert.ok(raced, phase)
  if (["backoff", "budget"].includes(phase)) {
    assert.equal(pickups, 0)
    assert.match(taskWaits.get(task.id)?.wait ?? "", phase === "budget" ? /three attempts/ : /Waiting for pickup/)
  }
  if (phase !== "adopt") assert.equal(read().tries, 0)
}
await confirmWrite("task", "repair")
await confirmWrite("quest", "q")
process.exit(0)
