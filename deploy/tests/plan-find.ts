/** The private unfinished index is opt-in. Neither history nor the legacy question feed changes. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Me } from "../../src/auth.ts"
import type { PlanDraft, PlanReply, PlanSummary } from "../../src/plan-draft.ts"
import { project } from "../made-up.ts"

const dir = mkdtempSync("/tmp/ichor-find-plans-")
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
  const { trash } = await import("../../src/project-trash.ts")
  const owner = { id: "owner", owner: true, session: "" }
  const member = { id: "member", owner: false, session: "" }
  const peer = { ...member, id: "peer" }
  const a = save("project", { ...project, members: [member.id, peer.id] })
  const b = save("project", { ...project, id: "b", name: "B", members: [member.id] })
  const projects = [a.id, b.id]
  const id = (n: number) => String(n).padStart(24, "0")
  const draftTable = privateTable<PlanDraft & { ownerContext: boolean }>("planning")
  const ask: PlanReply = { phase: "ideas", text: "private research", question: "Which direction?" }
  const review: PlanReply = { phase: "review", text: "private review", proof: "private proof",
    briefs: [{ project: a.id, title: "private brief", goal: "private goal", proof: "private proof", after: [] }] }
  function seed(n: number, extra: Partial<PlanDraft> = {}, who = owner) {
    return draftTable.set(id(n), {
      id: id(n), by: who.id, ownerContext: who.owner, updated: 100, version: 2, projects: [a.id],
      turns: [{ text: "Private idea " + n, reply: ask }], ...extra,
    })
  }
  async function index(me: Me): Promise<PlanSummary[]> {
    const response = await orders.brainstorm({ action: "resume", include: "unfinished", ticket: "private" }, me)
    assert.deepEqual(Object.keys(response), ["brainstorm"])
    assert.equal(response.brainstorm.ticket, "private")
    return JSON.parse(response.brainstorm.output)
  }

  const wait = Promise.withResolvers<PlanReply>()
  const busy = await planning({ action: "send", id: id(1), version: 0, projects, text: "  Reconnect   users\nprivate wish details" }, owner, () => wait.promise)
  assert.deepEqual(await index(owner), [{ id: busy.id, projects, updated: busy.updated, status: "busy", title: "Reconnect users" }])
  assert.deepEqual(await planning({ action: "resume" }, owner), [])
  wait.resolve(ask)
  await Bun.sleep(1)
  const answered = await planning({ action: "get", id: busy.id }, owner)
  assert.deepEqual(await planning({ action: "resume" }, owner), [
    { id: busy.id, projects, updated: answered.updated, question: ask.question },
  ])
  await assert.rejects(orders.brainstorm({ action: "resume", include: "everything", ticket: "private" }, owner))
  await assert.rejects(index({ ...owner, trying: true }), /only look/)

  seed(3, { error: "private failure", turns: [{ text: "Retry me" }] })
  seed(2, { turns: [{ text: "A careful review", reply: review }] })
  seed(4, { busy: true, turns: [{ text: "Interrupted turn" }] })
  seed(5, { turns: [{ text: "", media: ["private-upload"] }] })
  seed(6, { starting: true, turns: [{ text: "Resume interrupted Start", reply: review }] })
  seed(7, { quests: ["complete"] })
  seed(8, { starting: true, turns: [{ text: "Already released", reply: review }] })
  for (const n of [6, 8]) privateTable("plan_launch").set(id(n), { by: owner.id, version: 2, review: "review", release: id(n), ids: ["reserved"] })
  privateTable("plan_release").set(id(8), { rows: [] })
  seed(9, { turns: [{ text: "Please use token=secret123456 " + "🎯".repeat(100) }] })
  seed(10, { turns: [{ text: "Member only", reply: ask }] }, member)
  seed(11, { projects }, member)
  seed(12, { projects: ["missing"] })
  seed(13, { projects: [a.id, a.id] })
  seed(14, { projects: [] })
  seed(15, { turns: [] })

  const before = JSON.stringify(draftTable.all())
  const results = await index(owner)
  assert.deepEqual(results.map(p => [p.id, p.status]), [
    [id(1), "question"], [id(2), "review"], [id(3), "retry"], [id(4), "retry"],
    [id(5), "draft"], [id(6), "retry"], [id(9), "draft"],
  ])
  assert.deepEqual(results[0], { id: busy.id, projects, updated: answered.updated, status: "question", title: "Reconnect users", question: ask.question })
  assert.deepEqual(results[1], { id: id(2), projects: [a.id], updated: 100, status: "review", title: "A careful review" })
  assert(results[4]!.title.trim())
  assert([...results.at(-1)!.title].length <= 96 && results.at(-1)!.title.includes("(hidden)"))
  assert.doesNotMatch(JSON.stringify(results), /private|secret123456|scopeKey|turns|briefs|reviewedTurn|ownerContext|evidenceKeys|\uFFFD/i)
  assert.equal(JSON.stringify(draftTable.all()), before)
  assert.equal(all("quest").length + all("message").length, 0)
  const history = await planning({ action: "list" }, owner)
  assert(history.some(d => d.id === id(7) && d.quests?.length))
  assert(!JSON.stringify(docsFor(owner)).includes("A careful review"))
  console.log("Busy, question, review, retry, draft and interrupted Start visible once, newest first. Released work stays in history. No shared writes.")

  const reopen = async (n: number, project: string, me: Me) => {
    const receipt = await orders.brainstorm({ action: "get", id: id(n), project, ticket: "link" }, me)
    return JSON.parse(receipt.brainstorm.output) as PlanDraft
  }
  assert.equal((await reopen(1, b.id, owner)).id, id(1))
  assert.equal((await reopen(10, a.id, member)).id, id(10))
  for (const n of [7, 8, 10, 13, 15]) await assert.rejects(reopen(n, a.id, owner), /unavailable/)
  await assert.rejects(reopen(2, b.id, owner), /unavailable/)
  await assert.rejects(reopen(2, a.id, { ...owner, trying: true }), /only look/)
  await assert.rejects(reopen(10, a.id, peer), /unavailable/)
  await assert.rejects(reopen(10, a.id, { ...member, owner: true }), /unavailable/)
  const launched = await reopen(2, a.id, owner)
  const whileStarting = planning({ action: "start", id: launched.id, version: launched.version, scopeKey: launched.scopeKey }, owner)
  assert.equal((await index(owner)).find(p => p.id === launched.id)?.status, "starting")
  await whileStarting
  await assert.rejects(reopen(2, a.id, owner), /unavailable/)
  assert(!(await index(owner)).some(p => p.id === launched.id))
  assert.deepEqual((await index(member)).map(p => p.id), [id(10)])
  assert.deepEqual(await index(peer), [])
  assert.deepEqual(await index({ ...member, owner: true }), [])
  savePeople(a.id, [peer.id], [], [], a.peopleRev ?? 0)
  assert.deepEqual(await index(member), [])
  await assert.rejects(reopen(10, a.id, member), /unavailable/)
  save("project", { ...b, archived: Date.now() })
  assert(!(await index(owner)).some(p => p.id === busy.id))
  await assert.rejects(reopen(1, a.id, owner), /unavailable/)
  save("project", b)
  assert((await index(owner)).some(p => p.id === busy.id))
  trash().set(b.id, { name: b.name, at: Date.now(), by: owner.id, archived: Date.now() })
  assert(!(await index(owner)).some(p => p.id === busy.id))
  await assert.rejects(reopen(1, a.id, owner), /unavailable/)
  console.log("Links recheck author, session role, whole workspace scope and release receipt before disclosing a conversation.")
  console.log("Start disappears on release. Cross-account, role change, stale membership, archived, trashed and incomplete scopes hidden.")
} finally {
  rmSync(dir, { recursive: true, force: true })
}
