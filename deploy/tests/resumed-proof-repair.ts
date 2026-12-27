/** Failed shared commands must remain repairable after the round limit, including saved quests. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"

const home = mkdtempSync(join(tmpdir(), "resumed-proof-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { save, get } = await import("../../src/store.ts")
  const { act } = await import("../../src/engine/orders.ts")
  const { reopenQuest } = await import("../../src/engine/again.ts")
  const { tasksOf } = await import("../../src/engine/kept.ts")
  const { repair, TEST_ROUNDS } = await import("../../src/engine/repair.ts")
  const p = save("project", { id: "p", name: "App", url: home, branch: "main", rule: "any", push: "ask", servers: [],
    models: { god: "god", leader: "leader", party: "worker", judge: "angel", helper: "helper" } })
  const run = "git diff-tree --name-only -r HEAD"
  const text = "$ " + run + "\nNow: exit 1 in 0.1s"
  const guidance = "Compare the four files with the base revision."
  const make = (n: number, patch: Partial<Kept> = {}) => {
    const q = save("quest", { id: "q" + n, project: p.id, n, at: Date.now(), state: "stuck", round: 7,
      title: "Logs", goal: "Repair logging", testRounds: TEST_ROUNDS,
      help: { state: "asked", n: 1, total: 0, reasons: [], question: "Try again?" },
      left: { findings: [5], files: ["log.ts"] },
      findings: [{ n: 5, weight: "must", open: true, rounds: [7], text }],
      proofs: [{ id: "P4", state: "bad", what: { run, before: true, files: ["log.ts"] } }],
      ...patch } as Kept) as Kept
    save("task", { id: q.id + "-1", n: 1, quest: q.id, title: "Logs", brief: q.goal, role: "builder", state: "done", tries: 1, after: [] })
    return q
  }
  const pending = (q: Kept) => tasksOf(q).filter(t => t.state !== "done") as KeptTask[]
  const check = (q: Kept, guided = false) => {
    const waiting = pending(q)
    assert.equal(waiting.length, 1)
    const task = waiting[0]!
    assert.equal(task.role, "repair")
    assert.equal(task.tested, true, q.id)
    assert.deepEqual(task.files, ["log.ts"])
    assert(task.brief.includes(text))
    if (guided) assert(task.brief.includes(guidance))
    assert(!get("quest", q.id)?.left)
  }
  const again = make(29)
  act(again, "again")
  check(again)
  const wake = make(30)
  reopenQuest(p, wake, { parkStuck: true, repairText: guidance })
  check(wake, true)
  const answer = make(31)
  act(answer, "say", guidance)
  check(answer, true)
  console.log("Try again, automatic recovery and owner answers each queue one shared proof repair")
  const current = make(32, { state: "working", help: undefined, left: undefined })
  repair(current, [text], undefined, false, { tested: true, findings: current.findings, findingNums: [5], files: ["log.ts"] })
  const stopped = get("quest", current.id)! as Kept
  assert.equal(stopped.state, "stuck")
  assert.equal(stopped.left?.tested, true)
  act(stopped, "again")
  check(stopped)
  for (const q of [
    make(33, { proofs: [{ id: "P4", state: "ok", what: { run } }] }),
    make(34, { proofs: [{ id: "P4", state: "bad", what: { run: "git diff" } }] }),
    make(35, { findings: [{ n: 5, weight: "must", open: false, rounds: [7], text }] }),
    make(36, { left: { findings: [5], tested: false } }),
    make(37, { findings: [{ n: 5, weight: "must", open: true, rounds: [7], text: "Fix the button" }] }),
  ]) {
    act(q, "again")
    assert(!pending(q).some(t => t.tested), q.id)
  }
  console.log("The round limit retains proof origin. Passing, unrelated, closed and Angel findings stay unprivileged")
} finally {
  rmSync(home, { recursive: true, force: true })
}
