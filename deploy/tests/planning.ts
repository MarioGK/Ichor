/** User replies cannot create work. Exercise the private draft boundary and the explicit launch transition. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Me } from "../../src/auth.ts"
import type { PlanDraft, PlanReply, PlanResume } from "../../src/plan-draft.ts"
import { project } from "../made-up.ts"

const dir = mkdtempSync("/tmp/ichor-planning-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.HOME = process.env.ICHOR_HOME = dir
process.env.ICHOR_DEV = "1"
try {
  const { all, save, savePeople } = await import("../../src/store.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { planning } = await import("../../src/planning.ts")
  const { docsFor } = await import("../../src/shared.ts")
  const { orders } = await import("../../src/orders/brainstorm.ts")
  async function resume(me: Me, expected: PlanResume[]) {
    const response = await orders.brainstorm({ ticket: "directory", action: "resume" }, me)
    assert.deepEqual(Object.keys(response), ["brainstorm"])
    const { output, ...receipt } = response.brainstorm
    assert.deepEqual(receipt, { ticket: "directory" })
    assert.deepEqual(JSON.parse(output), expected)
  }
  const owner = { id: "owner", owner: true, session: "" }
  const member = { id: "member", owner: false, session: "" }
  const peer = { ...member, id: "peer" }
  const a = save("project", { ...project, members: [member.id, peer.id] })
  const b = save("project", { ...project, id: "b", name: "B" })
  const projects = [a.id, b.id]
  const id = "7".repeat(24)
  const message = { action: "send", id, version: 0, text: "start private-guidance", projects } as const
  const read = async () => await planning({ action: "get", id }, owner) as PlanDraft
  const acknowledge = async (d: PlanDraft, who = owner) => {
    const result = await orders.brainstorm({ ticket: "c1", action: "reviewed", id: d.id, version: d.version }, who)
    return JSON.parse(result.brainstorm.output) as PlanDraft
  }
  const start = async (d: PlanDraft) => planning({ action: "start", id, version: d.version, scopeKey: d.scopeKey }, owner) as Promise<PlanDraft>
  await assert.rejects(orders.brainstorm({ ticket: "c1", ...message, version: 0.25 }, owner))
  await assert.rejects(planning(message, member))
  await assert.rejects(planning({ ...message, projects: ["b"] }, member))
  await assert.rejects(planning({ ...message, projects: [a.id, a.id] }, owner))
  await assert.rejects(planning({ ...message, media: ["missing"] }, owner))
  const ask: PlanReply = { phase: "ideas", text: "Measure first?", question: "Which approach?" }
  const review: PlanReply = {
    phase: "review", text: "Two briefs", proof: "Verify the private-guidance outcome.",
    briefs: projects.map((p, i) => ({ project: p, title: "Check " + p, goal: "Check the result", proof: "Show the result", after: i ? [0] : [] })),
  }
  const wait = Promise.withResolvers<PlanReply>()
  const busy = await planning(message, owner, () => wait.promise) as PlanDraft
  assert(busy.busy)
  await resume(owner, [])
  await assert.rejects(resume({ ...owner, trying: true }, []), /only look/)
  await assert.rejects(acknowledge(busy))
  await assert.rejects(planning(message, owner))
  await assert.rejects(start(busy))
  await assert.rejects(planning({ action: "get", id }, member))
  assert.deepEqual(await planning({ action: "list" }, member), [])
  assert(!JSON.stringify(docsFor(owner)).includes("private-guidance"))
  wait.resolve(ask)
  await Bun.sleep(1)
  const asked = await read()
  assert.equal(asked.turns[0]?.reply?.phase, "ideas")
  await resume(owner, [{ id, projects, question: "Which approach?", updated: asked.updated }])
  save("project", { ...b, archived: Date.now() })
  await resume(owner, [])
  save("project", b)
  await assert.rejects(start(asked))
  await assert.rejects(acknowledge(asked))
  const next = { ...message, text: "Keep my original idea", version: asked.version }
  await planning(next, owner, async () => { throw new Error("do not leak provider diagnostics") })
  await Bun.sleep(1)
  const failed = await read()
  await assert.rejects(acknowledge(failed))
  assert(failed.error && !failed.error.includes("diagnostics"))
  await resume(owner, []) // The latest user answer supersedes the earlier question even on failure.
  await planning({ action: "retry", id, version: failed.version }, owner, async () => review)
  await Bun.sleep(1)
  const ready = await read()
  assert.equal(ready.turns.length, 2)
  assert.equal(ready.turns[1]?.text, next.text)
  assert(ready.scopeKey)
  await resume(owner, [])
  await assert.rejects(start(asked))
  await assert.rejects(start({ ...ready, scopeKey: undefined }))
  await assert.rejects(planning({ ...message, version: ready.version, text: "changed" }, member))
  await assert.rejects(acknowledge(ready, { ...owner, id: "other" }), /unavailable/)
  assert.equal((await read()).reviewedTurn, undefined)
  const marked = await acknowledge(ready)
  assert.equal(marked.reviewedTurn, 1)
  assert.equal(marked.compareTurn, undefined)
  assert.equal(marked.version, ready.version)
  assert.equal(marked.updated, ready.updated)
  assert.equal(marked.scopeKey, ready.scopeKey)
  const revise = async (d: PlanDraft, reply: PlanReply) => {
    await planning({ ...message, version: d.version, text: "Revise the proposal" }, owner, async () => reply)
    await Bun.sleep(1)
    return read()
  }
  const skipped = await revise(marked, { ...review, proof: "Check both results." })
  assert.equal((await read()).reviewedTurn, 1)
  const revised = await revise(skipped, {
    ...review, proof: "Verify recovery after restart.",
    briefs: review.briefs!.map((b, i) => i ? b : { ...b, goal: "Recover after restart", proof: "Restart and compare IDs" }),
  })
  await assert.rejects(acknowledge(skipped), /changed/)
  await assert.rejects(start(ready), /changed/)
  await assert.rejects(start({ ...revised, scopeKey: ready.scopeKey }), /changed/)
  assert.equal(revised.reviewedTurn, 1)
  assert.equal(revised.compareTurn, undefined)
  const tabs = await Promise.all([acknowledge(revised), acknowledge(revised)])
  for (const opened of [...tabs, await read(), await acknowledge(revised)]) {
    assert.equal(opened.reviewedTurn, 3)
    assert.equal(opened.compareTurn, 1)
    assert.equal(opened.scopeKey, revised.scopeKey)
    assert.equal(opened.version, revised.version)
    assert.equal(opened.updated, revised.updated)
    assert.deepEqual(opened.turns, JSON.parse(JSON.stringify(revised.turns)))
  }
  const [summary] = await planning({ action: "list" }, owner) as PlanDraft[]
  assert(summary && !("reviewedTurn" in summary) && !("compareTurn" in summary) && !("scopeKey" in summary))
  const table = privateTable<PlanDraft & { ownerContext: boolean }>("planning")
  const stored = table.get(id)!
  const otherId = "9".repeat(24)
  const legacy = { ...stored, id: otherId, reviewedTurn: undefined, compareTurn: undefined }
  table.set(otherId, legacy)
  await assert.rejects(planning({ action: "start", id: otherId, version: revised.version, scopeKey: revised.scopeKey }, owner))
  const reopen = async () => await planning({ action: "get", id: otherId }, owner) as PlanDraft
  const original = await reopen()
  assert.equal(original.reviewedTurn, undefined)
  assert.deepEqual(original.turns, revised.turns)
  table.set(otherId, { ...legacy, turns: [...legacy.turns.slice(0, -1), { text: "Changed", reply: review }] })
  await assert.rejects(planning({ action: "start", id: otherId, version: original.version, scopeKey: original.scopeKey }, owner), /changed/)
  table.set(otherId, { ...legacy, version: legacy.version + 1 })
  await assert.rejects(planning({ action: "start", id: otherId, version: legacy.version + 1, scopeKey: original.scopeKey }, owner), /changed/)
  const beforeSend = await reopen()
  const pending = assert.rejects(acknowledge(beforeSend), /changed/)
  await planning({ ...message, id: otherId, version: beforeSend.version, text: "Concurrent edit" }, owner, async () => ask)
  await pending
  const edited = await reopen()
  assert.equal(edited.turns.at(-1)?.text, "Concurrent edit")
  assert.equal(edited.reviewedTurn, 3)
  assert.equal(edited.compareTurn, undefined)
  console.log("Two tabs kept turn 1 as the baseline for turn 3. Skipped reviews and stale acknowledgements did not advance it.")
  save("project", { ...b, push: "alone" })
  await assert.rejects(start(revised), /release rules/)
  assert.equal(all("message").length + all("quest").length, 0)
  console.log("No work before Start. Private replies stayed out of shared documents. Stale versions and changed release rules were refused.")
  const fresh = await read()
  const launch = start(fresh)
  const refused = assert.rejects(start({ ...fresh, scopeKey: revised.scopeKey }), /release rules/)
  const locked = assert.rejects(acknowledge(fresh), /already started/)
  const [first, duplicate] = await Promise.all([launch, start(fresh), refused, locked])
  await assert.rejects(start({ ...fresh, scopeKey: revised.scopeKey }), /release rules/)
  assert(all("quest").some(q => q.goal.includes("Recover after restart")))
  assert.deepEqual(first.quests, duplicate.quests)
  assert.equal(first.quests?.length, 2)
  assert.equal(all("quest").length, 2)
  assert(!JSON.stringify(all("quest")).includes("private-guidance"))
  await assert.rejects(planning({ ...message, version: ready.version }, owner))
  table.set(id, { ...fresh, ownerContext: true, starting: true })
  assert.deepEqual((await read()).quests, first.quests)
  assert.deepEqual((await start(fresh)).quests, first.quests)
  const second = { ...message, id: "8".repeat(24), projects: [a.id] }
  await planning(second, member, async () => ask)
  await Bun.sleep(1)
  assert.equal((await planning({ action: "list" }, member) as PlanDraft[]).length, 1)
  const saved = table.get(second.id)!
  const mine = { id: second.id, projects: [a.id], question: "Which approach?", updated: saved.updated }
  await resume(member, [mine])
  await resume({ ...member, owner: true }, [])

  // Give excluded states a question too, so the absence of a question cannot mask a broken guard.
  function seed(key: string, selected: string[], updated: number, question: string, patch: Partial<PlanDraft> = {}) {
    const draft = { id: key.repeat(24), projects: selected, updated, question }
    const turns = [...asked.turns, { text: "private decision", reply: { ...ask, question } }]
    table.set(draft.id, { ...asked, id: draft.id, projects: selected, updated, ownerContext: true, turns, ...patch })
    return draft
  }
  const older = seed("1", [a.id], 10, "Older question?")
  const other = seed("3", [b.id], 20, "Other workspace?")
  const newest = seed("2", [a.id], 20, "Newest question?")
  seed("4", [a.id], 30, "   ")
  seed("0", [a.id], 30, "Busy?", { busy: true })
  seed("5", [a.id], 30, "Interrupted Start?", { starting: true })
  seed("6", [a.id], 30, "Started?", { quests: first.quests })
  seed("9", [a.id, "missing"], 30, "Missing workspace?")
  seed("7", projects, 30, "Already reserved?") // Real launch record survives a stale draft.
  await resume(owner, [newest, other, older])
  await resume(member, [mine])
  await resume(peer, [])
  for (const reader of [owner, member, peer]) {
    assert.doesNotMatch(JSON.stringify(docsFor(reader)), /private decision|Newest question|Which approach|Other workspace/)
  }
  savePeople(a.id, [], [])
  await resume(member, [])
  await resume(owner, [newest, other, older])
  await assert.rejects(planning({ action: "get", id: second.id }, member))
  assert.deepEqual(await planning({ action: "list" }, member), [])
  console.log("Concurrent Start and recovery returned the same two IDs. Only reviewed briefs reached quests. Revocation hid the member draft.")
} finally {
  rmSync(dir, { recursive: true, force: true })
}
