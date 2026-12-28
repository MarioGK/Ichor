/** Scheduled cleanup, simulated worker replies and virtual milliseconds only. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Ran } from "../../src/servers.ts"
import type { Listed } from "../../src/t3.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-thread-list-"))
process.on("exit", () => rmSync(home, { recursive: true, force: true }))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", TS_KEY: "" })
delete process.env.TS_KEY_FILE
const { save, get } = await import("../../src/store.ts")
const { byAgent } = await import("../../src/servers.ts")
const { clearThreads } = await import("../../src/threads.ts")

const original = { setTimeout, clearTimeout }
const realNow = Date.now
const realRun = byAgent.run
let now = 2_000_000_000_000
const old = new Date(1).toISOString()
const row = (threadId: string): Listed => ({
  threadId, title: "Busy", projectId: "remote", status: "running", createdAt: old, updatedAt: old, link: "",
})
const ok = (out: string): Ran => ({ ok: true, out, err: "" })
const failed = { ok: false, out: "", err: "unavailable" }
const list = (rows: Listed[], delay = 0) => ({ rows, delay })
type Reply = { delay: number; rows?: Listed[]; result?: Ran }
const project = (id: string) => save("project", {
  id, name: id, url: "", branch: "main", rule: "any", servers: [], push: "ask",
  models: { god: "", leader: "", party: "", judge: "", helper: "" },
})
const server = (id: string, host = id) => save("server", { id, ssh: host + ".invalid", on: true })
project("ichor")
server("husk")
save("schedule", { id: "threads", on: true, tz: "UTC", when: { days: [1], every: 30 }, from: now })

async function pass(id: string, reply: (worker: string, project: string, call: number) => Reply) {
  const start = now
  const r = save("routine", { id, kind: "threads", project: "", at: now, slot: now, manual: false, state: "running" })
  const calls: Record<string, number> = {}
  const seen = new Set<string>()
  const shown = new Map<string, Listed>()
  const folders: string[] = [], unexpected: string[] = []
  const cli: number[] = [], outer: number[] = []
  let saved = 0, expired = 0, timedOut = 0, cleared = 0
  // The CLI and the caller race independently. Drain promise continuations
  // between events, so the caller can cancel its timer after a reply.
  type Event = { at: number; fire: () => void }
  const events = new Set<Event>()
  const schedule = (ms: number, fire: () => void) => {
    const event = { at: now + ms, fire }
    events.add(event)
    return event
  }
  Object.assign(globalThis, {
    setTimeout(fn: () => void, ms: number) {
      outer.push(ms)
      return schedule(ms, () => { expired++; fn() })
    },
    clearTimeout(event: Event) { if (events.delete(event)) cleared++ },
  })
  byAgent.run = async (s, script, env, _, ms) => {
    if (env.FAST_INVENTORY) return failed
    if (script.includes("thread list") && env.ID) {
      const key = s.id + "/" + env.ID
      calls[key] = (calls[key] ?? 0) + 1
      const plan = reply(s.id, env.ID, calls[key])
      cli.push(ms)
      return new Promise<Ran>(resolve => {
        if (plan.delay === Infinity) return // Transport itself never returns.
        schedule(Math.min(ms, plan.delay), () => {
          if (plan.delay > ms) { timedOut++; resolve(failed); return }
          if (plan.result) { resolve(plan.result); return }
          for (const t of plan.rows!) shown.set(s.id + "/" + t.threadId, t)
          resolve(ok(JSON.stringify(plan.rows)))
        })
      })
    }
    if (env.SQL) return ok("@projects []")
    if (script.includes("thread show")) {
      const key = s.id + "/" + env.ID
      const t = shown.get(key)
      if (t) {
        seen.add(key)
        return ok(JSON.stringify({ thread: { ...t, branch: t.threadId === "care" ? "ichor/care-old" : "main" } }))
      }
    }
    if (env.BRANCH && script.includes("echo @saved")) { saved++; return ok("@saved") }
    if (env.MODE) { folders.push(s.id + "/" + env.ID); return ok("@done") }
    unexpected.push(s.id + "/" + env.ID + (script.includes("thread settle") ? " settle" : " unknown"))
    return failed
  }
  let done = false
  const running = clearThreads(r, { now }).finally(() => { done = true })
  while (!done) {
    await new Promise<void>(resolve => setImmediate(() => resolve()))
    if (done) break
    const next = [...events].sort((a, b) => a.at - b.at)[0]
    assert(next, "cleanup stalled without a bounded wait")
    events.delete(next)
    now = next.at
    next.fire()
  }
  const result = await running
  save("routine", { ...get("routine", id)!, ...result, state: "done" })
  const elapsed = now - start
  now = start + 30 * 60_000
  const warnings = result.changes ?? []
  console.log(JSON.stringify({ simulated: id, elapsed, cli, outer, calls, timedOut, expired, cleared, inspected: seen.size,
    last: [...seen].at(-1), saved, folders, warnings, unexpected, pendingTimers: events.size }))
  return { cli, outer, calls, timedOut, expired, seen, saved, folders, warnings: warnings.join("\n"), elapsed,
    check() {
      assert.deepEqual(unexpected, [])
      assert.equal(events.size, 0)
      assert.equal(cleared + expired, outer.length)
      assert(cli.length && cli.every(ms => ms === 30_000))
      assert.deepEqual(outer, cli.map(() => 32_000))
    } }
}

try {
  Date.now = () => now
  const rows = Array.from({ length: 1334 }, (_, i) => row("busy-" + i))
  const large = await pass("husk-1334-at-8218ms", () => list(rows, 8218))
  assert.equal(large.seen.size, rows.length, "8,218 ms Husk response must reach folder protection inspection")
  large.check()
  assert.equal(large.elapsed, 3 * 8218)
  assert.deepEqual(large.calls, { "husk/ichor": 3 })
  assert.deepEqual(large.folders, ["husk/ichor"])
  assert.equal(large.warnings, "")

  save("routine", { id: "old-care", kind: "tidy", state: "done", project: "ichor", at: 1, ended: 2,
    run: { thread: "care", branch: "ichor/care-old", server: "husk", started: 1, ended: 2, model: "test", link: "" } })
  const care = { ...row("care"), title: "[CARE] Finished", status: "completed" }
  const fresh = await pass("pin-then-folder-change", (_, __, n) =>
    list([{ ...care, pinned: n >= 2, updatedAt: n >= 4 ? new Date(2).toISOString() : old }], 20_000))
  fresh.check()
  assert.equal(fresh.saved, 1)
  assert.equal(fresh.elapsed, 80_000)
  assert.match(fresh.warnings, /thread is pinned/)
  assert.match(fresh.warnings, /Left folders/)
  assert.deepEqual(fresh.folders, [])

  project("second")
  project("third")
  server("mirror", "husk")
  server("other")
  for (const delay of [Infinity, 31_000]) {
    const outage = await pass(delay === Infinity ? "hung" : "cli-timeout", (s, p) =>
      s !== "other" ? { delay } : list(p === "second" ? [row("elsewhere")] : []))
    outage.check()
    assert.equal(outage.elapsed, delay === Infinity ? 32_000 : 30_000)
    assert.equal(outage.expired, Number(delay === Infinity))
    assert.equal(outage.timedOut, Number(delay !== Infinity))
    assert.match(outage.warnings, /Could not reach husk|Could not list threads for ichor on husk/)
    assert(!outage.warnings.includes("other"))
    assert(outage.seen.has("other/elsewhere"))
    assert.deepEqual(outage.folders, ["other/ichor", "other/second", "other/third"])
  }
  const lost = await pass("lost-after-success", (s, p, n) =>
    s !== "other" && (p !== "ichor" || n > 1) ? { delay: Infinity } : list([]))
  lost.check()
  assert.equal(lost.elapsed, 32_000)
  assert.match(lost.warnings, /Left folders for ichor on husk|Could not .*husk/)
  assert.deepEqual(lost.folders, ["other/ichor", "other/second", "other/third"])
  const recovery = await pass("recovered", () => list([row("back")]))
  recovery.check()
  assert(recovery.seen.has("husk/back"))
  assert.equal(recovery.warnings, "")
  assert.equal(recovery.folders.length, 6)

  const a = row("a")
  const invalid: Record<string, Ran> = {
    fast: failed,
    malformed: ok(JSON.stringify([a, { ...row("b"), title: null }])),
    duplicate: ok(JSON.stringify([a, a])),
    mixed: ok(JSON.stringify([a, { ...row("b"), projectId: "different" }])),
    lost: { ...ok(JSON.stringify([a])), lost: true },
  }
  for (const [name, result] of Object.entries(invalid)) {
    const bad = await pass("reject-" + name, (s, p) => s === "husk" && p === "ichor"
      ? { delay: 1, result } : list(p === "second" ? [row("healthy")] : []))
    bad.check()
    assert.match(bad.warnings, /Could not list threads for ichor on husk/)
    assert.doesNotMatch(bad.warnings, /Could not reach|second|third|other/)
    assert(bad.seen.has("husk/healthy"))
    assert(!bad.seen.has("husk/a"))
    assert(!bad.folders.includes("husk/ichor"))
    assert(bad.folders.includes("husk/third"))
  }
} finally {
  Date.now = realNow
  Object.assign(globalThis, original)
  byAgent.run = realRun
}
