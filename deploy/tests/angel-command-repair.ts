/** Bryta Q36 lost the Angel's P7 citation when its two-boot command changed. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { Proof } from "../../src/types.ts"
import { angelProofMinutes } from "../../src/angel-proof-minutes.ts"
import { correctedQuestProofs } from "../../src/command-fix.ts"
import { collectQuestProofs } from "../../src/proof-comparison.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-command-repair-"))
process.env.ICHOR_TEST = "1"
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  await import("../../src/quests.ts")
  const { save, get } = await import("../../src/store.ts")
  const { tasksOf } = await import("../../src/engine/kept.ts")
  const { rightCommands } = await import("../../src/engine/working.ts")
  const was = "host-startup.sh 90", use = "host-startup.sh 180 --release --no-build"
  const result = { key: "previous", commit: "a", tree: "b", code: 1, at: 1, ms: 90000, server: "worker", last: "failed" }
  const old: Proof = { id: "P7", n: 1, what: { run: was, minutes: 8 }, state: "bad", why: "timeout", before: result, now: result }
  const other: Proof = { id: "P8", n: 1, what: { run: "compare" }, state: "ok", now: { ...result, code: 0 } }
  const q: Kept = { id: "q", project: "p", n: 36, title: "Startup", goal: "Two boots", state: "working", at: 1, round: 2,
    asked: [{ of: 1, what: "Boot twice", there: false, saw: "timeout", proofs: ["P7"] }],
    scope: { tasks: [], retired: [], history: [], planned: [was] }, proofs: [old, other] }
  save("quest", q)
  save("task", { id: "t", quest: q.id, n: 1, title: q.title, brief: q.goal, state: "done", tries: 1, after: [],
    prove: [old.what, other.what], proofs: [old, other] })
  rightCommands(q, [{ was, use, why: "Run the Release build" }])
  const current = get("quest", q.id) as Kept
  const plan = collectQuestProofs(tasksOf(q), current.proofs, current.scope)
  console.log("Recollected checks", plan.runIds, "full time", [...angelProofMinutes([current], false)])
  assert.deepEqual(plan.runIds, ["P7", "P8"])
  assert.deepEqual(current.proofs, [{ id: "P7", n: 1, what: { run: use, minutes: 8 }, state: "waits" }, other])
  assert.deepEqual(current.scope?.planned, [use])
  assert.deepEqual(plan.runWants, [{ run: use, minutes: 8 }, other.what])
  assert.deepEqual([...angelProofMinutes([current], false)], [use])
  assert.equal(angelProofMinutes([current], true).size, 0)
  assert.equal(angelProofMinutes([current, current], false).size, 0)

  // A replacement that is already required must not take that check's ID or result.
  rightCommands(current, [{ was: use, use: "compare", why: "Duplicate" }])
  const merged = get("quest", q.id) as Kept
  assert.deepEqual(merged.asked?.[0]?.proofs, ["P8"])
  assert.deepEqual(merged.proofs, [{ ...other, what: { ...other.what, minutes: 8 } }])
  assert.deepEqual([...angelProofMinutes([merged], false)], ["compare"])
  assert.deepEqual(collectQuestProofs(tasksOf(q), merged.proofs, merged.scope).runIds, ["P8"])
  const compiler: Proof = { ...other, id: "ichor-tsc", what: { run: "bun x tsc --noEmit" } }
  const separate = correctedQuestProofs({ proofs: [old, compiler], asked: q.asked }, [{ was, use: compiler.what.run!, why: "Use tsc" }])
  assert.deepEqual(separate.proofs?.map(p => p.id), ["P7", "ichor-tsc"])
  assert.deepEqual(separate.proofs?.[1], compiler)
  console.log("The repaired check keeps its Angel citation and budget. The existing duplicate keeps its result.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
