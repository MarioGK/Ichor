/** Exercise real SDK events with a held GET, interrupted reads and a late subscription. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { fakeTs } from "../fake-ts.ts"
import { kinds } from "../../src/schema.ts"

const home = mkdtempSync(tmpdir() + "/ichor-stream-")
const connect = Promise.withResolvers<void>(), page = Promise.withResolvers<void>(), slow = Promise.withResolvers<void>()
const attempts = new Map<string, number>()
let bulk = 0, individual = 0, scans = 0, held = false, reading = 0, peak = 0, replies = 0
const ts = fakeTs({
  reconnectMs: 25,
  async intercept(path, respond) {
    if (path.endsWith("/events")) await connect.promise
    if (path.endsWith("/collections/bulk/create")) bulk++
    if (path.endsWith("/collections")) individual++
    const result = await respond()
    if (path.endsWith("/rooms/query") || path.endsWith("/rooms/documents")) {
      if (++scans === 2) { held = true; await page.promise }
    }
    if (path.endsWith("/transactions")) {
      const receipt = await result.clone().json() as { results: { document?: unknown }[] }
      assert.ok(!receipt.results[0]!.document)
      // First response lost after commit, second response names the wrong operation.
      if (++replies === 1) return new Response("{", { headers: { "content-type": "application/json" } })
      return Response.json({ results: [{ ...receipt.results[0], op: "Delete" }] })
    }
    if (path.includes("/documents/")) {
      const id = path.split("/").at(-1)!
      attempts.set(id, (attempts.get(id) ?? 0) + 1)
      if (id.startsWith("slow")) {
        peak = Math.max(peak, ++reading)
        await slow.promise
        reading--
      }
      if (id.endsWith("retry") && attempts.get(id) === 1) {
        return Response.json({ error: { code: "busy", message: "busy" } }, { status: 503 })
      }
    }
    return result
  },
})
Object.assign(process.env, ts.env, { ICHOR_HOME: home })
async function until(what: string, done: () => boolean) {
  const deadline = Date.now() + 5000
  while (!done()) {
    assert.ok(Date.now() < deadline, "waiting for " + what)
    await Bun.sleep(5)
  }
}
let code = 0
try {
  const store = await import("../../src/store.ts")
  const { privateTable, createPrivateOnce } = await import("../../src/private-store.ts")
  const { terraStorage } = await import("../../src/write-queue.ts")
  const table = privateTable("live")
  const ids = Array.from({ length: 12 }, (_, i) => "slow" + i)
  for (const id of [...ids, "stale", "retry"]) ts.seed("room", { id, name: "initial" })
  ts.seedPrivate("live", "retry", { secret: true })
  await store.openStore()
  assert.equal(scans, 1)
  ts.seed("room", { id: "gap", name: "missed" })
  connect.resolve()
  await until("catch-up scan", () => held)
  ts.remove("room", "stale")
  await until("deletion while an old page is in flight", () => !store.get("room", "stale"))
  page.resolve()
  await until("gap covered", () => !!store.get("room", "gap"))
  assert.equal(store.get("room", "stale"), undefined)

  for (const id of ids) ts.remove("room", id)
  await until("held read", () => reading > 0)
  ts.seed("room", { id: "fast", name: "arrived" })
  ts.seed("room", { id: ids[0], name: "recreated" })
  await until("unrelated update before held reads finish", () => !!store.get("room", "fast"))
  await until("recreation", () => store.get("room", ids[0]!)?.name === "recreated")
  slow.resolve()
  await until("remaining deletes", () => ids.slice(1).every(id => !store.get("room", id)))
  assert.equal(store.get("room", ids[0]!)?.name, "recreated")
  assert.ok(peak <= 6)
  ts.remove("room", "retry")
  ts.remove("private_kv", "live__k_retry")
  await until("public and private retries", () => !store.get("room", "retry") && !table.has("retry"))
  for (const key of ["retry", "live__k_retry"]) assert.equal(attempts.get(key), 2)

  assert.deepEqual(await createPrivateOnce("live", "winner", { n: 1 }), { n: 1 })
  assert.equal(attempts.get("live__k_winner"), 1)
  const bad = await terraStorage(store.db!).send([{ collection: "rooms", key: "room x", id: "x", rev: 1, json: '{"rev":1}' }])
  assert.equal(bad?.outcomeUnknown, true)
  assert.equal(ts.txCount(), 2)
  assert.equal(store.all("room").some(r => r.id.includes("live__")), false)
  ts.disconnect()
  ts.seed("room", { id: "offline", name: "during disconnect" })
  await until("reconnect snapshot", () => !!store.get("room", "offline") && scans >= 3)
  assert.equal(bulk, 1)
  assert.equal(individual, 0)
  console.log("Live store passed late open, reconnect, stale page, bounded reads, recreation, private and public retry, lost and invalid receipts",
    { bulk, collections: kinds.length + 1, scans, peak })
} catch (e) {
  console.error(e)
  code = 1
} finally {
  connect.resolve()
  slow.resolve()
  page.resolve()
  await ts.close()
  rmSync(home, { recursive: true, force: true })
  process.exit(code)
}
