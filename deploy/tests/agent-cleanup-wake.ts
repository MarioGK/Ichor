/** Exercise real agent reconciliation and worker notifications without an engine tick or a worker. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-agent-wake-"))
process.on("exit", () => rmSync(home, { recursive: true, force: true }))
Object.assign(process.env, { ICHOR_HOME: home, HOME: home, T3CODE_HOME: home + "/.t3", TS_KEY: "", ICHOR_TEST: "1" })
delete process.env.TS_KEY_FILE
delete process.env.TS_URL
delete process.env.TS_DATABASE
const { all, get, listen, save } = await import("../../src/store.ts")
const { byAgent } = await import("../../src/servers.ts")
const { startAgents, stopAgents } = await import("../../src/agents/sync.ts")
const { liveSnapshot } = await import("../../src/threads.ts")
const { watchCleanup } = await import("../../src/engine/cleanup-wake.ts")
const { heard, take } = await import("../../src/hear.ts")

const at = Date.now() - 1000
save("project", { id: "p", name: "Test", branch: "main", url: home + "/origin", push: "ask", rule: "any",
  servers: [], models: { leader: "", party: "", judge: "", helper: "", god: "" } })
const schedule = save("schedule", { id: "threads", on: true, tz: "UTC", when: { days: [1], every: 360 }, from: at })
const load = { at, online: true, cores: 4, load1: 0, freeGb: 1, totalGb: 2 }
for (const id of ["alpha", "beta"]) save("server", { id, ssh: id + ".invalid", on: true, load })

const requests: string[] = [], unexpected: string[] = []
const busy = new Set<string>()
const rows = new Map<string, ReturnType<typeof row>>()
function row(n: number) {
  return { threadId: "member-" + n, title: `[Q${n}][T1][SCOUT] Example`, branch: `ichor/q${n}-1-abc`,
    projectId: "workspace", link: "", pendingRequestCount: 0,
    updatedAt: new Date(at).toISOString(), createdAt: new Date(at - 100).toISOString() }
}
function worker(thread: string) {
  return { ...rows.get(thread), status: busy.has(thread) ? "running" : "completed",
    activeRunId: busy.has(thread) ? "active" : null, settled: requests.includes(thread) }
}
const ok = (data?: unknown) => ({ ok: true, out: data ? JSON.stringify(data) : "", err: "" })
let lists = 0
byAgent.run = async (server, script, env) => {
  if (env.FAST_INVENTORY) return { ok: false, out: "", err: "unavailable" }
  if (server.id === "alpha") {
    if (script.includes("thread list")) { lists++; return ok([...rows.keys()].map(worker)) }
    if (script.includes("thread show")) return ok({ thread: { ...worker(env.ID!), runCount: 1 }, messages: [] })
    if (script.includes("thread settle")) { requests.push(env.ID!); return ok() }
  }
  unexpected.push(script)
  throw Error("Unexpected worker operation")
}
function task(n: number, done = false) {
  const r = row(n)
  rows.set(r.threadId, r)
  save("quest", { id: "q" + n, project: "p", n, title: "Example", goal: "Example", at, state: "working",
    round: 1, threads: [r.threadId] } as Kept)
  return save("task", { id: r.threadId, quest: "q" + n, n: 1, title: "Example", brief: "", role: "scout",
    after: [], state: done ? "done" : "running", tries: 1, summary: done ? "Saved report" : undefined,
    run: { server: "alpha", thread: r.threadId, branch: r.branch, link: "", started: at - 100,
      ended: done ? at : undefined, model: "test" } })
}
function signal(thread: string, server = "alpha", state = "done", n = 1) {
  heard({ server, thread })
  take(server, { server, last: Date.now(), open: true, proven: true, wrong: 0, send() {}, end() {} },
    JSON.stringify({ id: thread, n, state, runs: 1, role: "assistant", text: "Ok" }))
}
async function waitFor(f: () => boolean) {
  for (const end = Date.now() + 1000; !f() && Date.now() < end;) await Bun.sleep(5)
}

startAgents()
const cleared = task(1), replaced = task(2), parked = task(3)
const delayed = task(4, true), unrelated = task(5, true)
busy.add(delayed.id)
busy.add(unrelated.id)
const stop = watchCleanup(all("quest"), () => { throw Error("Unexpected terminal cleanup") })
await waitFor(() => lists > 0)
assert(lists > 0, "Did not inspect the initially busy worker")
await Bun.sleep(40)
assert.equal(requests.length, 0)
const before = lists
busy.clear()
signal(delayed.id, "beta")
signal(delayed.id, "alpha", "done", 0)
signal(delayed.id, "alpha", "ask")
signal("unrelated")
await Bun.sleep(30)
assert.equal(lists, before, "Wrong worker, generation, question or unrelated thread woke cleanup")
signal(delayed.id)
signal(delayed.id)

let questWrites = 0
const off = listen(c => { if (c.kind === "quest") questWrites++ })
save("task", { ...cleared, state: "waiting", run: undefined })
save("task", { ...replaced, run: { ...replaced.run!, thread: "replacement", branch: "ichor/q2-1-def" } })
const held: KeptTask = { ...parked, state: "waiting", run: undefined, parked: { thread: parked.id } }
save("task", held)
for (const t of [cleared, replaced]) {
  const snap = liveSnapshot(undefined, { questId: t.quest })
  assert(snap.completions.has(t.id) && !snap.blocked.has(t.id), "Replacement was not eligible")
  assert(get("quest", t.quest)?.agents?.find(a => a.thread === t.id)?.ended)
}
assert(!liveSnapshot(undefined, { questId: parked.quest }).completions.has(parked.id))
await waitFor(() => requests.length >= 3)
const expected = [cleared.id, replaced.id, delayed.id]
console.log("Eligible now", expected, "settled before the first retry", requests.slice().sort())
assert.deepEqual(requests.slice().sort(), expected)
assert.equal(questWrites, 0, "Private agent history must not emit a quest update")
off()
save("task", { ...held, parked: undefined } as KeptTask)
await waitFor(() => requests.includes(parked.id))
assert(requests.includes(parked.id), "Releasing an already-ended parked agent failed to wake cleanup")
save("schedule", { ...schedule, on: false })
signal(unrelated.id)
await Bun.sleep(35)
stop()
save("schedule", schedule)
signal(unrelated.id)
await Bun.sleep(35)
stopAgents()
assert.deepEqual(requests.slice().sort(), [...expected, parked.id].sort())
assert.deepEqual(unexpected, [])
console.log("PASS cleared and replaced scouts, parked release, scoped worker completion, duplicate, pause and teardown")
