import assert from "node:assert/strict"
import { waitForWrites, writeQueue, type Storage, type Write } from "../../src/write-queue.ts"

const reset = { kind: "network", status: null, outcomeUnknown: true, retryable: false } as const
const put = (key: string, rev = 1): Write => ({ collection: "test", key, id: key, rev, json: JSON.stringify({ rev, key }) })
const del = (key: string, rev: number): Write => ({ ...put(key, rev), json: null })
const stored = (row: Write) => ({ data: JSON.parse(row.json!), updatedAt: "version-" + row.rev })

// Advance just the scheduler, including promise completions, without wall-clock sleeps.
function fixture(storage: Storage) {
  let now = 0
  let timer: { at: number; run(): void } | undefined
  const health: boolean[] = []
  const queue = writeQueue(failed => health.push(failed), {
    now: () => now, random: () => 0,
    alarm(ms, run) {
      assert.equal(timer, undefined)
      timer = { at: now + ms, run }
      return () => { timer = undefined }
    },
  })
  queue.start(storage)
  async function advance(ms: number) {
    const end = now + ms
    for (let turns = 0; turns < 1000; turns++) {
      for (let i = 0; i < 12; i++) await Promise.resolve()
      if (!timer || timer.at > end) { now = end; return }
      const next = timer
      timer = undefined
      now = next.at
      next.run()
    }
    throw new Error("scheduler did not idle")
  }
  return { queue, advance, health }
}

// A timeout can precede execution on the server. Release the first request
// only after the replacement is durable, including deletion and recreation.
for (const action of ["edit", "delete", "recreate"]) {
  let remote: ReturnType<typeof stored> | null = stored(put("late", 1))
  let release: (() => void) | undefined
  const { queue, advance } = fixture({
    async read() { return { value: remote } },
    async send([row], guard) {
      const commit = () => {
        if (guard !== undefined && (remote?.updatedAt ?? null) !== guard) return
        remote = row!.json ? stored(row!) : null
      }
      if (!release) { release = commit; return reset }
      commit()
    },
  })
  queue.enqueue(action === "recreate" ? del("late", 2) : put("late", 2), 1)
  await advance(100)
  queue.enqueue(action === "delete" ? del("late", 3) : put("late", 3), 2)
  await advance(900)
  assert.equal(queue.size, 0)
  const expected = action === "delete" ? null : stored(put("late", 3))
  assert.deepEqual(remote, expected)
  release!()
  assert.deepEqual(remote, expected, "delayed request reversed " + action)
}

// A reset can lose the receipt after commit. Only a matching read may
// finish early. An empty read must not move a repeat write forward.
const socketReset = { ...reset, cause: { code: "ECONNRESET" } }
for (const committed of [true, false]) {
  let sends = 0, reads = 0
  const { queue, advance } = fixture({
    async send(_rows, guard) {
      if (++sends === 1) return socketReset
      assert.equal(guard, null)
    },
    async read(row) { reads++; return { value: committed ? stored(row) : null } },
  })
  queue.enqueue(put("receipt"))
  await advance(80)
  assert.equal(reads, 1, "verify a lost receipt without waiting for the retry deadline")
  assert.equal(queue.has("receipt"), !committed)
  await advance(174)
  assert.equal(sends, 1)
  await advance(1)
  assert.equal(reads, committed ? 1 : 2)
  assert.equal(sends, committed ? 1 : 2)
  assert.equal(queue.size, 0)
}

{
  const firstRead = Promise.withResolvers<void>()
  let reads = 0, sends = 0
  const { queue, advance } = fixture({
    async send() { sends++; return socketReset },
    async read(row) {
      if (++reads === 1) { await firstRead.promise; return { value: null } }
      return { value: stored(row) }
    },
  })
  queue.enqueue(put("in flight"))
  await advance(350)
  firstRead.resolve()
  await advance(0)
  assert.equal(sends, 1, "a slow, stale early read cannot authorize a repeat write")
  assert.equal(reads, 2)
  assert.equal(queue.size, 0)
}

{
  let reads = 0
  const { queue, advance } = fixture({
    async send() { return { ...socketReset, retryAfterSeconds: 2 } },
    async read(row) { reads++; return { value: stored(row) } },
  })
  queue.enqueue(put("limited reset"))
  await advance(2014)
  assert.equal(reads, 0)
  await advance(1)
  assert.equal(reads, 1)
}

{
  const gate = Promise.withResolvers<void>()
  const batches: number[] = []
  let active = 0, peak = 0
  const { queue, advance, health } = fixture({
    async send(rows) {
      batches.push(rows.length)
      return rows[0]!.key.startsWith("failed") ? reset : undefined
    },
    async read(row) {
      peak = Math.max(peak, ++active)
      await gate.promise
      active--
      return { value: stored(row) }
    },
  })
  for (let i = 0; i < 401; i++) queue.enqueue(put("failed" + i))
  await advance(80)
  assert.deepEqual(batches, [200, 200, 1])
  queue.enqueue(put("later"))
  await advance(15)
  assert.equal(queue.has("later"), false)
  await advance(170)
  assert.equal(active, 2)
  queue.enqueue(put("during hanging reads"))
  await advance(15)
  assert.equal(queue.has("during hanging reads"), false)
  assert.equal(queue.size, 401)
  gate.resolve()
  await advance(0)
  assert.equal(queue.size, 0)
  assert.equal(peak, 2)
  assert.deepEqual(health, [true, false])
  assert.deepEqual(batches, [200, 200, 1, 1, 1], "lost replies never replay committed rows")
}

{
  const first = Promise.withResolvers<void>(), last = Promise.withResolvers<void>()
  const submitted: number[] = []
  const { queue, advance } = fixture({
    async read() { return { value: stored(put("worker")) } },
    async send([row]) {
      submitted.push(row!.rev)
      await (row!.rev === 1 ? first : last).promise
      return undefined
    },
  })
  queue.enqueue(put("worker"))
  await advance(15)
  queue.enqueue(del("worker", 2))
  queue.enqueue(put("worker", 3))
  await advance(1000)
  assert.deepEqual(submitted, [1])
  first.resolve()
  await advance(0)
  assert.deepEqual(submitted, [1, 3])
  assert.ok(queue.has("worker"), "old acknowledgement cannot release the barrier")
  last.resolve()
  await advance(0)
  assert.equal(queue.size, 0)
}

{
  // Local edits arrive faster than recovery reads. Keep making progress
  // without releasing the barrier for edits made during the guarded send.
  const effects: [number, string | null | undefined][] = []
  let remote: ReturnType<typeof stored> | null = null
  const { queue, advance, health } = fixture({
    async read(row) {
      queue.enqueue(put("busy", row.rev + 1))
      queue.enqueue(put("busy", row.rev + 2))
      return { value: remote }
    },
    async send([row], guard) {
      effects.push([row!.rev, guard])
      if (row!.rev === 1) return reset
      remote = stored(row!)
      if (row!.rev === 3) queue.enqueue(put("busy", 4))
      return undefined
    },
  })
  queue.enqueue(put("busy"))
  await advance(1000)
  assert.deepEqual(effects, [[1, null], [3, null], [6, "version-3"]])
  assert.equal(queue.size, 0)
  assert.deepEqual(health, [true, false])
}

{
  const adopted: number[] = []
  let reads = 0, sends = 0
  const { queue, advance } = fixture({
    async read() {
      if (++reads === 1) {
        queue.enqueue({ ...put("edited", 2), newer: data => adopted.push(Number(data.rev)) })
        queue.changed("edited")
        return { value: null }
      }
      return { value: stored(put("edited", 9)) }
    },
    async send() { sends++; return reset },
  })
  queue.enqueue(put("edited"))
  await advance(1000)
  assert.equal(sends, 1, "a remote change invalidates the overlapping read despite local edits")
  assert.deepEqual(adopted, [9])
  assert.equal(queue.size, 0)
}

{
  const read = Promise.withResolvers<void>()
  const effects: [number, string | null | undefined][] = []
  const { queue, advance } = fixture({
    async read() { await read.promise; return { value: stored(put("a")) } },
    async send([row], guard) {
      effects.push([row!.rev, guard])
      return row!.rev === 1 ? reset : undefined
    },
  })
  queue.enqueue(put("a"))
  await advance(300)
  queue.enqueue(del("a", 2))
  read.resolve()
  await advance(0)
  assert.ok(queue.has("a"), "stale read cannot confirm the tombstone")
  await advance(15)
  assert.deepEqual(effects, [[1, null], [2, "version-1"]])
  assert.equal(queue.size, 0)
}

{
  let attempts = 0, reads = 0
  const { queue, advance } = fixture({
    async send() { attempts++; return { ...reset, retryAfterSeconds: 2 } },
    async read() { reads++; return { error: reset } },
  })
  for (let i = 0; i < 200; i++) queue.enqueue(put(String(i)))
  await advance(2014)
  assert.equal(reads, 0)
  await advance(1)
  assert.equal(reads, 2)
  await advance(3000)
  assert.ok(reads <= 16, "outage must not fan out into a retry per document")
  assert.equal(attempts, 1)
  assert.equal(queue.size, 200)
}

{
  let badReads = 0, sends = 0
  const { queue, advance } = fixture({
    async send([row]) { return row!.key === "bad" || ++sends === 1 ? reset : undefined },
    async read(row) {
      if (row.key === "bad") { badReads++; return { error: reset } }
      return { value: null }
    },
  })
  queue.enqueue(put("bad"))
  await advance(31_000) // The next retry for this document is over 15 seconds away.
  queue.enqueue(put("worker"))
  await advance(1000)
  assert.deepEqual([...queue.keys()], ["bad"], "one document's backoff must not starve worker confirmation")
  assert.equal(sends, 2)
  await advance(14_000)
  assert.equal(badReads, 7, "the failing document must keep its own exponential backoff")
}

{
  const { queue, advance } = fixture({
    async send() { return reset },
    async read(row) {
      return row.key === "limited"
        ? { error: { kind: "http", status: 429, retryAfterSeconds: 3 } }
        : { value: stored(row) }
    },
  })
  queue.enqueue(put("limited"))
  await advance(255)
  queue.enqueue(put("worker"))
  await advance(2999)
  assert.ok(queue.has("worker"), "respect an explicit Retry-After across the queue")
  await advance(1)
  assert.equal(queue.has("worker"), false)
}

{
  let attempts = 0
  const { queue, advance } = fixture({
    async send() { attempts++; return reset },
    async read() { return { value: stored(put("remote", 99)) } },
  })
  queue.enqueue(del("remote", 2), 1)
  await advance(60_000)
  assert.equal(attempts, 0, "do not attempt a delete against a different revision")
  assert.ok(queue.has("remote"), "remote recreation must survive a lost delete response")
}

{
  const sent: string[] = []
  const { queue, advance } = fixture({
    async send(rows) {
      if (rows.some(row => row.key === "bad")) return { kind: "http", status: 400 }
      sent.push(...rows.map(r => r.key))
      return undefined
    },
    async read() { return { value: null } },
  })
  for (const id of ["a", "bad", "b", "c"]) queue.enqueue(put(id))
  await advance(100)
  assert.deepEqual(sent.sort(), ["a", "b", "c"])
  assert.equal(queue.size, 1)
  await advance(60_000)
  assert.equal(sent.length, 3)
}

{
  const gate = Promise.withResolvers<void>()
  const { queue, advance } = fixture({
    async send([row]) {
      if (row!.key === "reference") await gate.promise
      if (row!.key === "unrelated") return reset
      return undefined
    },
    async read(row) { return row.key === "room" ? { value: stored(put("room")) } : { error: reset } },
  })
  queue.enqueue(put("unrelated", 1))
  await advance(80)
  queue.enqueue(put("reference", 2))
  queue.enqueue(del("room", 3), 1, 1)
  await advance(50)
  assert.ok(queue.has("room"))
  gate.resolve()
  await advance(0)
  assert.equal(queue.has("room"), false)
  assert.ok(queue.has("unrelated"))
}

{
  let elapsed = 0
  const sleeps: number[] = []
  await waitForWrites(() => true, 45, () => elapsed, async ms => { sleeps.push(ms); elapsed += ms })
  assert.deepEqual(sleeps, [20, 20, 5])
  assert.equal(elapsed, 45)
}

console.log("Store scheduler passed batch fairness, wakeups, recovery limits, guarded deletes and revision barriers.")
// A new unrelated create must not pull a dependent row into its batch.
{
  const gate = Promise.withResolvers<void>()
  const sent: string[][] = []
  const { queue, advance } = fixture({
    async read() { return { value: null } },
    async send(rows) {
      sent.push(rows.map(r => r.id))
      if (rows[0]?.id === "earlier") await gate.promise
      return undefined
    },
  })
  queue.enqueue(put("earlier", 2))
  await advance(15)
  queue.enqueue(put("unrelated", 3))
  queue.enqueue(put("dependent", 4), undefined, 1)
  await advance(15)
  assert.deepEqual(sent, [["earlier"], ["unrelated"]], "dependent write overtook its prerequisite")
  gate.resolve()
  await advance(0)
  assert.deepEqual(sent.at(-1), ["dependent"])
  assert.equal(queue.size, 0)
}

// Storage diagnostics describe where an outage struck, without retaining the request or a stack.
{
  let broken = true
  const { queue, advance } = fixture({
    async read() { return broken ? { error: { kind: "timeout", status: null, cause: { message: "never-log-me" } } } : { value: null } },
    async send() { return broken ? { kind: "http", status: 502 } : undefined },
  })
  const row = put("never-log-me")
  queue.enqueue(row)
  await advance(15)
  await advance(4_500)
  const history = queue.history()
  assert.equal(history.incidents.length, 1)
  const outage = history.incidents[0]!
  assert.equal(outage.startedAt, 15)
  assert.equal(outage.recoveredAt, undefined)
  assert.equal(outage.failures["create:http_502"], 1)
  assert.ok(outage.failures["read:timeout"]! > 0)
  assert.ok(!JSON.stringify(history).includes("never-log-me"))
  broken = false
  await advance(40_000)
  assert.equal(queue.size, 0)
  const done = queue.history()
  assert.ok(done.incidents[0]!.recoveredAt! > outage.startedAt)
  assert.equal(outage.recoveredAt, undefined, "an older diagnostic snapshot changed")
  assert.ok(done.operations.read!.count > 0 && done.operations.create!.count > 0)
  console.log("502 on create, timeout during read and verified recovery form a single private-safe incident")
}

{
  let fail = true
  const { queue, advance } = fixture({
    async read() { return { value: null } },
    async send() { if (fail) { fail = false; return socketReset } },
  })
  for (let n = 1; n <= 40; n++) {
    fail = true
    queue.enqueue(put("unshown-" + n))
    await advance(500)
    assert.equal(queue.size, 0)
  }
  const history = queue.history()
  assert.equal(history.incidents.length, 16)
  assert.equal(history.incidents.at(-1)?.startedAt, 19515)
  assert.equal(history.incidents.at(-1)?.failures["create:network_reset"], 1)
  assert.equal(history.totalIncidents, 40)
  assert.ok(!JSON.stringify(history).includes("unshown"))
  console.log("40 incidents, only 16 retained, no IDs or bodies")
}
