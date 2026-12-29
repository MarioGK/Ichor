/** Saves whose replies are reset, one after another, while the same document is edited.
 * A stored attempt counts as progress. One that never lands stays pending and is never called saved. */
import assert from "node:assert/strict"
import { createClient } from "@terrascale/sdk"
import { terraStorage, writeQueue, type Storage, type Write } from "../../src/write-queue.ts"
import { storeFaults } from "../store-faults.ts"

const reset = { kind: "network", status: null, outcomeUnknown: true, retryable: false, cause: { code: "ECONNRESET" } } as const
const refused = { kind: "http", status: 412, outcomeUnknown: false, retryable: false } as const
const put = (rev: number, key = "k", text = "v" + rev): Write =>
  ({ collection: "test", key, id: key, rev, json: JSON.stringify({ rev, text }) })
const del = (rev: number, key = "k"): Write => ({ ...put(rev, key), json: null })
type Remote = { data: Record<string, unknown>; updatedAt: string } | null
type Outcome = "ok" | "lost reply" | "never lands"

function fixture(outcome: (row: Write, n: number) => Outcome, readFails: (key: string) => boolean = () => false) {
  let now = 0, version = 0
  let timer: { at: number; run(): void } | undefined
  const remote = new Map<string, Remote>(), sends: { at: number; key: string; rev: number }[] = [], health: boolean[] = []
  const queue = writeQueue(failed => health.push(failed), {
    now: () => now, random: () => 1,
    alarm(ms, run) { timer = { at: now + ms, run }; return () => { timer = undefined } },
  })
  const storage: Storage = {
    async read(row) { return readFails(row.key) ? { error: reset } : { value: remote.get(row.key) ?? null } },
    async send(rows, guard) {
      const said = outcome(rows[0]!, sends.length + 1)
      for (const row of rows) sends.push({ at: now, key: row.key, rev: row.rev })
      if (said === "never lands") return reset
      if (rows.some(row => (remote.get(row.key)?.updatedAt ?? null) !== (guard ?? null))) return refused
      for (const row of rows) remote.set(row.key, row.json ? { data: JSON.parse(row.json), updatedAt: "at-" + ++version } : null)
      return said === "lost reply" ? reset : undefined
    },
  }
  function seed(key: string, rev: number) { remote.set(key, { data: { rev, text: "v" + rev }, updatedAt: "seed" }) }
  async function advance(ms: number) {
    const end = now + ms
    for (let turns = 0; turns < 20_000; turns++) {
      for (let i = 0; i < 12; i++) await Promise.resolve()
      if (!timer || timer.at > end) { now = end; return }
      const next = timer
      timer = undefined
      now = next.at
      next.run()
    }
    throw new Error("scheduler did not idle")
  }
  return { queue, storage, advance, remote, seed, sends, health, start: () => queue.start(storage) }
}

const cases: Record<string, () => Promise<void>> = {
  // The reported state: one network_reset waits for 941 s while its content is
  // stored and other work drains. A busy minute, then an edit each 20 s.
  async "a document edited within its backoff settles although every reply is lost"() {
    const f = fixture(row => row.key === "k" ? "lost reply" : "ok")
    f.seed("k", 1); f.start()
    let rev = 1, settled = 0, last = 0
    for (let t = 0; t < 60_000; t += 20) { f.queue.enqueue(put(rev + 1), rev); rev++; await f.advance(20) }
    for (let t = 60_000; t < 941_000; t += 20_000) {
      f.queue.enqueue(put(rev + 1), rev); rev++
      f.queue.enqueue(put(1, "other-" + t))
      await f.advance(19_990)
      assert.equal(f.queue.has("other-" + t), false, "other work was held up")
      if (!f.queue.has("k")) settled++
      last = Number(f.remote.get("k")?.data.rev)
      await f.advance(10)
    }
    assert.equal(settled, 45, `settled after ${settled} of 45 edits, stored ${last} of ${rev}: ${JSON.stringify(f.queue.diagnostics())}`)
    assert.equal(f.health.at(-1), false)
    assert.deepEqual(f.remote.get("k")?.data, { rev, text: "v" + rev })
  },
  async "constant edits never build up age or a long backoff"() {
    const f = fixture(() => "lost reply")
    f.seed("k", 1); f.start()
    let rev = 1
    for (let t = 0; t < 120_000; t += 20) { f.queue.enqueue(put(rev + 1), rev); rev++; await f.advance(20) }
    assert.ok(f.queue.diagnostics().oldestMs < 2_000, "oldest " + f.queue.diagnostics().oldestMs + " ms")
    await f.advance(2_000)
    assert.equal(f.queue.size, 0)
    assert.deepEqual(f.remote.get("k")?.data, { rev, text: "v" + rev })
    const revs = f.sends.map(s => s.rev)
    assert.equal(new Set(revs).size, revs.length, "a stored attempt was sent again")
    assert.ok(revs.length < 410, revs.length + " sends in 122 s")
  },
  async "seeing the same stored attempt again keeps the backoff"() {
    const f = fixture((_row, n) => n === 1 ? "lost reply" : "never lands")
    f.seed("k", 1); f.start()
    f.queue.enqueue(put(2), 1)
    await f.advance(20)
    f.queue.enqueue(put(3), 2)
    await f.advance(941_249)
    const seen = f.queue.diagnostics()
    assert.equal(seen.pending, 1, "a save that never landed was called saved")
    assert.deepEqual(seen.causes, { network_reset: 1 })
    assert.ok(f.sends.length < 45, f.sends.length + " sends in 941 s")
    assert.deepEqual(f.remote.get("k")?.data, { rev: 2, text: "v2" })
  },
  async "a save that never lands and reads that never answer stay pending while other work drains"() {
    for (const reads of [false, true]) {
      const f = fixture(row => row.key === "k" ? "never lands" : "ok", key => reads && key === "k")
      f.seed("k", 1); f.start()
      f.queue.enqueue(put(2), 1)
      await f.advance(1_000)
      for (let i = 0; i < 300; i++) f.queue.enqueue(put(1, "job-" + i))
      await f.advance(940_249)
      const { oldestMs, ...seen } = f.queue.diagnostics()
      assert.deepEqual(seen, { pending: 1, writing: 0, recovering: 0, waiting: 1, causes: { network_reset: 1 } })
      assert.equal(oldestMs, 941_249)
      assert.equal(f.remote.size, 301)
    }
  },
  async "a delete behind an edit whose reply was lost happens once"() {
    const f = fixture(() => "lost reply")
    f.seed("k", 1); f.start()
    f.queue.enqueue(put(2), 1)
    await f.advance(20)
    f.queue.enqueue(del(3), 2)
    await f.advance(3_000)
    assert.equal(f.queue.size, 0)
    assert.equal(f.remote.get("k"), null)
    assert.deepEqual(f.sends.map(s => s.rev), [2, 3])
  },
  async "other data found after a stored attempt is never replaced"() {
    const f = fixture((_row, n) => n === 1 ? "lost reply" : "never lands")
    f.seed("k", 1); f.start()
    f.queue.enqueue(put(2), 1)
    await f.advance(20)
    f.queue.enqueue(put(3), 2)
    await f.advance(400)
    const theirs = { data: { rev: 99, text: "theirs" }, updatedAt: "other" }
    f.remote.set("k", theirs)
    await f.advance(120_000)
    assert.deepEqual(f.remote.get("k"), theirs)
    assert.deepEqual(f.queue.diagnostics().causes, { conflict: 1 })
  },
  async "an old delete does not excuse recreating a row removed after a stored save"() {
    // Delete, then recreate. Both land, both replies are lost. The next edit
    // never lands, and somebody else removes the row.
    const f = fixture((_row, n) => n <= 2 ? "lost reply" : n === 3 ? "never lands" : "ok")
    f.seed("k", 1); f.start()
    f.queue.enqueue(del(2), 1)
    await f.advance(20)
    f.queue.enqueue(put(3), undefined)
    while (f.sends.length < 2) await f.advance(5)
    f.queue.enqueue(put(4), 3)
    while (f.sends.length < 3) await f.advance(5)
    f.remote.set("k", null)
    await f.advance(120_000)
    assert.equal(f.remote.get("k"), null, "a row that somebody else removed came back")
    assert.deepEqual(f.queue.diagnostics().causes, { conflict: 1 })
  },
  async "a large document over real sockets settles while it is edited"() {
    const driver = await storeFaults()
    try {
      const db = createClient({ url: driver.env.TS_URL!, apiKey: driver.env.TS_KEY! }).db("main")
      const storage = terraStorage(db)
      const text = "x".repeat(3_000_000)
      driver.ts.rawCollection("rooms").set("big", { name: "start", rev: 1 })
      const queue = writeQueue(() => {})
      queue.start(storage)
      let rev = 1
      const edit = () => {
        const base = rev++
        queue.enqueue({ key: "big", collection: "rooms", id: "big", rev, json: JSON.stringify({ name: text + rev, rev }) }, base)
      }
      // Every stored save loses its reply, and the next edit arrives before that is known.
      let edits = 0
      driver.hooks.after = ops => {
        if (!ops.some(x => x.op === "Upsert")) return
        if (edits++ < 5) edit()
        return "reset"
      }
      edit()
      const start = Date.now()
      while (queue.size && Date.now() - start < 6_000) await Bun.sleep(10)
      const seen = queue.diagnostics()
      assert.equal(queue.size, 0, "still pending after 6 s: " + JSON.stringify(seen))
      const saved = driver.ts.rawCollection("rooms").get("big") as Record<string, unknown>
      assert.equal(saved.rev, rev)
      assert.equal(driver.committed.length, 6, "each version is stored once")
      assert.deepEqual(driver.errors, [])
    } finally { await driver.close() }
  },
}

let failed = 0
for (const [name, run] of Object.entries(cases)) {
  try { await run(); console.log("ok   " + name) }
  catch (e) { failed++; console.log("FAIL " + name + ": " + (e instanceof Error ? e.message.split("\n")[0] : e)) }
}
process.exit(failed ? 1 : 0)
