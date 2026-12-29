/** The real server and queues against loopback storage: Ichor refuses to leave with unsaved writes, and saves the last ones when it has agreed. */
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LeaveAnswer } from "../../src/leave.ts"
import { freePort } from "../side.ts"
import { storeFaults } from "../store-faults.ts"

const ns = "leavens", id = "leaveid"
type Store = "public" | "private"
if (process.argv[2] === "--serve") {
  assert.match(process.env.TS_URL!, /^http:\/\/127\.0\.0\.1:\d+$/)
  const store = await import("../../src/store.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  process.on("message", (m: { write?: Store }) => {
    if (m.write === "public") store.save("user", { id, name: "new", role: "guest", email: "guest@example.invalid", at: 1 })
    if (m.write === "private") privateTable(ns).set(id, { text: "new" })
  })
  await import("../../src/main.ts")
} else {
  async function server() {
    const home = mkdtempSync(join(tmpdir(), "ichor-leave-")), origin = "http://127.0.0.1:" + freePort(), driver = await storeFaults()
    driver.ts.seed("user", { id, name: "old", role: "guest", email: "guest@example.invalid", at: 1 })
    driver.ts.seedPrivate(ns, id, { text: "old" })
    let down = false, canLeave = false
    const answers: LeaveAnswer[] = []
    driver.hooks.before = ops => down && ops.some(op => op.id === id || op.id === ns + "__k_" + id) ? "unavailable" : undefined
    const child = Bun.spawn([process.execPath, import.meta.path, "--serve"], {
      env: { ...driver.env, PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home, ICHOR_EMPTY: "1", ICHOR_HOST: "127.0.0.1", ICHOR_PORT: new URL(origin).port,
        ICHOR_ORIGIN: origin, ICHOR_DEV: "1", ICHOR_TEST: "1", ICHOR_OWNER: "owner@example.invalid", ICHOR_FOLLOWED: "1" },
      stdout: "ignore", stderr: "ignore",
      ipc(m: LeaveAnswer | { canLeave: true }) { if ("canLeave" in m) canLeave = true; else answers.push(m) },
    })
    const until = async (ok: () => unknown, what: string) => { for (const end = Date.now() + 15_000; !await ok(); await Bun.sleep(20)) assert.ok(Date.now() < end && child.exitCode === null, what) }
    const health = () => fetch(origin + "/health").then(async r => r.ok ? await r.json() as { store: { ok: boolean } } : undefined, () => undefined)
    const close = async () => { if (child.exitCode === null) child.kill("SIGKILL"); await child.exited; await driver.close(); rmSync(home, { recursive: true, force: true }) }
    try {
      await until(health, "The server does not start.")
      await until(() => canLeave, "Ichor does not say that it can be asked to leave.")
    } catch (e) { await close(); throw e }
    return {
      child, health, until,
      read: (path: string, method = "GET", authorized = true) => fetch(origin + path, { method, signal: AbortSignal.timeout(2_000),
        headers: authorized ? { authorization: `Bearer ${readFileSync(join(home, "key"), "utf8").trim()}` } : {} }),
      down(x: boolean) { down = x },
      write: (store: Store) => child.send({ write: store }),
      send: (leave: number) => child.send({ leave }),
      async ask() { const n = answers.length; child.send({ leave: Date.now() + 3_000 }); await until(() => answers.length > n, "No answer."); return answers[n]! },
      stored: () => ({ public: driver.ts.get("user", id)?.name, private: driver.ts.privateRows(ns)[0]?.text }),
      close,
    }
  }
  const cases: Record<string, () => Promise<void>> = {
    ...Object.fromEntries((["public", "private"] as const).map(store => [`a failed ${store} write keeps it here until it is saved`, async () => {
      const s = await server()
      try {
        s.down(true); s.write(store)
        await s.until(async () => (await s.health())?.store.ok === false, "The failure is not seen.")
        const no = await s.ask()
        assert.deepEqual(Object.keys(no).sort(), ["leaving", "oldestMs", "pending", "until"], "Only counts leave the process")
        assert.equal(no.leaving, false); assert.equal(no.pending, 1)
        assert.ok(await s.health(), "It must go on after a refusal")
        s.down(false)
        await s.until(async () => (await s.health())?.store.ok, "The write is not saved.")
        // A question from the past gets no answer, and does not end it.
        s.send(Date.now() - 1); await Bun.sleep(200); assert.ok(await s.health())
        assert.equal((await s.ask()).leaving, true)
        assert.equal(await s.child.exited, 0); assert.equal(s.stored()[store], "new")
      } finally { await s.close() }
    }])),
    async "storage that goes away after it agreed: it stays longer than an ordinary stop, and saves"() {
      const s = await server()
      try {
        s.down(true); s.write("public"); s.write("private")
        assert.equal((await s.ask()).leaving, true)
        await Bun.sleep(300)
        const info = await s.read("/api/storage")
        assert.equal(info.status, 200, "A failed final write must not close operator diagnostics")
        const queues = await info.json() as Record<Store, { pending: number }>
        assert.equal(queues.public.pending, 1)
        assert.equal(queues.private.pending, 1)
        const followup = await s.ask()
        assert.equal(followup.leaving, true, "An accepted handoff cannot return to service on a repeat question")
        assert.equal(followup.pending, 2)
        assert.equal((await s.read("/api/storage", "GET", false)).status, 401)
        assert.equal((await s.read("/api/state")).status, 200)
        assert.equal((await s.read("/health")).status, 503, "Do not advertise a draining process as ready")
        for (const [path, method] of [["/api/order", "POST"], ["/auth/login", "GET"], ["/live", "GET"], ["/relay/model", "POST"]] as const) {
          const refused = await s.read(path, method)
          assert.equal(refused.status, 503, path)
          assert.equal(refused.headers.get("retry-after"), "2", path)
        }
        await Bun.sleep(11_800)
        assert.equal(s.child.exitCode, null, "It ended with unsaved writes"); assert.deepEqual(s.stored(), { public: "old", private: "old" })
        s.down(false)
        assert.equal(await s.child.exited, 0); assert.deepEqual(s.stored(), { public: "new", private: "new" })
      } finally { await s.close() }
    },
    ...Object.fromEntries((["SIGTERM", "disconnect"] as const).map(how => [`while it waits, ${how} makes the stop short again`, async () => {
      const s = await server()
      try {
        s.down(true); s.write("public")
        assert.equal((await s.ask()).leaving, true)
        await Bun.sleep(5_000); assert.equal(s.child.exitCode, null)
        const began = Date.now()
        if (how === "SIGTERM") s.child.kill("SIGTERM"); else s.child.disconnect()
        assert.equal(await s.child.exited, 0); assert.ok(Date.now() - began < 11_000)
      } finally { await s.close() }
    }])),
  }
  const results = await Promise.all(Object.entries(cases).map(async ([name, run]) => {
    const began = Date.now()
    try { await run(); console.log(`PASS ${name} (${((Date.now() - began) / 1000).toFixed(1)} s)`); return true }
    catch (e) { console.log(`FAIL ${name}: ${(e instanceof Error ? e.message : String(e)).split("\n")[0]}`); return false }
  }))
  if (results.includes(false)) process.exit(1)
  console.log("Ichor leaves only when its writes are saved.")
}
