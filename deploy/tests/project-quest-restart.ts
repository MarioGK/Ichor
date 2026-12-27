/** Two Q1s, including a restart with both builders' commits still waiting to join. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Quest, Run, Task } from "../../src/types.ts"
import { fakeTs } from "../fake-ts.ts"

const phase = process.argv[2]
const home = phase ? process.argv[3]! : mkdtempSync(join(tmpdir(), "ichor-project-quest-"))
if (!phase) {
  const ts = fakeTs()
  try {
    for (const name of ["before", "after", "verify"]) {
      const child = Bun.spawn([process.execPath, import.meta.path, name, home], {
        stdout: "inherit", stderr: "inherit", env: { ...process.env, ...ts.env },
      })
      assert.equal(await child.exited, 0, name)
    }
  } finally {
    await ts.close()
    rmSync(home, { recursive: true, force: true })
  }
  console.log("Both Q1s joined independently. Campaigns, member access, delivery, stop and retry survived restart.")
  process.exit(0)
}

process.env.HOME = process.env.ICHOR_HOME = home
process.env.T3CODE_HOME = join(home, ".t3")
delete process.env.TS_KEY_FILE
const { all, get, save, openStore, settled } = await import("../../src/store.ts")
const { byAgent } = await import("../../src/servers.ts")
const { busy, drainEngine, wakeTask } = await import("../../src/quests.ts")
const { startTask } = await import("../../src/engine/working.ts")
const { taskStep } = await import("../../src/engine/part.ts")
const { applySplit, campaignSiblings, restOf } = await import("../../src/engine/cut.ts")
const { buildOnBlockers } = await import("../../src/engine/builds-on.ts")
const { lineSnapshot } = await import("../../src/engine/line.ts")
const { decideLine } = await import("../../src/line.ts")
const { deliver } = await import("../../src/engine/land.ts")
const { member, seen } = await import("../../src/member.ts")
const { allow } = await import("../../src/allow.ts")
const { orders } = await import("../../src/orders/quest.ts")
const { keepSendBack } = await import("../../src/engine/turn.ts")
await openStore()

const now = Date.now()
const me = { id: "reader", session: "test", owner: false }
const owner = { id: "owner", session: "test", owner: true }
if (phase === "before") save("user", { id: owner.id, name: "Owner", role: "owner", email: "owner@example.invalid", at: 1 })
const model = "a/b:low"
const project = (id: string) => get("project", id)!
const quest = (id: string, n = 1) => get("quest", id + "-quest-" + n)!
const task = (id: string) => get("task", id + "-builder")!
const run = (id: string): Run => ({
  thread: id + "-thread", server: "own", model, started: 100, ended: 200,
  branch: "ichor/q1-1-" + id, link: "https://example.invalid/thread/" + id,
})
const snapshot = (id: string) => {
  const quests = all("quest").filter(q => q.project === id)
  return structuredClone([quests, all("task").filter(t => quests.some(q => q.id === t.quest))])
}

function seed(id: string, shared: boolean) {
  save("project", {
    id, name: id, url: "https://example.invalid/" + id, branch: "main", rule: "any", servers: [], push: "alone",
    members: shared ? [me.id] : undefined, models: { god: model, leader: model, party: model, judge: model, helper: model },
  })
  const make = (n: number, change: Partial<Quest>) => save("quest", {
    id: id + "-quest-" + n, project: id, n, title: id + " work " + n, goal: "Write files", at: now, round: 1,
    state: "working", ...change,
  })
  const q = make(1, { rest: { quest: 2, what: ["follow-up"] } })
  const child = make(2, { after: [1] })
  const base: Task = { id: id + "-builder", quest: q.id, n: 1, title: id, brief: "Write", after: [], state: "running", tries: 1 }
  save("task", { ...base, run: run(id), commit: id + "-commit", summary: id + " progress", stepFails: { n: 1, until: 0 } })
  save("task", { ...base, id: id + "-follow", quest: child.id, state: "waiting", tries: 0 })

  // Saved after creating the second part, before changing the parent.
  const campaign = { id: "same", name: "Campaign", order: 1 }
  const parent = make(3, { state: "planning", campaign, leader: { ...run(id + "-leader"), ended: undefined } })
  make(4, { state: "posted", campaign: { ...campaign, order: 2 }, part: { from: parent.id, goal: parent.goal, words: 0 }, after: [3] })
  make(5, { state: "posted", campaign: { ...campaign, order: 2 }, after: [3] })
}

save("server", { id: "own", ssh: "own.invalid", on: true,
  load: { at: now, online: true, cores: 4, load1: 0, freeGb: 8, totalGb: 16, diskGb: 100 } })
const joins: string[] = []
byAgent.run = async (_, script, env) => {
  assert.match(script, /git checkout -q -B join/)
  assert.equal(env.B, "ichor/q1")
  assert.equal(env.COMMIT, env.ID + "-commit")
  joins.push(env.ID!)
  await Bun.sleep(1)
  return { ok: true, out: "@ready\n", err: "" }
}

function access(a: string, b: string) {
  const view = seen(me)
  assert.equal(member(view, "quest", quest(a))?.id, quest(a).id)
  assert.equal(member(view, "task", task(a))?.id, task(a).id)
  assert.equal(member(view, "quest", quest(b)), undefined)
  assert.equal(member(view, "task", task(b)), undefined)
  allow(me, "quest", { id: quest(a).id, what: "pause" })
  for (const what of ["stop", "again", "pause"]) {
    assert.throws(() => allow(me, "quest", { id: quest(b).id, what }), /no such quest/)
  }
  assert.throws(() => allow(me, "quest", { id: quest(a).id, what: "stop" }), /owner/)
}

function split(a: string, b: string) {
  const parent = quest(a, 3), leader = parent.leader!
  const plan = { campaign: "Campaign", parts: [
    { n: 1, title: "First", goal: "First goal", after: [] },
    { n: 2, title: "Second", goal: "Second goal", after: [1] },
  ] }
  const before = snapshot(a), foreign = snapshot(b)
  assert.equal(applySplit(project(b), parent, leader, {}, plan), false)
  assert.equal(applySplit(project(a), parent, quest(b, 3).leader!, {}, plan), false)
  assert.deepEqual(snapshot(a), before)
  assert.deepEqual(snapshot(b), foreign)
  const current = save("quest", { ...parent, goal: "Updated goal" })
  const updated = snapshot(a)
  assert.equal(applySplit(project(a), parent, leader, {}, plan), false)
  assert.deepEqual(snapshot(a), updated)
  assert.equal(quest(a, 5).campaign?.order, 2)
  assert.deepEqual(quest(a, 5).after, [3])
  assert.equal(applySplit(project(a), current, leader, {}, plan), true)
  assert.equal(applySplit(project(a), current, leader, {}, plan), false)
  assert.deepEqual(campaignSiblings(quest(a, 3)).map(q => q.id).sort(), [quest(a, 4).id, quest(a, 5).id])
  assert.deepEqual(snapshot(b), foreign)
}

function blockers(id: string, blocked: boolean) {
  assert.deepEqual(buildOnBlockers(quest(id, 2)).map(q => q.id), blocked ? [quest(id).id] : [])
  const { lineQuests } = lineSnapshot()
  const decision = decideLine(lineQuests, { now, agentsFit: () => 100 }).find(d => d.id === quest(id, 2).id)
  assert.equal(decision?.action, blocked ? "named" : "admit")
}

const cases = ["deliver", "stop", "retry"] as const
for (const life of ["before", "after"]) for (const action of cases) {
  const a = life + "-" + action + "-a", b = life + "-" + action + "-b"
  if (phase === "before") { seed(a, true); seed(b, false) }
  if (life === "after" && phase === "before") continue
  access(a, b)
  if (phase === life) {
    blockers(a, true)
    blockers(b, true)
    assert.equal(restOf(quest(a, 2))?.id, quest(a).id)
    assert.equal(restOf(quest(b, 2))?.id, quest(b).id)
    split(a, b)
    const local = snapshot(a), foreign = snapshot(b)
    const start = joins.length
    await taskStep(quest(a).id, task(b).id)
    startTask(quest(a).id, task(b).id)
    wakeTask(quest(a).id, task(b).id)
    assert.equal(busy.has("task " + task(b).id), false)
    keepSendBack(quest(a).id, task(b).id, task(b).run!.thread, () => 3)(run(b))
    assert.deepEqual(snapshot(a), local)
    assert.deepEqual(snapshot(b), foreign)
    assert.equal(joins.length, start)

    // A queued callback must not even clear the replacement task's retry counter.
    const original = task(a)
    startTask(quest(a).id, original.id)
    const replacement = save("task", { ...task(b), id: original.id, n: 2 })
    await drainEngine()
    assert.deepEqual(task(a), replacement)
    assert.equal(joins.length, start)
    save("task", original)

    for (const id of [a, b]) startTask(quest(id).id, task(id).id)
    assert.ok([a, b].every(id => busy.has("task " + task(id).id)))
    await drainEngine()
    assert.deepEqual(joins.slice(start).sort(), [a, b])
    for (const id of [a, b]) {
      assert.equal(task(id).state, "done")
      assert.equal(task(id).stepFails, undefined)
      assert.ok(quest(id).events?.some(e => e.what === "done" && e.n === 1 && e.server === "own"))
    }
    if (action === "retry") {
      save("task", { ...task(a), id: a + "-unfinished", n: 2, state: "stuck", commit: undefined, run: run(a + "-unfinished") })
    }
    const untouched = snapshot(b)
    if (action === "deliver") deliver(project(a), quest(a))
    else {
      orders.quest({ id: quest(a).id, what: "stop" }, owner)
      assert.equal(quest(a).state, "stopped")
      assert.deepEqual(snapshot(b), untouched)
      if (action === "retry") orders.quest({ id: quest(a).id, what: "again" }, owner)
    }
    assert.deepEqual(snapshot(b), untouched)
  }

  assert.equal(quest(a).state, action === "deliver" ? "delivered" : action === "stop" ? "stopped" : "working")
  const decisions = quest(a).events?.flatMap(e => e.decision ? [[e.decision.actor.id, e.decision.action]] : []) ?? []
  assert.deepEqual(decisions, action === "deliver" ? [] : action === "stop" ? [["owner", "stop"]] : [["owner", "stop"], ["owner", "again"]])
  assert.equal(quest(b).state, "working")
  assert.deepEqual(quest(a, 5).after, [3, 4])
  assert.equal(quest(a, 5).campaign?.order, 3)
  assert.deepEqual(quest(b, 5).after, [3])
  assert.equal(quest(b, 5).campaign?.order, 2)
  blockers(b, true)
  if (action === "retry") {
    const retried = get("task", a + "-unfinished")!
    assert.equal(retried.state, "waiting")
    assert.equal(retried.tries, 0)
    assert.equal(retried.run?.branch, run(a + "-unfinished").branch)
  }
  if (action !== "stop") blockers(a, action === "retry")
  else assert.deepEqual(buildOnBlockers(quest(a, 2)).map(q => q.id), [quest(a).id])
  for (const id of [a, b]) {
    assert.equal(task(id).quest, quest(id).id)
    assert.equal(task(id).state, "done")
    assert.equal(task(id).summary, id + " progress")
    assert.equal(task(id).run?.link, run(id).link)
    assert.equal(task(id).run?.branch, run(id).branch)
    assert.equal(task(id).run?.thread, run(id).thread)
  }
}
await settled()
process.exit(0)
