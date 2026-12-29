/** A slow step is never called healthy unread, never loses its look and never leaves a replaced agent running.
 * Real engine steps with a fake worker, and a new process in between for what must outlive a restart. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Project, Server } from "../../src/types.ts"
import { fakeTs } from "../fake-ts.ts"

if (!process.env.ICHOR_SLOW_PHASE) {
  const dir = mkdtempSync(join(tmpdir(), "ichor-slow-recovery-"))
  const ts = fakeTs()
  let failed = 0
  try {
    for (const phase of ["before", "after"]) {
      const child = Bun.spawn([process.execPath, import.meta.path], {
        stdout: "inherit", stderr: "inherit",
        env: { HOME: dir, PATH: process.env.PATH, ICHOR_HOME: join(dir, "data"), T3CODE_HOME: join(dir, "none"),
          ICHOR_TEST: "1", ICHOR_EMPTY: "1", ICHOR_SLOW_PHASE: phase, ...ts.env },
      })
      failed ||= await child.exited
    }
  } finally {
    await ts.close()
    rmSync(dir, { recursive: true, force: true })
  }
  process.exit(failed)
}

const MIN = 60_000
const clock = Date.now
let skew = 0
Date.now = () => clock() + skew
const { all, get, save, openStore, settled } = await import("../../src/store.ts")
const { byAgent } = await import("../../src/servers.ts")
const stuck = await import("../../src/stuck.ts")
const { blockWake, wakeReason } = await import("../../src/wake-block.ts")
const { stopTiming } = await import("../../src/t3.ts")
stopTiming.pollMs = 5
stopTiming.waitMs = 200
await openStore()

let failures = 0
async function check(name: string, work: () => Promise<void>) {
  skew = 0
  stuck.resetSlowWatch()
  try { await work(); console.log("ok  ", name) }
  catch (e) { failures++; console.log("FAIL", name, "-", e instanceof Error ? e.message.split("\n")[0] : e) }
}

// What the fake worker answers. `age` is how old its three signs of life are.
let reachable = true, git = true, age = 40 * MIN, ended = false
const sent: string[] = [], shut: string[] = []
byAgent.run = async (_s, script, env) => {
  const lost = { ok: false, out: "", err: "timeout" }
  if (!reachable) return lost
  const at = Date.now() - age
  if (script.includes("thread show")) return { ok: true, err: "", out: JSON.stringify({
    thread: { threadId: env.ID, status: ended ? "completed" : "running", updatedAt: new Date(at).toISOString(), runCount: 1,
      link: "", activeRunId: ended ? null : "r", pendingRequestCount: 0 }, messages: [] }) }
  if (script.includes("@commit")) return git ? { ok: true, err: "", out: `@commit ${Math.floor(at / 1000)}\n@file ${Math.floor(at / 1000)}.0\tx.ts\n` } : lost
  if (script.includes("thread send")) { sent.push(env.ID!); ended = true; return { ok: true, out: "{}", err: "" } }
  if (script.includes("thread settle")) { shut.push(env.ID!); return { ok: true, out: "", err: "" } }
  return lost
}
const model = "claudeAgent/x"
if (process.env.ICHOR_SLOW_PHASE === "before") {
  save("project", { id: "p", name: "P", branch: "main", url: "/none", push: "ask", rule: "any", servers: [],
    models: { leader: model, party: model, judge: model, helper: model, god: model } } as Project)
  save("server", { id: "alpha", ssh: "a.invalid", on: true, load: { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 8, totalGb: 16 } } as Server)
}
const project = get("project", "p")!
const quest = (id: string) => get("quest", id) as Kept
const said = (id: string) => all("message").filter(m => m.from === "god" && m.quest === id).map(m => m.text)
const run = (thread: string, branch: string) => ({ server: "alpha", thread, branch, link: "", started: Date.now() - 60 * MIN, model })
let n = all("quest").length
function planning(id: string) {
  n++
  return save("quest", { id, project: "p", n, title: "Door", goal: "Open it", round: 1, at: Date.now() - 60 * MIN,
    state: "planning", leader: run("thread-" + id, `ichor/q${n}-plan-1`) } as Kept)
}
async function tick() {
  const work: Promise<void>[] = []
  stuck.slowWatchTick((_key, fn) => { work.push(fn()) })
  await Promise.all(work)
}
/** Moves the time and lets the minute watch look again. */
async function later(ms: number) { skew += ms; await tick() }
function decide(id: string, fix: object) {
  const wake = get("message", stuck.wakeNoteId(id, quest(id).help!.n))!
  assert.deepEqual(stuck.applyWakeAnswer(project, wake, { fix, reply: "Restarting" }), { ok: true })
}
async function until(ready: () => boolean, why: string) {
  for (const end = clock() + 5_000; !ready();) { assert(clock() < end, why); await Bun.sleep(5) }
}
const repair = { do: "repair", text: "Start again" }
const leaderOf = (q: Kept) => q.leader!
const mayReplace = (id: string, over = 24 * 60 * MIN) => stuck.clockMayReplace(quest(id), "plan", leaderOf(quest(id)), over)

if (process.env.ICHOR_SLOW_PHASE === "before") {
  await check("an unreachable worker keeps the repair and is not called working", async () => {
    planning("away"); await tick(); decide("away", repair)
    reachable = false
    await tick()
    assert.equal(quest("away").help?.pending?.do, "repair", "the repair was thrown away")
    assert(!quest("away").goOn?.length, "an unread worker was let go on")
    assert(!said("away").some(t => /still works/.test(t)), "said that an unread worker still works")
    const first = quest("away").help!.pending!
    await tick()
    assert.equal(quest("away").help?.pending?.unread, first.unread, "read again without waiting")
    for (let i = 0; i < 6; i++) await later(11 * MIN)
    assert.equal(said("away").filter(t => /cannot check/.test(t)).length, 1, "the owner is told once")
    assert(quest("away").leader && quest("away").help?.pending, "gave up on the unread worker")
    reachable = true; ended = false
    await later(11 * MIN)
    assert.equal(quest("away").leader, undefined, "the kept repair did not run once the worker answered")
    assert(said("away").includes("Restarting"), "the outcome was not told")
    await until(() => shut.includes("thread-away"), "the replaced Leader was not stopped")
  })
  await check("a worker with unreadable files is not called working either", async () => {
    planning("files"); await tick(); decide("files", repair)
    git = false
    await tick()
    git = true
    assert.equal(quest("files").help?.pending?.do, "repair")
    assert(quest("files").leader, "restarted without proof that the worker is quiet")
    assert(!said("files").some(t => /still works/.test(t)))
  })
  await check("a living worker goes on and is looked at again later", async () => {
    planning("alive"); await tick(); decide("alive", repair)
    age = MIN
    await tick()
    age = 40 * MIN
    assert.equal(quest("alive").leader?.thread, "thread-alive")
    assert(said("alive").some(t => /still works/.test(t)))
    assert.equal(mayReplace("alive"), false)
    await later(29 * MIN)
    assert.equal(quest("alive").help?.case, undefined, "looked again too soon")
    await later(2 * MIN)
    assert.equal(quest("alive").help?.case?.key, "plan:thread-alive", "never looked again")
    decide("alive", { do: "wait" })
    await later(31 * MIN)
    assert.equal(quest("alive").help?.case, undefined, "the second look must wait longer")
    await later(30 * MIN)
    assert.equal(quest("alive").help?.case?.key, "plan:thread-alive")
  })
  await check("an old record without a time is looked at again", async () => {
    const q = planning("old")
    save("quest", { ...q, looked: ["plan:thread-old"], goOn: ["plan:thread-old"] } as Kept)
    await tick()
    assert.equal(quest("old").help?.case?.key, "plan:thread-old")
  })
  await check("no room for the God keeps the look waiting", async () => {
    planning("room"); await tick()
    const wake = get("message", stuck.wakeNoteId("room", quest("room").help!.n))!
    for (let i = 0; i < 40; i++) blockWake("p", wake, i % 2 ? wakeReason.room : wakeReason.measuring, false)
    assert.equal(mayReplace("room"), false)
    skew += 11 * MIN
    blockWake("p", wake, wakeReason.room, false)
    assert.equal(get("message", wake.id)?.note, "open", "the look was closed")
    assert.equal(quest("room").help?.case?.key, "plan:thread-room")
    assert.deepEqual(said("room"), [])
    assert.equal(mayReplace("room", 9 * MIN), false)
    assert.equal(mayReplace("room"), true, "a full server must not keep a hung agent from its clock")
  })
  await check("a model limit counts as not looked and is tried again", async () => {
    planning("limit"); await tick()
    const wake = get("message", stuck.wakeNoteId("limit", quest("limit").help!.n))!
    for (let i = 0; i < 30; i++) blockWake("p", wake, wakeReason.model, false)
    assert.equal(quest("limit").help?.case, undefined)
    assert(said("limit").some(t => /could not look at planning yet/.test(t)), JSON.stringify(said("limit")))
    await later(9 * MIN)
    assert.equal(quest("limit").help?.case, undefined)
    await later(2 * MIN)
    assert.equal(quest("limit").help?.case?.key, "plan:thread-limit", "the only look was lost")
  })
  await check("a stop that is not confirmed is kept and tried again", async () => {
    n++
    save("quest", { id: "check", project: "p", n, title: "Door", goal: "Open it", round: 1, at: Date.now(), state: "working" } as Kept)
    save("task", { id: "check-1", quest: "check", n: 1, title: "Lock", brief: "", after: [], state: "running", tries: 1, commit: "abc",
      run: { ...run("built", "b"), ended: Date.now() }, check: run("thread-check", `ichor/q${n}-check`) } as unknown as KeptTask)
    planning("stop"); await tick(); await later(MIN)
    for (const id of ["stop", "check"]) decide(id, repair)
    // The worker answers the look, and nothing afterwards.
    const answers = byAgent.run
    assert.ok(answers, "the fake worker must be installed before simulating a timeout")
    const shows: Record<string, number> = { "thread-stop": 0, "thread-check": 0 }
    byAgent.run = async (s, script, env, ...rest) => {
      const id = env.ID!
      return script.includes("thread show") && id in shows && ++shows[id]! > 1
        ? { ok: false, out: "", err: "timeout" } : answers(s, script, env, ...rest)
    }
    await tick()
    await until(() => Object.values(shows).every(x => x === 2), "both stops were tried")
    await Bun.sleep(50)
    byAgent.run = answers
    assert.equal(quest("stop").leader, undefined)
    assert.equal((get("task", "check-1") as KeptTask).check, undefined)
    assert.deepEqual(quest("stop").stopping?.map(r => r.thread), ["thread-stop"], "the running Leader was forgotten")
    assert.deepEqual(quest("check").stopping?.map(r => r.thread), ["thread-check"], "the running check was forgotten")
    assert.equal(quest("check").help?.case, undefined)
    assert(!shut.includes("thread-stop"))
  })
  // Kept over the restart: a decision that waits.
  planning("later"); stuck.resetSlowWatch(); await tick(); decide("later", repair)
  reachable = false
  await tick()
  await settled()
} else {
  await check("a restart keeps the decision that waits", async () => {
    assert.equal(quest("later").help?.pending?.do, "repair")
    assert.equal(quest("later").help?.pending?.unread, 1)
    skew = 2 * MIN
    await tick()
    assert.equal(quest("later").leader, undefined)
  })
  await check("a restart still stops the replaced agents, once", async () => {
    await tick()
    for (const id of ["stop", "check"]) await until(() => !quest(id).stopping, `${id} was not stopped after the restart`)
    for (const id of ["thread-stop", "thread-check"]) assert.equal(shut.filter(x => x === id).length, 1, id)
    await tick(); await Bun.sleep(30)
    assert.equal(shut.filter(x => x === "thread-stop").length, 1)
  })
  await check("a thread that is in use again is not stopped", async () => {
    const q = planning("again")
    save("quest", { ...q, stopping: [q.leader!] } as Kept)
    await tick(); await Bun.sleep(50)
    assert.equal(quest("again").stopping, undefined)
    assert(!sent.includes("thread-again") && !shut.includes("thread-again"))
  })
  await settled()
}
process.exit(failures ? 1 : 0)
