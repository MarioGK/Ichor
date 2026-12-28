import assert from "node:assert/strict"
import { spyOn } from "bun:test"
import type { KeptTask } from "../../src/engine/kept.ts"
import { branch, runId, thread, withRepairFixture } from "../failed-repair-fixture.ts"

await withRepairFixture(async ({ step, retire, resume, get, save, read, quest, inspect, owner, saved, git, url, base }) => {
  const { recoverProvider } = await import("../../src/engine/provider-recovery.ts")
  const { reconcileWriter, repairReceipt } = await import("../../src/engine/worker-ownership.ts")
  const { attemptKey, workerSlot } = await import("../../src/engine/worker-start.ts")
  const { branchOf, taskBranch } = await import("../../src/engine/kept.ts")
  const { wordsTotal } = await import("../../src/ask.ts")
  const t3 = await import("../../src/t3.ts")
  await step()
  await retire()
  const reset = resume(), p = get("project", quest().project)!
  const proof = await inspect()
  assert.ok(proof.state === "verified", JSON.stringify(proof))
  assert.equal(reset.run?.seenCount, 2)
  assert.equal(proof.runId, runId(3))
  const claim = { token: "reservation", phase: "waiting", why: "", attempts: 1, thread, branch,
    started: proof.started, server: proof.server, saved, runId: proof.runId, failedRepair: proof.fingerprint } as const
  const recover = () => recoverProvider(p, quest(), read(), "Checking the previous worker.")
  const report = () => reconcileWriter(p, quest(), read(), "inspect")
  const inventory = spyOn(t3, "listThreads").mockResolvedValue([])
  try {
    for (const change of [
      { token: undefined }, { server: undefined }, { branch: undefined }, { saved: undefined },
      { runId: undefined }, { failedRepair: undefined }, { failedRepair: "0".repeat(64) },
      { saved: base }, { runId: runId(2) }, { started: proof.started - 1 }, { thread: "other" },
      { providerWhy: "quota" }, { providerRetryAt: 1 }, { stop: "denied" }, { phase: "preserving" },
      { attempts: 0 }, { attempts: 4 },
    ]) {
      const original = save("task", { ...reset, providerRecovery: { ...claim, ...change } } as KeptTask)
      assert.equal(await recover(), undefined, "Malformed claim cleared: " + Object.keys(change))
      assert.equal(read(), original, "Recovery replaced the persisted claim: " + Object.keys(change))
      assert.equal((await report()).state, "blocked")
    }
    assert.equal(inventory.mock.calls.length, 0)
    console.log("Rejected incomplete or conflicting third-turn claims without replacing them.")
    const e = reset.repairEvidence!
    for (const repairEvidence of [undefined, { ...e, confirmed: undefined }, { ...e, confirmed: e.confirmed! - 1 },
      { ...e, verified: false }, { ...e, cycle: undefined }, { ...e, seal: "stale" }, { ...e, stage: "sleep" as const }]) {
      save("task", { ...reset, repairEvidence } as KeptTask)
      assert.equal((await report()).state, "blocked")
    }
    // Prior charges carry across resume. A current-key failure spends the reserved slot.
    for (const change of [
      { workerRepairs: { key: "before-dependency-resume", count: 3 } },
      { providerRecovery: claim, workerRepairs: { key: attemptKey(quest(), reset), count: 2 } },
    ]) {
      const exhausted = save("task", { ...reset, ...change } as KeptTask)
      assert.equal(await recover(), undefined)
      assert.equal(read(), exhausted)
    }
    save("task", reset)
    inventory.mockResolvedValueOnce([]).mockResolvedValueOnce(undefined)
    assert.equal((await report()).state, "blocked", "Incomplete second inventory")
    inventory.mockImplementationOnce(async () => {
      save("task", { ...owner, proved: undefined } as KeptTask)
      return []
    })
    assert.equal((await report()).state, "blocked", "Builder proof changed during inventory")
    save("task", owner)
    const results = await Promise.all([recover(), recover(), recover()])
    assert.equal(results.filter(Boolean).length, 1, read().providerRecovery?.why)
    const reserved = read()
    assert.equal(repairReceipt(reserved), proof.fingerprint)
    assert.equal(reserved.providerRecovery?.attempts, 1)
    assert.equal(reserved.providerRecovery?.saved, saved)
    save("task", JSON.parse(JSON.stringify(reserved)))
    const restarted = await recover()
    assert.ok(restarted)
    assert.equal(restarted.providerRecovery?.token, reserved.providerRecovery?.token)
    assert.equal(restarted.providerRecovery?.attempts, 1)
    const clear = await report()
    assert.equal(clear.state, "clear", clear.why)
    assert.ok(clear.stillClear?.())
    const dep = get("quest", reset.failedRepair!.resume!.dependency)!
    save("quest", { ...dep, ended: dep.ended! - 1 })
    assert.equal(clear.stillClear?.(), false)
    assert.equal((await report()).state, "blocked")
    save("quest", dep)

    // Only a fixture ref is published. Stop at the real beforeSubmit guard.
    const next = taskBranch(branchOf(quest()), quest(), restarted)
    git("--git-dir", url, "update-ref", "refs/heads/" + next + "-parked", saved)
    const submission = () => workerSlot(p, quest(), read()).submission({ server: "delta", model: reset.run!.model,
      branch: next, base: "origin/" + next + "-parked", title: "Repair", had: wordsTotal(quest()) }, () => true)
    const intent = submission()
    let raced = false
    inventory.mockImplementation(async () => {
      if (read().workerStart?.phase === "submit") {
        raced = true
        save("task", { ...read(), repairEvidence: { ...e, confirmed: undefined } } as KeptTask)
      }
      return []
    })
    await assert.rejects(intent.beforeSubmit, t3.SendCancelled)
    assert.ok(raced, "Reached confirmed intent before changing retirement evidence")
    assert.equal(intent.submitted(), false)
    intent.cancel(true)
    assert.equal(read().workerStart, undefined)
    assert.equal(read().repairEvidence?.confirmed, undefined)
    save("task", restarted)
    const second = submission()
    let confirmedLists = 0
    inventory.mockImplementation(async () => {
      if (read().workerStart?.phase === "submit" && ++confirmedLists === 2)
        git("--git-dir", url, "update-ref", "refs/heads/" + next + "-competing", saved)
      return []
    })
    await assert.rejects(second.beforeSubmit, t3.SendCancelled)
    assert.equal(confirmedLists, 2)
    assert.equal(second.submitted(), false)
    intent.cancel(true)
    assert.equal(read().workerStart?.token, second.token, "Old cancellation cannot clear a new intent")
    second.cancel(true)
    console.log("One durable reservation survived restart. Changed ownership, retirement and inventory stopped clearance.")
  } finally {
    inventory.mockRestore()
  }
})
