// A remote ref that was missing for a while is looked at again, read-only and at most three times.
import assert from "node:assert/strict"
import { spyOn } from "bun:test"
import type { KeptTask } from "../../src/engine/kept.ts"
import { branch, withRepairFixture } from "../failed-repair-fixture.ts"

await withRepairFixture(async ({ step, retire, resume, read, quest, get, save, git, url, base, saved }) => {
  const { recheckProtectedRepair, recheckTiming } = await import("../../src/engine/repair-recheck.ts")
  const t3 = await import("../../src/t3.ts")
  await step()
  await retire()
  const healthy = resume(), p = get("project", quest().project)!, r = healthy.run!
  let sends = 0
  spyOn(t3, "listThreads").mockImplementation(async () => [])
  spyOn(t3, "start").mockImplementation(async () => { sends++; throw new Error("reached the guarded launch") })
  spyOn(t3, "ready").mockImplementation(async () => {})
  const ref = "refs/heads/" + branch
  const point = (tip: string) => git("--git-dir", url, "update-ref", ref, tip)
  const refs = () => git("--git-dir", url, "for-each-ref", "--format=%(objectname) %(refname)")
  const hold = (token: string, x: Partial<KeptTask> = {}) => save("task", { ...healthy, ...x, providerRecovery: {
    attempts: 0, phase: "blocked", token, server: r.server, thread: r.thread, branch: r.branch, started: r.started,
    retryAt: 1, why: "A repair, parked or joined remote ref is missing or changed. Keep the refs and request a read-only ownership review.",
  } } as KeptTask) as KeptTask

  // Still changed: three looks, then none. Nothing is written or launched.
  recheckTiming.pauses = [0, 0, 0]
  point(base)
  const changed = hold("changed"), before = refs()
  for (let i = 0; i < 3; i++) assert.equal(await recheckProtectedRepair(p, quest(), changed), false)
  point(saved)
  assert.equal(await recheckProtectedRepair(p, quest(), changed), false, "the limit holds even once the ref is back")
  point(base)
  await step()
  assert.equal(read(), changed)
  assert.equal(refs(), before)
  assert.equal(sends, 0)
  assert.equal(quest().wait?.owner, undefined)

  // Never eligible: no receipt, a different claim, a denied stop, an open question.
  point(saved)
  const no = async (t: KeptTask, q = quest()) => assert.equal(await recheckProtectedRepair(p, q, t), false)
  await no(hold("receipt", { failedRepair: undefined, repairEvidence: undefined }))
  const stale = hold("stale")
  await no(save("task", { ...stale, providerRecovery: { ...stale.providerRecovery!, started: r.started - 1 } } as KeptTask) as KeptTask)
  await no(save("task", { ...stale, providerRecovery: { ...stale.providerRecovery!, stop: "denied" } } as KeptTask) as KeptTask)
  const asking = hold("asking")
  await no(asking, { ...quest(), questions: [{ id: "x", n: 1, at: Date.now(), who: "leader", thread: "leader",
    server: "delta", parts: [], about: "live", kind: "approval", state: "open" }] })
  assert.equal(sends, 0)

  // Back at the exact saved revision: the normal guarded recovery goes on by itself, once.
  hold("restored")
  await step()
  const resumed = read()
  assert.equal(resumed.providerRecovery?.saved, saved, resumed.providerRecovery?.why || quest().why)
  assert.equal(resumed.providerRecovery?.attempts, 1)
  assert.equal(resumed.providerRecovery?.token, "restored")
  assert.equal(git("--git-dir", url, "rev-parse", branch), saved)
  assert.deepEqual(resumed.failedRepair, healthy.failedRepair)
  assert.ok(sends <= 1)
  console.log(`Three read-only looks, then protected. Exact ref back: reserved once, ${sends} guarded launch attempt. Ineligible holds: none.`)
})
