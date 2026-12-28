/** A new follow-up starts on the joined quest when its author cannot take it.
 * It has no attempt, checkout or worker of its own to recover. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Server } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-repair-author-")
Object.assign(process.env, { HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1", T3CODE_HOME: home })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { get, save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { wanted } = await import("../../src/agent37.ts")
  const { shareOut } = await import("../../src/engine/together.ts")
  const { addRepairTask } = await import("../../src/engine/orders.ts")
  const model = "codex/gpt-6.3-astra:medium", at = Date.now(), id = "a37-abcdef"
  const p = save("project", { id: "demo", name: "Demo", url: "demo", branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: model, leader: model, party: model, judge: model, helper: model } })
  const q = save("quest", { id: "q", project: p.id, n: 84, title: "Q", goal: "Fix", round: 2, state: "working",
    at, commit: "b".repeat(64) } as Kept) as Kept
  const owner = save("task", { id: "q-9", quest: q.id, n: 9, state: "done", role: "builder", title: "Author", brief: "Build",
    tries: 1, after: [], commit: "a".repeat(64), proved: "a".repeat(64), run: { thread: "mcp:completed", link: "", server: id,
      started: at - 500, ended: at - 100, branch: "ichor/q84-9-abcde", model } } as KeptTask)
  const [fix] = shareOut(q, [{ n: owner.n, text: "Failed check" }], new Map([[owner.n, ["src/a.ts"]]]))
  assert.equal(fix?.owner, owner)
  const wide = save("quest", { ...q, id: "wide", n: 85 })
  const issues = Array.from({ length: 15 }, (_, i) => {
    const n = i + 1
    save("task", { ...owner, quest: wide.id, id: "wide-" + n, n, run: { ...owner.run!, thread: "worker-" + n } })
    return { n, text: "Failure " + n }
  })
  const repairs = shareOut(wide, issues, new Map(issues.map(({ n }) => [n, [n + ".ts"]])))
  console.log("Assigned repair groups", repairs.length, "of", issues.length)
  assert.deepEqual(repairs.map(r => r.problems), issues.map(i => [i.text]))
  assert.deepEqual(repairs.map(r => r.owner?.n), issues.map(i => i.n))
  const offer = () => addRepairTask(q, fix!.problems, { owner: fix!.owner, tested: true, files: fix!.files })
  let calls = 0
  byAgent.run = async () => { calls++; throw Error("Unexpected worker contact") }
  const load = { at, online: true, cores: 4, load1: 0, freeGb: 8, totalGb: 16, diskGb: 100 }
  const rental = { instance: "rental", made: at - 1_000, state: "awake", project: p.id } as const
  const awake: Server = { id, ssh: null, on: true, load, rented: rental, agent: { joined: at - 900, connected: true } }
  const unavailable: [string, Server | undefined][] = [
    ["removed", undefined],
    ["asleep", { ...awake, rented: { ...rental, state: "asleep" } }],
    ["draining", { ...awake, rented: { ...rental, drain: true } }],
    ["replaced", { ...awake, rented: { ...rental, made: at } }],
    ["disconnected", { ...awake, agent: { joined: at - 900, connected: false } }],
    ["wrong project", { ...awake, rented: { ...rental, project: "other" } }],
    ["off", { id, ssh: null, on: false, load }],
    ["unmeasured", { id, ssh: null, on: true }],
    ["offline", { id, ssh: null, on: true, load: { ...load, online: false } }],
    ["stale", { id, ssh: null, on: true, load: { ...load, at: at - 90_000 } }],
    ["agent only", { id, ssh: null, on: true, load, agent: { joined: at, only: true, connected: false } }],
  ]
  for (const [why, s] of unavailable) {
    if (s) save("server", s)
    const t = offer()
    assert.equal(t.run, undefined, why + " worker borrowed for a new repair")
    assert.equal(t.retryRun || t.together || t.parked || t.workerStart || t.providerRecovery, undefined)
    assert.equal(t.state, "waiting")
    assert.equal(t.tries, 0)
    assert.equal(t.tested, true)
    assert.equal(t.brief, "- Failed check")
    assert.deepEqual(t.files, ["src/a.ts"])
    assert.equal(get("task", owner.id), owner)
    assert.equal(get("quest", q.id)?.commit, q.commit)
  }
  for (const s of [awake, { id, ssh: "worker", on: true, load }]) {
    save("server", s)
    const t = offer()
    assert.equal(t.run?.thread, owner.run!.thread)
    assert.ok(t.retryRun && t.together)
    assert.equal(t.tries, 0)
  }
  assert.equal(calls, 0)
  assert.equal(wanted.size, 0)
  console.log(`${unavailable.length} unavailable authors left fresh repairs on the joined quest. No calls or wakes. Two healthy workers kept their threads.`)
} finally { rmSync(home, { recursive: true, force: true }) }
