/** Isolated transport and clocks. No Agent 37 account, T3 process or live checkout. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Look } from "../../src/t3.ts"
import type { Project, Run, Server } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-rent-status-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

function rental(id: string): Server {
  return { id, on: true, ssh: "fake.invalid", rented: { instance: id, state: "awake", made: 1, project: "p" } }
}
const s = rental("one")
let clock = Date.now()
const now = () => clock
const current = () => true
const run = (thread: string, server = s.id): Run => ({ server, thread, started: clock - 1000, link: "link-" + thread, model: "codex/test" })
const row = (thread: string) => ({ thread, state: "busy", updatedAt: new Date(clock).toISOString(), runs: 2 })
const result = (threads: string[]) => ({ elapsedMs: 50, rows: threads.map(row) })
const busy = (r: Run): Look => ({ state: "busy", text: "", link: r.link, runCount: 2, updatedAt: row(r.thread).updatedAt })
const gate = () => Promise.withResolvers<void>()

try {
  await import("../../src/quests.ts")
  const r = run("t")
  // Exercise the public API on both revisions before importing the new coordinator.
  await checkTransport(r)
  const { createRentalPoller } = await import("../../src/rent-status.ts")
  let reads = 0, shows = 0
  let response: unknown
  const poll = createRentalPoller({ now, current, read: async (_, threads) => {
    reads++
    return response ?? result(threads)
  } })
  const direct = async () => { shows++; return busy(r) }
  const same = () => poll(s, { ...r }, direct)
  await Promise.all(Array.from({ length: 20 }, same))
  assert.deepEqual([reads, shows], [1, 1])
  clock += 1000
  assert.deepEqual(await same(), busy(r))
  assert.deepEqual([reads, shows], [2, 1])
  clock += 300_001
  const asks: Look = { state: "asks", text: "question", link: r.link, pendingRequestCount: 1 }
  assert.deepEqual(await poll(s, r, async () => asks), asks)
  await same()
  assert.equal(shows, 2, "periodic disagreement requires a new comparison")
  for (const rows of [[], [row("other")], [row("t"), row("t")],
    ...[{ state: "done" }, { runs: 1 }, { runs: 2.5 }, { runs: 3 }, { updatedAt: "invalid" },
      { updatedAt: new Date(clock + 1000).toISOString() }, { updatedAt: new Date(clock - 10).toISOString() },
      { updatedAt: new Date(clock - 600_000).toISOString() }].map(change => [{ ...row("t"), ...change }])]) {
    response = { elapsedMs: 1, rows }
    const before: number = shows
    await same()
    assert.equal(shows, before + 1, JSON.stringify(rows))
    response = undefined
    await same()
  }
  const seen = { ...r, seenCount: 2 }
  await poll(s, seen, direct)
  assert.deepEqual(await poll(s, seen, async () => asks), asks)
  console.log("Shared first comparison, actual activity, periodic checks, conflicting rows and seenCount checked.")

  const entered = gate(), release = gate()
  let active = 0, peak = 0, largest = 0, batches = 0
  const sizes: number[] = []
  const storm = createRentalPoller({ now, current, read: async (worker, threads) => {
    if (worker.id !== s.id) return result([])
    largest = Math.max(largest, ++batches)
    sizes.push(threads.length)
    await Bun.sleep(1)
    batches--
    throw Error("reader unavailable")
  } })
  const jobs = Array.from({ length: 70 }, (_, i) => storm(s, run(String(i)), async () => {
    peak = Math.max(peak, ++active)
    if (active === 2) entered.resolve()
    await release.promise
    active--
    if (i % 2) throw Error("show failed")
    return asks
  }))
  await entered.promise
  const other = rental("other")
  assert.deepEqual(await storm(other, run("0", other.id), async () => asks), asks)
  release.resolve()
  const results = await Promise.all(jobs)
  assert.equal(results.filter(x => x.state === "unknown").length, 35)
  assert.equal(results.filter(x => x.state === "asks").length, 35)
  assert.equal(peak, 2)
  assert.ok(Math.max(...sizes) <= 32 && sizes.includes(32))
  assert.equal(largest, 1, "one projection at a time on the first worker")
  const full = gate(), resume = gate()
  let count = 0
  const global = createRentalPoller({ now, current, read: async () => result([]) })
  const wave = Array.from({ length: 14 }, (_, i) => {
    const worker = rental(String(i))
    return global(worker, run("same", worker.id), async () => {
      if (++count === 8) full.resolve()
      await resume.promise
      return asks
    })
  })
  await full.promise
  await Bun.sleep(20)
  assert.equal(count, 8)
  clock += 31_000
  resume.resolve()
  assert.equal((await Promise.all(wave)).filter(x => x.state === "unknown").length, 6)
  assert.equal(count, 8)
  console.log("70 failed projections, bounded shows, independent worker progress and expired global queue checked.")

  const began = gate(), finish = gate()
  let live = true, calls = 0
  const delayed = createRentalPoller({ now, current: () => live, read: async (_, threads) => {
    calls++
    began.resolve()
    await finish.promise
    return result(threads)
  } })
  const old = delayed(s, r, direct)
  await began.promise
  const newer = delayed(s, { ...r, started: clock }, async () => asks)
  finish.resolve()
  assert.equal((await old).state, "unknown")
  assert.deepEqual(await newer, asks)
  const queued = delayed(s, run("queued"), direct)
  live = false
  assert.equal((await queued).state, "unknown")
  assert.equal((await delayed(s, r, direct)).state, "unknown")
  live = true
  await delayed(other, r, direct)
  await delayed({ ...s, on: false }, r, direct)
  assert.equal(calls, 2)
  const replaced = { ...s, rented: { ...s.rented!, project: "replacement" } }
  await delayed(s, r, direct)
  await delayed(s, r, direct)
  assert.deepEqual(await delayed(replaced, r, async () => asks), asks)
  const slow = createRentalPoller({ now, current, read: async (_, threads) => {
    const raw = result(threads)
    clock += 6000
    return raw
  } })
  await slow(s, r, direct)
  assert.deepEqual(await slow(s, r, async () => asks), asks)
  console.log("Late turns, stale identities and disabled workers rejected.")
} finally {
  rmSync(home, { recursive: true, force: true })
}

async function checkTransport(r: Run) {
  const { save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { wanted } = await import("../../src/agent37.ts")
  const t3 = await import("../../src/t3.ts")
  const { readLife } = await import("../../src/slow.ts")
  save("server", s)
  const updatedAt = new Date(Date.now() - 1000).toISOString()
  const identity = { projectId: "t3-project", title: "work" }
  let status = "running", pendingRequestCount = 0, lists = 0, sent = 0, settled = 0
  let strictLost = false
  const reading = gate(), reply = gate()
  let hold = false
  const inputs: unknown[] = []
  const messages: string[] = []
  const ok = (value: unknown) => ({ ok: true, err: "", out: JSON.stringify(value) })
  byAgent.run = async (_, script, env, input) => {
    // A direct thread show can also run Python to read provider activity.
    if (script.includes('python3 -I -c "$READER"')) {
      inputs.push(JSON.parse(input))
      if (hold) {
        reading.resolve()
        await reply.promise
      }
      return ok({ elapsedMs: 5, rows: [{ ...row("t"), updatedAt }] })
    }
    if (script.includes("thread list")) {
      lists++
      return { ...ok([{ threadId: "t", ...identity, status }]), lost: strictLost }
    }
    if (script.includes("thread show")) {
      messages.push(env.N!)
      return ok({ thread: { threadId: env.ID, ...identity, status, link: r.link, runCount: 2, updatedAt, pendingRequestCount },
        messages: [{ role: "assistant", text: "answer" }] })
    }
    if (script.includes("thread send")) sent++
    if (script.includes("thread settle")) settled++
    return ok({})
  }
  await Promise.all([t3.look(r), t3.look(r)])
  assert.equal(messages.length, 1, "concurrent rental looks must share one T3 show")
  assert.deepEqual(inputs, [{ project: "p", threads: ["t"] }])
  assert.equal((await t3.look(r)).updatedAt, updatedAt)
  assert.deepEqual(messages, ["1"])
  const p = { id: "p", url: "https://example.invalid/p", branch: "main" } as Project
  const match = { title: "work", branch: "work", model: r.model }
  strictLost = true
  assert.equal(await t3.findWorkerStart(s, p, match), undefined)
  assert.deepEqual(messages, ["1"], "a lost list cannot supply recovery candidates")
  strictLost = false
  assert.equal(await t3.findWorkerStart(s, p, match), undefined)
  assert.equal(lists, 2)
  assert.deepEqual(messages, ["1", "0"], "strict recovery requires the actual branch")
  pendingRequestCount = 1
  await assert.rejects(t3.send(r, "more"), t3.Asking)
  assert.equal(sent, 0)
  assert.equal((await t3.look(r)).state, "asks")
  pendingRequestCount = 0
  await t3.look(r)
  status = "completed"
  const life = await readLife(r, "p")
  assert.equal(life.state, "done")
  assert.equal(life.threadAt, Date.parse(updatedAt))
  assert.equal((await t3.look(r)).text, "answer")
  await t3.stop(r)
  assert.deepEqual([sent, settled], [0, 1])
  status = "running"
  hold = true
  const previous = t3.look(r)
  await reading.promise
  await t3.send(r, "next")
  reply.resolve()
  assert.equal(sent, 1)
  assert.equal((await previous).state, "unknown")
  const sleeping = t3.look(r)
  save("server", { ...s, rented: { ...s.rented!, state: "asleep" } })
  assert.equal((await sleeping).state, "unknown")
  assert.equal((await t3.look(r)).state, "unknown")
  assert.equal((await t3.look(r, true)).state, "unknown")
  assert.equal(wanted.size, 0)
  assert.equal(inputs.length, 6)
  console.log("Fake transport verified stdin, strict recovery, send guard, fresh life, completed text, stop and no wake.")
}
