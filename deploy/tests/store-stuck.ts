/** Writes that could never settle: each case must finish without replacing data this process did not write. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { writeQueue, type Storage, type Write } from "../../src/write-queue.ts"
import { storeFaults } from "../store-faults.ts"

const lost = { kind: "network", status: null, outcomeUnknown: true, retryable: false } as const
const exists = { kind: "http", status: 409, outcomeUnknown: false, retryable: false } as const
const put = (rev: number, text = "v" + rev, key = "k"): Write =>
  ({ collection: "test", key, id: key, rev, json: JSON.stringify({ rev, text }) })
type Remote = { data: Record<string, unknown>; updatedAt: string } | null

/** A server with real conditions. `fault` decides what the caller hears, and may hold a commit back. */
function fixture(first: Remote, fault: (n: number, commit: () => boolean) => Awaited<ReturnType<Storage["send"]>> | "normal") {
  let now = 0, sends = 0, version = 0
  let timer: { at: number; run(): void } | undefined
  const server = { remote: first }
  const health: boolean[] = []
  const queue = writeQueue(failed => health.push(failed), {
    now: () => now, random: () => 0,
    alarm(ms, run) { timer = { at: now + ms, run }; return () => { timer = undefined } },
  })
  queue.start({
    async read() { return { value: server.remote } },
    async send(rows, guard) {
      const row = rows[0]!
      const commit = () => {
        if ((server.remote?.updatedAt ?? null) !== (guard ?? null)) return false
        server.remote = row.json ? { data: JSON.parse(row.json), updatedAt: "at-" + ++version } : null
        return true
      }
      const said = fault(++sends, commit)
      return said === "normal" ? commit() ? undefined : exists : said
    },
  })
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
  return { queue, advance, health, server, sends: () => sends }
}

const cases: Record<string, () => Promise<void>> = {
  async "an earlier uncertain save lands after a later one was tried"() {
    let late: (() => boolean) | undefined
    const f = fixture({ data: { rev: 1, text: "v1" }, updatedAt: "seed" }, (n, commit) => {
      if (n === 1) { late = commit; return lost }
      if (n === 2) { assert.ok(late!()); assert.equal(commit(), false); return lost }
      return "normal"
    })
    f.queue.enqueue(put(2), 1)
    await f.advance(100)
    f.queue.enqueue(put(3), 2)
    await f.advance(120_000)
    assert.equal(f.queue.size, 0, "stuck behind its own earlier save")
    assert.deepEqual(f.server.remote?.data, { rev: 3, text: "v3" })
  },
  async "a replayed create says 409 for its own row while a newer edit waits"() {
    const f = fixture(null, (n, commit) => {
      if (n !== 1) return "normal"
      assert.ok(commit())
      f.queue.enqueue(put(2), 1)
      return exists
    })
    f.queue.enqueue(put(1))
    await f.advance(120_000)
    assert.equal(f.queue.size, 0, "stuck behind its own create")
    assert.deepEqual(f.server.remote?.data, { rev: 2, text: "v2" })
  },
  async "the same content under an older revision settles"() {
    const f = fixture({ data: { rev: 1, text: "same" }, updatedAt: "seed" }, () => "normal")
    f.queue.enqueue(put(5, "same"))
    await f.advance(120_000)
    assert.equal(f.queue.size, 0, "stuck on identical content")
    assert.deepEqual(f.server.remote?.data, { rev: 5, text: "same" })
  },
  async "a hot key becomes healthy once its save is confirmed"() {
    let during: boolean[] | undefined
    const f = fixture(null, n => {
      if (n === 1) return lost
      if (n === 30) during = [...f.health]
      // An edit arrives during every save, so the slot itself never empties.
      if (n < 40) f.queue.enqueue(put(n + 1), n)
      return "normal"
    })
    f.queue.enqueue(put(1))
    await f.advance(120_000)
    assert.deepEqual(during, [true, false], "still unhealthy after 28 confirmed saves")
    assert.equal(f.queue.size, 0)
  },
  async "different content is never replaced"() {
    for (const base of [undefined, 1]) {
      const theirs = { data: { rev: 2, text: "theirs" }, updatedAt: "other" }
      const f = fixture(theirs, () => "normal")
      f.queue.enqueue(put(5, "ours"), base)
      await f.advance(120_000)
      assert.deepEqual(f.server.remote, theirs)
      assert.equal(f.queue.size, 1, "an unsaved change was reported as saved")
      assert.equal(f.health.at(-1), true)
    }
  },
  async "an identical row deleted elsewhere is not recreated"() {
    const f = fixture(null, () => "normal")
    f.queue.enqueue(put(5, "same"), 1)
    await f.advance(120_000)
    assert.equal(f.server.remote, null)
    assert.equal(f.queue.size, 1)
  },
  async "a refused delete does not excuse recreating a row removed elsewhere"() {
    const f = fixture({ data: { rev: 1, text: "v1" }, updatedAt: "seed" }, n => {
      if (n !== 1) return "normal"
      f.server.remote = null
      f.queue.enqueue(put(3), 2)
      return exists
    })
    f.queue.enqueue({ ...put(2), json: null }, 1)
    await f.advance(120_000)
    assert.equal(f.server.remote, null)
    assert.equal(f.queue.size, 1)
  },
  async "an old delete does not excuse recreating a row removed after a confirmed save"() {
    const f = fixture({ data: { rev: 1, text: "v1" }, updatedAt: "seed" }, (n, commit) => {
      if (n === 1) { assert.ok(commit()); f.queue.enqueue(put(3), 2); return lost }
      if (n === 2) {
        assert.ok(commit())
        f.queue.enqueue(put(4), 3)
        f.server.remote = null
        return undefined
      }
      return "normal"
    })
    f.queue.enqueue({ ...put(2), json: null }, 1)
    await f.advance(120_000)
    assert.equal(f.server.remote, null)
    assert.equal(f.queue.size, 1)
  },
  async "diagnostics name the cause without contents"() {
    const f = fixture({ data: { rev: 2, text: "secret theirs" }, updatedAt: "other" }, () => "normal")
    f.queue.enqueue(put(5, "secret ours", "secret key"))
    await f.advance(60_000)
    const seen = f.queue.diagnostics()
    assert.deepEqual(seen, { pending: 1, writing: 0, recovering: 0, waiting: 1, oldestMs: 60_000, causes: { conflict: 1 } })
    assert.doesNotMatch(JSON.stringify(seen), /secret/)
  },
  async "a receipt whose lookup failed does not block the private store"() {
    const home = mkdtempSync(join(tmpdir(), "ichor-store-stuck-"))
    const driver = await storeFaults()
    Object.assign(process.env, driver.env, { ICHOR_HOME: home })
    const lines: string[] = [], original = console.error
    console.error = (...args) => { lines.push(args.join(" ")) }
    try {
      const first = { id: "delivery-1", at: 1000 }
      driver.ts.seedPrivate("github_events", first.id, first)
      driver.ts.seedPrivate("other_writer", "row", { by: "them" })
      const store = await import("../../src/store.ts")
      const p = await import("../../src/private-store.ts")
      await store.openStore()
      const events = p.privateTable<typeof first>("github_events"), rows = p.privateTable("ordinary")
      assert.equal(events.has(first.id), false, "receipts stay out of startup")
      driver.hooks.before = ops => ops[0]!.op === "Get" ? "unavailable" : undefined
      assert.equal(await p.ensurePrivate("github_events", first.id), undefined)
      driver.hooks.before = undefined
      events.set(first.id, { ...first, at: 2000 })
      for (let i = 0; i < 6; i++) rows.set("r" + i, { i })
      await p.settledPrivate(8000)
      assert.deepEqual(lines, ["TerraScale has unconfirmed writes in the private store. class=http_409 pending=7"])
      assert.equal(p.privateWritesPending(), false, "the private store stayed stuck")
      assert.equal(store.state.ok, true)
      assert.deepEqual(driver.ts.privateRows("github_events"), [first], "the first receipt was replaced")
      assert.deepEqual(events.get(first.id), first)
      assert.equal(driver.ts.privateRows("ordinary").length, 6)
      // The kept receipt has a known revision, so its later removal is an ordinary guarded delete.
      assert.ok(events.del(first.id))
      await p.settledPrivate(3000)
      assert.deepEqual(driver.ts.privateRows("github_events"), [])

      // One stale socket must not hide a receipt.
      driver.ts.seedPrivate("github_events", "delivery-2", { id: "delivery-2", at: 1 })
      await Bun.sleep(50)
      events.clear()
      await p.settledPrivate(3000)
      const doc = "github_events__k_delivery-3"
      driver.ts.rawCollection("private_kv").set(doc, { ns: "github_events", k: "delivery-3", v: { id: "delivery-3", at: 1 }, rev: 7 })
      let resets = 0
      driver.hooks.before = ops => ops[0]!.id === doc && !resets++ ? "reset" : undefined
      assert.deepEqual(await p.ensurePrivate("github_events", "delivery-3"), { id: "delivery-3", at: 1 })
      assert.deepEqual(driver.errors, [])
    } finally {
      console.error = original
      await driver.close()
      rmSync(home, { recursive: true, force: true })
    }
  },
}

let failed = 0
for (const [name, run] of Object.entries(cases)) {
  try { await run(); console.log("ok   " + name) }
  catch (e) { failed++; console.log("FAIL " + name + ": " + (e instanceof Error ? e.message.split("\n")[0] : e)) }
}
process.exit(failed ? 1 : 0)
