/** A launch that storage could not confirm was never sent. It waits for storage by itself and never
 * spends the safety budget that asks the owner. Real store client, write queue and task step against
 * a loopback TerraScale. The worker is counted at the command boundary, so nothing real is started. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Project, Server } from "../../src/types.ts"
import { storeFaults, type Operation } from "../store-faults.ts"

const home = mkdtempSync("/tmp/ichor-launch-storage-")
Object.assign(process.env, { HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY_FILE
const driver = await storeFaults()
Object.assign(process.env, driver.env)
const { hooks, ts } = driver

// Only the 15 second confirmation and the pauses are skipped. Every request is real.
const realNow = Date.now
let skipped = 0
Date.now = () => realNow() + skipped
const quietError = console.error
console.error = () => {}

try {
  const store = await import("../../src/store.ts")
  await import("../../src/quests.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { taskStep } = await import("../../src/engine/part.ts")
  const { currentWait } = await import("../../src/engine/waits.ts")
  const { attemptKey } = await import("../../src/engine/worker-start.ts")
  const { LAUNCH_CANCEL_LIMIT, isLaunchEscalated, launchBackoffState, clearLaunchBackoff } = await import("../../src/engine/launch-backoff.ts")
  // Read apart, so that this file also runs on the code before the repair and fails there at the behavior.
  const { activeLaunchBackoff, recordLaunchCancel, recordLaunchUnsaved } = await import("../../src/engine/launch-backoff.ts")
  const { taskRecoveryHold } = await import("../../src/engine/recovery-retry.ts")
  const { classifyWait } = await import("../../src/waits.ts")
  const { get, save } = store
  await store.openStore()

  const model = "codex/gpt-6.3-astra:medium"
  const p = save("project", { id: "demo", name: "Demo", url: "https://example.invalid/demo", branch: "main", push: "ask",
    rule: "only", servers: ["one"], models: { god: model, leader: model, party: model, judge: model, helper: model } } as Project)
  const measured = () => save("server", { id: "one", ssh: "one.invalid", on: true,
    load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100 } } as Server)
  measured()

  const sends: { branch?: string; title?: string; input: string }[] = []
  let loseReply = false
  const ok = (value: unknown) => ({ ok: true, out: JSON.stringify(value), err: "" })
  byAgent.run = async (_, script, env, input) => {
    if (script.includes("thread start")) {
      sends.push({ branch: env.BRANCH, title: env.TITLE, input: String(input) })
      if (loseReply) return { ok: false, out: "", err: "connection reset", lost: true }
      return ok({ threadId: "thread-" + sends.length, projectId: "t3-demo", link: "link", branch: env.BRANCH, title: env.TITLE, status: "running" })
    }
    if (script.includes("thread list")) return ok([])
    if (script.includes("git clone")) return ok({})
    return { ok: false, out: "", err: "not in this fixture" }
  }

  const words = ["Keep my exact words."]
  function make(n: number) {
    const q = save("quest", { id: "q" + n, n, project: p.id, title: "Quest " + n, goal: "Finish it", words, state: "working",
      round: 1, starts: 1, at: realNow(), began: realNow() } as Kept) as Kept
    const t = save("task", { id: `q${n}-1`, n: 1, quest: q.id, role: "builder", state: "waiting", tries: 0,
      title: "Build " + n, brief: "Build it", after: [] } as KeptTask) as KeptTask
    const task = () => get("task", t.id) as KeptTask
    const quest = () => get("quest", q.id) as Kept
    return { q, t, task, quest, key: attemptKey(q, t), wait: () => currentWait(p, quest()) }
  }
  type Fixture = ReturnType<typeof make>
  const intent = (id: string) => (ops: Operation[]) => ops.some(x => x.id === id && x.op === "Upsert" && !!x.data?.workerStart)

  /** One engine step. While storage refuses, jumps over the 15 second confirmation. Tells whether a launch got that far. */
  async function attempt(f: Fixture, refused: boolean) {
    measured()
    let reached = false, settled = false
    const step = taskStep(f.q.id, f.t.id).finally(() => { settled = true })
    for (const end = performance.now() + 8_000; !settled;) {
      assert.ok(performance.now() < end, "the step never settled")
      await Bun.sleep(5)
      if (!reached && f.task().workerStart?.phase === "submit") {
        reached = true
        if (refused) { await Bun.sleep(60); skipped += 15_001 }
      }
    }
    await step
    return reached
  }
  const nothingLost = (f: Fixture, what: string) => {
    assert.equal(f.task().tries, 0, `${what}: no try is spent`)
    assert.equal(f.task().state, "waiting")
    assert.equal(f.task().workerStart, undefined, `${what}: no launch is left pending`)
    assert.equal((f.task() as { workerRepairs?: unknown }).workerRepairs, undefined, `${what}: no recovery is charged`)
    assert.deepEqual(f.quest().words, words)
    assert.equal(attemptKey(f.quest(), f.task()), f.key, `${what}: it stays the same attempt`)
  }
  const silent = (f: Fixture, what: string) => {
    const w = f.wait()
    assert.ok(!w?.owner && w?.cause !== "owner", `${what}: the owner is asked: ${w?.wait}`)
    assert.ok(!f.quest().wait?.owner, `${what}: the quest is saved as waiting for the owner`)
    assert.equal(isLaunchEscalated(f.key), false)
    assert.equal(taskRecoveryHold(f.quest(), f.task()), undefined, `${what}: a recovery card is shown`)
    if (w) assert.equal(classifyWait(f.quest(), w).owner, false)
  }

  // 1. The save of the launch fails each time, as in the outage of quest 111, but what follows it is stored.
  {
    const f = make(401)
    await store.settled()
    hooks.before = ops => intent(f.t.id)(ops) ? "unavailable" : undefined
    let failures = 0
    for (let i = 0; i < LAUNCH_CANCEL_LIMIT + 3; i++) {
      assert.equal(await attempt(f, true), true, `launch ${i + 1} is tried again by itself`)
      failures++
      nothingLost(f, `failure ${failures}`)
      silent(f, `failure ${failures}`)
      assert.match(f.wait()?.wait ?? "", /^Waiting for storage/, "the wait says what it waits for")
      await store.settled()
      skipped += 60_001
    }
    assert.equal(sends.length, 0, "an unconfirmed launch is never sent")
    hooks.before = undefined
    await attempt(f, false)
    assert.equal(sends.length, 1, "one launch once storage answers")
    assert.equal(f.task().state, "running")
    assert.equal(f.task().tries, 1)
    assert.ok(sends[0]!.input.includes(words[0]!), "the words of the owner go with it")
    await attempt(f, false)
    assert.equal(sends.length, 1, "never a second launch")
    console.log(`${failures} launches without confirmed storage: 0 sent, 0 owner prompts, then 1 launch.`)
  }

  // 2. Nothing at all is stored. The next launch waits for the earlier save instead of trying and holding a place.
  {
    const f = make(402), before = sends.length
    await store.settled()
    hooks.before = () => "unavailable"
    assert.equal(await attempt(f, true), true)
    nothingLost(f, "outage")
    let reached = 0
    for (let i = 0; i < 40; i++) {
      skipped += 60_001
      if (await attempt(f, true)) reached++
      silent(f, "outage")
    }
    assert.equal(reached, 0, "no launch is prepared while the earlier save is unconfirmed")
    assert.equal(sends.length, before)
    hooks.before = undefined
    skipped += 60_001
    await store.settled()
    const changes = driver.committed.filter(x => x.id === f.t.id)
    assert.ok(changes.length && !changes.at(-1)!.data?.workerStart, "the cancelled launch is what storage keeps")
    await attempt(f, false)
    assert.equal(sends.length, before + 1)
    assert.equal(f.task().tries, 1)
    console.log("40 later steps in a total outage: 0 launches prepared, then 1 launch after recovery.")
  }

  // 3. Someone else stored a newer revision. That is no outage: it still counts and still asks in the end.
  {
    const f = make(403), before = sends.length
    await store.settled()
    for (let i = 1; i <= LAUNCH_CANCEL_LIMIT; i++) {
      hooks.before = ops => {
        const mine = ops.find(x => intent(f.t.id)([x]))
        if (!mine) return
        const rows = ts.rawCollection("tasks"), row = rows.get(f.t.id)!
        rows.set(f.t.id, { ...row, rev: Number(mine.data!.rev) + 1 })
        const stored = row as { data?: Record<string, unknown> }
        if (stored.data) rows.set(f.t.id, { ...row, data: { ...stored.data, rev: Number(mine.data!.rev) + 1 } })
        return "unavailable"
      }
      await attempt(f, false)
      assert.equal(launchBackoffState(f.key)?.count, i, "a replaced record counts as a safety cancellation")
      hooks.before = undefined
      skipped += 60_001
      await store.settled()
    }
    assert.equal(f.wait()?.owner, true, "repeated safety cancellations still ask the owner")
    assert.equal(sends.length, before)
    clearLaunchBackoff(f.key)
    console.log("A newer stored revision stays a safety cancellation and is escalated.")
  }

  // Waiting for storage neither spends nor resets the budget of the safety cancellations.
  {
    const key = "separate", t0 = 1_000_000
    let unsaved = true
    for (let i = 1; i < LAUNCH_CANCEL_LIMIT; i++) {
      recordLaunchCancel(key, "Changed.", t0)
      for (let n = 0; n < 5; n++) recordLaunchUnsaved(key, "Storage.", () => unsaved, t0)
      assert.equal(launchBackoffState(key)?.count, i)
      assert.equal(isLaunchEscalated(key), false)
    }
    assert.equal(activeLaunchBackoff(key, t0 + 86_400_000)?.wait, "Storage.", "an unconfirmed save holds the next launch")
    unsaved = false
    assert.equal(activeLaunchBackoff(key, t0 + 29_999)?.cause, "room", "the pause also applies once it is confirmed")
    assert.equal(activeLaunchBackoff(key, t0 + 30_000), undefined, "the pause never grows past 30 seconds")
    assert.equal(recordLaunchCancel(key, "Changed.", t0).owner, true, "the last safety cancellation still escalates")
    clearLaunchBackoff(key)
    assert.equal(activeLaunchBackoff(key, t0), undefined)
  }

  // 4. Storage confirmed and the launch was handed over, but its reply was lost. It may be running, so it is never repeated.
  {
    const f = make(404), before = sends.length
    await store.settled()
    loseReply = true
    await attempt(f, false)
    assert.equal(sends.length, before + 1)
    const kept = f.task().workerStart
    assert.equal(kept?.phase, "submit")
    hooks.before = () => "unavailable"
    for (let i = 0; i < 5; i++) { skipped += 60_001; await attempt(f, false) }
    assert.equal(sends.length, before + 1, "an uncertain launch is never sent twice")
    assert.equal(f.task().workerStart?.token, kept?.token)
    hooks.before = undefined
    console.log("A launch with a lost reply stays protected, also during an outage.")
  }
  await store.settled()
  assert.deepEqual(driver.errors, [])
} finally {
  console.error = quietError
  Date.now = realNow
  await driver.close()
  rmSync(home, { recursive: true, force: true })
}
process.exit(0)
