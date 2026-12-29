/** Real Bun HTTP listener, SDK, authenticated diagnostics and shutdown against loopback storage. */
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { WriteDiagnostics } from "../../src/write-queue.ts"
import { freePort } from "../side.ts"
import { storeFaults } from "../store-faults.ts"

const hidden = "fixtureprivate"
const ns = hidden + "ns", id = hidden + "id"
if (process.argv[2] === "--serve-api") {
  assert.match(process.env.TS_URL!, /^http:\/\/127\.0\.0\.1:\d+$/)
  await import("../../src/main.ts")
  const store = await import("../../src/store.ts")
  const { privateTable, createPrivateOnce } = await import("../../src/private-store.ts")
  await store.settled()
  store.save("user", { id, name: hidden + "new", role: "guest", email: "guest@example.invalid", at: 1 })
  privateTable(ns).set(id, { text: hidden + "new" })
  for (let i = 0; i < 250 && store.state.ok; i++) await Bun.sleep(10)
  assert.equal(store.state.ok, false)
  // The independent receipt must not be queued behind either rejected update.
  await createPrivateOnce("github_events", "independent", { id: "independent", at: Date.now() })
} else {
  type Snapshot = { public: WriteDiagnostics; private: WriteDiagnostics & { creating: number } }
  async function run(timeout: boolean) {
    const home = mkdtempSync(join(tmpdir(), "ichor-storage-api-"))
    const origin = "http://127.0.0.1:" + freePort()
    const driver = await storeFaults()
    const { ts, hooks } = driver
    const token = crypto.randomUUID()
    ts.seed("user", { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: 1 })
    ts.seedSession({ user: "owner", email: "owner@example.invalid", token })
    ts.seed("user", { id, name: hidden + "old", role: "guest", email: "guest@example.invalid", at: 1 })
    ts.seedPrivate(ns, id, { text: hidden + "old" })
    const held = Promise.withResolvers<void>()
    let blocking = true
    hooks.before = async ops => {
      if (blocking && ops.some(op => op.id === id || op.id === ns + "__k_" + id)) return "unavailable"
      if (ops.some(op => op.id === "github_events__k_independent")) await held.promise
    }
    const child = Bun.spawn([process.execPath, import.meta.path, "--serve-api"], {
      env: { ...driver.env, PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home, ICHOR_EMPTY: "1",
        ICHOR_HOST: "127.0.0.1", ICHOR_PORT: new URL(origin).port, ICHOR_ORIGIN: origin, ICHOR_DEV: "1",
        ICHOR_TEST: "1", ICHOR_OWNER: "owner@example.invalid" },
      stdout: "ignore", stderr: "pipe",
    })
    const watchdog = setTimeout(() => child.kill("SIGKILL"), 25_000)
    const errors = new Response(child.stderr).text()
    const url = origin + "/api/storage"
    const until = async (f: () => Promise<boolean>, description: string) => {
      const end = Date.now() + 12_000
      while (!await f()) {
        assert.equal(child.exitCode, null, "test server exited before " + description)
        assert.ok(Date.now() < end, description)
        await Bun.sleep(20)
      }
    }
    try {
      await until(async () => !!await fetch(origin + "/health").then(r => r.ok, () => false), "server startup")
      const auth = { authorization: "Bearer " + readFileSync(join(home, "key"), "utf8").trim() }
      async function inspect(): Promise<Snapshot> {
        const response = await fetch(url, { headers: auth })
        assert.equal(response.status, 200, "bearer-only storage diagnostics")
        assert.equal(response.headers.get("cache-control"), "no-store")
        const text = await response.text()
        assert(!text.includes(hidden) && !text.includes("github_events") && !text.includes("private_kv"))
        return JSON.parse(text)
      }
      await inspect()
      assert.equal((await fetch(url)).status, 401)
      assert.equal((await fetch(url, { headers: { cookie: "ichor=" + token } })).status, 401)
      assert.equal((await fetch(url, { headers: { authorization: "Bearer invalid" } })).status, 401)
      assert.equal((await fetch(url, { headers: { ...auth, origin: "https://elsewhere.invalid" } })).status, 403)
      assert.ok((await fetch(url, { method: "POST", headers: auth })).status >= 400)
      await until(async () => {
        const d = await inspect()
        return d.private.creating === 1 && d.public.oldestMs >= 40 && d.private.oldestMs >= 40
          && d.public.causes.http_503 === 1 && d.private.causes.http_503 === 1
      }, "both unconfirmed writes and active create")
      const seen = await inspect()
      const historyUrl = url + "?history=1"
      assert.equal((await fetch(historyUrl, { headers: { cookie: "ichor=" + token } })).status, 401)
      const past = async () => {
        const result = await fetch(historyUrl, { headers: auth })
        assert.equal(result.status, 200)
        assert.equal(result.headers.get("cache-control"), "no-store")
        const text = await result.text()
        assert.ok(!text.includes(hidden) && !text.includes("github_events") && !text.includes("private_kv") && !text.includes(token))
        return JSON.parse(text).history
      }
      const incident = await past()
      for (const which of ["public", "private"]) {
        assert.ok(incident?.[which].incidents.length, which + " outage missing from history")
        assert.ok(Object.keys(incident[which].incidents.at(-1).failures).some(k => k.endsWith(":http_503")))
        assert.ok(Object.keys(incident[which].failures).some(k => k.endsWith(":http_503")))
        assert.ok(Number.isInteger(incident[which].resets?.count) && Array.isArray(incident[which].resets?.recent))
      }
      const fields = ["causes", "oldestMs", "pending", "recovering", "waiting", "writing"]
      assert.deepEqual(Object.keys(seen).sort(), ["private", "public"])
      assert.deepEqual(Object.keys(seen.public).sort(), fields)
      assert.deepEqual(Object.keys(seen.private).sort(), [...fields, "creating"].sort())
      assert.equal(seen.public.pending, 1)
      assert.equal(seen.private.pending, 2)
      const health = await (await fetch(origin + "/health")).json() as { store: { ok: boolean } }
      assert.deepEqual(Object.keys(health.store).sort(), ["kind", "ok"])
      assert.equal(health.store.ok, false)
      console.log("Bearer GET only, no-store, cookie and wrong origin rejected. Aggregate diagnostics", JSON.stringify(seen))
      held.resolve()
      await until(async () => (await inspect()).private.creating === 0, "independent receipt")
      assert.equal(ts.privateRows("github_events").length, 1)
      if (!timeout) {
        blocking = false
        await until(async () => {
          const d = await inspect()
          return d.public.pending === 0 && d.private.pending === 0
        }, "both queues to drain")
        const clear = await inspect()
        const ended = await past()
        assert.ok(ended.public.incidents.at(-1).recoveredAt && ended.private.incidents.at(-1).recoveredAt)
        console.log("Operator can distinguish the public and private outage histories after both queues empty")
        assert.equal(clear.public.oldestMs + clear.private.oldestMs, 0)
        assert.deepEqual([clear.public.causes, clear.private.causes], [{}, {}])
      }
      const start = performance.now()
      child.kill("SIGTERM")
      assert.equal(await child.exited, 0)
      const elapsed = Math.round(performance.now() - start)
      assert.ok(timeout ? elapsed >= 3800 && elapsed < 11000 : elapsed < 5500, "shutdown took " + elapsed + "ms")
      const logs = await errors
      assert.equal(logs.includes("shutdown with unconfirmed writes"), timeout)
      assert(!logs.includes(hidden) && !logs.includes("private_kv") && !logs.includes("github_events"))
      const expected = hidden + (timeout ? "old" : "new")
      assert.equal(ts.get("user", id)?.name, expected)
      assert.equal(ts.privateRows(ns)[0]?.text, expected)
      assert.equal(driver.errors.length, 0)
      console.log("Independent receipt bypassed blocked queues. SIGTERM", JSON.stringify({ timeout, elapsed,
        originalRowsPreserved: timeout, bothUpdatesConfirmed: !timeout, warning: timeout }))
    } finally {
      clearTimeout(watchdog)
      held.resolve()
      if (child.exitCode === null) child.kill("SIGKILL")
      await child.exited
      await driver.close()
      rmSync(home, { recursive: true, force: true })
    }
  }
  await run(false)
  await run(true)
}
