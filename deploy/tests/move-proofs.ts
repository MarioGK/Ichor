import assert from "node:assert/strict"
import { correctedProofs } from "../../src/move-proofs.ts"
import { collectQuestProofs } from "../../src/proving.ts"
import type { Kept, KeptTask } from "../../src/quests.ts"

for (const [n, id, old, target] of [
  [118, "01a2b09aa4216fe788acd38c", "bun deploy/routing-share.ts", "bun deploy/tests/quest-task-routing.ts"],
  [96, "01a2b04290c14b5904d7b96f", 'bun deploy/trial.ts "the train: finished quests that wait are joined"', 'bun deploy/trial.ts "a change that two of a train both made stays for the other"'],
  [14, "01a2ace86e29e1225c630e2b", "bun deploy/ask-real.ts --cases 4 --providers", 'bun deploy/trial.ts "t3.send no-repeat"'],
] as const) {
  const q = { n, id, project: "01a2aa13fb9b396f1200307f", state: "judging" } as Kept
  const task = (n: number, run: string) => ({ n, quest: id, role: "builder", state: "done", prove: [{ run }],
    proofs: [{ id: "P1", what: { run }, state: "ok" }] } as KeptTask)
  const first = task(1, old), added = task(n === 118 ? 16 : 2, target), other = task(3, "bun deploy/starts.ts")
  assert(!correctedProofs(q, [first]))
  assert(!correctedProofs({ ...q, project: "elsewhere" }, [first, added]))
  assert(!correctedProofs({ ...q, state: "delivered" }, [first, added]))
  const { quest, changed } = correctedProofs(q, [first, added, other])!
  assert.equal(changed.length, 1)
  assert.deepEqual(changed[0]!.retiredProofs, first.proofs)
  assert.equal(changed[0]!.proofs![0]!.state, "waits")
  assert(quest.testsRighted!.some(line => line.includes(old) && line.includes(target)))
  const tasks = [...changed, added, other]
  assert(!correctedProofs(quest, tasks))
  const plan = collectQuestProofs(tasks)
  assert.deepEqual(plan.runWants.map(w => w.run), [target, "bun deploy/starts.ts"])
  if (n === 118) assert.deepEqual(plan.runWants[0]!.files, ["deploy/tests/quest-task-routing.ts"])
  if (n === 14) {
    const oldOwner = "ICHOR_TRIAL_JOBS=4 bun deploy/trial.ts 'owner answers'"
    const original = task(14, oldOwner), repair = task(57, oldOwner)
    const files = ["deploy/trials/owner-answers.ts"]
    repair.proofs![0]!.what.files = files
    assert(!correctedProofs(q, [added, original]))
    const fixed = correctedProofs(q, [added, original, repair])!
    const merged = collectQuestProofs([added, ...fixed.changed])
    assert.equal(merged.runWants.length, 2)
    assert.equal(merged.runWants[1]!.run, "ICHOR_TRIAL_JOBS=4 bun deploy/trial.ts 'owner answers:'")
    assert(merged.runWants[1]!.before)
    assert.deepEqual(merged.runWants[1]!.files, files)
    assert(!correctedProofs(fixed.quest, [added, ...fixed.changed]))
  }
  if (n === 96) {
    assert(plan.runWants[0]!.before)
    assert.deepEqual(plan.runWants[0]!.files, ["deploy/trials/takeback-shared.ts"])
    assert.equal(plan.runBases[0], "main")
  }
}
console.log("Corrected proofs run once, preserve other checks and tell the Angel.")
