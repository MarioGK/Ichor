/** Restart after the progress update, before the new workshop can run. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { Proof, ProofRun } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-progress-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const { get, save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  await import("../../src/quests.ts")
  const { proveAll } = await import("../../src/engine/together.ts")
  const p = save("project", { id: "progress", name: "Progress", url: "https://example.test/repo", branch: "main", rule: "any", servers: [], push: "alone",
    models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const worker = save("server", { id: "own", on: true, ssh: null, load: { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 8, totalGb: 16, diskGb: 60 } })
  const head = "b".repeat(40), main = "c".repeat(40), tree = "d".repeat(40)
  const j = { head, main, tree, newer: true, in: [1], there: [], later: [], subject: "", clash: new Map(), files: new Map() }
  const committed: ProofRun = { key: "a".repeat(64), requested: head, commit: head, tree, code: 0, comparisonMain: main,
    ms: 175000, at: Date.now(), server: worker.id, last: "passed", out: "receipt" }
  const what = { run: "bun test example.test.ts", before: true }
  const done: Proof = { id: "P1", n: 1, what, state: "runs", now: committed }
  save("task", { id: "task", quest: "q", n: 1, title: "Test", brief: "", after: [], state: "done", tries: 0, prove: [what] })
  byAgent.run = async () => ({ ok: false, out: "", err: "Worker disconnected while preparing" })
  async function resume(pr: Proof) {
    const started: Kept = { id: "q", project: p.id, n: 1, title: "Release", goal: "", state: "pushing", at: Date.now(), round: 1,
      commit: head, passed: head, proofs: [pr] }
    const q = save("quest", started)
    const r = await proveAll(p, worker, [q], j, () => true, true)
    assert.ok("wait" in r)
    const out = get("quest", q.id)!.proofs![0]!
    assert.equal(out.state, "runs", "waiting for a workshop never constitutes a pass")
    return JSON.parse(JSON.stringify(out)) as Proof
  }
  let prior = done
  for (let i = 1; i <= 4; i++) {
    prior = await resume(prior)
    console.log("restart", i, "status", prior.state, "retained", prior.now?.out ?? "empty")
    assert.deepEqual(prior.now, committed)
  }
  for (const patch of [{ tree: head }, { requested: main }, { comparisonMain: head }, { commit: main }, { late: true }, { code: 1 }, { error: "offline" }]) {
    assert.equal((await resume({ ...done, now: { ...committed, ...patch } })).now, undefined)
  }
  assert.equal((await resume({ ...done, state: "bad" })).now, undefined)
  assert.equal((await resume({ ...done, what: { run: "bun test other.test.ts" } })).now, undefined)
  console.log("Different requests, commits, trees, bases, commands, errors and nonzero exits were discarded.")
} finally { rmSync(home, { recursive: true, force: true }) }
