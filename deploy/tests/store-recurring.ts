/** Recurring storage diagnostics keep bounded causes and reset evidence,
 * and large settings-shaped saves recover without replaying a committed write. */
import assert from "node:assert/strict"
import { createClient } from "@terrascale/sdk"
import { failureSummary, type Recovery } from "../../src/write-history.ts"
import { terraStorage, writeQueue, type Storage, type Write } from "../../src/write-queue.ts"
import type { WriteRoute } from "../../src/write-recovery.ts"
import { storeFaults } from "../store-faults.ts"

const put = (rev: number, key = "k", text = "v" + rev): Write =>
  ({ collection: "test", key, id: key, rev, json: JSON.stringify({ rev, text }) })
const stored = (row: Write, updatedAt = "at-" + row.rev) =>
  ({ data: JSON.parse(row.json!), updatedAt })
const resetError = () => ({
  kind: "network", category: "network", code: "network_error", message: "Network request failed",
  status: null, cause: { code: "ECONNRESET" }, outcomeUnknown: true, retryable: false,
  originHost: "terrascale.tech", responseHeadersReceived: false, elapsedMs: 3,
}) as const

type Report = { failed: boolean; reason: string; pending: number; recovery?: Recovery }
function fixture(storage: Storage) {
  let now = 0
  let timer: { at: number; run(): void } | undefined
  const reports: Report[] = []
  const queue = writeQueue((failed, reason, pending, recovery) => reports.push({ failed, reason, pending, recovery }), {
    now: () => now, random: () => 0,
    alarm(ms, run) { timer = { at: now + ms, run }; return () => { timer = undefined } },
  })
  queue.start(storage)
  async function advance(ms: number) {
    const end = now + ms
    for (let turns = 0; turns < 5000; turns++) {
      for (let i = 0; i < 12; i++) await Promise.resolve()
      if (!timer || timer.at > end) { now = end; return }
      const next = timer
      timer = undefined
      now = next.at
      next.run()
    }
    throw new Error("scheduler did not idle")
  }
  return { queue, advance, reports }
}

// A large replacement reset before commit rotates framing and names the cause
// and bounded reset details in the recovery report.
{
  const seed = put(1, "settings", "a".repeat(8200))
  let remote: ReturnType<typeof stored> | null = stored(seed, "at-1")
  const row = put(2, "settings", "b".repeat(8100))
  const routes: Array<WriteRoute | undefined> = []
  let fail = true
  const { queue, advance, reports } = fixture({
    async read() { return { value: remote } },
    async send(rows, guard, route) {
      routes.push(route)
      if (fail) { fail = false; return resetError() }
      assert.equal(guard, "at-1")
      remote = stored(rows[0]!, "at-2")
      return undefined
    },
  })
  queue.enqueue(row, 1)
  await advance(500)
  assert.equal(queue.size, 0)
  assert.deepEqual(routes, ["direct", "padded"])
  const history = queue.history()
  assert.deepEqual(history.failures, { "replace:network_reset": 1 })
  assert.equal(history.resets.count, 1)
  assert.deepEqual(history.resets.byRoute, { direct: 1 })
  assert.equal(history.resets.recent.length, 1)
  const reset = history.resets.recent[0]!
  assert.equal(reset.phase, "replace")
  assert.equal(reset.route, "direct")
  assert.equal(reset.host, "terrascale.tech")
  assert.equal(reset.headers, false)
  assert.equal(reset.elapsedMs, 3)
  assert.equal(reset.documentBytes, Buffer.byteLength(row.json!))
  assert.equal(reset.incident, 1)
  const recovered = reports.at(-1)!
  assert.equal(recovered.failed, false)
  assert.deepEqual(recovered.recovery?.failures, { "replace:network_reset": 1 })
  assert.equal(failureSummary(recovered.recovery!.failures), "replace:network_reset=1")
}

// A reset during a verification read is recorded as a read reset without a
// write route, while the following guarded write still succeeds.
{
  const seed = put(1, "k")
  let remote: ReturnType<typeof stored> | null = stored(seed, "at-1")
  let reads = 0
  const { queue, advance, reports } = fixture({
    async read() {
      if (++reads === 1) return { error: { ...resetError(), responseHeadersReceived: true } }
      return { value: remote }
    },
    async send(rows) { remote = stored(rows[0]!, "at-2"); return undefined },
  })
  queue.enqueue(put(2, "k"), 1)
  await advance(600)
  assert.equal(queue.size, 0)
  const history = queue.history()
  assert.deepEqual(history.failures, { "read:network_reset": 1 })
  assert.equal(history.resets.count, 1)
  const reset = history.resets.recent[0]!
  assert.equal(reset.phase, "read")
  assert.equal(reset.route, undefined)
  assert.equal(reset.documentBytes, 0)
  assert.equal(reset.headers, true)
  assert.deepEqual(history.resets.byRoute, {})
  assert.equal(reports.at(-1)?.recovery?.failures["read:network_reset"], 1)
}

// Every incident adds to the lifetime failure count, but retained incidents and
// reset details stay bounded and contain no keys or payloads.
{
  const rows = new Map<string, ReturnType<typeof stored>>()
  const { queue, advance } = fixture({
    async read(row) { return { value: rows.get(row.key) ?? null } },
    async send([row]) { rows.set(row!.key, stored(row!)); return resetError() },
  })
  for (let i = 0; i < 20; i++) {
    queue.enqueue(put(1, "secret_" + i + "_key", "secret payload"))
    await advance(50)
    assert.equal(queue.size, 0)
  }
  const history = queue.history()
  assert.equal(history.totalIncidents, 20)
  assert.equal(history.incidents.length, 16)
  assert.equal(history.incidents[0]!.startedAt, 15 + 4 * 50)
  assert.equal(history.failures["create:network_reset"], 20)
  assert.equal(history.resets.count, 20)
  assert.deepEqual(history.resets.byRoute, { direct: 20 })
  assert.equal(history.resets.recent.length, 16)
  assert.equal(history.resets.recent[0]!.incident, 5)
  assert.equal(history.resets.recent.at(-1)!.incident, 20)
  assert.doesNotMatch(JSON.stringify(history), /secret_|payload/)
  assert.equal(failureSummary({ b: 2, a: 1, c: 3, d: 1, e: 1, f: 1, g: 1, h: 1 }), "c=3,b=2,a=1,d=1,e=1,f=1,+2more")
}

// Repeated resets walk the full route rotation, including the wider padded
// route, and still commit the replacement exactly once.
{
  let remote: ReturnType<typeof stored> | null = stored(put(1), "at-1")
  const routes: Array<WriteRoute | undefined> = []
  let attempts = 0, commits = 0
  const { queue, advance } = fixture({
    async read() { return { value: remote } },
    async send(rows, guard, route) {
      routes.push(route)
      if (++attempts <= 4) return resetError()
      assert.equal(guard, "at-1")
      remote = stored(rows[0]!, "at-2")
      commits++
      return undefined
    },
  })
  queue.enqueue(put(2), 1)
  await advance(10_000)
  assert.equal(queue.size, 0)
  assert.deepEqual(routes, ["direct", "padded", "transaction", "padded", "wide"])
  assert.equal(commits, 1)
  const history = queue.history()
  assert.equal(history.failures["replace:network_reset"], 4)
  assert.equal(history.resets.count, 4)
  assert.deepEqual(history.resets.byRoute, { direct: 1, padded: 2, transaction: 1 })
  assert.deepEqual(history.resets.recent.map(entry => entry.route), ["direct", "padded", "transaction", "padded"])
}

// Settings-shaped 8 KB saves with coalesced edits and lost acknowledgments
// over real loopback sockets converge without replaying a stored revision.
{
  const driver = await storeFaults()
  try {
    const db = createClient({ url: driver.env.TS_URL!, apiKey: driver.env.TS_KEY! }).db("main")
    const base = {
      id: "main",
      rent_state: { at: 1, balance_usd: 12, day_usd: 2, month_usd: 30 },
      rents: { a: { key: "x" }, b: { key: "y" }, c: { key: "z" } },
      rent_images: { shared: { at: 1 } },
    }
    const table = driver.ts.rawCollection("settings")
    table.set("main", { ...base, rev: 1 })
    const storage = terraStorage(db)
    const queue = writeQueue(() => {})
    queue.start(storage)
    const newer = { ...base, note: "m".repeat(8100), step: 3, rev: 3 }
    let lostReplies = 0
    driver.hooks.after = ops => {
      if (!ops.some(op => op.op === "Upsert" && op.collection === "settings" && op.id === "main")) return undefined
      if (lostReplies++ === 0) {
        queue.enqueue({ collection: "settings", key: "settings main", id: "main", rev: 3, json: JSON.stringify(newer) }, 2)
        return "reset"
      }
      return lostReplies <= 2 ? "reset" : undefined
    }
    queue.enqueue({ collection: "settings", key: "settings main", id: "main", rev: 2,
      json: JSON.stringify({ ...base, note: "n".repeat(8000), step: 2, rev: 2 }) }, 1)
    const start = performance.now()
    while (queue.size && performance.now() - start < 5000) await Bun.sleep(10)
    assert.equal(queue.size, 0, "settings recovery stuck: " + JSON.stringify(queue.diagnostics()))
    assert.deepEqual(driver.errors, [])
    assert.deepEqual(table.get("main"), newer)
    assert.equal(driver.committed.filter(op => op.op === "Upsert" && op.collection === "settings" && op.id === "main").length, 2,
      "each stored settings revision must be committed once")
    const history = queue.history()
    assert.equal(history.totalIncidents, 1)
    assert.equal(history.failures["replace:network_reset"], 2)
    assert.equal(history.resets.count, 2)
    assert.equal(history.resets.recent.length, 2)
    for (const reset of history.resets.recent) {
      assert.ok(reset.documentBytes! > 8000, "large settings payload missing from reset diagnostics")
      assert.equal(reset.phase, "replace")
    }
    assert.doesNotMatch(JSON.stringify(history), /nnnn|mmmm|rent_state|settings main/)
  } finally { await driver.close() }
}

console.log("store-recurring: cumulative failures, read and write reset details, bounded retention, wide route and large settings recovery without duplicate replay passed.")
