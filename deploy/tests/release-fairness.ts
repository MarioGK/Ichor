/** A release queue must make progress even when the first six reviews never return. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
const dir = mkdtempSync(join(tmpdir(), "ichor-release-order-"))
process.env.ICHOR_HOME = dir
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { get, save, all } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  await import("../../src/quests.ts")
  const { land } = await import("../../src/engine/land.ts")
  const p = save("project", { id: "jobs", name: "Jobs", url: "https://example.test/jobs", branch: "main", rule: "any", servers: [], push: "alone",
    models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const base = Date.now() - 8 * 3600_000
  const put = (n: number, age: number, single = false, small = false) => {
    const commit = n.toString(16).padStart(40, "a")
    const q: Kept = { id: "job" + n, project: p.id, n, title: "Test " + n, state: "pushing", goal: "", at: base + n, round: 1,
      commit, passed: commit, alone: single || undefined, events: [{ at: base + n, what: "pushing" }] }
    if (age) q.events!.push({ what: "step", step: "test", at: Date.now() - age })
    if (small) q.small = true
    return save("quest", q)
  }
  save("server", { id: "own", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 8, totalGb: 16, diskGb: 100 } })
  // The first queues repeat expensive tests, others are isolated after a shared failure.
  for (const n of [101,102,103,104,105,106,107,108,109,111,113,114,115])
    put(n, n < 114 ? 60_000 + n * 1000 : 0, [103,104,105,106,109].includes(n))
  const visits: number[][] = []
  byAgent.run = async (_s, _cmd, vars) => {
    const list = vars?.LIST
    if (!list) throw new Error("Unexpected server operation")
    visits.push(list.trim().split("\n").map(line => Number(line.split(" ")[0])))
    return { ok: false, out: "", err: "Worker is offline." }
  }
  const first = new Map<number, number>()
  for (let i = 0; i < 16; i++) {
    await land(p)
    for (const n of visits.at(-1)!) {
      if (!first.has(n)) first.set(n, i + 1)
      // Save the actual workshop admission then simulate a process restart.
      const q = get("quest", "job" + n)!
      const events = [...q.events ?? [], { what: "step" as const, step: "test" as const, at: Date.now() + i }]
      save("quest", JSON.parse(JSON.stringify({ ...q, events })))
    }
  }
  console.log(JSON.stringify({ scenario: "13 releases, 16 interrupted workshops", unique: first.size, first: Object.fromEntries(first), batches: visits.slice(0, 9) }))
  assert.equal(first.size, 13, "an interrupted release must not monopolize the workspace")
  assert.ok(first.get(114)! <= 2 && first.get(115)! <= 2, "untested work gets a turn")
  for (const group of visits) {
    assert.ok(group.length > 0 && group.length <= 6)
    if (group.some(n => [103,104,105,106,109].includes(n))) assert.equal(group.length, 1)
  }
  for (const q of all("quest")) save("quest", { ...q, state: "stopped" })
  const a = put(1, 0), b = put(2, 0, false, true)
  save("quest", { ...a, at: Date.now(), events: [{what:"pushing", at:Date.now()}] })
  await land(p)
  assert.deepEqual(visits.at(-1), [b.n], "small changes keep their normal fast lane")
  save("quest", { ...a, events: [{what:"pushing", at:base}] })
  await land(p)
  assert.ok(visits.at(-1)!.includes(a.n), "a stream of small work cannot lock out an old release")
  // These failures return before a workshop exists. No fake test events.
  for (const fault of ["git", "there", "join"]) {
    for (const q of all("quest")) save("quest", { ...q, state: "stopped" })
    put(1, 0, true); put(2, 0); put(3, 0)
    const tried: number[][] = []
    byAgent.run = async (_s, _cmd, v) => {
      const list = v?.LIST
      if (!list) return { ok: false, out: "@ready\n", err: "Unverified release range" }
      const ids = list.trim().split("\n").map(line => Number(line.split(" ")[0]))
      tried.push(ids)
      if (fault === "there" && ids[0] === 1) {
        const c = "a".repeat(40)
        return { ok: true, out: "@ready\n@there 1\n@main " + c + "\n@head " + c + " " + c + " \n", err: "" }
      }
      return { ok: false, out: fault === "join" ? "@ready\n" : "", err: "unreachable" }
    }
    for (let i = 0; i < 4; i++) {
      try { await land(p) } catch (e) { if (fault !== "join") throw e }
    }
    console.log(fault, JSON.stringify(tried))
    assert.deepEqual(tried.slice(0, 2), [[1], [2, 3]])
    assert.equal(get("quest", "job1")!.state, "pushing")
    assert.ok(all("quest").every(q => q.state !== "pushing" || !q.events?.some(e => e.step === "test")))
  }
  const { releaseAttempts, releaseGroup } = await import("../../src/engine/release-order.ts")
  const twelve = Array.from({ length: 12 }, (_, i) => put(20 + i, i < 6 ? 1_000 : 900_000))
  const unchanged = twelve.slice(6)
  const restored = releaseAttempts(twelve, unchanged)
  const oldBatch = unchanged.map((q, i) => ({ ...q, releaseTurn: { ...restored[i]!, at: Date.now() - 900_000 } }))
  const reformed = releaseGroup([...twelve.slice(0, 6).map(q => ({ ...q, alone: q.n === 21 })), ...oldBatch], () => false, 6)
  assert.deepEqual(reformed.map(q => q.n), unchanged.map(q => q.n), "isolating an unrelated member must not change an interrupted batch")
  assert.equal(releaseGroup(oldBatch, q => q.n === 26, 6)[0]?.n, 26, "multi-repository member has a separate turn")
  assert.equal(releaseGroup(oldBatch, q => q.n === 26, 6).length, 1)
  for (const q of all("quest")) save("quest", { ...q, state: "stopped" })
  const firstReady = put(50, 0)
  const { takeOwnShop } = await import("../../src/shop.ts")
  const occupied = takeOwnShop(p, "Another project")
  assert(occupied)
  byAgent.run = async () => ({ ok: true, err: "", out:
    `@ready
@main ${"b".repeat(40)}
@head ${firstReady.commit} ${"c".repeat(40)}
@newer
@check bun run check
@in 50
` })
  try { await land(p) } finally { occupied.leave() }
  const waiting = get("quest", firstReady.id) as Kept
  assert.equal(waiting.wait?.cause, "room")
  const together = releaseGroup([waiting, put(51, 0)], () => false, 3).map(q => q.n)
  console.log("Batch after a busy workshop and a new arrival", together)
  assert.deepEqual(together, [50, 51])
  console.log("All isolated jobs stayed separate. Small work passed newly queued work and yielded to an overdue release.")
} finally { rmSync(dir,{recursive:true,force:true}) }
