import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Message, Quest } from "../../src/types.ts"
import {
  attach, enqueue, hasVolatile, onClose, onGot, onHello, onRefused, removeQueued, type OutboxItem,
} from "../../src/web/outbox.ts"
import { project, quests } from "../made-up.ts"

const person = "writer"
const target = { project: project.id }
const text = "Same words"

// Observe the real outbox at its socket boundary, including changes without a storage write.
const { useSendingId } = await import("../../src/web/outbox.ts")
function Sending() { return useSendingId?.() ?? null }
const sending = () => renderToStaticMarkup(createElement(Sending))
const sent: string[] = []
attach(payload => { sent.push((payload as { id: string }).id); return true }, () => {})
onHello(person)
try {
  const input = { person, chat: project.id, target: () => target, text, files: [] }
  assert.ok(enqueue(input).ok)
  const id = sent[0]!
  assert.ok(id)
  assert.equal(sending(), id, "Chat must identify the message actually sent to the socket")
  onRefused(id, "busy", true)
  assert.equal(sending(), "")
  onHello(person)
  assert.equal(sending(), id)
  onClose()
  assert.equal(sending(), "")
  onHello("someone")
  assert.equal(sending(), "")
  onHello(person)
  assert.equal(sending(), id)
  onRefused(id, "refused", false)
  assert.equal(sending(), "")
  assert.ok(hasVolatile(), "Automatic updates must keep rejected messages without a stored copy")
  removeQueued(id)
  assert.equal(hasVolatile(), false)
  assert.ok(enqueue(input).ok)
  const next = sent.at(-1)!
  assert.equal(sending(), next)
  onGot(id)
  assert.equal(sending(), next)
  onGot(next)
  assert.equal(sending(), "")
  assert.ok(enqueue(input).ok)
  removeQueued(sent.at(-1)!)
  assert.equal(sending(), "")
} finally {
  onClose()
}

const { messageProgress } = await import("../../src/web/game/chat/message-progress.ts")
const first: OutboxItem = { id: "a", person, chat: project.id, target, text, at: 1 }
const second = { ...first, id: "b", at: 2 }
const note: Message = { id: first.id, project: project.id, from: "you", by: person, text, at: 3, note: "open" }
type Input = Parameters<typeof messageProgress>[0]
const rows = (over: Partial<Input>) => messageProgress({
  project: { ...project, reading: [] }, person, messages: [], quests: [], outbox: [], questionIds: [], ...over,
})
const stages = (over: Partial<Input>) => rows(over).map(r => [r.id, r.stage])

const outbox = [second, first, first]
assert.deepEqual(stages({ outbox }), [["a", "waiting"], ["b", "waiting"]])
assert.deepEqual(stages({ outbox: [{ ...second, at: first.at }, first] }), [["b", "waiting"], ["a", "waiting"]])
assert.deepEqual(stages({ outbox, sendingId: "a" }), [["a", "sending"], ["b", "waiting"]])
const refused = { ...first, wrong: "private transport details" }
assert.deepEqual(stages({ outbox: [refused, second], sendingId: "b" }), [["a", "failed"], ["b", "sending"]])
assert.doesNotMatch(rows({ outbox: [refused] })[0]!.reason!, /private/)
const reading = { ...project, reading: ["a"] }
const confirmed = { messages: [note, note], project: reading }
const overlap = rows({ ...confirmed, outbox: [refused], sendingId: "a" })
assert.deepEqual(overlap, rows(confirmed))
assert.equal(overlap[0]!.queued, undefined)
assert.deepEqual(stages({ ...confirmed, outbox }), [["b", "waiting"], ["a", "processing"]])
assert.deepEqual(stages({ outbox: [second] }), [["b", "waiting"]])
assert.deepEqual(stages({ messages: [note] }), [["a", "waiting"]])
assert.deepEqual(stages({ messages: [{ ...note, state: "failed" }] }), [["a", "failed"]])
assert.deepEqual(stages({ ...confirmed, messages: [{ ...note, retrySeq: 1 }] }), [["a", "processing"]])

const answer = { kind: "answer" as const, replyId: "reply" }
const done: Message = { ...note, note: "done", became: answer }
const reply: Message = { id: answer.replyId, project: project.id, from: "god", text: "Which?", asks: true, at: 4 }
const asking = { messages: [done, reply], questionIds: [reply.id] }
assert.deepEqual(stages(asking), [["a", "clarification"]])
assert.equal(rows(asking)[0]!.reply, reply)
assert.deepEqual(stages({ messages: asking.messages }), [["a", "answered"]])
assert.deepEqual(stages({ ...asking, messages: [{ ...done, became: { kind: "answer" } }, reply] }), [["a", "answered"]])
assert.deepEqual(rows({ messages: [{ ...done, became: undefined }] }), [])
for (const hidden of [{ project: "away" }, { to: "someone" }, { other: "away" }, { todoOnly: true }]) {
  const row = rows({ ...asking, messages: [done, { ...reply, ...hidden }] })[0]!
  assert.equal(row.stage, "answered")
  assert.equal(row.reply, undefined)
}

function quest(id: string, notes?: string[]): Quest {
  return { ...quests[0]!, project: project.id, id, notes }
}
const one = quest("one", ["a"])
const two = quest("two")
const three = quest("three", ["a", "a"])
const foreign = { ...quest("foreign", ["a"]), project: "away" }
const converted: Message = { ...done, became: { kind: "quest", quest: one.id, also: [
  { kind: "quest", quest: two.id }, { kind: "steer", quest: one.id },
  { kind: "quest", quest: foreign.id }, { kind: "quest", quest: "missing" },
] } }
const snapshot = { messages: [converted], quests: [three, foreign, two, one] }
const replay = rows(structuredClone(snapshot))
assert.deepEqual(rows({ ...snapshot, outbox: [first], project: reading }), replay)
assert.deepEqual(replay.map(r => [r.stage, r.quests.map(q => q.id)]), [["created", ["one", "two", "three"]]])
assert.deepEqual(stages({ outbox: [first], quests: [one] }), [["a", "created"]])
assert.deepEqual(stages({ messages: [note], quests: [one] }), [["a", "created"]])
for (const [kind, stage] of [["steer", "updated"], ["same", "matched"], ["answer", "answered"], ["dropped", "dropped"]] as const) {
  const message = { ...done, became: { kind, quest: one.id } }
  const row = rows({ messages: [message], quests: [one] })[0]!
  assert.equal(row.stage, stage)
  assert.deepEqual(row.quests, [one])
}

const dropped = (why: string) => rows({ messages: [{ ...done, became: { kind: "dropped", why } }] })[0]!
assert.equal(dropped("Already covered").reason, "Already covered", "Progress must explain why a message was dropped")
assert.doesNotMatch(dropped("Already covered token=secret1234").reason!, /secret1234/)

// History is optional. Verify the links and redaction independently of the active-only chat list.
const { MessageProgressList } = await import("../../src/web/game/chat/message-progress.tsx")
const recent = renderToStaticMarkup(createElement(MessageProgressList, {
  project, projects: [project], open: true, guest: false, person, showRecent: true, onEdit() {},
  rows: [
    { ...replay[0]!, id: "created", at: 4 },
    { ...rows({ messages: [done, reply] })[0]!, id: "answered", at: 3 },
    { ...dropped("Already covered token=secret1234"), id: "dropped", at: 2 },
    { ...dropped("Outside the latest three"), id: "older", at: 1 },
  ],
}))
assert.match(recent, /Recent \(3\)/)
assert.match(recent, /Already covered/)
assert.doesNotMatch(recent, /secret1234|Outside the latest three/)
for (const path of ["quest/one", "quest/two", "chat/reply"]) assert.ok(recent.includes(`href="#w/${project.id}/${path}"`), path)

const history = Array.from({ length: 8 }, (_, at) => ({ ...done, id: String(at), at }))
assert.deepEqual(stages({ messages: [...history, note], outbox: [second] }), [
  ["b", "waiting"], ["a", "waiting"], ["7", "answered"], ["6", "answered"], ["5", "answered"],
])
assert.deepEqual(rows({ person: undefined, messages: [note], outbox }), [])
assert.deepEqual(rows({ outbox: [{ ...first, person: "someone" }, { ...second, target: { project: "away" } }] }), [])
for (const patch of [{ by: undefined }, { by: "someone" }, { project: "away" }, { habit: "routine" },
  { todo: { id: "auto", why: "time" as const } }, { wake: { quest: "one", n: 1 } }, { other: "away" }, { back: true }, { hops: 1 }]) {
  assert.deepEqual(rows({ messages: [{ ...note, ...patch }], outbox: [first] }), [])
}
const file = { ...first, text: "", media: ["private-id"] }
const cite = { ...second, text: "", cites: [{ key: "private", where: "private path", text: "private passage" }] }
assert.deepEqual(rows({ outbox: [file, cite] }).map(r => r.preview), ["Attachment", "Citation"])
assert.doesNotMatch(rows({ messages: [{ ...note, text: "token=secret1234" }] })[0]!.preview, /secret1234/)
// The preview boundary must keep both halves of a supplementary character or neither.
const prefix = "a".repeat(118)
assert.equal(rows({ outbox: [{ ...first, text: prefix + "𠮷野東京" }] })[0]!.preview, prefix + "…")
assert.equal(rows({ messages: [{ ...note, text: prefix + "𠮷" }] })[0]!.preview, prefix + "𠮷")

console.log("Message progress, replay, privacy and outbox transitions passed")
