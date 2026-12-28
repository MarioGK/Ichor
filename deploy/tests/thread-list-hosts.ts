/** Scheduled workspace reads use a private store and a simulated worker clock. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "ichor-list-hosts-"))
process.on("exit", () => rmSync(home, { recursive: true, force: true }))
Object.assign(process.env, { ICHOR_HOME: home, HOME: home, ICHOR_TEST: "1", TS_KEY: "" })
delete process.env.TS_KEY_FILE
const { save } = await import("../../src/store.ts")
const { byAgent } = await import("../../src/servers.ts")
const { clearThreads } = await import("../../src/threads.ts")
let now = 2_000_000_000_000
save("schedule", { id: "threads", on: true, tz: "UTC", when: { days: [1], every: 30 }, from: now })
for (const id of ["a", "b", "c"]) save("project", {
  id, name: id, url: "", branch: "main", rule: "any", servers: [], push: "ask",
  models: { god: "", leader: "", party: "", judge: "", helper: "" },
})
for (const id of ["away", "mirror", "drops", "hang", "husk"]) {
  save("server", { id, ssh: (id === "mirror" ? "away" : id) + ".invalid", on: true })
}
const rows = Array.from({ length: 1334 }, (_, i) => ({
  threadId: String(i), title: "Busy", projectId: "remote", status: "running",
  createdAt: new Date(1).toISOString(), updatedAt: new Date(1).toISOString(), link: "",
}))
const ok = (out: string) => ({ ok: true, out, err: "" })
const failed = { ok: false, out: "", err: "unavailable" }
const reads: string[] = [], limits: number[] = [], sweeps: string[] = []
let details = 0, hanging = false
const outer: number[] = []
byAgent.run = async (s, script, env, _, ms) => {
  if (env.FAST_INVENTORY) return failed
  if (script.includes("thread list")) {
    reads.push(s.id + "/" + env.ID)
    limits.push(ms)
    if (s.id === "hang") {
      hanging = true
      return new Promise<never>(() => {})
    }
    if (s.id === "husk" && env.ID === "a") return failed
    if (s.id === "husk" && env.ID === "b") return ok(JSON.stringify([rows[0], rows[0]]))
    if (s.id === "drops" && reads.filter(x => x === "drops/a").length === 1) return ok("[]")
    const delay = s.id === "husk" ? (reads.at(-2) === "husk/c" ? 20_000 : 8_218) : Infinity
    now += Math.min(ms, delay)
    return delay > ms ? failed : ok(JSON.stringify(rows))
  }
  if (script.includes("thread show")) {
    details++
    return ok(JSON.stringify({ thread: { ...rows[Number(env.ID)], branch: "ichor/busy" } }))
  }
  if (env.MODE) { sweeps.push(s.id); return ok("@done") }
  if (env.SQL) return ok("@projects []")
  throw Error("Unexpected worker command")
}
const realNow = Date.now
const realTimeout = globalThis.setTimeout
// Fire the outer deadline without sleeping when the transport never resolves.
globalThis.setTimeout = new Proxy(realTimeout, {
  apply(target, self, args) {
    if (hanging) {
      hanging = false
      outer.push(args[1])
      now += args[1]
      queueMicrotask(args[0])
      return
    }
    return Reflect.apply(target, self, args)
  },
})
Date.now = () => now
try {
  const r = save("routine", { id: "pass", kind: "threads", project: "", at: now, state: "running", slot: now, manual: false })
  const result = await clearThreads(r, { now })
  assert.equal(details, 1334, "Husk's 8,218 ms list must reach folder inspection")
  assert.deepEqual(reads, ["away/a", "drops/a", "drops/a", "hang/a", "husk/a", "husk/b", "husk/c", "husk/c", "husk/c"])
  assert.deepEqual(outer, [32_000])
  assert(limits.every(ms => ms === 30_000))
  assert.deepEqual(sweeps, ["husk"])
  assert.match(result.changes!.join(" "), /Could not reach away/)
  assert.match(result.changes!.join(" "), /Left folders for a on drops/)
  console.log("Inspected 1,334 threads through slow rechecks, with one timeout per unavailable host.")
} finally {
  globalThis.setTimeout = realTimeout
  Date.now = realNow
}
