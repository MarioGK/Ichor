/** Repeated deploys, duplicate aliases and ambiguous personal-thread replies. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Listed } from "../../src/t3.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-thread-pass-"))
process.on("exit", () => rmSync(home, { recursive: true, force: true }))
Object.assign(process.env, { ICHOR_HOME: home, HOME: home, ICHOR_TEST: "1", TS_KEY: "" })
delete process.env.TS_KEY_FILE
const { get, save } = await import("../../src/store.ts")
const { byAgent } = await import("../../src/servers.ts")
const { clearThreads, takeBackThreads } = await import("../../src/threads.ts")
const now = 2_000_000_000_000
const old = new Date(1).toISOString()
const ok = (out = "") => ({ ok: true, out, err: "" })
const failed = { ok: false, out: "", err: "unavailable" }
for (const id of ["beta", "mirror"]) {
  save("server", { id, ssh: "private.invalid", on: true, quietThreads: { on: true, days: 7 } })
}
save("schedule", { id: "threads", on: true, tz: "UTC", when: { days: [1], every: 30 }, from: now })

// December 27 reproduction. Keep the same host, listing and 2 ms RPC delay
// for each pass. Count the actual calls independently of elapsed wall time.
const project = save("project", {
  id: "p", name: "Workspace", url: "", branch: "main", rule: "any", servers: [], push: "ask",
  models: { god: "", leader: "", party: "", judge: "", helper: "" },
})
const numbers = Array.from({ length: 16 }, (_, i) => i + 1)
for (const n of numbers) {
  save("quest", {
    id: "q" + n, n, project: project.id, title: "Done", goal: "Work", state: "delivered", round: 1, at: 1, ended: 2,
    cleaned: true, cleanup: { at: 2, tries: 1, left: [{ kind: "worktree", server: "beta", path: "/q" + n, why: "busy" }] },
  })
}
const protectedRows = Array.from({ length: 120 }, (_, i) => ({
  threadId: "busy-" + i, projectId: "remote", title: "Busy", link: "", status: "running", createdAt: old, updatedAt: old,
}))
const samples = []
for (let pass = 0; pass < 3; pass++) {
  let lists = 0, details = 0, sweeps = 0, active = 0, peak = 0
  let targets: string | undefined
  byAgent.run = async (_, script, env) => {
    active++
    peak = Math.max(peak, active)
    await Bun.sleep(2)
    active--
    if (env.SQL) return ok('@projects [{"id":"remote","dir":""}]')
    if (script.includes("thread list")) {
      lists++
      return ok(JSON.stringify(protectedRows))
    }
    if (script.includes("thread show")) {
      details++
      const row = protectedRows.find(t => t.threadId === env.ID)!
      return ok(JSON.stringify({ thread: { ...row, branch: "ichor/q1-" + row.threadId } }))
    }
    if (env.MODE) {
      sweeps++
      targets = env.QNS
      return ok(env.MODE === "all" ? "@batch 0\n@done" : "@done")
    }
    throw Error("Unexpected worker command")
  }
  const at = now - (3 - pass) * 30 * 60_000
  const r = save("routine", { id: "scale-" + pass, kind: "threads", project: "", at, state: "running", slot: at, manual: false })
  const start = performance.now()
  const result = await clearThreads(r, { now: at })
  console.log(JSON.stringify({ pass, lists, details, sweeps, peak, elapsedMs: performance.now() - start }))
  samples.push({ lists, details, sweeps, peak, targets, changes: result.changes })
  save("routine", { ...get("routine", r.id)!, ...result, state: "done" })
}
for (const sample of samples) {
  assert.deepEqual(sample, { lists: 3, details: 120, sweeps: 1, peak: 4, targets: numbers.join(","), changes: [] })
}
save("project", { ...project, archived: now })

// A drain in the middle of classifying a large owner project. No checkout
// exists on this worker. The project comes only from its read-only T3 index.

const owners = Array.from({ length: 40 }, (_, n) => ({
  threadId: "tag-" + n, projectId: "personal", title: "[CARE] tagged", link: "", status: "completed", createdAt: old, updatedAt: old,
}))
const seen = new Map<string, number>()
let drain = false
byAgent.run = async (server, script, env) => {
  assert.equal(server.id, "beta")
  if (env.SQL) return ok('@projects [{"id":"personal","dir":""}]')
  if (script.includes("thread list")) return ok(JSON.stringify(env.PROJ ? owners : []))
  if (env.MODE) return ok(env.MODE === "all" ? "@batch 0\n@done" : "@done")
  if (script.includes("thread show")) {
    const t = owners.find(x => x.threadId === env.ID)!
    seen.set(t.threadId, (seen.get(t.threadId) ?? 0) + 1)
    if (seen.size === 16 || seen.size === 32) drain = true
    return ok(JSON.stringify({ thread: { ...t, branch: "ichor/care-old" } }))
  }
  throw Error("Unexpected mutation")
}
let attempt = save("routine", { id: "chunks", kind: "threads", project: "", at: now, state: "running", slot: now, manual: false })
for (const count of [16, 32]) {
  drain = false
  await assert.rejects(clearThreads(attempt, { now, paused: () => drain }), /Paused for an Ichor update/)
  assert.equal(seen.size, count)
  const prior = save("routine", { ...get("routine", attempt.id)!, state: "interrupted" })
  attempt = save("routine", { ...prior, id: "retry-" + count, state: "running", at: now + count })
}
owners[39]!.updatedAt = new Date(2).toISOString()
await clearThreads(attempt, { now })
assert.equal(seen.size, 40)
assert([...seen.values()].every(n => n === 1))
assert.equal(get("schedule", "threads")!.own!.beta!.quiet, 0)
save("routine", { ...get("routine", attempt.id)!, state: "done" })
console.log("Two drains resumed the owner project without repeating completed chunks.")

const rows: Listed[] = ["a", "b", "c", "wrong", "held", "child"].map(threadId => ({
  threadId, projectId: "personal", title: "Private", link: "", status: "completed", createdAt: old, updatedAt: old, settled: false,
}))
Object.assign(rows[4]!, { settled: true, title: "[CARE] ancestor" })
rows[5]!.parentThreadId = "held"
const settlements: string[] = [], restores: string[] = []
let silent = false, busy = true
byAgent.run = async (s, script, env) => {
  assert.equal(s.id, "beta")
  if (env.SQL) return ok('@projects [{"id":"personal","dir":""},{"id":"personal","dir":""}]')
  if (script.includes("thread list")) return ok(JSON.stringify(rows))
  const t = rows.find(x => x.threadId === env.ID)!
  if (script.includes("thread show")) {
    if (silent && t.threadId === "b") return failed
    return ok(JSON.stringify({ thread: { ...t, projectId: t.threadId === "wrong" ? "other" : t.projectId,
      branch: t.threadId === "held" ? "ichor/care-ancestor" : "main" } }))
  }
  if (script.includes("thread settle")) {
    settlements.push(t.threadId)
    t.settled = true
    if (t.threadId === "b") { silent = true; return failed }
    return ok()
  }
  if (script.includes("thread unsettle")) {
    restores.push(t.threadId)
    if (busy && t.threadId === "b") return failed
    t.settled = false
    return ok()
  }
  throw Error("Unexpected worker command")
}
async function manual(id: string) {
  const r = save("routine", { id, kind: "threads", project: "", at: now, state: "running", manual: true })
  const result = await clearThreads(r, { now })
  return save("routine", { ...get("routine", id)!, ...result, state: silent ? "interrupted" : "done" })
}
const first = await manual("first")
assert.equal(first.pendingThread?.thread, "b")
assert.deepEqual(settlements, ["a", "b"])
silent = false
await manual("next")
assert.deepEqual(settlements, ["a", "b", "c"])
assert.deepEqual(get("routine", first.id)!.threads?.map(x => x.thread), ["a", "b"])
const partial = await takeBackThreads(first)
assert.deepEqual(partial.threads?.map(x => x.thread), ["b"])
// A fresh cleanup between restoration attempts must preserve the unresolved
// receipt on its original interrupted record and the restored thread's keep.
await manual("between-restores")
const retained = get("routine", first.id)!
assert.equal(retained.state, "interrupted")
assert.deepEqual(retained.threads?.map(x => x.thread), ["b"])
assert.deepEqual(get("schedule", "threads")!.keep, ["a"])
assert.deepEqual(settlements, ["a", "b", "c"])
busy = false
await takeBackThreads(retained)
assert.deepEqual(restores, ["a", "b", "b"])
await manual("after")
assert.deepEqual(settlements, ["a", "b", "c"])
assert.deepEqual(get("schedule", "threads")!.keep, ["a", "b"])
console.log("Only the three eligible personal threads settled, once each. Take back retried only the refused restoration.")
