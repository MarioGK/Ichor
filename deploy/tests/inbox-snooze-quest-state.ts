import assert from "node:assert/strict"
import type { InboxSnooze } from "../../src/inbox-snooze.ts"
import type { Need } from "../../src/needs.ts"
import type { Answer } from "../../src/web/live.ts"

// Exercise the real account reducer and socket retirement without opening a connection.
const sockets: Socket[] = []
class Socket {
  readyState = 1
  onclose?: () => void
  onmessage?: (event: { data: string }) => void
  constructor() { sockets.push(this) }
  send() {}
  close() { this.readyState = 3; this.onclose?.() }
  receive(data: object) { this.onmessage?.({ data: JSON.stringify(data) }) }
}
const events = new EventTarget()
Object.assign(globalThis, {
  window: globalThis, document: Object.assign(new EventTarget(), { hidden: false, documentElement: { dataset: {} } }),
  WebSocket: Socket, location: { protocol: "https:", host: "ichor.invalid", hash: "" },
  addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
})
const { liveSnapshot, retryConnection } = await import("../../src/web/live.ts")
const { inboxSnoozeSave } = await import("../../src/web/game/inbox-snooze-save.ts")
const { splitSnoozes, watchSnoozes } = await import("../../src/web/game/inbox-snooze-state.ts")

const q = Object.freeze<Need>({
  key: "launch:question:first", project: "bay", quest: "launch", question: "first", kind: "question",
  title: "#7", body: "Which layout?", at: 10, url: "/#inbox/first", answers: [],
})
const twin = { ...q, project: "port" }
const decision: Need = { ...q, kind: "ready", key: "launch:ready" }
const trigger = { kind: "quest", questId: "proof-7" } as const
const linked = { project: "bay", key: q.key, at: q.at, trigger }
const timed: InboxSnooze = { ...linked, project: "port", trigger: { kind: "time", until: 150 } }
const mixed = [linked, timed]
assert.deepEqual(splitSnoozes([twin, decision, q], mixed, 100), {
  active: [decision], snoozed: [twin, q], next: 150,
})
assert.deepEqual(splitSnoozes([twin, q], mixed, 150), { active: [twin], snoozed: [q], next: undefined })
// Another person answered. Even a late private record cannot recreate a missing need.
assert.deepEqual(splitSnoozes([twin], [linked], 100), { active: [twin], snoozed: [], next: undefined })
assert.deepEqual(splitSnoozes([], mixed, 100), { active: [], snoozed: [], next: undefined })
assert.deepEqual(splitSnoozes([q], undefined, 100).active, [q])
for (const records of [[linked], mixed]) {
  const delays: number[] = []
  const stop = watchSnoozes(records, 100, () => {}, {
    page: events, tab: events, now: () => 100, hello: () => () => {},
    later(_, delay) { delays.push(delay); return () => {} },
  })
  assert.deepEqual(delays, records === mixed ? [50] : [])
  stop()
}

const calls: { body: object; reply: (a: Answer) => void }[] = []
const timers = new Set<() => void>()
const c = inboxSnoozeSave("alex", [], true, () => {}, (name, body = {}) => {
  assert.equal(name, "inbox.snooze")
  return new Promise<Answer>(reply => calls.push({ body, reply }))
}, expire => {
  timers.add(expire)
  return () => { timers.delete(expire) }
}, () => 100)
const idle = () => {
  assert.deepEqual(c.snapshot(), { pending: false })
  assert.equal(timers.size, 0)
}

const selection = { ...trigger, title: "private display text" }
c.save(q, selection)
assert.deepEqual(calls[0]!.body, linked)
calls[0]!.reply({ ok: true })
await Promise.resolve()
c.sync("alex", [
  timed, { ...timed, project: "bay" }, { ...linked, project: "port" },
  { ...linked, key: "launch:question:other" }, { ...linked, at: 11 },
  { ...linked, trigger: { ...trigger, questId: "other-7" } },
], true)
assert.equal(c.snapshot().pending, true)
c.sync("alex", [linked], true)
idle()
c.save(q, null)
assert.deepEqual(calls[1]!.body, { ...linked, trigger: null })
c.sync("alex", undefined, true)
assert.equal(c.snapshot().pending, true)
calls[1]!.reply({ ok: true })
await Promise.resolve()
idle()

// Delivery removed the reminder before the acknowledgement. Never restore the earlier projection.
c.save(q, trigger)
c.sync("alex", [linked], true)
c.sync("alex", [], true)
calls[2]!.reply({ ok: true })
await Promise.resolve()
assert.equal(c.snapshot().pending, true)
for (const expire of [...timers]) expire()
assert.match(c.snapshot().error!, /not confirmed/i)
c.save(q, trigger)
calls[3]!.reply({ ok: false, why: "Unavailable" })
await Promise.resolve()
assert.equal(c.snapshot().error, "Unavailable")
c.save(q, trigger)
c.sync("alex", [], false)
assert.match(c.snapshot().error!, /Reconnect/)
c.sync("blair", [], true)
idle()
c.save(q, trigger)
c.sync("blair", [linked], true)
calls[4]!.reply({ ok: true })
await Promise.resolve()
assert.equal(c.snapshot().pending, true)
calls[5]!.reply({ ok: true })
await Promise.resolve()
idle()
c.dispose()

const person = { id: "alex", role: "owner", name: "Alex", email: "alex@example.invalid", at: 1 }
const saved = { ...person, inboxSnoozes: mixed }
const first = sockets[0]!
const hello = { hello: "v", mark: "m1", me: saved, docs: { user: [saved] } }
async function records() {
  await Bun.sleep(20) // live.ts batches changes for 4 ms
  return liveSnapshot().me?.inboxSnoozes
}
first.receive(hello)
assert.deepEqual(await records(), mixed)
first.receive({ kind: "user", doc: person })
assert.equal(await records(), undefined)
first.receive({ kind: "user", doc: saved })
first.receive({ kind: "user", id: person.id, set: {}, drop: ["inboxSnoozes"] })
assert.equal(await records(), undefined)
first.receive({ kind: "user", doc: saved })
first.receive({ kind: "user", gone: person.id })
assert.equal(await records(), undefined)
first.receive({ kind: "user", doc: saved })
assert.deepEqual(await records(), mixed)
first.close()
retryConnection()
const second = sockets[1]!
second.receive({ hello: "v", more: true, me: person, docs: { user: [person] } })
first.receive(hello)
assert.equal(await records(), undefined)
second.receive({ kind: "user", doc: saved })
assert.deepEqual(await records(), mixed)
second.close()
retryConnection()
sockets[2]!.receive({ hello: "v", me: { ...person, id: "blair" }, docs: {} })
second.receive({ kind: "user", doc: saved })
assert.equal(await records(), undefined)
assert.equal(liveSnapshot().me?.id, "blair")
console.log("Linked and timed groups, exact confirmation, delivery races, retry, account removal and stale socket snapshots passed")
