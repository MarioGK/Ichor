import assert from "node:assert/strict"
import { inboxPrioritySave } from "../../src/web/game/inbox-priority-save.ts"
import type { Answer } from "../../src/web/live.ts"

const calls: { name: string; body: object; resolve: (answer: Answer) => void; reject: () => void }[] = []
const timers = new Set<() => void>()
const initial = Object.freeze({ river: 1 } as const)
const { choose, sync, snapshot, dispose } = inboxPrioritySave(initial, true, () => {},
  (name, body = {}) => new Promise<Answer>((resolve, reject) => {
    calls.push({ name, body, resolve, reject: () => reject(new Error("send failed")) })
  }),
  expire => {
    timers.add(expire)
    return () => { timers.delete(expire) }
  },
)

choose("books", 0)
choose("river", 1)
assert.equal(calls.length, 0)
choose("books", 2)
choose("books", 2)
choose("books", 1)
choose("river", 0)
assert.deepEqual(calls.map(({ name, body }) => [name, body]), [
  ["inbox.priority", { project: "books", priority: 2 }],
  ["inbox.priority", { project: "river", priority: 0 }],
])
assert.deepEqual([...snapshot().pending], ["books", "river"])
calls[0]!.resolve({ ok: true })
await Promise.resolve()
sync({ books: 1 }, true) // Another device set High. River reset arrived before its reply.
choose("books", 2)
choose("river", 2)
assert.equal(calls.length, 2)
assert.deepEqual([...snapshot().pending], ["books", "river"])
calls[1]!.resolve({ ok: true })
await Promise.resolve()
assert.deepEqual([...snapshot().pending], ["books"])
sync({ books: 2 }, true)
assert.equal(snapshot().pending.size, 0)
assert.equal(timers.size, 0)
choose("books", 2)
assert.equal(calls.length, 2)

choose("books", 0)
calls[2]!.resolve({ ok: false, why: "Refused" })
await Promise.resolve()
assert.equal(snapshot().errors.get("books"), "Refused")
choose("books", 0)
assert.equal(snapshot().errors.size, 0)
calls[3]!.reject()
await Promise.resolve()
assert.ok(snapshot().errors.get("books"))
choose("books", 0)
calls[4]!.resolve({ ok: true })
await Promise.resolve()
assert.equal(timers.size, 1)
for (const expire of timers) expire()
assert.equal(snapshot().pending.size, 0)
assert.ok(snapshot().errors.get("books"))
sync({}, true) // Late confirmation clears the timeout notice.
assert.equal(snapshot().errors.size, 0)

choose("river", 1)
sync({}, false)
assert.equal(snapshot().pending.size, 0)
assert.ok(snapshot().errors.get("river"))
choose("books", 1)
assert.ok(snapshot().errors.get("books"))
sync({}, true)
assert.equal(calls.length, 6) // No offline send or automatic replay.
choose("river", 2)
calls[5]!.resolve({ ok: false, why: "Old failure" })
await Promise.resolve()
assert.deepEqual([...snapshot().pending], ["river"])
assert.deepEqual([...snapshot().errors.keys()], ["books"])
calls[6]!.resolve({ ok: false, why: "Ichor does not answer.", offline: true })
await Promise.resolve()
assert.ok(snapshot().errors.get("river"))
choose("river", 2)
calls[7]!.resolve({ ok: true })
await Promise.resolve()
sync({ river: 2 }, true)
assert.equal(snapshot().pending.size, 0)
assert.deepEqual([...snapshot().errors.keys()], ["books"])
dispose()
assert.equal(timers.size, 0)
console.log("Inbox priorities: independent saves, live confirmation, reset, failures, disconnect and retry")
