/** One real store across two engine processes. Only the execution of the requested command is simulated. */
import assert from "node:assert/strict"
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import type { Proof, Task } from "../../src/types.ts"
import type { Joined } from "../../src/together.ts"

import { fakeTs } from "../fake-ts.ts"

const phase = process.argv[2]
if (!phase) {
  const home = mkdtempSync("/tmp/ichor-after-delivery-")
  const ts = fakeTs()
  try {
    for (const step of ["first", "restart"]) {
      const child = Bun.spawn([process.execPath, import.meta.path, step], {
        env: { ...ts.env, HOME: home, PATH: process.env.PATH!, ICHOR_HOME: home, ICHOR_TEST: "1" },
        stdout: "inherit", stderr: "inherit",
      })
      assert.equal(await child.exited, 0, step)
    }
  } finally { await ts.close(); rmSync(home, { recursive: true, force: true }) }
  process.exit(0)
}

assert.ok(phase === "first" || phase === "restart")
assert.ok(process.env.ICHOR_HOME?.startsWith("/tmp/ichor-after-delivery-") && process.env.TS_KEY === "fake-ts-key" && process.env.TS_URL?.startsWith("http://127.0.0.1:") && !process.env.TS_KEY_FILE)
const { all, get, save, home, openStore, settled } = await import("../../src/store.ts")
const { busy, fails } = await import("../../src/quests.ts")
const { afterTick, afterTiming, landed } = await import("../../src/engine/land.ts")
const { testing, landWaits } = await import("../../src/engine/together.ts")
const { cutScope } = await import("../../src/proof-scope.ts")
const { collectQuestProofs, startFirst, mergeQuestProofs } = await import("../../src/proving.ts")
const { takeShop, shopJobs, shopWaiting } = await import("../../src/shop.ts")
const { ichorRepo } = await import("../../src/suggest.ts")
const { byAgent } = await import("../../src/servers.ts")

await openStore()
const test = "bun test", phone = "bun run phone", proxy = "bun deploy/voice-proxy.ts", live = "bun deploy/voice-live.ts"
const first = "a".repeat(40), second = "b".repeat(40), tree = "c".repeat(40)
const project = (id: string) => get("project", id)!
const create = (id: string) => save("project", {
  id, name: id, url: "local", branch: "main", rule: "any", servers: [], push: "alone",
  models: { god: "m", leader: "m", party: "m", helper: "m", judge: "m" },
})
const reports = (id: string) => all("message").filter(m => m.project === id && m.id.startsWith("check-"))
const result = (run: string, commit = first, bad = false): Proof => ({
  id: "P1", what: { run }, state: bad ? "bad" : "ok",
  now: { key: run, commit, tree, comparisonMain: second, code: bad ? 1 : 0, ms: 10, at: 1, server: "local", last: bad ? `error: ${run} broke` : "passed" },
})
const tasks: Task[] = [{
  id: "old", quest: "38", n: 1, state: "done", role: "builder", title: "Voice", brief: "", after: [], tries: 1,
  proofs: [result(live, first, true)],
}]
const scope = cutScope({ tasks, keep: [], tests: [test, phone, proxy, test], had: tasks[0]!.proofs })
const plan = startFirst(collectQuestProofs(tasks, tasks[0]!.proofs, scope), "bun run starts")
assert.deepEqual(plan.runWants.map(w => w.run), ["bun run starts", proxy])
const accepted = mergeQuestProofs(plan, plan.runWants.map(w => result(w.run!)))
assert.deepEqual(accepted.map(pr => [pr.what.run, pr.state]), [
  ["bun run starts", "ok"], [test, "waits"], [phone, "waits"], [proxy, "ok"],
])
const waiting = (run: string): Proof => ({ id: "P2", what: { run }, state: "waits" })
function land(id: string, proofs: Proof[], commit = first, joined?: Joined) {
  const n = all("quest").length + 1
  const q = save("quest", {
    id: `q${n}`, n, project: id, title: "Voice", goal: "Send voice", state: "pushing", round: 1, at: 1, commit, proofs,
  })
  landed(project(id), [q], commit, undefined, joined)
  assert.equal(get("quest", q.id)?.state, "delivered")
}
function queue(id: string) {
  const a = project(id).after!
  return a.state === "waits" ? [a, ...(a.pending ?? [])].map(item => [item.run.run, item.commit]) : []
}

afterTiming.waitMs = -1
save("server", { id: "local", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100 } })
const calls = (id: string) => readFileSync(`${home}/calls`, "utf8").trim().split("\n").filter(line => line.startsWith(id + " "))
async function tick(id: string, bad: string[] = [], during?: () => void) {
  const p = project(id)
  const run: NonNullable<Parameters<typeof afterTick>[1]> = async (_, x) => {
    assert.equal(x.wants.length, 1)
    const cmd = x.wants[0]!.run!
    appendFileSync(`${home}/calls`, `${id} ${cmd} ${x.commit}\n`)
    during?.()
    return { proofs: [result(cmd, x.commit, bad.includes(cmd))] }
  }
  afterTick(p, run)
  afterTick(p, run)
  for (let i = 0; i < 2000 && busy.has(`after ${id}`); i++) await Bun.sleep(1)
  assert.equal(busy.has(`after ${id}`), false)
  assert.equal(shopJobs().length, 0)
  assert.equal(fails.has(`after ${id}`), false)
}

const cases = { success: [], failFirst: [test], failSecond: [phone], both: [test, phone] }
const suite = "bun run check"
async function check(id: string, code: number | null, during?: () => void) {
  let request: Parameters<NonNullable<Parameters<typeof afterTick>[1]>>[1] | undefined
  afterTick(project(id), async (_, x) => {
    request = x
    during?.()
    const pr = result(x.wants[0]!.run!, x.commit, code !== 0)
    pr.now = { ...pr.now!, server: x.on!.id, code, late: code === null, ms: 300_700 }
    return { proofs: [pr] }
  })
  for (let i = 0; i < 2000 && busy.has(`after ${id}`); i++) await Bun.sleep(1)
  assert.equal(busy.has(`after ${id}`), false)
  assert.equal(fails.has(`after ${id}`), false)
  return request
}
function release(id: string, run = suite, minutes?: number) {
  save("project", { ...create(id), url: ichorRepo() })
  land(id, [{ ...waiting(run), what: { run, minutes } }])
}
type ReadAttempt = NonNullable<Parameters<typeof afterTick>[2]>
async function idle(id: string) {
  for (let i = 0; i < 2000 && busy.has(`after ${id}`); i++) await Bun.sleep(1)
  assert.ok(!busy.has(`after ${id}`))
  assert.ok(!fails.has(`after ${id}`))
}
async function recover(id: string, read: ReadAttempt) {
  let starts = 0, reads = 0
  const poll = () => afterTick(project(id), async () => {
    starts++
    return { proofs: [result(suite)] }
  }, async (...args) => {
    reads++
    return read(...args)
  })
  poll()
  poll()
  await idle(id)
  assert.equal(starts, 0)
  assert.equal(reads, 1)
}
async function lost(id: string, yieldToQuest = false) {
  const cancelled: string[] = []
  let dispatched = ""
  afterTick(project(id), async (_, x) => {
    dispatched = x.afterAttempt!.id
    assert.deepEqual(project(id).after!.attempt, x.afterAttempt)
    appendFileSync(`${home}/calls`, `${id} ${dispatched}\n`)
    if (yieldToQuest) shopJobs().find(j => j.project === id)!.yields!()
    return { wait: "Connection closed" }
  }, async () => ({ state: "unknown" }), async (_, __, ___, attempt) => { cancelled.push(attempt!); return undefined })
  await idle(id)
  assert.ok(dispatched)
  assert.equal(project(id).after!.attempt?.id, dispatched)
  assert.deepEqual(cancelled, yieldToQuest ? [dispatched] : [])
  return dispatched
}

if (phase === "first") {
  release("receipt")
  await check("receipt", null)
  const id = await lost("receipt")
  land("receipt", [waiting(phone)], second)
  assert.equal(project("receipt").after!.attempt?.id, id)
  assert.equal(project("receipt").after!.on, undefined)
} else {
  const p = project("receipt"), saved = p.after!.attempt!
  assert.equal(saved.retry, true)
  assert.equal(saved.limitSec, 1800)
  assert.deepEqual(calls(p.id), [`receipt ${saved.id}`])
  const held = takeShop(p, "A release needs the worker", "own")!
  await recover(p.id, async () => ({ state: "running" }))
  await recover(p.id, async () => { throw new Error("transport unavailable") })
  assert.deepEqual(project(p.id).after!.attempt, saved)
  const grace = afterTiming.retryWaitMs
  afterTiming.retryWaitMs = -2_000_000
  landWaits.set("another", Date.now())
  const failed = result(suite, first, true)
  failed.now!.last = "assertion failed token=private12345"
  await recover(p.id, async (server, _, commit, what, attempt) => {
    assert.equal(server.id, saved.server)
    assert.equal(commit, first)
    assert.equal(what.run, suite)
    assert.equal(what.minutes, 30)
    assert.deepEqual(attempt, saved)
    land(p.id, [waiting(test)], second)
    return { state: "done", proof: failed }
  })
  landWaits.clear()
  afterTiming.retryWaitMs = grace
  held.leave()
  assert.deepEqual(queue(p.id), [[phone, second], [test, second]])
  assert.equal(reports(p.id).length, 1)
  assert.ok(reports(p.id)[0]!.ownerOnly)
  assert.match(reports(p.id)[0]!.text, /A check failed after release[\s\S]*assertion failed/)
  assert.doesNotMatch(reports(p.id)[0]!.text, /private12345/)
  await tick(p.id)
  await tick(p.id)
  assert.equal(calls(p.id).length, 3)

  release("yield")
  await lost("yield", true)
  await recover("yield", async () => ({ state: "absent" }))
  assert.ok(project("yield").after!.interrupted)
  const retryId = await lost("yield", true)
  await recover("yield", async () => ({ state: "unknown" }))
  assert.equal(project("yield").after!.attempt?.id, retryId)
  await recover("yield", async () => ({ state: "absent" }))
  assert.equal(project("yield").after?.state, "bad")
  assert.equal(calls("yield").length, 2)
  assert.equal(reports("yield").length, 1)

  release("late")
  await lost("late")
  const replacement = crypto.randomUUID()
  await recover("late", async () => {
    const cur = project("late")
    save("project", { ...cur, after: { ...cur.after!, attempt: { ...cur.after!.attempt!, id: replacement } } })
    return { state: "done", proof: result(suite) }
  })
  assert.equal(project("late").after!.attempt?.id, replacement)
  await recover("late", async () => ({ state: "done", proof: result(suite) }))
  assert.equal(project("late").after!.state, "ok")

  release("oldRetry")
  const old = project("oldRetry")
  save("project", { ...old, after: { ...old.after!, interrupted: { at: 1, server: "local", code: 143, started: Date.now() } } })
  assert.equal(await check("oldRetry", 0), undefined, "a legacy started retry cannot be submitted again")
  afterTiming.retryWaitMs = -2_000_000
  assert.equal(await check("oldRetry", 0), undefined)
  afterTiming.retryWaitMs = grace
  assert.equal(reports("oldRetry").length, 1)

  release("hung")
  let respond!: (value: { proofs: Proof[] }) => void
  const pending = new Promise<{ proofs: Proof[] }>(resolve => { respond = resolve })
  afterTiming.retryWaitMs = -2_000_000
  afterTick(project("hung"), async () => pending, async () => ({ state: "done", proof: result(suite, first, true) }))
  await idle("hung")
  afterTiming.retryWaitMs = grace
  respond({ proofs: [result(suite)] })
  await pending
  assert.equal(project("hung").after!.state, "bad")
  assert.equal(reports("hung").length, 1)
  assert.match(reports("hung")[0]!.text, /A check failed after release/)

  release("missing")
  await check("missing", 143)
  await lost("missing")
  land("missing", [waiting(test)], second)
  afterTiming.retryWaitMs = -2_000_000
  await recover("missing", async () => ({ state: "unknown" }))
  afterTiming.retryWaitMs = grace
  assert.match(reports("missing")[0]!.text, /retry did not return/)
  await tick("missing")
  assert.equal(project("missing").after!.state, "ok")
  assert.equal(calls("missing").length, 2)
  console.log("One persisted retry recovered exit 1 under contention. Preemption, late success and missing results stayed with their attempts.")
}

if (phase === "first") {
  release("timeout")
  const firstTry = await check("timeout", null, () => land("timeout", [waiting(phone)], second))
  assert.deepEqual(queue("timeout"), [[suite, first], [phone, second]], "a cutoff lost the delivered check")
  assert.equal(firstTry?.wants[0]!.minutes, 15)
  assert.equal(project("timeout").after!.run.minutes, undefined, "the execution budget must not change future plans")
  assert.equal(reports("timeout").length, 0)
  land("timeout", [waiting(test)], second)
} else {
  const retry = await check("timeout", 0)
  assert.equal(retry?.wants[0]!.minutes, 30)
  assert.equal(retry?.commit, first)
  assert.equal(retry?.on?.id, "local")
  assert.deepEqual(queue("timeout"), [[phone, second], [test, second]])
  assert.equal(reports("timeout").length, 0)
  assert.equal((await check("timeout", 0))?.wants[0]!.minutes, undefined)

  release("cut", "bun deploy/check.ts")
  await check("cut", 143)
  assert.equal(reports("cut").length, 0)
  await check("cut", null)
  assert.equal(project("cut").after?.state, "bad")
  assert.equal(reports("cut").length, 1)
  assert.match(reports("cut")[0]!.text, /did not finish/)
  assert.equal(await check("cut", 0), undefined)

  // Same server error, but only a timeout executing the suite spends an attempt.
  release("outer")
  const original = byAgent.run
  const limits: string[] = []
  let preparing = true
  try {
    byAgent.run = async (_, __, env) => {
      if (env.CMD) limits.push(env.LIMIT!)
      else if (!preparing) return { ok: true, out: `@commit-sha ${first}\n@commit-tree ${tree}\n@prep-ok\n`, err: "" }
      return { ok: false, out: "", err: "It took too long." }
    }
    const key = "after outer"
    const attempt = async () => {
      afterTick(project("outer"), undefined, async () => {
        if (preparing) return { state: "absent" }
        const proof = result(suite, first, true)
        proof.now = { ...proof.now!, late: true, code: null, last: "It took too long." }
        return { state: "done", proof }
      })
      assert.ok(busy.has(key))
      for (let i = 0; i < 1_000 && busy.has(key); i++) await Bun.sleep(1)
      assert.ok(!busy.has(key), "The scheduler did not release the workshop")
    }
    await attempt()
    assert.equal(project("outer").after?.interrupted, undefined)
    assert.ok(fails.delete(key), "preparation should still back off")
    preparing = false
    await attempt()
    assert.equal(project("outer").after?.interrupted?.code, null)
    assert.equal(reports("outer").length, 0)
    await attempt()
    assert.deepEqual(limits, ["900", "1800"])
    assert.equal(project("outer").after?.state, "bad")
    assert.equal(reports("outer").length, 1)
    assert.ok(reports("outer")[0]!.ownerOnly)
    assert.match(reports("outer")[0]!.text, /did not finish[\s\S]*It took too long/)
    console.log("Preparation backed off. Two outer execution timeouts produced one private incomplete-check notice.")
  } finally { byAgent.run = original }

  release("fault")
  await check("fault", 137)
  await check("fault", 1)
  assert.equal(project("fault").after?.state, "bad")
  assert.match(reports("fault")[0]!.text, /A check failed after release/)
  release("planned", suite, 7)
  assert.equal((await check("planned", 1))?.wants[0]!.minutes, 7)
  assert.equal(project("planned").after?.state, "bad")
  assert.equal(reports("planned").length, 1)
  release("rental")
  save("server", { ...get("server", "local")!, id: "spare", rented: {
    project: "rental", instance: "test", state: "awake", made: 1, shop: true,
  } })
  const held = takeShop(project("rental"), "A quest goes first", "own")!
  const rental = await check("rental", null)
  assert.equal(rental?.on?.id, "spare")
  assert.equal(rental?.wants[0]!.minutes, undefined, "paid capacity retains its original limit")
  assert.equal(await check("rental", 0), undefined, "a retry must never run on paid capacity")
  const limit = afterTiming.retryWaitMs
  afterTiming.retryWaitMs = -1
  assert.equal(await check("rental", 0), undefined)
  afterTiming.retryWaitMs = limit
  held.leave()
  assert.equal(project("rental").after?.state, "bad")
  assert.equal(reports("rental").length, 1)
  assert.match(reports("rental")[0]!.text, /spare: timed out/)
  assert.equal(shopJobs().length, 0)
  console.log("A cutoff survived restart, retried once on owned capacity and preserved completed failures.")
}
for (const [id, bad] of Object.entries(cases)) {
  if (phase === "first") {
    create(id)
    land(id, [...accepted, waiting(test), waiting(phone)])
    // This is the first failure on the old engine, before substituting command execution.
    assert.deepEqual(queue(id), [[test, first], [phone, first]], "landed dropped a required whole check")
    const held = takeShop(project(id), "A quest goes first")!
    afterTick(project(id), async () => { throw new Error("A busy workshop took a check") })
    assert.equal(busy.has(`after ${id}`), false)
    held.leave()
    await tick(id, bad)
    assert.deepEqual(calls(id), [`${id} ${test} ${first}`])
    assert.deepEqual(queue(id), [[phone, first]])
  } else {
    assert.deepEqual(queue(id), [[phone, first]], "restart must resume with the second command")
    await tick(id, bad)
    await tick(id)
    assert.deepEqual(calls(id), [`${id} ${test} ${first}`, `${id} ${phone} ${first}`])
    assert.equal(project(id).after?.state, bad.length ? "bad" : "ok")
    assert.equal(all("quest").filter(q => q.project === id).length, 1)
    assert.equal(reports(id).length, bad.length)
    for (const cmd of bad) {
      const report = reports(id).find(m => m.text.includes(`error: ${cmd} broke`))!
      assert.ok(report.text.includes(first))
      assert.equal(report.text.split(`$ ${cmd}\n`).length, 2)
      assert.ok(report.ownerOnly && !report.note)
    }
    console.log(id, calls(id), "reports", reports(id).length)
  }
}

if (phase === "restart") {
  const joined: Joined = {
    head: first, main: second, tree, subject: "", in: [], there: [], later: [], clash: new Map(), files: new Map(),
    checks: ["bun run check"], checkScript: "bun deploy/check.ts",
  }
  const direct = waiting("bun deploy/check.ts"), named = waiting("bun run check")
  for (const [id, covered] of [["head", "bun run check"], ["tail", phone]] as const) {
    create(id)
    land(id, [direct, named, waiting(phone), result(covered)], first, joined)
    await tick(id)
    assert.deepEqual(calls(id), [`${id} ${covered === phone ? direct.what.run : phone} ${first}`])
    assert.equal(project(id).after?.state, "ok")
  }
  const known = create("covered")
  save("project", { ...known, after: { commit: second, run: { run: test }, at: 1, state: "ok" } })
  land(known.id, [direct, result("bun run check")], first, joined)
  assert.equal(project(known.id).after?.state, "ok", "no fallback after removing the last covered command")
  land(known.id, [result("bun run check", second)], second, { ...joined, head: second })
  assert.equal(project(known.id).after?.state, "ok", "the known check already ran on the merged tree")

  create("later")
  land("later", accepted)
  await tick("later", [], () => land("later", [waiting(test)], second))
  assert.deepEqual(queue("later"), [[phone, first], [test, second]])
  await tick("later")
  await tick("later")
  assert.deepEqual(calls("later"), [`later ${test} ${first}`, `later ${phone} ${first}`, `later ${test} ${second}`])

  const legacy = create("legacy")
  save("project", { ...legacy, after: { commit: first, run: { run: test }, at: 1, state: "waits" } })
  const key = "after legacy"
  fails.set(key, { n: 5, until: 0 })
  afterTick(project("legacy"), async () => ({ wait: "Workshop unavailable" }), async () => ({ state: "absent" }))
  for (let i = 0; i < 2000 && busy.has(key); i++) await Bun.sleep(1)
  assert.equal(fails.get(key)?.n, 6)
  assert.deepEqual(queue("legacy"), [[test, first]])
  fails.delete(key)
  await tick("legacy")
  assert.equal(project("legacy").after?.state, "ok")
  assert.deepEqual(calls("legacy"), [`legacy ${test} ${first}`])

  // The report was saved, but the process stopped before the project recorded the result.
  create("replay")
  land("replay", accepted)
  await tick("replay", [test])
  const before = project("replay")
  await tick("replay", [phone])
  const original = reports("replay")
  save("project", before)
  await tick("replay", [phone])
  assert.equal(original.length, 2)
  assert.deepEqual(reports("replay"), original)

  create("stale")
  land("stale", [waiting(test)])
  await tick("stale", [test], () => {
    const p = project("stale")
    save("project", { ...p, after: { ...p.after!, run: { run: phone }, on: undefined, attempt: undefined } })
  })
  assert.deepEqual(queue("stale"), [[phone, first]])
  assert.equal(reports("stale").length, 0)
  await tick("stale")
  assert.equal(project("stale").after?.state, "ok")
  console.log("Merged coverage, later landing, legacy retry and stale result passed.")

  // The Angel holds one workshop. Another idle owned worker can take the suite and yield it.
  release("beside", suite, 9)
  const angel = takeShop(project("beside"), "Angel check", "own")!
  assert.equal(await check("beside", 0), undefined)
  assert.ok(!shopWaiting().some(w => w.project === "beside"), "a background check requested a new rental")
  save("server", { ...get("server", "local")!, id: "idle" })
  save("server", { ...get("server", "local")!, id: "awake", rented: {
    project: "beside", instance: "awake", state: "awake", made: 1, shop: true,
  } })
  const review = save("quest", { id: "review", n: 999, project: "beside", state: "judging",
    title: "Review", goal: "Keep the Angel running", round: 1, at: 1, commit: second })
  testing.add(review.id)
  let canYield = false
  const spare = await check("beside", null, () => { canYield = !!shopJobs().find(j => j.server === "idle")?.yields })
  assert.equal(spare?.on?.id, "idle", "an Angel on another worker forced the suite onto a rental")
  assert.ok(canYield, "the suite must yield to a quest")
  landWaits.set("other", Date.now())
  assert.equal(await check("beside", 0), undefined, "an outstanding landing gets priority")
  landWaits.clear()
  save("quest", { ...review, state: "pushing" })
  assert.equal(await check("beside", 0), undefined, "a release gets priority")
  save("quest", review)
  const recovered = await check("beside", 0)
  assert.equal(recovered?.on?.id, "idle")
  assert.equal(recovered?.wants[0]!.minutes, 9, "explicit check budgets survive interruption")
  assert.deepEqual(shopJobs().map(j => j.server), [angel.server.id])
  assert.equal(reports("beside").length, 0)
  testing.delete(review.id)
  release("priority")
  const held = takeShop(project("priority"), "A second quest")!
  assert.equal(takeShop(project("priority"), "Waiting quest"), undefined)
  held.leave()
  assert.equal(await check("priority", 0), undefined, "the waiting quest owns the next free workshop")
  angel.leave()
  console.log("The suite and its retry used spare owned capacity beside an Angel. Waiting quests and releases went first.")
}
await settled()
process.exit(0)
