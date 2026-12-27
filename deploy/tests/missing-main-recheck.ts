/** Replay the missing remote-tracking branch in Bryta without starting another writer. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"

const home = mkdtempSync(join(tmpdir(), "missing-main-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { save, get } = await import("../../src/store.ts")
  const { stuckHelp, stuckTick } = await import("../../src/stuck.ts")
  const { tasksOf } = await import("../../src/engine/kept.ts")
  stuckHelp.on = true
  const p = save("project", { id: "p", name: "App", url: home, branch: "main", rule: "any", push: "ask", servers: [],
    models: { god: "god", leader: "leader", party: "worker", judge: "angel", helper: "helper" } })
  const at = Date.now(), main = "a".repeat(40), commit = "b".repeat(40), tree = "c".repeat(40)
  const run = "git log --oneline origin/main..HEAD | grep -q feature"
  const what = { run, before: true }
  const text = "$ " + run + "\nNow: exit 1\nNew log:\nfatal: ambiguous argument 'origin/main..HEAD': unknown revision or path not in the working tree."
  const now = { commit, requested: commit, tree, key: "old", code: 1, server: "srv", at, ms: 50, last: "" }
  const before = { ...now, commit: main, requested: main, from: commit }
  const finding = { n: 1, weight: "must" as const, rounds: [7], open: true, text }
  const make = (n: number, patch: Partial<Kept> = {}) => {
    const q = save("quest", { id: "q" + n, n, at, project: p.id, title: "Feature", goal: "Add feature", round: 7, state: "stuck",
      commit, trying: { commits: n + " " + commit, join: `@ready\n@in ${n}\n@main ${main}\n@head ${commit} ${tree}` },
      left: { findings: [1] }, findings: [finding], help: { state: "looking", total: 0, reasons: [], n: 1 },
      events: [{ what: "stuck", cause: "rounds", at }], why: "It did not pass in 7 rounds.",
      proofs: [{ id: "P7", what, state: "bad", now, before }],
      ...patch } as Kept) as Kept
    save("task", { id: q.id + "-1", n: 1, quest: q.id, state: "done", role: "builder", title: "Code", brief: "Add feature", tries: 1, after: [], prove: [what], commit, base: main })
    stuckTick(q)
    return get("quest", q.id)! as Kept
  }
  const q = make(35)
  assert.equal(q.state, "judging")
  assert.equal(q.mainProofRetry?.commit, commit)
  assert.equal(q.mainProofRetry?.run, run)
  assert.equal(q.trying?.commits, "35 " + commit)
  assert(!q.judge && !q.provedCommit && !q.passed && !q.left)
  assert.equal(q.proofs?.[0]?.state, "bad")
  assert.equal(tasksOf(q).length, 1)
  for (const other of [make(36, { mainProofRetry: q.mainProofRetry }), make(37, { trying: undefined }),
    make(38, { findings: [{ ...finding, text: "$ " + run + "\nNew log:\nError: unrelated failure" }] }),
    make(39, { findings: [finding, { ...finding, n: 2, text: "Fix the feature" }] }),
    make(40, { commit: "d".repeat(40) }),
    make(41, { proofs: [{ id: "P7", what, state: "bad", now }] }),
    make(42, { proofs: [{ id: "P7", what, state: "bad", now, before: { ...before, commit: "e".repeat(40) } }] }),
    make(43, { proofs: [{ id: "P7", what, state: "bad", now, before: { ...before, from: "e".repeat(40) } }] }),
  ]) {
    assert.equal(other.state, "working", other.id)
    assert.equal(tasksOf(other).filter(t => t.role === "repair").length, 1)
  }
  console.log("One missing main ref returned to proof on the saved commit. Repeat, stale or unrelated failures kept their repairs.")
} finally { rmSync(home, { recursive: true, force: true }) }
