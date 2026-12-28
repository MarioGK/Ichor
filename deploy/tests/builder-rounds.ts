import assert from "node:assert/strict"
import { spyOn } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/quests.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-rounds-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const now = Date.now(), model = "codex/gpt-6.3-astra:medium"
  writeFileSync(join(home, "models.json"), JSON.stringify({ v: 1, servers: [
    { id: "worker", at: now, ok: true, more: 0, providers: [
      { id: "codex", driver: "codex", canRun: true, more: 0, models: [
        { id: "gpt-6.3-astra", key: "codex/gpt-6.3-astra", name: "Astra", maker: "OpenAI", levels: ["medium"], favorite: false },
      ] },
      { id: "claudeAgent", driver: "claudeAgent", canRun: false, more: 0, models: [] },
    ] },
  ] }))
  const { busy, tick, wakeQuest, wakeTask } = await import("../../src/quests.ts")
  const { all, get, save, remove } = await import("../../src/store.ts")
  const { AGENT_GB } = await import("../../src/agent-memory.ts")
  const { agentsFitOn } = await import("../../src/servers.ts")
  const t3 = await import("../../src/t3.ts")
  const git = await import("../../src/git.ts")
  const { BALANCED } = await import("../../src/model-sets.ts")
  const p = save("project", { id: "p", name: "Rounds", url: "https://example.invalid/rounds", branch: "main",
    rule: "only", servers: ["worker"], push: "ask", models: { ...BALANCED, party: model } })
  const starts: string[] = []
  spyOn(t3, "start").mockImplementation(async (s, _p, x) => {
    const id = x.title.match(/^\[Q(\d+)\]\[T(\d+)\]/)!.slice(1).join("-")
    starts.push(id)
    return { server: s.id, thread: id, link: "", model, branch: x.branch, started: Date.now() }
  })
  spyOn(t3, "look").mockResolvedValue({ state: "busy", text: "", link: "" })
  const reset = (slots: number) => {
    for (const t of all("task")) remove("task", t.id)
    for (const q of all("quest")) remove("quest", q.id)
    starts.length = 0
    const s = save("server", { id: "worker", ssh: "worker", on: true,
      load: { online: true, at: now, cores: 8, freeGb: 4.1 + slots * AGENT_GB, totalGb: 32, diskGb: 80, load1: 0 } })
    assert.equal(agentsFitOn(s), slots)
  }
  const add = (n: number, count: number, fields: Partial<Kept> = {}) => {
    const id = String(n)
    save("quest", { id, n, title: "Write", goal: "Change text", project: p.id, state: "working",
      round: 1, at: now, clock: { from: now }, began: now, ...fields } as Kept)
    for (let i = 1; i <= count; i++) save("task", { id: id + "-" + i, quest: id, n: i,
      title: "Write", brief: "Change text", role: "builder", state: "waiting", after: [], tries: 0 })
  }
  const change = (id: string, fields: Partial<KeptTask>) => save("task", { ...get("task", id)!, ...fields })
  const settle = async () => {
    await Bun.sleep(0)
    assert.deepEqual([...busy].filter(k => /^(quest|task) /.test(k)), [])
    assert.equal(new Set(starts).size, starts.length, "duplicate start")
  }

  // Run the old engine first, before loading any new helper.
  reset(2)
  add(1, 3)
  add(2, 2)
  busy.add("god p")
  tick()
  await settle()
  busy.delete("god p")
  console.log("Two available places:", starts.join(", "))
  assert.deepEqual(starts, ["1-1", "2-1"], "one quest monopolized both places")

  reset(5)
  add(3, 4)
  add(4, 3)
  wakeTask("3", "3-3")
  wakeQuest("4")
  wakeTask("3", "3-3")
  await settle()
  assert.deepEqual(starts, ["3-1", "4-1", "3-2", "4-2", "3-3"])

  reset(1)
  add(5, 4)
  add(6, 2)
  add(7, 2)
  for (const n of [5, 6, 7]) {
    wakeQuest("5")
    await settle()
    assert.equal(starts.at(-1), n + "-1")
    change(n + "-1", { state: "done" })
    add(n + 10, 1, { small: true })
  }

  reset(2)
  add(8, 3)
  add(9, 2)
  change("8-1", { state: "running", run: { server: "worker", thread: "existing", link: "", model, started: now } })
  change("9-1", { stepFails: { n: 1, until: now + 60_000 } })
  wakeQuest("8")
  await settle()
  assert.deepEqual(starts, ["9-2"])
  assert.equal(get("task", "8-1")?.run?.thread, "existing")

  reset(3)
  add(10, 2)
  add(11, 2, { first: { at: now, with: [] } })
  add(12, 1, { resuming: true })
  change("10-2", { after: [1] })
  wakeQuest("10")
  await settle()
  assert.deepEqual(starts, ["11-1", "11-2", "10-1"])

  reset(2)
  add(18, 2)
  add(19, 3)
  change("19-1", { role: "repair", merge: {} }) // The worker lacks the Leader provider.
  wakeQuest("18")
  await settle()
  assert.deepEqual(starts, ["18-1", "19-2"], "a refused model spent a quest's first opportunity")
  assert.equal(get("task", "19-1")?.state, "waiting")

  reset(2)
  add(20, 3)
  add(21, 1)
  change("21-1", { parked: { thread: "parked" } })
  let gate = Promise.withResolvers<void>()
  spyOn(git, "git").mockImplementation(async () => {
    await gate.promise
    return { ready: true, ok: true, out: "@from " + "a".repeat(40), err: "" }
  })
  wakeQuest("20")
  await Bun.sleep(0)
  assert.deepEqual(starts, ["20-1"], "an extra took the place reserved during Git pickup")
  wakeQuest("20")
  await Bun.sleep(0)
  assert.deepEqual(starts, ["20-1"])
  gate.resolve()
  await settle()
  assert.deepEqual(starts, ["20-1", "21-1"])

  reset(1)
  add(22, 1)
  change("22-1", { parked: { thread: "old" } })
  gate = Promise.withResolvers<void>()
  wakeTask("22", "22-1")
  await Bun.sleep(0)
  assert.equal(agentsFitOn(get("server", "worker")!), 0)
  save("quest", { ...get("quest", "22")!, state: "paused" })
  gate.resolve()
  await settle()
  assert.deepEqual(starts, [])
  assert.equal(agentsFitOn(get("server", "worker")!), 1)

  // After a lost start reply the task still says waiting. Its sibling must
  // not take the last free slot while recovery looks up the original thread.
  reset(1)
  add(23, 2)
  add(24, 1)
  const { attemptKey } = await import("../../src/engine/worker-start.ts")
  const q = get("quest", "23")!, t = get("task", "23-1")!
  change(t.id, { workerStart: {
    key: attemptKey(q, t), token: "submitted", title: t3.titles.party(q, t),
    server: "worker", model, branch: "ichor/q23-1", base: "origin/ichor/q23", had: 0,
  } })
  const lookup = Promise.withResolvers<void>()
  spyOn(t3, "findWorkerStart").mockImplementation(async (s, _p, x) => {
    await lookup.promise
    return { server: s.id, thread: "original", link: "", model, branch: x.branch, started: now }
  })
  wakeQuest(q.id)
  await Bun.sleep(0)
  assert.deepEqual(starts, ["24-1"], "a quest recovering a submitted builder took another quest's first slot")
  lookup.resolve()
  await settle()
  assert.equal(get("task", t.id)?.run?.thread, "original")
  assert.deepEqual(starts, ["24-1"])
  console.log("Quest 24 started while Quest 23 recovered its original builder without a duplicate.")

  // A fresh quest still needs admission after a restart. Recovery must not
  // reserve the free slot before the builder round can give it to that quest.
  spyOn(t3, "findWorkerStart").mockResolvedValue(undefined)
  for (const count of [1, 2]) {
    reset(1)
    add(25, count)
    add(26, 1, { began: undefined })
    add(27, 1, { began: undefined })
    const saved = get("quest", "25")!, pending = get("task", "25-1")!
    change(pending.id, { workerStart: {
      key: attemptKey(saved, pending), token: "awaiting", title: t3.titles.party(saved, pending),
      server: "worker", model, branch: "ichor/q25-1", base: "origin/ichor/q25", had: 0,
    } })
    busy.add("god p")
    for (let i = 0; i < 3; i++) {
      tick()
      await settle()
    }
    busy.delete("god p")
    console.log("Free slot during recovery, tasks on Q25:", count, "starts:", starts)
    assert.deepEqual(starts, ["26-1"])
    assert.equal((get("task", pending.id) as KeptTask).workerStart?.token, "awaiting")
    assert.equal((get("quest", "27") as Kept).began, undefined)
  }

  reset(1)
  save("project", { ...p, id: "peer" })
  add(28, 1)
  change("28-1", { role: "repair", merge: {} })
  add(29, 1, { began: undefined, project: "peer" })
  busy.add("god p")
  busy.add("god peer")
  for (let i = 0; i < 3; i++) {
    tick()
    await settle()
  }
  busy.delete("god p")
  busy.delete("god peer")
  console.log("Single worker, first project blocked:", get("quest", "28")?.wait?.key, "starts:", starts)
  assert.equal(get("quest", "28")?.wait?.owner, true)
  assert.deepEqual(starts, ["29-1"])
  assert.equal(get("task", "28-1")?.state, "waiting")

  const path = "../../src/engine/builder-rounds.ts"
  const { builderRounds } = await import(path)
  assert.deepEqual(builderRounds([
    { quest: "a", active: 2, tasks: ["a1"] },
    { quest: "b", active: 0, tasks: ["b1", "b2", "b3"] },
    { quest: "c", active: 1, tasks: ["c1", "c2"] },
  ]), ["b1", "b2", "c1", "a1", "b3", "c2"])
  console.log("Spare slots, successive arrivals, live work, backoff, priority, dependencies and delayed pickup passed.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
