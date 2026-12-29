/** An accepted scope edit is a receipt for its own note, even if the God supplied an inventory. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Message, Quest } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-steer-coverage-")
process.env.ICHOR_HOME = home
process.env.ICHOR_EMPTY = process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { all, get, save, remove } = await import("../../src/store.ts")
  const { wish, settleNotes, miss } = await import("../../src/god/notes.ts")
  const { applyStep } = await import("../../src/god/apply.ts")
  const { saveNoteGuards } = await import("../../src/god/saves.ts")
  const { post } = await import("../../src/quests.ts")
  const { projectRole, setProjectRole, removePerson } = await import("../../src/access.ts")
  const global = { id: "owner", owner: true, session: "" }
  const by = save("user", { id: "kim", name: "Kim", role: "guest", email: "kim@example.invalid", at: 1 }).id
  const workspace = save("project", {
    id: "garden", name: "Garden", branch: "main", url: "https://example.invalid/garden",
    members: [by], rule: "any", push: "ask", servers: [],
    models: { god: "", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" },
  })
  setProjectRole(global, workspace.id, by, "owner", 0)
  const p = get("project", workspace.id)!
  const role = () => projectRole({ id: by, owner: false }, p.id)
  assert.equal(role(), "owner")
  const q = post(p, { title: "Garden hours", goal: "Publish the garden schedule", by })
  const first = wish(p, { by, text: "Reopen the greenhouse at 09:00." })
  const quote = "reopen the greenhouse at 09:00 on weekdays"
  const m = wish(p, { by, text: `For the winter schedule, please ${quote} as agreed.` })
  const key = "hours"
  const coverage = { complete: true, items: [{ key, note: m.id, quote }] }
  const answer = {
    coverage, notes: [{ id: m.id, became: "steer", quest: q.n }],
    steer: [{ note: m.id, quest: q.n, do: "add", text: "Adjust winter hours" }],
  }
  const run = { thread: "hours", link: "", model: "", server: "", started: Date.now() }
  const read = (note = m) => get("message", note.id)!
  const turn = applyStep(p, [m], answer, run, false)
  const updated = get("quest", q.id)!
  const receipt = all("message").find(r => r.id.startsWith(`reply-${m.id}-`))!
  assert.equal(updated.better?.length, 1)
  assert.equal(updated.better![0]!.words, m.text)
  assert.deepEqual(updated.better![0]!.notes, [m.id])
  assert.ok(updated.words?.includes(m.text) && !updated.notes?.includes(m.id))
  assert.equal(turn.turn.done.steers?.[0]?.resultId, q.id)
  const current = read()
  console.log("Accepted scope edit", JSON.stringify({ role: role(), changes: updated.better!.length, left: turn.left.length,
    note: current.note, kind: current.became?.kind, receipt: receipt.text }))

  // Reconstruct a persisted pre-fix failure, including the same guard on every note in the turn.
  const pending = (note: Message, quote: string) => save("message", { ...note,
    coverage: { items: [{ key, quote, state: "pending", reason: "No quest proposed" }],
      started: run.started, remaining: [], unlisted: [] } })
  const pendingNotes = [pending(first, first.text), pending(m, quote)]
  saveNoteGuards(pendingNotes, turn.turn.done)
  for (let i = 0; i < 3; i++) miss(p, pendingNotes, "Unresolved outcome")
  const failed = save("message", JSON.parse(JSON.stringify(read())))
  const other = read(first)
  assert.equal(failed.state, "failed")
  assert.equal(failed.missed, 3)
  const counts = () => [all("message").length, all("quest").length, all("task").length]
  const before = counts()
  settleNotes(p)
  settleNotes(p)
  console.log("Two failed notes after settlement", JSON.stringify([read(first), read()].map(x =>
    ({ note: x.note, state: x.state, kind: x.became?.kind, pending: x.coverage?.items.length }))))
  assert.deepEqual(read(first), other, "An identical key and a copied receipt do not authorize another note")
  assert.equal(read().note, "done")
  assert.equal(read().state, undefined)
  assert.equal(read().coverage, undefined)
  assert.equal(read().became?.kind, "steer")
  assert.equal(read().quest, q.id)
  assert.deepEqual(counts(), before)
  assert.deepEqual(get("quest", q.id), updated)
  assert.equal(turn.left.length, 0)
  assert.equal(current.note, "done")
  assert.equal(current.became?.kind, "steer")
  assert.equal(current.coverage, undefined)
  assert.match(receipt.text, /1 reused/)
  assert.match(receipt.text, /No unresolved items/)

  const proposed = { coverage, notes: [{ id: m.id, became: "quest" }],
    quests: [{ notes: [m.id], items: [key], title: "Winter hours", goal: quote }] }
  const retry = save("message", { ...failed, missed: undefined, state: undefined, retrySeq: 1 })
  const applied = applyStep(p, [retry], proposed, { ...run, started: run.started + 1 }, false)
  assert.equal(applied.left.length, 0)
  assert.equal(read().became?.kind, "steer")
  assert.equal(read().quest, q.id)
  assert.equal(all("quest").length, 1)
  assert.deepEqual(get("quest", q.id), updated)
  console.log("An explicit retry with a duplicate proposal reused the original quest without a second edit.")

  // The quest write can outlive its guard. That is enough to avoid a second
  // write, but insufficient to silently resolve this request.
  const incomplete = save("message", { ...retry, done: undefined })
  const altered = { ...proposed, quests: [{ ...proposed.quests[0]!, title: "Seasonal notice", goal: "Announce opening times" }] }
  const heldRetry = applyStep(p, [incomplete], altered, { ...run, started: run.started + 2 }, false)
  assert.equal(heldRetry.left.length, 1)
  assert.equal(read().note, "open")
  assert.equal(all("quest").length, 1)
  assert.deepEqual(get("quest", q.id), updated)
  console.log("Interrupted receipt held for clarification with one quest and one edit.")

  const stale = structuredClone(retry)
  stale.coverage!.items[0]!.questId = q.id
  save("message", stale)
  const staleRetry = applyStep(p, [stale], proposed, { ...run, started: run.started + 3 }, false)
  assert.equal(staleRetry.left.length, 1)
  assert.equal(read().note, "open")
  assert.equal(all("quest").length, 1)
  console.log("An unconfirmed checkpoint link did not settle on retry.")

  let held = 0
  function hold(why: string, vary: (note: Message, quest: Quest) => void) {
    const note = structuredClone(failed), quest = structuredClone(updated)
    vary(note, quest)
    const priorNote = save("message", note)
    const priorQuest = save("quest", quest)
    const prior = counts()
    settleNotes(p)
    assert.equal(read(), priorNote, why)
    assert.equal(get("quest", q.id), priorQuest, why)
    assert.deepEqual(counts(), prior, why)
    held++
  }
  hold("no receipt", n => { n.done = undefined })
  hold("other note", n => { n.done!.steers![0]!.notes = [first.id] })
  hold("group receipt", n => { n.done!.steers![0]!.notes.push(first.id) })
  hold("duplicate receipt", n => { n.done!.steers!.push(n.done!.steers![0]!) })
  hold("different action", n => { n.done!.steers![0]!.do = "resume" })
  hold("stale number", n => { n.done!.steers![0]!.quest++ })
  hold("missing target", n => { n.done!.steers![0]!.questId = undefined })
  hold("missing result", n => { n.done!.steers![0]!.resultId = undefined })
  hold("similar receipt", n => { n.done!.steers![0]!.text += "!" })
  hold("other author", (_, t) => { t.by = "other" })
  hold("other editor", (_, t) => { t.better![0]!.by = "other" })
  hold("other source", (_, t) => { t.better![0]!.notes = [first.id] })
  hold("different change", (_, t) => { t.better![0]!.words += "!" })
  hold("older edit", (n, t) => { t.better![0]!.at = n.at - 1 })
  hold("absent original words", (_, t) => { t.words = [] })
  hold("stopped", (_, t) => { t.state = "stopped" })
  hold("foreign workspace", (_, t) => { t.project = "other" })
  hold("pending gap", n => { n.coverage!.remaining.push("Another request") })
  hold("unlisted work", n => { n.coverage!.unlisted = ["Another request"] })
  hold("several outcomes", n => { n.coverage!.items.push({ key: "other", quote: "winter", state: "pending" }) })
  hold("refused", n => { n.coverage!.items[0]!.state = "refused" })
  hold("old linkage", n => { n.coverage!.items[0]!.questId = q.id })
  hold("unverified quote", n => { n.coverage!.items[0]!.quote = first.text })
  hold("media", n => { n.media = ["missing"] })
  hold("private", n => { n.ownerOnly = true })
  for (const suffix of [" (hidden)", " password=example1234", " " + quote]) {
    hold("redacted, secret or repeated quote", (n, t) => {
      n.text += suffix
      n.done!.steers![0]!.text = t.better![0]!.words = n.text
      t.words = [n.text]
    })
  }
  const duplicate = save("quest", { ...updated, id: "duplicate", n: q.n + 1 })
  hold("multiple targets", () => {})
  remove("quest", duplicate.id)
  const conflicting = post(p, { title: "Greenhouse", goal: "Publish greenhouse hours", by })
  const ambiguous = wish(p, { by, text: "Publish the new greenhouse hours for Sunday." })
  const targets = [q.n, conflicting.n]
  const collision = applyStep(p, [ambiguous], {
    coverage: { complete: true, items: [{ key, note: ambiguous.id, quote: ambiguous.text }] },
    notes: targets.map(quest => ({ id: ambiguous.id, became: "steer", quest })),
    steer: targets.map(quest => ({ note: ambiguous.id, quest, do: "add", text: ambiguous.text })),
  }, { ...run, started: Date.now() }, false)
  assert.equal(collision.left.length, 1)
  assert.equal(read(ambiguous).note, "open")
  assert.equal(get("quest", q.id)?.better?.length, 1)
  assert.equal(get("quest", conflicting.id)?.better, undefined)
  console.log("A single outcome attributed to conflicting quests did not settle on the first target.")
  save("project", { ...p, archived: Date.now() })
  hold("archived", () => {})
  save("project", { ...p, archived: undefined })
  setProjectRole(global, p.id, by, "member", p.peopleRev!)
  assert.equal(role(), "member")
  hold("demoted", () => {})
  removePerson(global, p.id, by)
  assert.equal(role(), undefined)
  hold("removed", () => {})
  console.log(`${held} ambiguous, stale, private, unsafe or unauthorized cases stayed open without writes to quests or chat.`)
} finally {
  rmSync(home, { recursive: true, force: true })
}
