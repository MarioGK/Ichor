/** A crash left a repair running in the task collection even after the quest recorded its completion. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Happened, Project } from "../../src/types.ts"
import { fakeTs } from "../fake-ts.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-delivered-activity-"))
process.env.HOME = process.env.ICHOR_HOME = home
process.env.T3CODE_HOME = home + "/t3"
delete process.env.TS_KEY_FILE
const ts = fakeTs()
try {
  Object.assign(process.env, ts.env)
  const { save, get, openStore, remove, settled } = await import("../../src/store.ts")
  await openStore()
  const { agentOverview } = await import("../../src/agents/overview.ts")
  const { forOwner } = await import("../../src/owner-view.ts")
  const { activityTask } = await import("../../src/agents/delivered-activity.ts")
  const { idle } = await import("../../src/care.ts")
  const { agentsOfQuest, questActivity } = await import("../../src/agents/records.ts")
  const me = { id: "owner", owner: true, session: "owner" }
  const model = "codex/gpt-6.3-astra:medium", server = "husk", thread = "private-worker"
  const p: Project = { id: "p", name: "Work", url: "https://example.invalid/p", branch: "main", rule: "any", servers: [],
    push: "ask", models: { god: model, leader: model, party: model, judge: model, helper: model } }
  save("project", p)
  const started = Date.now() - 86_400_000, done = started + 41_073, delivered = started + 457_344
  const run = { server, model, thread, branch: "ichor/q152-5", link: "https://example.invalid/worker", started }
  const t: KeptTask = { id: "q-5", quest: "q", n: 5, title: "Repair", brief: "Edit", role: "repair", state: "running", tries: 1, after: [], run, together: true }
  const begun: Happened = { at: started + 32, what: "begun", n: 5, server, model }
  const joined: Happened = { at: done - 2_440, what: "step", n: 5, step: "join" }
  const finished: Happened = { at: done, what: "done", n: 5, server }
  const end: Happened = { at: delivered, what: "delivered" }
  const q: Kept = { id: "q", n: 152, project: p.id, title: "Fix", goal: "Edit", state: "delivered", round: 2,
    at: started - 2_000_000, closed: true, cleaned: true, ended: delivered,
    events: [{ at: started - 14_686, n: 5, what: "step", step: "start" }, begun, joined, finished, { at: done + 31, what: "passed" }, end],
    agents: [{ ...run, role: "builder", n: 1, started: started - 1_268_398, ended: done + 96_374, state: "done" }] }
  const read = () => agentOverview(me).rows.find(a => a.task === 5 && a.started === started)
  save("quest", q)
  save("task", t)
  await settled()
  const original = JSON.stringify(get("task", t.id))
  console.log("Delivered quest, worker state, care blocker", read()?.state, idle(p) ?? "none", "worker end", read()?.ended ? read()!.ended! - started : "unknown")
  assert.equal(read()?.state, "completed")
  assert.equal(read()?.ended, done)
  assert.equal(agentOverview(me).rows.filter(a => a.state === "completed").length, 2)
  assert.equal(idle(p), undefined)
  const visible = forOwner("task", get("task", t.id)!)
  assert.equal(visible.state, "done")
  assert.equal(visible.run?.ended, done)
  assert(!visible.run?.link && !visible.commit && !visible.proofs)
  assert.equal(JSON.stringify(get("task", t.id)), original)
  assert.equal(ts.get<KeptTask>("task", t.id)?.state, "running")
  assert.deepEqual(agentOverview({ ...me, owner: false }).rows, [])
  save("quest", { ...q, agents: [] })
  assert.equal(agentsOfQuest(get("quest", q.id)!)[0]?.ended, undefined)
  assert.equal(questActivity(get("quest", q.id)!)[0]?.ended, done)
  assert.equal(questActivity(get("quest", q.id)!)[0]?.state, "done")
  let tested = 0
  const active = (change: Partial<Kept>, task: Partial<KeptTask> = {}) => {
    save("quest", { ...q, ...change })
    save("task", { ...t, ...task })
    assert.equal(forOwner("task", get("task", t.id)!).state, "running")
    assert.equal(read()?.state, "running")
    assert.ok(idle(p))
    tested++
  }
  const snapshot = get("task", t.id)!
  const deliveredSnapshot = get("quest", q.id)!
  save("task", { ...t, retryProof: true } as KeptTask)
  assert.equal(activityTask(deliveredSnapshot, snapshot).state, "running", "old snapshot cannot hide a pending retry")
  save("task", { ...t })
  save("quest", { ...q, state: "paused" })
  assert.equal(activityTask(deliveredSnapshot, get("task", t.id)!).state, "running", "old delivery cannot hide a pause")
  tested += 2
  active({ state: "paused" })
  active({ state: "working" })
  active({ closed: false })
  active({ cleaned: false })
  active({ ended: delivered + 1 })
  active({ agents: [{ ...run, started: started + 1, role: "repair", n: 5, state: "running" }] })
  active({ events: [finished, end] })
  active({ events: [begun, end] })
  active({ events: [begun, finished, end] })
  active({ events: [begun, joined, finished] })
  active({ events: [begun, finished, joined, end] })
  active({ events: [{ ...begun, model: "other" }, joined, finished, end] })
  active({ events: [{ ...begun, at: started - 1 }, joined, finished, end] })
  active({ events: [begun, joined, { ...finished, at: delivered + 1 }, end] })
  active({ events: [begun, joined, { ...finished, server: "delta" }, end] })
  active({ events: [begun, { ...joined, model: "different" }, finished, end] })
  active({ events: [begun, joined, finished, { ...finished, n: 1, at: delivered + 1 }, end] })
  active({ events: [begun, joined, { ...finished, n: 4 }, end] })
  active({ events: [begun, joined, { ...finished, at: Number.NaN }, end] })
  for (const what of ["lost", "again", "begun", "check", "step", "done"] as const)
    active({ events: [begun, joined, finished, { ...begun, what, at: done + 5 }, end] })
  active({}, { check: { ...run, thread: "other" } })
  active({}, { parked: { thread, branch: run.branch } })
  active({}, { retryRun: true })
  active({}, { run: { ...run, toolAsking: true } })
  save("task", { ...t, id: "q-5b", run: undefined, state: "done" })
  active({})
  remove("task", "q-5b")
  await settled()
  assert.equal(read()?.state, "completed")
  console.log("Uncertain cases kept running", tested, "stored record unchanged, no proof or commit inferred.")
} finally {
  await ts.close()
  rmSync(home, { recursive: true, force: true })
}
process.exit(0)
