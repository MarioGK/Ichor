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
const { cutScope } = await import("../../src/proof-scope.ts")
const { collectQuestProofs, startFirst, mergeQuestProofs } = await import("../../src/proving.ts")
const { takeShop, shopJobs } = await import("../../src/shop.ts")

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
  for (let i = 0; i < 100 && busy.has(`after ${id}`); i++) await Bun.sleep(1)
  assert.equal(busy.has(`after ${id}`), false)
  assert.equal(shopJobs().length, 0)
  assert.equal(fails.has(`after ${id}`), false)
}

const cases = { success: [], failFirst: [test], failSecond: [phone], both: [test, phone] }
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
  afterTick(project("legacy"), async () => ({ wait: "Workshop unavailable" }))
  for (let i = 0; i < 100 && busy.has(key); i++) await Bun.sleep(1)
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
    save("project", { ...p, after: { ...p.after!, run: { run: phone }, on: undefined } })
  })
  assert.deepEqual(queue("stale"), [[phone, first]])
  assert.equal(reports("stale").length, 0)
  await tick("stale")
  assert.equal(project("stale").after?.state, "ok")
  console.log("Merged coverage, later landing, legacy retry and stale result passed.")
}
await settled()
process.exit(0)
