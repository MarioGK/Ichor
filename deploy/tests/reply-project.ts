import assert from "node:assert/strict"
import type { Message } from "../../src/types.ts"
import type { OutboxItem } from "../../src/web/outbox.ts"
import { project, quests } from "../made-up.ts"

function storage() {
  const data = new Map<string, string>()
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value) },
    removeItem: (key: string) => { data.delete(key) },
    values: () => [...data.values()].join("\n"),
  }
}
const local = storage(), session = storage()
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: local })
Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: session })
const out = await import("../../src/web/outbox.ts")
const a = { ...quests[0]!, project: "north", id: "cedar", n: 1, notes: ["elm"] }
const b = { ...quests[0]!, project: "south", id: "poppy", n: 1, notes: ["ash"] }
const owner = "owner", member = "river"
const first = { quest: a.id, who: "Quest 1", text: "North" }
const second = { message: "ash", who: "God", text: "South" }
const input = { person: owner, chat: a.project, target: () => ({ project: a.project }), text: "Keep north", files: [], re: first }
const queue = (): OutboxItem[] => JSON.parse(local.getItem("ichor.outbox") ?? "[]")
const sent: object[] = []
out.attach(payload => { sent.push(payload); return true }, () => {})
try {
  out.onHello(owner)
  out.onClose()
  assert.ok(out.enqueue(input).ok)
  const id = queue()[0]!.id
  out.onHello(member)
  out.onGot(id)
  assert.equal(queue()[0]?.id, id, "A stale acknowledgment on another reader's connection must leave the original reply queued")
  out.onRefused(id, "old connection", false)
  assert.equal(queue()[0]?.wrong, undefined)
  assert.equal(sent.length, 0)
  out.onHello(owner)
  const expected = { order: "say", id, project: a.project, text: input.text, re: { quest: a.id } }
  assert.deepEqual(sent, [expected])
  out.onClose()
  assert.equal(out.enqueue({ ...input, target: () => ({ project: b.project }) }).ok, false)
  assert.ok(out.enqueue({ ...input, chat: b.project, target: () => ({ project: b.project }), text: "Keep south", re: second }).ok)
  const other = queue().find(m => m.id !== id)!.id
  assert.equal(out.queuedReply(owner, a.project, second.message), undefined)
  assert.equal(out.queuedReply(owner, b.project, second.message)?.id, other)
  out.onHello(owner)
  assert.deepEqual(sent, [expected, expected], "Reconnect retries the original message with the same id")
  out.onGot(id)
  out.onGot(id)
  out.onRefused(id, "late", false)
  assert.deepEqual(sent[2], { order: "say", id: other, project: b.project, text: "Keep south", re: { message: second.message } })
  out.onGot(other)
  out.onHello(owner)
  assert.equal(sent.length, 3)
  assert.deepEqual(queue(), [])
  local.setItem("ichor.outbox", JSON.stringify([{ ...input, id, at: 1, target: { project: b.project } }]))
  out.onHello(owner)
  assert.equal(sent.length, 3, "Conflicting stored destinations cannot replay")
  // IDs end in random bytes. Replay must preserve enqueue order even when the clock ties.
  const ids = ["f".repeat(24), "a".repeat(24)]
  local.setItem("ichor.outbox", JSON.stringify(ids.map(id => ({ ...input, id, at: 1, target: input.target() }))))
  out.onHello(owner)
  for (const id of ids) {
    assert.deepEqual(sent.at(-1), { ...expected, id }, "Equal timestamps must keep submission order")
    out.onGot(id)
  }
  const now = Date.now, write = local.setItem
  try {
    Date.now = () => 1000
    local.setItem = () => { throw new Error("No space") }
    assert.ok(out.enqueue(input).ok)
    const first = sent.at(-1) as { id: string }
    local.setItem = write
    assert.ok(out.enqueue({ ...input, text: "Second" }).ok)
    assert.equal(sent.at(-1), first, "Storage recovery cannot jump an in-flight message")
    out.onGot(first.id)
    const secondId = queue()[0]!.id
    assert.deepEqual(sent.at(-1), { ...expected, id: secondId, text: "Second" })
    out.onGot(secondId)

    // Quota can run out after the outgoing text fits, before its rejection does.
    assert.ok(out.enqueue(input).ok)
    const refused = queue()[0]!.id, count = sent.length
    local.setItem = () => { throw new Error("No space") }
    out.onRefused(refused, "Rejected", false)
    out.onClose()
    out.onHello(owner)
    assert.equal(sent.length, count, "Reconnect must not replay a permanently rejected wish")
    assert.ok(out.hasVolatile())
    assert.ok(out.enqueue({ ...input, text: "Unrelated" }).ok)
    const unrelated = sent.at(-1) as { id: string; text: string }
    assert.equal(unrelated.text, "Unrelated")
    out.onGot(unrelated.id)
    local.setItem = write
    out.onHello(owner)
    assert.equal(queue()[0]?.wrong, "Rejected")
    assert.equal(out.hasVolatile(), false)
    assert.ok(out.enqueue({ ...input, text: "Another" }).ok)
    local.setItem = () => { throw new Error("No space") }
    out.removeQueued(refused)
    out.onHello(owner)
    assert.equal((sent.at(-1) as { text: string }).text, "Another", "Deletion must survive a failed write")
    local.setItem = write
    out.onHello(owner)
    assert.equal(queue().length, 1)
    out.onGot(queue()[0]!.id)
    assert.equal(out.hasVolatile(), false)
  } finally {
    Date.now = now
    local.setItem = write
  }
} finally {
  out.onClose()
}

const { readerKey, saveReplyDraft, readReplyDraft } = await import("../../src/web/reply-draft.ts")
const q = await import("../../src/web/game/question.tsx")
const { beginAnswer, endAnswer } = await import("../../src/web/answer-session.ts")
const secret = "sk_test_" + "1234567890abcdef123456"
local.setItem("draft north", "Legacy")
local.setItem("reply north", JSON.stringify(first))
assert.deepEqual(readReplyDraft(a.project, owner, true), { text: "Legacy", re: first })
assert.equal(readReplyDraft(a.project, member, true).text, "")
assert.equal(readReplyDraft(a.project, owner, false).text, "")
local.setItem("reply north", JSON.stringify({ ...first, project: b.project }))
assert.equal(readReplyDraft(a.project, owner, true).text, "")
local.setItem("reply north", JSON.stringify(first))
const legacy = readerKey(a.project, member)
local.setItem(`draft ${legacy}`, "Member reply")
local.setItem(`reply ${legacy}`, JSON.stringify({ ...second, question: "version" }))
assert.deepEqual(readReplyDraft(a.project, member, false), { text: "Member reply", re: { ...second, question: "version", text: "" } })
saveReplyDraft(a.project, member, "")
assert.equal(readReplyDraft(a.project, member, false).text, "")
saveReplyDraft(a.project, owner, "Keep north", first)
saveReplyDraft(b.project, owner, "Keep south", second)
saveReplyDraft(a.project, member, "My reply", { ...second, message: "elm" })
assert.deepEqual(readReplyDraft(b.project, owner, false), { text: "Keep south", re: second })
assert.deepEqual(readReplyDraft(a.project, owner, false), { text: "Keep north", re: first })
assert.equal(readReplyDraft(a.project, member, false).text, "My reply")
saveReplyDraft(a.project, owner, "")
assert.equal(readReplyDraft(a.project, owner, true).text, "", "Sent draft cannot reappear from the legacy key")
saveReplyDraft(b.project, member, secret, { ...second, text: secret })
assert.ok(!local.values().includes(secret))

const { useLiveStore } = await import("../../src/web/live.ts")
const { createElement } = await import("react")
const { renderToStaticMarkup } = await import("react-dom/server")
const request = (id: string) => ({
  id, kind: "asked" as const, about: "other" as const, state: "open" as const,
  parts: [{ text: "Format?", choices: ["Print", "Digital"] }, { text: "Title?", choices: [] }],
})
const northAsk = request("hazel"), southAsk = request("lily")
function render(reader: string, quest: typeof a, question: ReturnType<typeof request>) {
  const me = { id: reader, name: reader, role: "owner" as const, email: "", at: 1 }
  useLiveStore.setState({ me, seen: true, snap: { ...useLiveStore.getState().snap, me, seen: true } })
  return renderToStaticMarkup(createElement(q.QuestionCard, { quest, question, onAnswer: () => true }))
}
const scoped = JSON.stringify([owner, "existing"])
session.setItem("ichor:qdraft:" + scoped, "Existing owner draft")
assert.equal(q.getQuestionDraft(q.questionDraftKey("existing", owner)), "Existing owner draft")
assert.equal(q.getQuestionDraft(q.questionDraftKey("existing", member)), "")
const north = readerKey(northAsk.id, owner), south = readerKey(southAsk.id, owner)
session.setItem("ichor:qdraft:hazel", "Legacy answer")
assert.equal(q.getQuestionDraft(north), "Legacy answer")
q.setStoredPicks(north, { 0: ["Print"] })
q.setQuestionPartDrafts(north, { 1: "North title", 2: secret })
q.setQuestionDraft(south, "South answer")
q.setQuestionPartDrafts(south, { 1: "South title" })
assert.match(render(owner, a, northAsk), /North title/)
assert.match(render(owner, b, southAsk), /South title/)
assert.doesNotMatch(render(member, a, northAsk), /North title/)
// Imported records can reuse a provider's question ID. Neither memory nor
// session fallback may follow it to another quest or workspace.
for (const other of [b, { ...b, project: a.project }]) {
  const parallel = render(owner, other, northAsk)
  assert.doesNotMatch(parallel, /North title|Legacy answer|aria-pressed="true"/)
}
assert.match(render(owner, a, northAsk), /North title/)
q.setQuestionDraft(readerKey("hazel", member), secret)
beginAnswer(north, {} as HTMLElement)
const old = useLiveStore.getState()
useLiveStore.setState({ quest: [b], snap: { ...old.snap, quest: [b] } })
q.clearQuestionDraft(north)
endAnswer(south)
assert.equal(q.getQuestionDraft(north), "Legacy answer")
assert.deepEqual(q.getStoredPicks(north), { 0: ["Print"] })
assert.deepEqual(q.getQuestionPartDrafts(north), { 1: "North title" })
assert.deepEqual(q.getStoredPicks(readerKey("hazel", member)), {})
assert.equal(q.getQuestionDraft(readerKey("hazel", member)), "")
assert.equal(q.getQuestionDraft(south), "South answer")
assert.ok(!session.values().includes(secret))
endAnswer(north)

// A tab can have session storage while durable writes fail. Simulate
// reopening its two questions in the reverse order, then clearing one.
const { scopedLocalKey } = await import("../../src/web/question-draft-scope.ts")
const scope = (quest: typeof a) => q.scopedQuestionDraftKey("shared", owner, quest.project, quest.id)
const homeKey = scope(a), awayKey = scope(b)
const writeLocal = local.setItem
try {
  local.setItem = () => { throw Error("Quota exceeded") }
  q.setStoredPicks(homeKey, { 0: ["Print"] })
  q.setStoredPicks(awayKey, { 0: ["Digital"] })
  scopedLocalKey.clear()
  assert.equal(scope(b), awayKey)
  assert.equal(scope(a), homeKey)
  q.clearQuestionDraft(homeKey)
  scopedLocalKey.clear()
  assert.equal(scope(b), awayKey, "The remaining session-only picks must stay reachable")
  assert.deepEqual(q.getStoredPicks(scope(b)), { 0: ["Digital"] })
  assert.deepEqual(q.getStoredPicks(scope(a)), {})
  q.clearQuestionDraft(awayKey)
} finally {
  local.setItem = writeLocal
}

const { messageProgress } = await import("../../src/web/game/chat/message-progress.ts")
const note: Message = { id: "elm", project: a.project, by: owner, from: "you", text: "North", at: 1,
  became: { kind: "quest", quest: a.id, also: [{ kind: "quest", quest: b.id }] } }
const progress = { project: { ...project, id: a.project }, messages: [note, note], quests: [b, a], outbox: [], questionIds: [] }
assert.deepEqual(messageProgress({ ...progress, person: owner }).map(row => row.quests.map(x => x.id)), [[a.id]])
assert.deepEqual(messageProgress({ ...progress, person: member }), [])
console.log("Two Q1s kept reader drafts, stale answers, choices, outcomes and reconnect targets separate.")
