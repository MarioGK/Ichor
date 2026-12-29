/** A failed request may be matched by its author or an operator, never by a model or a stale reference. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { Me } from "../../src/auth.ts"
import type { Note } from "../../src/god/shared.ts"
import type { Project, Quest } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-pending-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_DEV = process.env.ICHOR_TEST = process.env.ICHOR_EMPTY = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
delete process.env.ICHOR_OWNER
try {
  const { all, get, save, remove, newId } = await import("../../src/store.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { live } = await import("../../src/auth.ts")
  const { ownerWish, testOwnerSession } = await import("../owner-fixture.ts")
  const { setProjectRole, removePerson } = await import("../../src/access.ts")
  const { allow } = await import("../../src/allow.ts")
  const { orders: retry } = await import("../../src/orders/note-retry.ts")
  const { orders: chat } = await import("../../src/orders/say.ts")
  const { applyStep } = await import("../../src/god/apply.ts")
  const { miss, settleNotes } = await import("../../src/god/notes.ts")
  const { nextFreshNote } = await import("../../src/god/shared.ts")
  const { revokeReceipt } = await import("../../src/owner-action.ts")
  const { post } = await import("../../src/quests.ts")
  const { openNeeds } = await import("../../src/needs.ts")
  const admin = testOwnerSession()
  const sessions = privateTable<{ hash: string; user: string; email: string; via: string; until: number }>("sessions")
  function signIn(id: string) {
    const hash = newId(), email = id + "@example.invalid"
    save("user", { id, name: id, role: "guest", email, at: 1 })
    sessions.set(hash, { hash, user: id, email, via: "ts", until: Date.now() + 60_000 })
    return live(hash)!
  }
  const author = signIn("kim"), other = signIn("lee")
  const project = "store"
  save("project", { id: project, name: "Store", branch: "main", url: "https://example.invalid/store", rule: "any", push: "ask",
    servers: [], members: [author.id, other.id], models: { god: "", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" } })
  setProjectRole(admin, project, author.id, "owner", 0)
  setProjectRole(admin, project, other.id, "owner", 1)
  const workspace = () => get("project", project)!
  const p = workspace()
  const read = (id: string) => get("message", id)!
  const send = async (text: string) => {
    const id = newId()
    await chat.say({ project, id, text }, author)
    return read(id)
  }
  const request = "Entregas do jardim pode voltar para as 19:00"
  const change = "entregas do jardim em produção pode alterar o horário de entrega das 19:30 para as 19:00"
  const key = "delivery-time"
  const q = post(p, { by: author.id, title: "Opening hours", goal: "Keep ordering and delivery hours in sync" })
  const first = save("message", { ...await send(request), at: Date.now() - 1_000 })
  const run = () => ({ started: Date.now(), thread: "store", server: "", link: "", model: "" })
  const pending = { coverage: { complete: true, items: [{ note: first.id, key, quote: request }] } }
  const fail = (answer: typeof pending) => {
    for (let i = 0; i < 3; i++) {
      const result = applyStep(p, [read(first.id)], answer, run(), false)
      assert.equal(result.left.length, 1)
      miss(p, result.left, "Pending item")
    }
    const current = read(first.id)
    assert.equal(current.state, "failed")
    assert.equal(current.coverage!.items[0]!.reason, "No quest proposed")
  }
  fail(pending)
  const second = await send(change)
  const edit = applyStep(p, [second], {
    notes: [{ id: second.id, became: "steer", quest: q.n }],
    steer: [{ quest: q.n, note: second.id, do: "add", text: change }],
    coverage: { complete: true, items: [{ note: second.id, key, quote: change }] },
  }, run(), false)
  assert.equal(edit.left.length, 0)
  const evidence = save("message", { ...read(second.id), done: edit.turn.done })
  const target = save("quest", { ...get("quest", q.id)!, state: "judging", judge: run() })
  assert.equal(evidence.became?.kind, "steer")
  assert.deepEqual(target.better?.[0]?.notes, [second.id])
  const invoke = (actor: Me, payload: Record<string, unknown>) => {
    if (!actor.owner) allow(actor, "note.retry", payload)
    return retry["note.retry"](payload, actor)
  }
  const fields = { project, id: first.id, retrySeq: 0 }
  invoke(author, fields)
  const sameAs = { quest: q.id, n: q.n, note: second.id, key, request, change, subject: "entregas do jardim", outcome: "para as 19:00" }
  const proposed = { ...pending, sameAs, notes: [{ id: first.id, became: "same", quest: q.n }],
    steer: [{ do: "add", quest: q.n, note: first.id, text: change }] }
  fail(proposed)
  settleNotes(p)
  const failed = read(first.id)
  assert.equal(failed.note, "open")
  assert.equal(failed.retrySeq, 1)
  assert.equal(get("quest", q.id), target)
  console.log("Unverified model claim and ordinary retry left the original request pending after three attempts.")
  const inbox = (m: Note, member?: string) => openNeeds({ projects: [p], quests: [], users: [], messages: [m], member })
  assert.equal(inbox(failed).length, 0, "A pending technical match is not a decision for the operator")
  assert.equal(inbox(failed, author.id).length, 0, "The author has nothing to answer")
  assert.equal(inbox({ ...failed, coverage: undefined, awaitingLink: true }, author.id).length, 0)
  assert.equal(inbox({ ...failed, coverage: undefined }).length, 1, "An unrelated failure stays visible")
  assert.equal(inbox({ ...failed, coverage: { ...failed.coverage!, remaining: ["missing details"] } }).length, 1)
  assert.equal(inbox({ ...failed, coverage: { ...failed.coverage!, items: [...failed.coverage!.items, ...failed.coverage!.items] } }).length, 1)
  console.log("Technical match absent from both Inboxes. Unresolved or mixed requests still visible.")
  const payload = { ...fields, retrySeq: 1, sameAs }
  const before = () => structuredClone([all("quest"), all("task"), all("message"), all("todo"), all("project")])
  const stable = () => structuredClone([all("quest"), all("task"), all("message").filter(m => m.id !== first.id), all("todo"), all("project")])
  const link = (actor: Me) => {
    const old = stable()
    invoke(actor, payload)
    const linked = read(first.id)
    assert.equal(linked.note, "done")
    assert.equal(linked.became?.kind, "same")
    assert.equal(linked.quest, q.id)
    assert.equal(linked.became?.quest, q.id)
    assert.equal(linked.by, author.id)
    assert.equal(linked.text, request)
    assert.equal(linked.state, undefined)
    assert.equal(linked.coverage, undefined)
    assert.deepEqual(stable(), old)
    settleNotes(p)
    assert.equal(read(first.id), linked)
    assert.throws(() => invoke(actor, payload))
    assert.equal(read(first.id), linked)
    console.log("Confirmed by", actor.owner ? "operator" : "author", JSON.stringify({
      status: linked.became?.kind, generation: linked.retrySeq, quests: all("quest").length,
      edits: target.better!.length, state: get("quest", q.id)!.state, duplicate: "refused",
    }))
    save("message", failed)
  }
  link(admin)
  link(author)
  let refusals = 0
  function refuse(why: string, vary?: (data: { source: Note; edit: Note; quest: Quest; workspace: Project; order: typeof payload }) => void, actor = admin) {
    const fixture = structuredClone({ source: failed, edit: evidence, quest: target, workspace: p, order: payload })
    vary?.(fixture)
    save("message", fixture.source)
    save("message", fixture.edit)
    save("quest", fixture.quest)
    save("project", fixture.workspace)
    const had = before()
    assert.throws(() => invoke(actor, fixture.order), why)
    assert.deepEqual(before(), had, why)
    refusals++
  }
  refuse("different owner", undefined, other)
  refuse("stale session", undefined, { ...admin, session: "" })
  refuse("read-only visitor", undefined, { ...admin, trying: true })
  refuse("archived", x => { x.workspace.archived = Date.now() })
  refuse("being read", x => { x.workspace.reading = [x.source.id] })
  refuse("old retry", x => { x.order.retrySeq-- })
  refuse("wrong actor", x => { x.edit.by = other.id })
  refuse("another quest author", x => { x.quest.by = other.id })
  refuse("wrong edit actor", x => { x.quest.better![0]!.by = other.id })
  refuse("other project", x => { x.quest.project = "unavailable" })
  refuse("pre-existing link", x => { x.source.quest = q.id })
  refuse("note reference", x => { x.order.sameAs.note = first.id })
  refuse("quest reference", x => { x.order.sameAs.quest = "another" })
  refuse("quest number", x => { x.order.sameAs.n++ })
  refuse("different saved target", x => { x.edit.done!.steers![0]!.resultId = "another" })
  refuse("missing guard", x => { x.edit.done = undefined })
  refuse("wrong saved actor", x => { x.quest.better![0]!.notes = [first.id] })
  refuse("multiple sources", x => { x.quest.better![0]!.notes!.push(first.id) })
  refuse("wrong source key", x => { x.order.sameAs.key += "!" })
  refuse("different request", x => { x.order.sameAs.request += "!" })
  refuse("different saved words", x => { x.order.sameAs.change += "!" })
  refuse("unrelated wish", x => {
    x.order.sameAs.request = x.source.text = x.source.coverage!.items[0]!.quote = "Mudar as entregas das flores para as 19:00"
  })
  refuse("later time", x => {
    x.order.sameAs.request = x.source.text = x.source.coverage!.items[0]!.quote = request + "0"
  })
  refuse("partial number", x => { x.order.sameAs.outcome = "para as 19" })
  refuse("unknown field", x => { Object.assign(x.order.sameAs, { push: true }) })
  refuse("no outcome", x => { x.order.sameAs.outcome = "" })
  refuse("private source", x => { x.source.ownerOnly = true })
  refuse("inferred sender", x => { x.source.inferredSender = true })
  refuse("attachment", x => { x.edit.media = ["photo"] })
  refuse("failed voice", x => { x.source.soundFailed = true })
  refuse("directed reply", x => { x.source.projectAnswerTo = "someone" })
  refuse("multiple requests", x => { x.source.coverage!.items.push({ key: "other", quote: "jardim", state: "pending" }) })
  refuse("unlisted", x => { x.source.coverage!.remaining.push("missing request") })
  refuse("stale checkpoint", x => { x.source.coverage!.items[0]!.questId = q.id })
  refuse("paused", x => { x.quest.state = "paused" })
  refuse("approval", x => { x.quest.state = "push?" })
  refuse("undo", x => { x.quest.undo = {} as NonNullable<Quest["undo"]> })
  refuse("awaiting rollback", x => { x.quest.backWanted = true })
  refuse("stopped", x => { x.quest.state = "stopped" })
  refuse("joined", x => { x.quest.joined = 12 })
  refuse("unverified change", x => { x.quest.better![0]!.text += "!" })
  refuse("replaced goal", x => { x.quest.goal = "Different request" })
  refuse("missing original words", x => { x.quest.words = [] })
  refuse("stale edit", x => { x.quest.better![0]!.at = first.at - 1 })
  refuse("owner question", x => { x.quest.questions = [{ state: "open" }] as Quest["questions"] })
  const revoked = ownerWish(p, { by: admin.id, text: change })
  assert.ok(revoked.ownerAction)
  revokeReceipt(revoked.ownerAction)
  refuse("invalid receipt", x => { x.edit.ownerAction = revoked.ownerAction })
  save("message", evidence)
  remove("quest", q.id)
  const prev = before()
  assert.throws(() => invoke(admin, payload))
  assert.deepEqual(before(), prev)
  setProjectRole(admin, project, author.id, "member", workspace().peopleRev!)
  refuse("demoted")
  removePerson(admin, project, author.id)
  refuse("removed")
  console.log(refusals + " invalid confirmations refused without writes. Missing quest also refused.")

  // Exercise complete, real server receipts from ordinary future wishes. No
  // fabricated model guard or operator confirmation participates here.
  async function repeated(text: string, mode: "active" | "revoked" | "ambiguous" | "expired") {
    const base = post(workspace(), { title: "Calendar " + mode, goal: "Plan the season", by: admin.id })
    const source = ownerWish(workspace(), { text })
    const item = { coverage: { complete: true, items: [{ note: source.id, key: "hours", quote: text }] } }
    for (let i = 0; i < 2; i++) {
      const result = applyStep(workspace(), [read(source.id)], item, run(), false)
      miss(workspace(), result.left, result.missWhy!)
    }
    const current = read(source.id)
    assert.equal(current.state, "failed")
    assert.equal(current.missed, 2)
    assert.equal(nextFreshNote(workspace(), [current]), undefined)
    const replies = all("message").filter(m => m.id.startsWith("reply-" + source.id + "-"))
    assert.ok(replies.length > 0 && replies.every(m => !m.asks && !/Try again|say it again/i.test(m.text)))
    const updated = ownerWish(workspace(), { text, at: source.at + 1 })
    const applied = applyStep(workspace(), [updated], {
      notes: [{ id: updated.id, became: "steer", quest: base.n }],
      steer: [{ quest: base.n, note: updated.id, do: "add", text }],
      coverage: { complete: true, items: [{ key: "hours", note: updated.id, quote: text }] },
    }, run(), false)
    assert.equal(applied.left.length, 0)
    const actual = read(updated.id)
    assert.equal(actual.done?.steers?.[0]?.resultId, base.id)
    const active = save("quest", { ...get("quest", base.id)!, state: "judging", judge: run() })
    if (mode === "revoked") revokeReceipt(actual.ownerAction!)
    if (mode === "expired") revokeReceipt(source.ownerAction!)
    if (mode === "ambiguous") save("quest", { ...active, id: newId(), n: active.n + 1 })
    if (mode === "active") {
      invoke(admin, { ...fields, id: current.id })
      save("project", { ...workspace(), reading: [source.id] })
    }
    const old = read(source.id)
    const activeQuests = structuredClone(all("quest"))
    settleNotes(workspace())
    settleNotes(workspace())
    const linked = read(source.id)
    if (mode === "active") {
      assert.equal(linked.note, "done")
      assert.equal(linked.became?.kind, "same")
      assert.equal(linked.quest, base.id)
      assert.equal(linked.coverage, undefined)
      assert.equal(linked.state, undefined)
      const stale = { ...item, notes: [{ id: source.id, became: "quest" }],
        quests: [{ title: "Replayed request", goal: text, notes: [source.id], items: ["hours"] }] }
      applyStep(workspace(), [old], stale, run(), false)
      assert.equal(read(source.id), linked)
      save("project", { ...workspace(), reading: undefined })
    } else assert.equal(linked, old)
    assert.deepEqual(all("quest"), activeQuests)
    console.log("Automatic confirmation", mode, linked.note, "with no quest mutations.")
  }
  await repeated("Publish the opening hours for June.", "active")
  await repeated("Publish the opening hours for July.", "revoked")
  await repeated("Publish the opening hours for August.", "expired")
  await repeated("Publish the opening hours for September.", "ambiguous")
} finally {
  rmSync(home, { recursive: true, force: true })
}
