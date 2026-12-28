/** Keep planned proof IDs separate from the reserved independent compiler receipt, using historical and active fixtures. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { ProofScope } from "../../src/proof-scope.ts"
import type { Proof, ProofRun, Prove, Task } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-proof-id-")
const url = join(home, "candidate")
Object.assign(process.env, { HOME: home, ICHOR_HOME: home, ICHOR_REPO: url, ICHOR_TEST: "1", T3CODE_HOME: join(home, "t3") })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

try {
  const { collectQuestProofs, mergeQuestProofs } = await import("../../src/proof-comparison.ts")
  const { runIchorTypecheck, validIchorTypecheck } = await import("../../src/ichor-typecheck.ts")
  const { save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { candidate } = await import("../../src/ichor-review-proof.ts")

  const commit = "a".repeat(40), tree = "b".repeat(40), other = "c".repeat(40)
  const tsc = "bun x tsc --noEmit"
  const otherRun = "bun deploy/tests/other-check.ts"
  const plannedRun = "bun deploy/tests/planned-check.ts"
  const retiredRun = "bun deploy/tests/retired-check.ts"
  const fakeRun = (): ProofRun => ({ key: "key", commit, tree, code: 0, ms: 10, at: 1, server: "local", last: "ok" })
  const otherProof: Proof = { id: "P4", n: 4, what: { run: otherRun }, state: "ok", now: fakeRun() }
  const retiredProof: Proof = { id: "P2", n: 2, what: { run: retiredRun }, state: "ok", now: fakeRun() }
  const doneTask = (n: number, prove: Prove[], proofs?: Proof[]): Task => ({
    id: `q14-${n}`, quest: "q14", n, title: `T${n}`, brief: "prove it", role: "builder", after: [], state: "done", tries: 1,
    ...(prove.length ? { prove } : {}), ...(proofs ? { proofs } : {}),
  })
  const review = (proofs: Proof[]) => candidate({
    id: "q14", n: 14, short: false, commit, provedCommit: commit,
    tested: { commit, tree, with: [14] }, proofs,
  } as never)
  const finish = (plan: ReturnType<typeof collectQuestProofs>, existing: Proof[]) => {
    const ran = plan.runIndexes.map((_, i): Proof => ({
      id: plan.runIds[i]!, what: plan.runWants[i]!, state: "ok", now: fakeRun(),
    }))
    return mergeQuestProofs(plan, ran, existing)
  }

  const original = byAgent.run
  try {
    byAgent.run = async (_, __, env) => {
      const answer = env.COMMIT ? `@commit-sha ${commit}\n@commit-tree ${tree}\n@prep-ok\n`
        : `@prepared ${env.KEY}\n@executed ${env.KEY}\n@prov 3\n@commit ${commit}\n@tree ${tree}\n`
          + "@code 0\n@late 0\n@ms 10\n@size 0\n@all \n@proof-done\n"
      return { ok: true, out: answer, err: "" }
    }
    const p = save("project", {
      id: "proof-id", name: "Ichor", url, branch: "main", rule: "any", servers: [], push: "ask",
      models: { god: "", leader: "", party: "", judge: "", helper: "" },
    })
    const on = save("server", { id: "local", ssh: null, on: true,
      load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100 } })
    const generated = await runIchorTypecheck(p, on, commit, tree)
    need(!("wait" in generated), `independent compiler wait: ${JSON.stringify(generated)}`)
    const receipt = generated as Proof
    need(receipt.id === "ichor-tsc" && validIchorTypecheck([receipt], commit, tree), "expected one fresh independent receipt")

    const tasks = [doneTask(4, [{ run: otherRun }], [otherProof]), doneTask(5, [{ run: tsc }])]

    // Historical reserved ID: planned tsc must keep a stable P ID and both receipts stay unique.
    const historyScope: ProofScope = { tasks: [], retired: [], planned: [], history: [receipt] }
    const historyBefore = JSON.stringify(historyScope), existingBefore = JSON.stringify([otherProof])
    const historical = collectQuestProofs(tasks, [otherProof], historyScope)
    assert.deepEqual(historical.entries.map(e => e.id), ["P4", "P5"], "historical reserved ID leaked into planned IDs")
    assert.deepEqual(collectQuestProofs(tasks, [otherProof], historyScope).entries.map(e => e.id), ["P4", "P5"], "historical planned IDs moved")
    assert.equal(JSON.stringify(historyScope), historyBefore, "historical evidence was mutated")
    assert.equal(JSON.stringify([otherProof]), existingBefore, "existing evidence was mutated")
    const historicalFinal = [...finish(historical, [otherProof]), receipt]
    assert.equal(historicalFinal.filter(p => p.id === "ichor-tsc").length, 1, "historical review has duplicate compiler receipts")
    assert(validIchorTypecheck(historicalFinal, commit, tree), "historical review cannot resume")
    need(review(historicalFinal), "historical review candidate was rejected")
    assert(!validIchorTypecheck([...historicalFinal, receipt], commit, tree), "duplicate compiler receipt accepted")
    assert(!validIchorTypecheck(historicalFinal, other, tree), "stale commit receipt accepted")
    assert(!validIchorTypecheck(historicalFinal, commit, other), "stale tree receipt accepted")
    const forged = historicalFinal.map(p => p.id === "ichor-tsc" ? { ...p, now: { ...p.now!, key: "forged" } } : p)
    assert(!validIchorTypecheck(forged, commit, tree), "invalid compiler receipt accepted")

    // Active reserved ID: current evidence must not reserve its ID for a planned command either.
    const activeScope: ProofScope = { tasks: [], retired: [], planned: [], history: [] }
    const activeExisting = [otherProof, receipt]
    const active = collectQuestProofs(tasks, activeExisting, activeScope)
    assert.deepEqual(active.entries.map(e => e.id), ["P4", "P5"], "active reserved ID leaked into planned IDs")
    assert.deepEqual(collectQuestProofs(tasks, activeExisting, activeScope).entries.map(e => e.id), ["P4", "P5"], "active planned IDs moved")
    const activeFinal = [...finish(active, activeExisting), receipt]
    assert.equal(activeFinal.filter(p => p.id === "ichor-tsc").length, 1, "active review has duplicate compiler receipts")
    assert(validIchorTypecheck(activeFinal, commit, tree), "active review cannot resume")
    need(review(activeFinal), "active review candidate was rejected")

    // Mixed active/historical evidence and a planned compiler command, then repeated collection after saving proofs.
    const mixedScope: ProofScope = { tasks: [], retired: [], planned: [tsc, plannedRun], history: [retiredProof, receipt] }
    const mixedExisting = [otherProof, receipt]
    const mixedTasks = [doneTask(4, [{ run: otherRun }], [otherProof]), doneTask(5, [])]
    const mixed = collectQuestProofs(mixedTasks, mixedExisting, mixedScope)
    assert.deepEqual(mixed.entries.map(e => e.id), ["P4", "P5", "P6"], "mixed planned IDs are not unique and stable")
    assert.deepEqual(mixed.runWants.map(w => w.run), [otherRun, tsc, plannedRun])
    const mixedFinal = [...finish(mixed, mixedExisting), receipt]
    assert.equal(mixedFinal.filter(p => p.id === "ichor-tsc").length, 1, "mixed review has duplicate compiler receipts")
    assert(validIchorTypecheck(mixedFinal, commit, tree), "mixed review cannot resume")
    need(review(mixedFinal), "mixed review candidate was rejected")
    const repeated = collectQuestProofs(mixedTasks, mixedFinal, mixedScope)
    assert.deepEqual(repeated.entries.map(e => e.id), ["P4", "P5", "P6"], "repeated collection changed planned IDs")
    assert.deepEqual(mixedScope.history, [retiredProof, receipt], "mixed historical evidence was not preserved")
    console.log("Historical and active reserved compiler receipts stay separate from stable planned proof IDs, and normal review resumes.")
  } finally {
    if (original) byAgent.run = original
    else delete byAgent.run
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}
