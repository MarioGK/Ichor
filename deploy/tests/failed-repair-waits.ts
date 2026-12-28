import assert from "node:assert/strict"
import type { KeptTask } from "../../src/engine/kept.ts"
import { withRepairFixture, why } from "../failed-repair-fixture.ts"

await withRepairFixture(async ({ step, retire, resume, read, quest, get, save, owner, url }) => {
  const { overloaded, clearCapacity } = await import("../../src/model-capacity.ts")
  const { currentWait, taskWaits, updateQuestWait } = await import("../../src/engine/waits.ts")
  const { attemptKey } = await import("../../src/engine/worker-start.ts")
  const { say } = await import("../../src/status.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { remove } = await import("../../src/store.ts")
  await step()
  const rental = get("server", read().run!.server)!
  await retire()
  const healthy = resume(), q = quest(), p = get("project", q.project)!
  const r = healthy.run!, f = healthy.failedRepair!, evidence = healthy.repairEvidence!
  assert.ok(f?.removed && evidence?.confirmed && r.ended && healthy.parked)
  assert.equal(healthy.tries, 0)
  assert.equal(r.seenCount, 2)
  assert.equal(q.events!.filter(x => x.what === "begun" && x.n === healthy.n).length, 1)
  assert.equal(get("server", r.server), undefined)
  const legacy = { ...healthy, failedRepair: undefined, repairEvidence: undefined,
    run: { ...r, repairTurns: undefined } }
  const calls: string[] = []
  byAgent.run = async (_, script) => {
    calls.push(script)
    return { ok: false, err: "unexpected worker call", out: "" }
  }
  overloaded(r.model)
  async function project(t: KeptTask, approval = false) {
    save("quest", approval ? { ...q, questions: [{ id: "approval", n: 1, at: Date.now(),
      who: "leader", thread: "leader", server: "delta", parts: [], about: "live", kind: "approval", state: "open" }] } : q)
    save("task", t)
    taskWaits.clear()
    await step()
    assert.equal(read().tries, 0)
    assert.equal(read().workerStart, undefined)
    assert.deepEqual(read().providerRecovery, t.providerRecovery)
    assert.equal(calls.length, 0)
    const recorded = quest().why
    taskWaits.clear() // wait reconstruction cannot rely on the process-local map
    updateQuestWait(p, quest())
    assert.equal(quest().why, recorded)
    assert.equal(currentWait(p, quest())?.wait, recorded)
    return say(quest(), [owner, read()])
  }
  async function review(t: KeptTask, match: RegExp) {
    const status = await project(t)
    assert.match(status.now, match)
    assert.match(status.you, /preserve refs and proof.*read-only ownership report without --recover/i)
    assert.equal(status.act, undefined)
    assert.equal(quest().wait?.owner, true)
    const guest = say(quest(), [owner, read()], { guest: true })
    assert.doesNotMatch(JSON.stringify(guest), /read-only ownership|repair protected/i)
    for (const secret of [url, why, r.thread, f.saved, r.server]) {
      assert.ok(!JSON.stringify(status).includes(secret))
      assert.ok(!JSON.stringify(guest).includes(secret))
    }
  }
  await review(legacy, /missing the exact failed turn/i)
  await review({ ...legacy, repairEvidence: { ...evidence, stage: "capture",
    reason: "The failed repair history or clean checkout could not be verified." } }, /history or clean checkout/)
  await review({ ...healthy, repairEvidence: { ...evidence, stage: "backup",
    reason: "Ordinary backup did not finish safely." } }, /ordinary backup/i)
  await review({ ...healthy, repairEvidence: { ...evidence, reason: url } }, /evidence could not be verified/)
  await review({ ...healthy, repairEvidence: { ...evidence, attempt: "different" } }, /different attempt/)
  await review({ ...healthy, providerRecovery: { attempts: 0, phase: "checking", why: "", token: "stale",
    server: r.server, thread: r.thread, branch: r.branch, started: r.started - 1 } }, /different worker recovery/)
  await review({ ...healthy, workerRepairs: { key: attemptKey(q, healthy), count: 3 } }, /three attempts/)
  const pending = { ...healthy, failedRepair: { ...f, removed: undefined },
    repairEvidence: { ...evidence, confirmed: undefined, reason: "Removal of the original sleeping rental is unconfirmed." } }
  await review(pending, /removal.*unconfirmed/i)
  save("server", rental)
  const retiring = await project(pending)
  assert.match(retiring.now, /confirmed sleep and removal/)
  assert.equal(retiring.needs, false)
  remove("server", rental.id)
  const transient = await project({ ...healthy, providerRecovery: { attempts: 0, phase: "blocked", token: "pending",
    server: r.server, thread: r.thread, branch: r.branch, started: r.started, retryAt: Date.now() + 60_000,
    why: "Cannot verify the saved repair contains the joined branch and completed builder work." } })
  assert.match(transient.now, /verify the saved repair revision/)
  assert.equal(transient.needs, false)
  assert.match((await project(legacy, true)).now, /permission/)
  const capacity = await project(healthy)
  assert.equal(quest().wait?.cause, "room")
  assert.equal(capacity.needs, false)
  assert.match(quest().why!, /capacity/)
  clearCapacity()
  await review(legacy, /missing the exact failed turn/i)
  console.log("Protected repairs explain missing proof, retirement, ownership and exhaustion before capacity. No worker calls.")
})
