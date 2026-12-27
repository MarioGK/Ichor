/** Real engine posting and disk-independent restart against an isolated TerraScale fixture. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { PlanBrief, PlanDraft } from "../../src/plan-draft.ts"
import { fakeTs } from "../fake-ts.ts"
import { project } from "../made-up.ts"

const child = process.argv[2] === "--interrupt"
const home = child ? process.argv[3]! : mkdtempSync("/tmp/ichor-plan-launch-")
process.env.HOME = process.env.ICHOR_HOME = home
process.env.T3CODE_HOME = home + "/t3"
process.env.ICHOR_DEV = process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY_FILE
const owner = { id: "owner", owner: true, session: "test" }
const member = { id: "member", owner: false, session: "test" }
const a = { ...project, id: "api", name: "Private API", members: [member.id] }
const b = { ...project, id: "client", name: "Client", members: [member.id] }
const api: PlanBrief = { project: a.id, title: "Server replay", goal: "Record the server's latency.", proof: "Report 30 runs.", after: [], reviewOnly: true }
const client: PlanBrief = { project: b.id, title: "Client behavior", goal: "Measure client startup.", proof: "Record cold and warm starts.", after: [] }
const integration: PlanBrief = { ...client, title: "Connect", goal: "Use the new signal.", proof: "Verify a reconnect after a delete.", after: [0, 1] }
function draft(id: string, briefs = [api, client, integration], by = owner.id): PlanDraft {
  return { id, by, version: 6, projects: [...new Set(briefs.map(t => t.project))], updated: 1, turns: [
    { text: "Private decision", media: ["private-image"], reply: { text: "Private advice", phase: "review", briefs, proof: "Combined private proof" } },
  ] }
}
const d = draft("first")
const ts = child ? undefined : fakeTs()
if (ts) {
  Object.assign(process.env, ts.env)
  process.on("exit", () => rmSync(home, { recursive: true, force: true }))
  ts.seed("user", { id: owner.id, role: "owner", email: "owner@example.test", name: "Owner", at: 1 })
  ts.seed("project", a)
  ts.seed("project", b)
  const interrupted = Bun.spawn([process.execPath, import.meta.path, "--interrupt", home], { stderr: "inherit", env: { ...process.env } })
  assert.equal(await interrupted.exited, 0)
  assert.equal(ts.docs("quest").length, 1)
  assert.equal(ts.privateRows("plan_launch").length, 1)
  assert.equal(ts.privateRows("plan_release").length, 0)
}

const { all, get, openStore, save, savePeople, settled, remove } = await import("../../src/store.ts")
await openStore()
const { launchPlan, planLaunched, planReleased } = await import("../../src/engine/plan-launch.ts")
const { deleteQuest } = await import("../../src/engine/delete.ts")
const { joinInto } = await import("../../src/same.ts")
const { claim, act, post, add } = await import("../../src/engine/orders.ts")
const { privateTable } = await import("../../src/private-store.ts")
const { publicQuest } = await import("../../src/member.ts")
const { say } = await import("../../src/status.ts")
const { planWait } = await import("../../src/engine/plan-release.ts")
const q = (id: string) => get("quest", id)!
if (child) {
  // Force posting the second brief to fail, then repair the allocator before restart.
  const numbers = privateTable<{ highest: number }>("quest_numbers")
  numbers.set("project:" + b.id, { highest: Number.MAX_SAFE_INTEGER })
  await assert.rejects(launchPlan(d, owner), /quest number/)
  numbers.del("project:" + b.id)
  const partial = all("quest")[0]!
  assert.equal(planLaunched(d.id)?.[0], partial.id)
  assert.equal(planReleased(d.id), undefined)
  assert.equal(claim(a, partial), undefined)
  assert.equal(q(partial.id).state, "posted")
  assert.match(q(partial.id).why!, /complete plan/)
  await settled()
  process.exit(0)
}

const reserved = planLaunched(d.id)!
assert.equal(reserved.length, 3)
assert.equal(q(reserved[0]!).n, 1)
assert.match(planWait(q(reserved[0]!))!, /complete plan/)
const staged = q(reserved[0]!)
assert.throws(() => add(staged, "Not in the reviewed plan"), /complete plan/)
assert.throws(() => act(staged, "say", "Change the goal"), /complete plan/)
assert.equal(deleteQuest(a.id, staged.id, owner.id).ok, false)
save("quest", { ...staged, words: ["Edited before release"] })
await assert.rejects(launchPlan(d, owner), /changed/)
save("quest", staged)
await assert.rejects(launchPlan({ ...d, version: 7 }, owner), /changed/)
await assert.rejects(launchPlan(draft(d.id, [api, client, { ...integration, goal: "Outdated brief" }]), owner), /changed/)
const [first, retry] = await Promise.all([launchPlan(d, owner), launchPlan(d, owner)])
assert.deepEqual(first, reserved)
assert.deepEqual(retry, first)
assert.deepEqual(planReleased(d.id), first)
assert.equal(all("quest").length, 3)
const [one, two, three] = first.map(id => q(id)) as [ReturnType<typeof q>, ReturnType<typeof q>, ReturnType<typeof q>]
assert.deepEqual([one.n, two.n, three.n], [1, 1, 2])
assert.equal(one.reviewOnly, true)
assert.equal(one.by, owner.id)
assert.ok(three.goal.includes(integration.proof))
assert.deepEqual(three.after, [two.n])
assert.equal(all("task").length, 0)
assert.equal(claim(b, three), undefined)
assert.equal(say(q(three.id)).group, "wait")
assert.equal(claim(a, one)?.state, "planning")
assert.equal(claim(b, two)?.state, "planning")
assert.equal(say(q(one.id)).group, "run")
const projected = JSON.stringify(publicQuest(q(three.id)))
assert.ok(projected.includes(integration.goal) && projected.includes(integration.proof))
for (const hidden of ["private-image", "Private decision", "Private advice", "Combined private proof", one.id, a.name, api.title, "planHold"]) {
  assert.ok(!projected.includes(hidden), hidden)
}
console.log("Recovered one saved quest after restart. Concurrent Start returned the original three IDs. Both Q1s are independent.")

save("quest", { ...q(one.id), state: "stuck" })
save("quest", { ...q(two.id), state: "delivered" })
assert.match(act(q(three.id), "anyway")?.note ?? "", /prerequisite/)
assert.equal(claim(b, q(three.id)), undefined)
assert.equal(joinInto(q(three.id), { ...q(two.id), state: "planning" }, () => assert.fail("joined a waiting quest")), false)
save("quest", { ...q(one.id), state: "stopped" })
assert.match(deleteQuest(a.id, one.id, owner.id).why!, /prerequisite/)
assert.ok(q(one.id))
console.log("Unreleased briefs refused edits. A waiting quest kept its cross-project prerequisite.")
save("quest", { ...q(one.id), state: "stopped", pushed: 1 })
assert.equal(claim(b, q(three.id)), undefined)
save("quest", { ...q(one.id), state: "delivered" })
const part = { from: two.id, goal: two.goal, words: 1 }
save("quest", { ...q(two.id), part })
const sibling = post(b, { title: "One more step", goal: "Finish the split.", part })
assert.equal(claim(b, q(three.id)), undefined, "a split prerequisite must deliver in full")
save("quest", { ...sibling, state: "delivered" })
assert.equal(claim(b, q(three.id))?.state, "planning")
assert.equal(planWait(q(three.id)), undefined)
assert.equal(q(three.id).why, undefined)
remove("quest", one.id)
assert.deepEqual(await launchPlan(d, owner), reserved)
assert.equal(q(one.id), undefined, "retry must not resurrect a deleted quest")
console.log("A stuck or stopped prerequisite holds its dependent even with Start anyway. Delivery opens it. No cross-project details in the member view.")

await assert.rejects(launchPlan(d, member), /unavailable/)
await assert.rejects(launchPlan(d, { ...owner, trying: true }), /unavailable/)
await assert.rejects(launchPlan(draft("duplicate", [api, api]), owner), /changed/)
await assert.rejects(launchPlan(draft("forged", [api, client], member.id), member), /unavailable/)
await assert.rejects(launchPlan(draft("empty", []), owner))
await assert.rejects(launchPlan(draft("cycle", [{ ...api, after: [1] }, { ...client, after: [0] }]), owner), /changed/)
await assert.rejects(launchPlan(draft("outside", [{ ...api, after: [-1] }]), owner), /changed/)
assert.equal(planLaunched("cycle"), undefined)
const local = draft("local", [client, { ...integration, after: [0] }], member.id)
const launching = launchPlan(local, member)
savePeople(b.id, [], [])
await assert.rejects(launching, /workspace/)
const localIds = planLaunched(local.id)!
assert.equal(localIds.length, 2)
assert.equal(q(localIds[0]!), undefined)
savePeople(b.id, [member.id], [])
save("project", { ...get("project", b.id)!, archived: Date.now() })
await assert.rejects(launchPlan(local, member), /archived/)
save("project", { ...get("project", b.id)!, archived: undefined })
let checks = 0
await assert.rejects(launchPlan(local, member, () => {
  if (++checks === 3) throw new Error("Audience changed")
}), /Audience changed/)
assert.equal(planReleased(local.id), undefined)
assert.equal(claim(b, q(localIds[0]!)), undefined)
// Simulate losing the first storage write while the second one survived.
remove("quest", localIds[0]!)
await settled()
assert.deepEqual(await launchPlan(local, member), localIds)
assert.deepEqual(q(localIds[1]!).after, [q(localIds[0]!).n])
assert.equal(claim(b, q(localIds[0]!))?.state, "planning")
assert.equal(claim(b, q(localIds[1]!)), undefined)
save("quest", { ...q(localIds[0]!), state: "delivered" })
assert.equal(claim(b, q(localIds[1]!))?.state, "planning")
assert.equal(post(b, { title: "Ordinary wish", goal: "A regular quest." }).state, "planning")
console.log("Version, membership, audience, archive and dependency checks passed. Local member planning and ordinary posting work.")
await settled()
await ts!.close()
process.exit(0)
