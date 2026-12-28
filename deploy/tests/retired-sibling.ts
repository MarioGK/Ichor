/** Replay TerraScale's public change shape and private_kv envelopes. No
 * controller writes, worker commands, credentials or provider calls. */
import assert from "node:assert/strict"
import { mock } from "bun:test"
import type { Project, Server } from "../../src/types.ts"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { WorkerStart } from "../../src/engine/worker-start.ts"
import type { JoinRow } from "../../src/agents/machine-state.ts"

delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
const store = { ...await import("../../src/store.ts") }
const { privateTable } = await import("../../src/private-store.ts")
const joins = privateTable<JoinRow>("agent_joins")
const accounting = privateTable<{ server: string; made: number; project: string }>("rent_use")
const at = 1_798_425_222_627, made = at - 86_400_000, server = "a37-123456"
const p = store.show("project", { id: "p", url: "repo", branch: "main" } as Project)
const run = { server, thread: "builder", branch: "ichor/q12-3-old", started: at - 500_000,
  ended: at - 400_000, model: "model", link: "", seenCount: 1, seen: "old" }
const quest: Kept = { id: "q", n: 12, project: p.id, starts: 2, state: "working", commit: "a".repeat(40),
  title: "Detached repair", goal: "Recover the saved checkout", round: 1, at: run.started - 1000,
  agents: [{ ...run, n: 3, state: "done", role: "builder" }] }
const q: Kept = store.show("quest", quest)
const copy = { thread: run.thread, branch: run.branch, server, made, asleep: at, commit: "b".repeat(40) }
const owner = store.show("task", { id: "owner", quest: q.id, n: 3, role: "builder", state: "done", run,
  commit: copy.commit, proved: copy.commit } as KeptTask)
const merge = { stamp: "c".repeat(64), tip: "d".repeat(40), owner: owner.id, offered: at - 300_000, copy }
const parked = { from: server, branch: run.branch, thread: run.thread, unsentRepair: true as const }
const detached = { id: "repair", n: 7, quest: q.id, role: "repair", tries: 0, state: "waiting",
  parked: { ...parked, siblingMerge: merge } } as KeptTask
const key = JSON.stringify([p.id, q.id, 2, ["repair", "repair", 0, null, 0]])
const intent: WorkerStart = { key, token: "f".repeat(24), phase: "submit", model: "model", server: "new",
  branch: "ichor/q12-7-new", base: "origin/ichor/q12-7-new-parked", title: "repair", had: 0 }
const previous = { ...intent, token: "e".repeat(24) }
const t = { ...detached, workerRepairs: { key, count: 1 }, siblingCancelled: previous.token }
const queued = { ...t, workerStart: intent }
store.show("task", queued)
const join = { id: 5, at: made - 4000, via: "rented" as const, server, host: "host", from_ip: "ip", revoked: at + 90_000 }
joins.set("5", join)
accounting.set("day", { server, made, project: p.id })
const s: Server = { id: server, ssh: null, on: false, agent: { joined: join.at, connected: false },
  rented: { instance: "vm", made, project: p.id, key: "account", state: "asleep", idle_since: at } }

type Event = { seq: number; collection: string; documentId: string; timestamp: string; eventType: string
  document?: { data: Record<string, any> }; documentOmitted?: string }
let events: Event[] = [], epoch = 1, limit = 3, listed = false, billed = true
let duringRead: (() => void) | undefined
function add(collection: string, id: string, offset: number, doc?: object) {
  const row: Event = { seq: events.length + 2, collection, documentId: id, timestamp: new Date(at + offset).toISOString(),
    eventType: doc ? "update" : "delete" }
  if (doc) row.document = { data: JSON.parse(JSON.stringify({ ...doc, id: undefined, rev: (at + offset) * 1000 })) }
  events.push(row)
  return row
}
const database = {
  async get() { return { ok: true, data: { id: "test", lastSeq: events.length + 1, restoreEpoch: epoch } } },
  subscribe({ afterSeq }: { afterSeq: number }) {
    return { close() {}, async *[Symbol.asyncIterator]() {
      const page = events.slice(afterSeq - 1, afterSeq - 1 + limit)
      yield* page
      if (page.length === limit) yield { eventType: "overflow", overflowReason: "catchup_limit" }
    } }
  },
  collection(collection: string) {
    return { async get(id: string) {
      const change = duringRead
      duringRead = undefined
      change?.()
      const row = events.findLast(x => x.collection === collection && x.documentId === id)
      return row?.document ? { ok: true, data: row.document } : { ok: false, error: { status: 404, code: "document_not_found" } }
    } }
  },
}
mock.module("../../src/store.ts", () => ({ ...store, db: database }))
const provider = { ...await import("../../src/agent37.ts") }
mock.module("../../src/agent37.ts", () => ({ ...provider,
  usage: async (k: string) => ({ instances: billed && k === "account" ? [{ id: "vm" }] : [] }),
  list: async (k: string) => listed || k !== "account" ? [{ id: "vm" }] : [],
}))
const { originOf, lookupReceipt } = await import("../../src/engine/legacy-start.ts")
const { verifyRetiredSibling } = await import("../../src/engine/retired-sibling.ts")
function verify(record = intent) {
  store.show("task", { ...queued, workerStart: record } as KeptTask)
  return verifyRetiredSibling(p, q, t, record)
}
function history() {
  events = []
  listed = false
  billed = true
  epoch = 1
  limit = 3
  duringRead = undefined
  const repo = add("projects", p.id, -120_000, p)
  const generation = add("quests", q.id, -119_000, q)
  add("tasks", owner.id, -118_000, owner)
  const machine = (time: number, doc?: object) => add("servers", server, time, doc)
  const task = (time: number, doc: object) => add("tasks", t.id, time, doc)
  machine(-100_000, { ...s, rented: { ...s.rented, idle_since: at - 100_000 } })
  machine(-99_000, { ...s, on: true, rented: { ...s.rented, state: "awake" } })
  const initial = machine(0, { ...s, agent: { ...s.agent, connected: true } })
  const saved = task(1500, { ...detached, parked, sleepCopy: copy, together: true, run: { ...run, ended: merge.offered } })
  const asleep = machine(60_000, s)
  const last = machine(80_000, s)
  const receipt = task(85_000, detached)
  const revoked = add("private_kv", "agent_joins__k_5", 90_000, { ns: "agent_joins", k: "5", v: join })
  const leaving = machine(90_001, { ...s, agent: undefined, rented: { ...s.rented, state: "leaving" } })
  const deleted = machine(90_500)
  const lookup: WorkerStart = { ...intent, token: "1".repeat(24), phase: "lookup" }
  lookup.lookupReceipt = lookupReceipt(lookup)
  task(91_000, { ...detached, workerStart: lookup })
  const charged = { ...detached, workerRepairs: t.workerRepairs }
  task(92_000, charged)
  const submit = task(93_000, { ...charged, workerStart: previous })
  const cancel = task(94_000, t)
  const current = task(95_000, queued)
  return { repo, generation, initial, saved, asleep, last, receipt, revoked, leaving, deleted, submit, cancel, current }
}
const data = (e: Event) => e.document!.data
history()
const result = await verify()
assert(result.ok, JSON.stringify(result))
assert.equal(result.origin, originOf(s, p))
assert(result.current())
joins.set("5", { ...join, revoked: undefined })
assert(!result.current())
joins.set("5", join)
console.log("Replayed connected sleep, backup, disconnection, detached receipt, revocation, deletion, charged lookup and cancelled submit.")

const replacement = history()
data(replacement.current).rev++
const reread = await verify()
assert(!reread.ok && reread.why.includes("changed"))
// No cancellation marker is needed for an original receipt with no
// prior submit. Retain the charged lookup and confirm a fresh intent.
const legacy = history()
for (const event of [legacy.submit, legacy.cancel]) event.collection = "other"
delete data(legacy.current).siblingCancelled
const { siblingCancelled: _, ...original } = t
const fresh = { ...intent }
store.show("task", { ...original, workerStart: fresh } as KeptTask)
const old = await verifyRetiredSibling(p, q, original, fresh)
assert(old.ok, JSON.stringify(old))
assert.equal(old.origin, originOf(s, p))

const cases: [string, (rows: ReturnType<typeof history>) => void][] = [
  ["receipt alone", () => { for (const x of events) if (x.collection !== "tasks") x.collection = "other" }],
  ["join and usage alone", () => { for (const x of events) if (x.collection === "servers") x.collection = "other" }],
  ["repository", x => { data(x.repo).url = "other" }],
  ["generation", x => { data(x.generation).starts++ }],
  ["different join", x => { data(x.initial).agent.joined++ }],
  ["different instance", x => { data(x.asleep).rented.instance = "replacement" }],
  ["different account", x => { data(x.leaving).rented.key = "other" }],
  ["wrong lifetime", x => { data(x.initial).rented.made++ }],
  ["wake", x => { data(x.asleep).rented.state = "awake" }],
  ["reconnected", x => { data(x.last).agent.connected = true }],
  ["missing backup", x => { delete data(x.saved).sleepCopy }],
  ["other checkout", x => { data(x.saved).sleepCopy.commit = "a".repeat(40) }],
  ["other offer", x => { data(x.saved).run.ended++ }],
  ["changed stamp", x => { data(x.receipt).parked.siblingMerge.stamp = "0".repeat(64) }],
  ["early revocation", x => { data(x.revoked).v.revoked = at }],
  ["missing leaving", x => { data(x.leaving).rented.state = "asleep" }],
  ["missing deletion", x => { x.deleted.collection = "other" }],
  ["reappeared", () => { add("servers", server, 96_000, s) }],
  ["provider still lists instance", () => { listed = true }],
  ["provider cannot corroborate instance", () => { billed = false }],
  ["unexplained clear", x => { delete data(x.cancel).siblingCancelled }],
  ["replayed token", x => { data(x.submit).workerStart.token = intent.token }],
  ["sequence gap", x => { x.saved.seq++ }],
  ["omitted document", x => { x.last.documentOmitted = "too_large" }],
  ["rollback", x => { data(x.last).rev = data(x.initial).rev }],
  ["restore during read", () => { duringRead = () => { epoch++ } }],
  ["server during read", () => { duringRead = () => { add("servers", server, 96_000, s) } }],
  ["replacement intent", x => { data(x.current).workerStart.token = "other" }],
]
for (const [name, change] of cases) {
  const rows = history()
  change(rows)
  const r = await verify({ ...intent })
  assert(!r.ok && r.why.length > 10 && !r.why.includes(intent.token), name)
}
console.log("Blocked", cases.length, "missing, contradictory, replayed or changing histories.")

// Q124:7 was working at generation 2. Its three charges followed lookup
// recovery. Visible waits and cancellations are not a count of those charges.
// Exercise the actual gate before submission, without inventing an intent.
const { pickupHold, workerRepairs } = await import("../../src/engine/parked-pickup.ts")
const { retryWork, retryTask } = await import("../../src/engine/retry-preview.ts")
const cappedQuest = { ...q, n: 124, events: [] } as Kept
const capped: KeptTask = { ...detached, workerRepairs: { key, count: 3 } }
const snapshot = structuredClone(capped)
const hold = pickupHold(cappedQuest, capped)
assert(hold)
assert.match(hold.wait, /three attempts|3\/3/)
assert.equal(workerRepairs(cappedQuest, capped), 3)
assert.equal(capped.tries, 0)
assert.equal(capped.workerStart, undefined)
assert.equal(capped.run, undefined)
const begun = cappedQuest.events!.filter(e => e.n === capped.n && e.what === "begun").length
assert.equal(begun, 0)
assert.deepEqual(capped, snapshot)
console.log("Q124:7 exhausted-state fixture", hold.wait, "count", capped.workerRepairs!.count,
  "tries", capped.tries, "begun", begun, "workerStart", !!capped.workerStart)

// Try again is unavailable while working (orders/quest.ts). Even a later
// stopped-quest preview retaining the parked work would advance the generation
// hashed into mergeStamp. Never apply that reset to bypass the pickup hold.
const stopped = { ...cappedQuest, state: "stopped" as const }
const step = retryTask(capped, false)
assert.equal(step.kind, "reset")
assert.equal(step.parked, capped.parked)
const preview = retryWork(stopped, [owner as KeptTask, capped])
assert.equal(preview.starts, 3)
assert.deepEqual(capped, snapshot)
console.log("Retry preview retains the receipt but changes its generation", cappedQuest.starts, "to", preview.starts)
