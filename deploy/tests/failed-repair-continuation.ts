// Each phase reloads only acknowledged documents. The parent keeps the bare
// remote and fake store alive across abrupt exits at the dispatch boundaries.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import { fakeTs } from "../fake-ts.ts"
import { branch, runId, thread, why, withStoredRepairFixture } from "../failed-repair-fixture.ts"

const [phase, home = "", scenario = ""] = process.argv.slice(2)
const joined = "ichor/q103"
const ref = (name: string) => "refs/heads/" + name
const begun = (q: Kept, t: KeptTask) => q.events!.filter(e => e.n === t.n && e.what === "begun")
function remote(root: string, ...args: string[]) {
  return execFileSync("git", ["--git-dir", root + "/origin.git", ...args],
    { env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, encoding: "utf8" }).trim()
}

async function exercise(order: string) {
  const root = mkdtempSync("/tmp/ichor-continuation-"), ts = fakeTs()
  const git = (...args: string[]) => remote(root, ...args)
  const sends = () => readFileSync(root + "/sends", "utf8")
  const read = () => ts.docs<KeptTask>("task").find(t => t.role === "repair")!
  const quest = () => ts.get<Kept>("quest", "q")!
  const child = async (name: string, code = 0) => {
    const proc = Bun.spawn([process.execPath, import.meta.path, name, root, order], {
      stdout: "inherit", stderr: "inherit", env: { ...process.env, ...ts.env, ICHOR_TEST: "1", ICHOR_HOME: root,
        T3CODE_HOME: root, AGENT37_KEY: "isolated-test-provider", AGENT37_URL: "https://provider.invalid",
        AGENT37_EXEC_URL: "https://provider.invalid" },
    })
    assert.equal(await proc.exited, code, [order, name, read()?.providerRecovery?.why].join(" "))
  }
  try {
    writeFileSync(root + "/sends", "")
    await child("setup")
    const t = read(), q = quest(), owner = ts.get("task", "builder")
    assert.ok(owner)
    assert.equal(t.tries, 0)
    assert.deepEqual(t.parked, { thread, branch })
    assert.equal(begun(q, t).length, 1)
    assert.ok(t.failedRepair?.resume?.delivery)
    assert.equal(ts.get("server", t.run!.server), undefined)
    const source = git("rev-parse", branch), base = git("rev-parse", joined)
    assert.equal(source, t.failedRepair.saved)
    assert.equal(base, q.commit)
    if (order !== "before" && order !== "after") {
      assert.ok(t.repairEvidence?.reason)
      assert.equal(t.failedRepair.removed, undefined)
      await child("blocked")
      assert.equal(sends(), "")
      assert.equal(read().workerStart, undefined)
      assert.equal(git("rev-parse", branch), source)
      console.log(order, "retirement unverified, zero sends")
      return
    }
    assert.ok(t.failedRepair.asleep && t.failedRepair.removed)
    assert.equal(t.repairEvidence?.confirmed, t.failedRepair.removed)
    await child("claim", 41)
    const claim = read().providerRecovery!
    assert.ok(claim.token)
    assert.equal(claim.attempts, 1)
    assert.equal(claim.saved, source)
    assert.equal(claim.runId, t.failedRepair.runId)
    const publications = () => git("for-each-ref", "--format=%(refname:short)", "refs/heads/*/*-parked")
    assert.equal(publications(), "")
    await child("publish", 42)
    const pickup = publications(), reserved = read(), publishedQuest = quest()
    assert.ok(pickup.startsWith(joined + "-" + t.n + "-"))
    assert.equal(git("rev-parse", pickup), source)
    assert.equal(reserved.providerRecovery?.token, claim.token)
    assert.equal(reserved.workerStart, undefined)
    assert.deepEqual(reserved.failedRepair, t.failedRepair)
    assert.deepEqual(reserved.run, t.run)
    const restore = () => {
      ts.seed("task", reserved)
      ts.seed("quest", publishedQuest)
      ts.remove("task", "other")
      git("update-ref", ref(branch), source)
      git("update-ref", ref(pickup), source)
    }
    if (order === "before") {
      for (const name of ["priorBudget", "staleClaim", "legacy", "retirement", "owner", "writer", "inventory",
        "question", "approval", "sourceRef", "pickupRef", "replaceToken"]) {
        restore()
        await child(name)
        assert.equal(sends(), "", name + " must not launch")
        assert.equal(read().workerStart?.token, name === "replaceToken" ? "other-intent" : undefined, name)
        assert.equal(begun(quest(), t).length, 1)
        assert.deepEqual(ts.get("task", "builder"), owner)
      }
      restore()
    }
    await child("lost", 43)
    const intent = read().workerStart!
    assert.deepEqual(read().failedRepair, t.failedRepair)
    assert.equal(intent.phase, "submit")
    assert.equal(intent.base, "origin/" + pickup)
    assert.equal(intent.branch + "-parked", pickup)
    assert.equal(intent.server, "delta")
    assert.equal(sends(), intent.token + "\n")
    await child("absent")
    assert.deepEqual(read().workerStart, intent)
    assert.equal(begun(quest(), t).length, 1)
    await child("adopt")
    const adopted = read()
    assert.equal(adopted.workerStart, undefined)
    assert.equal(adopted.state, "running")
    assert.equal(adopted.run?.thread, "replacement")
    assert.equal(adopted.run?.branch, intent.branch)
    assert.equal(adopted.tries, 1)
    assert.equal(adopted.providerRecovery?.attempts, 1)
    assert.equal(begun(quest(), t).length, 2)
    assert.equal(begun(quest(), t)[1]?.server, "delta")
    assert.equal(quest().threads?.filter(id => id === "replacement").length, 1)
    assert.equal(sends(), intent.token + "\n")
    assert.deepEqual(ts.get("task", "builder"), owner)
    assert.equal(git("rev-parse", joined), base)
    assert.equal(git("rev-parse", branch), source)
    assert.equal(git("rev-parse", pickup), source)
    console.log("Dependency", order, "removal", claim.runId, source, "one send, one adoption, one new begun")
  } finally {
    await ts.close()
    rmSync(root, { recursive: true, force: true })
  }
}

if (!phase) {
  for (const order of ["before", "after", "missing", "gap", "reordered", "ambiguous", "dirty", "noCheckout"])
    await exercise(order)
  process.exit(0)
}

delete process.env.TS_KEY_FILE
assert.match(process.env.TS_URL!, /^http:\/\/127\.0\.0\.1:\d+$/)
const transport = globalThis.fetch, calls: string[] = []
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.origin === process.env.TS_URL) return transport(input, init)
  assert.equal(url.origin, "https://provider.invalid")
  calls.push(init?.method + " " + url.pathname)
  if (url.pathname === "/instances/fixture/sleep") return Response.json({ id: "fixture", status: "sleeping" })
  if (init?.method === "DELETE" && url.pathname === "/instances/fixture") return new Response(null, { status: 204 })
  throw new Error("Unexpected fake provider call")
}) as typeof fetch

if (phase === "setup") {
  await withStoredRepairFixture(home, async ({ step, get, save, read, quest, db, tree, git, url, saved }) => {
    const { stuckTick } = await import("../../src/stuck.ts")
    const { admitLine } = await import("../../src/engine/line.ts")
    const { attemptKey } = await import("../../src/engine/worker-start.ts")
    const { byAgent } = await import("../../src/servers.ts")
    const { endAll } = await import("../../src/elastic.ts")
    const { confirmWrite, settled } = await import("../../src/store.ts")
    await step()
    const failed = read(), count = scenario === "after" ? 3 : 2
    assert.equal(failed.state, "stuck")
    assert.equal(failed.why, why)
    assert.equal(failed.run?.seenCount, count)
    assert.equal(failed.failedRepair?.runId, runId(count + 1))
    assert.equal(failed.failedRepair?.saved, saved)
    assert.equal(quest().events?.at(-1)?.cause, "fault")
    writeFileSync(home + "/prior", attemptKey(quest(), failed))
    const rental = get("server", failed.run!.server)!
    save("server", { id: "delta", ssh: "delta.invalid", on: true, load: rental.load })
    git("clone", "-q", url, home + "/ichor/git/demo")
    const deliver = () => {
      const now = Date.now()
      save("quest", { id: "dep", project: "demo", n: 104, state: "delivered", at: now, ended: now,
        title: "Schema", goal: "Prerequisite", round: 1, commit: quest().commit })
      const stuck = save("quest", { ...quest(), state: "stuck", help: {
        state: "waiting", n: 1, total: 1, reasons: [], after: 104, afterId: "dep" } })
      stuckTick(stuck)
      admitLine()
      assert.equal(quest().state, "working")
      assert.ok(!quest().resuming && read().failedRepair?.resume)
    }
    if (scenario === "before") deliver()
    const runs = "orchestration_v2_projection_runs"
    if (scenario === "missing") db.exec("DELETE FROM orchestration_v2_projection_messages WHERE message_id='user-2'")
    if (scenario === "gap") db.exec("DELETE FROM " + runs + " WHERE ordinal=2")
    if (scenario === "reordered") db.exec("UPDATE " + runs + " SET ordinal=4-ordinal")
    if (scenario === "ambiguous") db.exec("INSERT INTO " + runs + " SELECT * FROM " + runs + " WHERE ordinal=2")
    if (scenario === "dirty") writeFileSync(tree + "/untracked", "unsaved")
    if (scenario === "noCheckout") renameSync(tree, tree + "-missing")
    const worker = byAgent.run!
    byAgent.run = async (...args) => {
      if ("PARK_TOKEN" in args[2]) return { ok: true, out: "@done", err: "" }
      assert.doesNotMatch(args[1], /thread (start|send)/)
      return worker(...args)
    }
    await endAll()
    assert.deepEqual(calls, ["POST /instances/fixture/sleep", "DELETE /instances/fixture"])
    if (scenario !== "before") deliver()
    await confirmWrite("task", failed.id)
    await confirmWrite("server", rental.id)
    await settled()
  }, scenario === "after")
  process.exit(0)
}

await import("../../src/quests.ts")
const { openStore, all, get, save, confirmWrite, settled } = await import("../../src/store.ts")
const { byAgent } = await import("../../src/servers.ts")
const { taskStep } = await import("../../src/engine/part.ts")
const { attemptKey } = await import("../../src/engine/worker-start.ts")
const { pickupHold, workerRepairs } = await import("../../src/engine/parked-pickup.ts")
const { taskWaits } = await import("../../src/engine/waits.ts")
const { spyOn } = await import("bun:test")
const t3 = await import("../../src/t3.ts")
await openStore()
const id = all("task").find(t => t.role === "repair")!.id
const read = () => get("task", id) as KeptTask
const t = read(), q = get("quest", "q") as Kept
const git = (...args: string[]) => remote(home, ...args)
const claim = t.providerRecovery
const previous = readFileSync(home + "/prior", "utf8")
assert.notEqual(previous, attemptKey(q, t))
if (phase === "priorBudget") {
  // Two prior charges still allow the already reserved third attempt.
  assert.equal(claim?.attempts, 1)
  const reserved = { ...t, workerRepairs: { key: previous, count: 2 } }
  assert.equal(workerRepairs(q, reserved), 2, "Multi-turn resume lost the two prior charges")
  assert.equal(pickupHold(q, reserved), undefined, "The reserved third attempt is still available")
  // With all three spent before resume, no new reservation may be made.
  save("task", { ...t, providerRecovery: undefined, workerRepairs: { key: previous, count: 3 } } as KeptTask)
}
if (phase === "staleClaim") save("task", { ...t, providerRecovery: { ...claim!, token: undefined } } as KeptTask)
if (phase === "legacy") save("task", { ...t, failedRepair: undefined, repairEvidence: undefined,
  providerRecovery: undefined, run: { ...t.run!, repairTurns: undefined } } as KeptTask)
if (phase === "retirement") save("task", { ...t, failedRepair: { ...t.failedRepair!, removed: undefined } } as KeptTask)
if (phase === "owner") save("quest", { ...q, agents: q.agents!.map(a => ({ ...a, started: a.started + 1 })) } as Kept)
if (phase === "writer") save("task", { ...t, id: "other", n: t.n + 1, state: "running",
  run: { ...t.run!, ended: undefined }, parked: undefined, providerRecovery: undefined } as KeptTask)
if (phase === "question" || phase === "approval") save("quest", { ...q, questions: [{
  id: phase, n: 1, at: Date.now(), who: "leader", thread: "leader", server: "delta",
  parts: [], about: "live", kind: phase === "approval" ? "approval" : "asked", state: "open",
}] })
await confirmWrite("task", id)
const priorHold = phase === "priorBudget" && pickupHold(q, read())
let inventories = 0, raced = false, probes = 0
spyOn(t3, "listThreads").mockImplementation(async () => {
  inventories++
  return phase === "inventory" && inventories > 1 ? undefined : []
})
spyOn(t3, "look").mockImplementation(async () => ({ state: "busy" as const, text: "", link: "" }))
spyOn(t3, "findWorkerStart").mockImplementation(async (s, _, x) => {
  probes++
  if (phase !== "adopt") return null
  if (x.token + "\n" !== readFileSync(home + "/sends", "utf8") || x.branch !== t.workerStart?.branch ||
      x.phase !== "submit" || x.model !== t.workerStart?.model || x.title !== t.workerStart?.title || s.id !== t.workerStart?.server) return null
  return { server: s.id, thread: "replacement", branch: x.branch, model: x.model, started: Date.now(), link: "" }
})
byAgent.run = async (s, script, env) => {
  assert.equal(s.id, "delta")
  const pickup = script.includes(t3.PICKUP)
  if (phase === "claim" && pickup) process.exit(41)
  const intent = read().workerStart
  if (intent?.phase === "submit" && !raced && ["sourceRef", "pickupRef", "replaceToken"].includes(phase)) {
    raced = true
    if (phase === "replaceToken") save("task", { ...read(), workerStart: { ...intent, token: "other-intent" } } as KeptTask)
    else git("update-ref", ref(phase === "sourceRef" ? branch : intent.branch + "-parked"), q.commit!)
  }
  if (/thread (start|send)/.test(script)) {
    appendFileSync(home + "/sends", "unexpected worker transport\n")
    throw new Error("Unexpected worker transport")
  }
  const result = Bun.spawnSync(["bash", "-c", script], { cwd: home, env: {
    PATH: process.env.PATH!, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file", ...env,
  } })
  if (phase === "publish" && pickup && !result.exitCode) process.exit(42)
  return { ok: result.exitCode === 0, out: result.stdout.toString(), err: result.stderr.toString() }
}
spyOn(t3, "start").mockImplementation(async (s, _, x) => {
  await x.beforeLookup!()
  await x.beforeSubmit!()
  if (!x.guard!()) throw new t3.SendCancelled("The worker assignment changed.")
  const intent = read().workerStart
  appendFileSync(home + "/sends", (intent?.token ?? "missing intent") + "\n")
  assert.ok(intent)
  assert.equal(phase, "lost", "unauthorized transport")
  assert.equal(s.id, intent.server)
  assert.equal(x.base, "origin/" + intent.branch + "-parked")
  assert.equal(git("rev-parse", x.base.slice("origin/".length)), t.failedRepair!.saved)
  return process.exit(43) // The worker accepted it, but the controller never saw the reply.
})

await Promise.all(Array.from({ length: 4 }, () => taskStep(q.id, id)))
if (["claim", "publish", "lost"].includes(phase))
  assert.fail(read().providerRecovery?.why || taskWaits.get(id)?.wait || "Did not reach " + phase)
if (phase === "priorBudget") {
  assert.ok(priorHold && priorHold.owner, "Three prior charges must block a fourth attempt")
  assert.equal(read().providerRecovery, undefined)
}
if (phase === "inventory") assert.ok(inventories >= 2)
if (phase === "absent" || phase === "adopt") assert.ok(probes > 0)
if (["sourceRef", "pickupRef", "replaceToken"].includes(phase)) assert.ok(raced, phase)
if (phase !== "adopt") {
  assert.equal(read().tries, 0)
  assert.equal(read().state, "waiting")
}
await confirmWrite("task", id)
await confirmWrite("quest", q.id)
await settled()
process.exit(0)
