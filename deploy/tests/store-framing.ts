/** Exercise the real SDK and TCP resets, including a lost reply, on loopback only. */
import assert from "node:assert/strict"
import { createClient } from "@terrascale/sdk"
import { terraStorage, writeQueue, type Write } from "../../src/write-queue.ts"
import { storeFaults } from "../store-faults.ts"

const id = "private_test_key", collection = "secret_rows"
const data = { rev: 2, name: "secret body " + "a".repeat(35_134) }
const row: Write = { key: "hidden", collection, id, rev: 2, json: JSON.stringify(data) }
type Case = "shift" | "transaction" | "lost" | "competing" | "bad receipt" | "create" | "delete"

async function test(mode: Case) {
  const driver = await storeFaults()
  const table = driver.ts.rawCollection(collection)
  const writes: Array<{ method: string, pad: number, guard?: string, data?: unknown }> = []
  const reads: string[] = []
  const original = { rev: 1, name: "old" }, other = { rev: 3, name: "other" }
  const watched = mode === "delete" ? { ...row, json: null } : row
  if (mode !== "create") table.set(id, original)
  let savedOther = false, mismatched = false
  try {
    const db = createClient({ url: driver.env.TS_URL!, apiKey: driver.env.TS_KEY!, fetch: async (input, init) => {
      const method = init?.method ?? "GET"
      if (method === "GET") {
        const r = await fetch(input, { ...init, keepalive: false })
        if (r.ok) reads.push((await r.clone().json() as { updatedAt: string }).updatedAt)
        else reads.push("")
        return r
      }
      const pad = new Headers(init?.headers).get("x-ichor-padding")?.length ?? 0
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      const op = body?.operations?.[0]
      writes.push({ method, pad, guard: op?.ifUpdatedAt ?? new URL(input).searchParams.get("expectedUpdatedAt") ?? undefined, data: op?.data ?? body })
      if (method === "POST" && mode === "competing") {
        // Happens between the verification read and the guarded transaction.
        table.set(id, other)
        savedOther = true
      }
      const r = await fetch(input, { ...init, keepalive: false })
      if (method === "POST" && mode === "bad receipt" && r.ok) {
        const body = await r.json() as { results: { document: { id: string } }[] }
        body.results[0]!.document.id = "other"
        mismatched = true
        return Response.json(body)
      }
      return r
    } }).db("main")
    const storage = terraStorage(db)
    // Advance only the scheduler clock. Every operation still uses a real TCP socket.
    let now = 0
    const queue = writeQueue(() => {}, {
      now: () => now, random: () => 1,
      alarm(ms, run) {
        const timer = setTimeout(() => { now += ms; run() }, 1)
        return () => clearTimeout(timer)
      },
    })
    const useTx = !["shift", "create", "delete"].includes(mode)
    driver.hooks.before = ops => {
      if (ops[0]?.op === "Get") return
      const last = writes.at(-1)!
      if (useTx ? last.method !== "POST" : !last.pad) return "reset"
    }
    driver.hooks.after = ops => {
      if (mode === "lost" && ops[0]?.op === "Upsert") return "reset"
    }
    queue.start(storage)
    queue.enqueue({ ...watched, newer(value) { assert.deepEqual(value, other) } }, mode === "create" ? undefined : 1)
    const start = performance.now()
    while (queue.size && performance.now() - start < 5400) await Bun.sleep(10)
    assert.equal(queue.size, 0, mode + " stuck after " + writes.length + " sends")
    assert.deepEqual(driver.errors, [])
    assert.deepEqual(table.get(id), mode === "delete" ? undefined : savedOther ? other : data)
    assert.equal(driver.committed.length, mode === "competing" ? 0 : 1)
    assert.equal(writes.length, useTx ? 3 : 2)
    assert.ok(reads.length >= writes.length - (mode === "create" ? 1 : 0))
    assert.equal(writes[0]!.pad, 0)
    assert.ok(writes[1]!.pad >= 256 && writes[1]!.pad <= 768)
    if (useTx) assert.deepEqual(writes.map(w => w.method), ["PUT", "PUT", "POST"])
    for (const w of writes) {
      if (mode !== "delete") assert.deepEqual(w.data, data)
      if (mode !== "create") assert.ok(w.guard && w.guard === reads[0])
    }
    if (mode === "bad receipt") assert.ok(mismatched && reads.length > writes.length)
    if (mode === "lost") assert.ok(reads.length > writes.length)
    if (mode === "competing") assert.ok(savedOther)
    if (mode === "transaction") {
      const current = await db.collection(collection).get(id, { cache: "no-store" })
      assert.ok(current.ok && storage.version?.(row.key, 2) === current.data.updatedAt)
    }
    const report = queue.history()
    assert.ok(report.incidents[0]?.recoveredAt)
    const last = report.incidents[0]!.lastReset
    assert.ok(last && last.host === "custom" && last.headers === false && last.documentBytes === Buffer.byteLength(watched.json ?? ""))
    assert.equal(last.route, useTx ? mode === "lost" ? "transaction" : "padded" : "direct")
    assert.equal(report.routes.direct?.count, 1)
    assert.equal(report.routes.padded?.count, 1)
    assert.equal(report.routes.transaction?.count, useTx ? 1 : undefined)
    const line = JSON.stringify(report)
    assert.doesNotMatch(line, /secret|private_test|hidden|127\.0\.0\.1|ECONNRESET|x-ichor-padding|http:|documents|token/i)
    console.log(mode, "writes", writes.map(w => w.method + (w.pad ? "+" + w.pad : "")).join(" "), "reads", reads.length, "commits", driver.committed.length, "ms", Math.round(performance.now() - start))
  } finally { await driver.close() }
}
try {
  for (const batch of [["shift", "transaction", "lost"], ["competing", "bad receipt"], ["create", "delete"]] as const) await Promise.all(batch.map(test))
} catch (error) { console.error(error); process.exit(1) }
