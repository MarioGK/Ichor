import assert from "node:assert/strict"
import type { KeptTask } from "../../src/engine/kept.ts"
import { branch, withRepairFixture } from "../failed-repair-fixture.ts"

await withRepairFixture(async ({ read, quest, step, retire, resume, save, get, inspect, git, url, saved, base }) => {
  const { attemptKey, workerSlot } = await import("../../src/engine/worker-start.ts")
  const { workerRepairs, pickupHold, repairPickup } = await import("../../src/engine/parked-pickup.ts")
  const { taskRecoveryHold } = await import("../../src/engine/recovery-retry.ts")
  const { taskBranch, branchOf } = await import("../../src/engine/kept.ts")
  const { member } = await import("../../src/member.ts")
  const { forOwner } = await import("../../src/owner-view.ts")
  const { byAgent } = await import("../../src/servers.ts")
  await step()
  await retire()
  const key = attemptKey(quest(), read())
  const pickup = { retryAt: Date.now() + 60_000, why: "Waiting for pickup." }
  save("task", { ...read(), workerRepairs: { key, count: 2, pickup } } as KeptTask)
  const reset = resume(), q = quest(), p = get("project", q.project)!
  const current = attemptKey(q, reset)
  assert.notEqual(current, key)
  assert.equal(reset.run?.seenCount, 2)
  assert.equal(workerRepairs(q, reset), 2, "dependency reset lost the two prior repair charges")
  assert.deepEqual(pickupHold(q, reset), { wait: pickup.why, cause: "room" })
  const verified = await inspect()
  assert.ok(verified.state === "verified", JSON.stringify(verified))
  const restore = (t: KeptTask): KeptTask => JSON.parse(JSON.stringify(t))
  const charged = (count: number): KeptTask => restore({ ...reset, workerRepairs: { key, count } })
  function check(t: KeptTask, stopped: boolean) {
    assert.equal(!!pickupHold(q, t)?.owner, stopped)
    save("quest", q) // the hold is projected beside the quest that it was recorded with
    const projected = forOwner("task", t).recoveryHold
    assert.deepEqual(projected, taskRecoveryHold(q, t))
    assert.equal(!!projected, stopped)
    assert.equal(t.recoveryHold, undefined)
  }
  for (const count of [0, 1, 2, 3]) {
    const t = charged(count)
    assert.equal(workerRepairs(q, t), count)
    check(t, count === 3)
    if (count < 3) {
      const delayed = { ...t, workerRepairs: { key, count, pickup } }
      assert.equal(pickupHold(q, delayed)?.wait, pickup.why)
      assert.equal(pickupHold(q, { ...delayed, workerRepairs: { key, count, pickup: { ...pickup, retryAt: 1 } } }), undefined)
    }
  }
  const transport = byAgent.run
  let calls = 0
  byAgent.run = async () => { calls++; throw new Error("Unexpected worker activity") }
  try {
    save("task", charged(3))
    await Promise.all([step(), step()])
    assert.equal(calls, 0)
    assert.equal(read().workerStart, undefined)
    assert.equal(read().providerRecovery, undefined)
    const owner = forOwner("task", read())
    assert.equal(owner.recoveryHold?.attempts, 3)
    const visible = member({ me: { id: "reader" }, gods: new Set([p.id]), people: new Set() }, "task", owner)
    assert.ok(visible && !("recoveryHold" in visible))
  } finally { byAgent.run = transport }

  const claim = { phase: "waiting" as const, attempts: 1, token: "reservation", why: "",
    server: verified.server, thread: verified.thread, branch, started: verified.started,
    saved, runId: verified.runId, failedRepair: verified.fingerprint }
  const reserved = restore({ ...charged(2), providerRecovery: claim })
  save("task", reserved)
  assert.equal((await inspect()).state, "verified")
  check(read(), true)
  assert.equal(taskRecoveryHold(q, read())?.attempts, 3)
  check({ ...charged(1), providerRecovery: claim }, false)
  assert.equal(workerSlot(p, q, read()).repairs(), 2)
  assert.equal(read().providerRecovery?.attempts, 1)
  check({ ...reserved, providerRecovery: { ...claim, token: undefined } }, true)
  check({ ...reserved, providerRecovery: { ...claim, attempts: 2 } }, true)
  check({ ...charged(0), providerRecovery: { ...claim, attempts: 3 } }, false)
  check({ ...reserved, workerRepairs: { key: current, count: 2, pickup } }, true)
  for (const n of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN]) {
    check({ ...reset, workerRepairs: { key, count: n } }, true)
    check({ ...charged(0), providerRecovery: { ...claim, attempts: n } }, true)
  }
  // A negative lookup after reservation charges the current key.
  save("task", { ...charged(1), providerRecovery: claim } as KeptTask)
  workerSlot(p, q, read()).retry()
  assert.deepEqual(read().workerRepairs, { key: current, count: 2 })
  check(restore(read()), true)

  const old = charged(3)
  check({ ...old, run: { ...old.run!, seenCount: 1 },
    failedRepair: { ...old.failedRepair!, turns: undefined, turnsVersion: undefined, runId: old.failedRepair!.runId.replace(/:3$/, ":2") } }, true)
  for (const t of [
    { ...old, failedRepair: undefined },
    { ...old, failedRepair: { ...old.failedRepair!, resume: undefined } },
    { ...old, run: { ...old.run!, ended: undefined } },
    { ...old, parked: { ...old.parked!, thread: "different" } },
    { ...old, parked: { ...old.parked!, verifyTerminal: true } },
    { ...old, run: undefined, parked: { ...old.parked!, unsentRepair: true as const } },
  ]) {
    assert.equal(workerRepairs(q, t), 0)
    assert.equal(workerRepairs(q, { ...t, workerRepairs: { key: attemptKey(q, t), count: 1 } }), 1)
  }

  // Only the original saved object may already be published after a crash.
  const next = taskBranch(branchOf(q), q, reserved)
  const publish = (ref: string, tip: string) => git("--git-dir", url, "update-ref", "refs/heads/" + ref, tip)
  publish(next + "-parked", saved)
  assert.equal(await repairPickup(p, q, reserved, next), true)
  for (const ref of [branch, next + "-parked"]) {
    publish(ref, base)
    assert.equal(await repairPickup(p, q, reserved, next), false)
    publish(ref, saved)
  }
  publish(branchOf(q), saved)
  assert.equal(await repairPickup(p, q, reserved, next), false)
  publish(branchOf(q), base)
  assert.equal(await repairPickup(p, q, { ...reserved, failedRepair: { ...reserved.failedRepair!, saved: base } }, next), false)
  console.log("Dependency reset retained charges 0–3 and backoff. Combined charges stopped pickup at three, exhausted ticks made zero worker calls.")
})
