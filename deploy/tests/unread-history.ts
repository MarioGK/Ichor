import assert from "node:assert/strict"
import { historyStart, REACH_MAX } from "../../src/chat-history.ts"
import { chatMark, firstNew, type SeenEntry } from "../../src/web/seen.ts"
import { UnreadHistory, unreadLook, unreadSince } from "../../src/web/game/chat/unread-history.ts"

const reader = { id: "a", role: "member", looked: { "w:p": 10, "w:q": 30 } } as const
const other = { id: "b", role: "member", looked: { "w:p": 11 } } as const
const users = [reader, other]
const mark = chatMark(reader, users, "w:p")!
assert.equal(mark, 10)
assert.equal(chatMark(other, users, "w:p"), 11)
assert.equal(chatMark(reader, users, "w:q"), 30)
const entries: SeenEntry[] = [
  { key: "old", at: 10, message: { from: "god" } },
  { key: "mine", at: 11, message: { from: "you", by: "a" } },
  { key: "todo", at: 11, message: { from: "god", todos: [{ what: "done", text: "ok" }] } },
  { key: "first", at: 11, message: { from: "you", by: "b" } },
  { key: "quest-x", at: 11, quest: { id: "x" } },
  { key: "bottom", at: 10300, message: { from: "god" } },
]
const unseen = firstNew(entries, mark, reader, users)
assert.deepEqual(unseen.entries.map(e => e.key), ["first", "quest-x", "bottom"])
assert.equal(firstNew(entries, chatMark(other, users, "w:p"), other, users).firstKey, "bottom")
assert.equal(firstNew(entries, undefined, reader, users).count, 0)
assert.equal(unreadSince(10, 100), 99)
assert.equal(unreadSince(100, 100), 100)
const history = new UnreadHistory()
assert.equal(history.status(unreadSince(undefined, 100), 10001, true), "ready")
assert.equal(history.status(10, 10001, false), "ready")
assert.equal(history.status(99, 99, true), "ready")
assert.equal(history.status(99, 100, true), "pending")

// Supplemental links do not move the contiguous 300-message boundary.
const message = (at: number) => ({ id: String(at), project: "p", at, text: "fixture", from: "god" as const })
const recent = Array.from({ length: 300 }, (_, i) => message(10001 + i))
let before = historyStart([message(5), ...recent]).p!
assert.equal(before, 10001)
const bottom = new Set(["bottom"])
for (const next of [5002, 3]) {
  const state = history.status(mark, before, true)
  assert.equal(state, "pending")
  for (const end of [false, true]) assert.equal(unreadLook(state, entries.slice(-1), bottom, end), undefined)
  const page = history.start("p", mark, before)
  const reply = { ...page, count: REACH_MAX }
  assert.equal(history.accepts({ ...reply, to: "linked" }), false)
  assert.equal(history.accepts({ ...reply, token: undefined }), false, "quest jump with identical since")
  assert.equal(history.accepts({ ...reply, key: "q" }), false)
  assert.equal(history.accepts(reply), true)
  assert.equal(history.status(mark, before, true), "pending", "reply before live flush")
  assert.equal(before - next + 1, REACH_MAX, "since includes the cursor timestamp")
  assert.equal(history.finish(page, next, reply.count), true)
  before = next
}
const ready = history.status(mark, before, true)
assert.equal(ready, "ready")
assert.equal(unreadLook(ready, unseen.entries, bottom, false), undefined)
assert.equal(unreadLook(ready, unseen.entries, new Set(["first"]), false), undefined)
assert.equal(unreadLook(ready, unseen.entries, new Set(["first", "quest-x"]), false), 11)
assert.equal(unreadLook(ready, unseen.entries, bottom, true), 10300)
console.log("p: 10001 -> 5002 -> 3, first + quest-x at 11, bottom alone sends no look, intentional end 10300")

for (const [next, count] of [[100, 0], [20, 81]] as const) {
  const page = history.start("p", mark, 100)
  history.finish(page, next, count)
  assert.equal(history.status(mark, next, true), "ready", "exhausted since range")
  assert.equal(history.status(1, next, true), "pending", "changed boundary")
}
for (const count of [undefined, REACH_MAX, 2]) {
  const page = history.start("p", mark, 100)
  assert.equal(history.finish(page, 100, count), true)
  const failed = history.status(mark, 100, true)
  assert.equal(failed, "failed", "loss, timeout or no progress")
  assert.equal(unreadLook(failed, entries.slice(-1), bottom, true), undefined)
  history.retry()
  assert.equal(history.status(mark, 100, true), "pending")
  const retry = history.start("p", mark, 100)
  assert.equal(history.accepts({ ...page, count: 0 }), false)
  assert.equal(history.finish(page, 1, 0), false)
  assert.equal(history.status(mark, 100, true), "pending")
  assert.equal(history.finish(retry, 8, 93), true)
  assert.equal(history.status(mark, 8, true), "ready")
}
const old = history.start("p", mark, 100)
history.cancel(old)
const reconnected = new UnreadHistory()
reconnected.start("p", mark, 100)
assert.equal(reconnected.accepts({ ...old, count: 0 }), false)
assert.equal(history.finish(old, 1, 0), false)
assert.equal(reconnected.status(mark, 100, true), "pending")
console.log("empty and short pages resolve, stalled and lost pages require retry, stale replies cannot resolve another visit")
