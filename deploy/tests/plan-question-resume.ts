/** Exercise private planning writes with a controlled interview and read the actual directory receipts. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Me } from "../../src/auth.ts"
import type { PlanDraft, PlanReply, PlanRequest, PlanResult } from "../../src/plan-draft.ts"
import { project } from "../made-up.ts"

const dir = mkdtempSync("/tmp/ichor-plan-questions-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = dir
process.env.ICHOR_DEV = "1"
try {
  const { all, listen, save, savePeople } = await import("../../src/store.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { planning } = await import("../../src/planning.ts")
  const { orders } = await import("../../src/orders/brainstorm.ts")
  const { docsFor } = await import("../../src/shared.ts")
  const drafts = privateTable<PlanDraft & { ownerContext: boolean }>("planning")
  const member = { id: "member", owner: false, session: "" }
  const owner = { id: "owner", owner: true, session: "" }
  const peer = { ...member, id: "peer" }
  const a = save("project", { ...project, members: [member.id, peer.id] })
  const b = save("project", { ...project, id: "second", name: "Second" })
  const local = "a".repeat(24), grand = "b".repeat(24)
  const questions = [
    { question: "Which format?", tradeoff: "Cards use more space.", choices: [
      { label: "List", detail: "Scan rows", recommended: true }, { label: "Cards", detail: "Compare covers" },
    ] },
    { question: "Which fields?", multi: true, choices: [
      { label: "Title", detail: "Name each book" }, { label: "Author", detail: "Show the writer" },
    ] },
    { question: "Which heading?", suggestion: { text: "Reading shelf", why: "Short and clear" } },
    { question: "How should we sort?", suggestion: { text: "Newest first" } },
  ]
  const follow: PlanReply = { phase: "proof", text: "Check the result", questions: [
    { question: "Which screen size?" }, { question: "How many books?" },
  ] }
  const legacy: PlanReply = { phase: "proof", text: "One more detail", question: "Which sample?" }
  const mixed = "Format: List\nFields: Title, Author\nHeading: Reading shelf\nSort: Alphabetically"
  async function read<T extends PlanRequest>(me: Me, req: T): Promise<PlanResult<T>> {
    const receipt = await orders.brainstorm({ ...req, ticket: "private" }, me)
    return JSON.parse(receipt.brainstorm.output)
  }
  async function denied(me: Me, id: string) {
    await assert.rejects(read(me, { action: "get", id }), /unavailable/)
    assert.deepEqual(await read(me, { action: "list" }), [])
    assert.deepEqual(await read(me, { action: "resume" }), [])
    assert.deepEqual(await read(me, { action: "resume", include: "unfinished" }), [])
  }
  for (const [me, id, projects] of [[member, local, [a.id]], [owner, grand, [a.id, b.id]]] as const) {
    const group: PlanReply = {
      phase: "ideas", text: "Private alternatives",
      sources: [{ title: "Private notes", finding: "The shelf has twelve titles." }],
      questions: me.owner ? questions : questions.map(({ suggestion, ...decision }) => decision),
    }
    const title = "Private bookshelf " + me.id
    const file = save("media", { id: "file-" + me.id, name: "books.txt", type: "text/plain",
      size: 10, at: 1, by: me.id, ...(!me.owner && { project: a.id }) })
    const writes: string[] = []
    const stop = listen(change => writes.push(change.kind))
    const send = { action: "send" as const, id, projects: [...projects], version: 0, text: title }
    const get = () => read(me, { action: "get", id, project: projects.at(-1) })
    async function feeds(d: PlanDraft, status: string, pending?: { question: string; questionCount?: number }) {
      const row = { id, projects, updated: d.updated }
      assert.deepEqual(await read(me, { action: "resume" }), pending ? [{ ...row, ...pending }] : [])
      assert.deepEqual(await read(me, { action: "resume", include: "unfinished" }), [{ ...row, title, status, ...pending }])
    }
    const wait = Promise.withResolvers<PlanReply>()
    const busy = await planning({ ...send, media: [file.id] }, me, async () => ({
      ...await wait.promise, evidenceKeys: projects.map(() => "private-evidence"),
    }))
    await feeds(busy, "busy")
    wait.resolve(group)
    await Bun.sleep(1)
    const asked = await get()
    await feeds(asked, "question", { question: "Which format?", questionCount: 4 })
    const first = { text: title, media: [file.id], reply: group }
    assert.deepEqual(asked.turns, [first])
    assert(!("evidenceKeys" in asked))
    await denied(peer, id)
    await denied({ ...me, owner: !me.owner }, id)
    await assert.rejects(planning({ ...send, text: mixed }, me), /changed/)
    await assert.rejects(planning({ ...send, version: asked.version, text: "x".repeat(700_001) }, me), /too long/)
    assert.deepEqual(await get(), asked)

    const next = Promise.withResolvers<PlanReply>()
    const replying = await planning({ ...send, version: asked.version, text: mixed }, me, () => next.promise)
    await feeds(replying, "busy")
    next.resolve(follow)
    await Bun.sleep(1)
    const answered = await get()
    const history = [first, { text: mixed, reply: follow }]
    assert.deepEqual(answered.turns, history)
    await feeds(answered, "question", { question: "Which screen size?", questionCount: 2 })
    const list = await read(me, { action: "list" })
    assert.deepEqual(list.map(d => d.turns), [[{ text: title }]])
    assert.doesNotMatch(JSON.stringify(list), /questions|evidenceKeys|scopeKey|media|Alphabetically/)

    const last = { text: "390 px, twelve books" }
    await planning({ ...send, version: answered.version, ...last }, me, async () => ({ ...group, text: "x".repeat(850_001) }))
    await Bun.sleep(1)
    const failed = await get()
    assert(failed.error)
    assert.deepEqual(failed.turns, [...history, last])
    await feeds(failed, "retry")
    // Simulate a restart after saving the turn, before receiving its answer.
    drafts.set(id, { ...drafts.get(id)!, busy: true, error: undefined })
    const interrupted = await get()
    assert.match(interrupted.error ?? "", /interrupted/)
    await feeds(interrupted, "retry")
    await planning({ action: "retry", id, version: interrupted.version }, me, async () => legacy)
    await Bun.sleep(1)
    const restored = await get()
    assert.deepEqual(restored.turns, [...history, { ...last, reply: legacy }])
    await feeds(restored, "question", { question: "Which sample?" })

    const invalid: PlanReply = { ...group, phase: "review", proof: "Compare books",
      briefs: [{ project: a.id, title: "Shelf", goal: "Organize books", proof: "Inspect shelf", after: [] }] }
    await planning({ ...send, version: restored.version, text: "Use fiction" }, me, async () => invalid)
    await Bun.sleep(1)
    const recovery = await get()
    assert.deepEqual(recovery.turns.at(-1)?.reply, invalid)
    assert.equal(recovery.scopeKey, undefined)
    await assert.rejects(planning({ action: "start", id, version: recovery.version }, me))
    assert.deepEqual(await get(), recovery)
    stop()
    assert.deepEqual(writes, [])
    assert.doesNotMatch(JSON.stringify(docsFor(me)), /Private bookshelf|Which format|Alphabetically|private-evidence/)
    console.log(me.id, projects, "four decisions → mixed answer → two follow-ups → interrupted retry → legacy question, no shared writes")
  }
  savePeople(a.id, [peer.id], [], [], a.peopleRev ?? 0)
  await denied(member, local)
  save("project", { ...b, archived: Date.now() })
  await assert.rejects(read(owner, { action: "get", id: grand, project: a.id }), /unavailable/)
  assert.deepEqual(await read(owner, { action: "resume" }), [])
  assert.deepEqual(await read(owner, { action: "resume", include: "unfinished" }), [])
  assert.equal(all("quest").length + all("message").length, 0)
  console.log("Revoked membership and archived second workspace hide pending questions. No quests or chat messages.")
} finally {
  rmSync(dir, { recursive: true, force: true })
}
