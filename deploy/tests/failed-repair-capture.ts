import assert from "node:assert/strict"
import { spyOn } from "bun:test"
import type { KeptTask } from "../../src/engine/kept.ts"
import { terminal, withRepairFixture } from "../failed-repair-fixture.ts"

await withRepairFixture(async ({ read, get, save, quest, step, owner, saved, resume, inspect, tree }) => {
  const { byAgent } = await import("../../src/servers.ts")
  const { reconcileWriter } = await import("../../src/engine/worker-ownership.ts")
  const threads = await import("../../src/engine/threads.ts")
  const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x))
  const initial = clone(read()), q = clone(quest()), worker = byAgent.run!
  const project = get("project", q.project)!, server = get("server", initial.run!.server)!
  const faults = () => quest().events!.filter(e => e.n === initial.n && e.what === "again" && e.cause === "fault")
  const settlements: { task: KeptTask; faults: number }[] = []
  const settle = spyOn(threads, "settle").mockImplementation(async () => {
    settlements.push({ task: clone(read()), faults: faults().length })
  })
  let sends = 0, mode = "once"
  const reservations: KeptTask[] = []
  byAgent.run = async (...args) => {
    const [, script, env] = args
    if (/thread (start|send)/.test(script)) {
      sends++
      throw new Error("Unexpected submission")
    }
    if (env.REPAIR_TURNS) {
      reservations.push(clone(read()))
      if (mode === "stale") save("task", { ...initial, tries: 2, run: { ...initial.run!, started: Date.now() + 1 } })
      if (mode === "owner") save("task", { ...owner, proved: undefined } as KeptTask)
      if (mode === "instance") save("server", { ...server, rented: { ...server.rented!, instance: "replacement" } })
      if (mode === "invalid") throw new Error("private credential " + tree)
      if (mode === "malformed") return { ok: true, out: "@clean incomplete", err: "" }
      if (mode === "lost") return { ok: false, lost: true, out: "", err: tree }
      if (mode === "once" && reservations.length === 1)
        throw Object.assign(new Error("private credential " + tree), { code: "ECONNRESET" })
    }
    return worker(...args)
  }
  const restore = (task = initial) => {
    save("server", clone(server))
    save("task", clone(owner))
    save("quest", clone(q))
    save("task", clone(task))
    reservations.length = settlements.length = 0
  }
  function settled() {
    assert.equal(settlements.length, 1)
    const at = settlements[0]!
    assert.equal(at.task.state, "stuck", "Terminal task must be persisted before settlement")
    assert.ok(at.task.run?.ended)
    assert.equal(at.faults, 1, "Expected the fault before settlement")
    assert.deepEqual(at.task, clone(read()))
    assert.equal(at.task.tries, 1)
    return at.task
  }
  async function blocked(pattern: RegExp, reads: number) {
    const task = settled()
    assert.equal(task.failedRepair, undefined)
    assert.ok(task.repairEvidence?.stage === "capture")
    assert.equal(task.repairEvidence.reads, reads)
    assert.match(task.repairEvidence.reason!, pattern)
    const json = JSON.stringify(task.repairEvidence)
    for (const value of [terminal, tree, "private credential"]) assert.ok(!json.includes(value))
    const reset = resume()
    assert.equal(reset.tries, 0)
    save("task", clone(reset))
    save("quest", clone(quest()))
    assert.deepEqual(read().repairEvidence, task.repairEvidence)
    const report = await inspect()
    assert.ok(report.state === "blocked")
    assert.match(report.why, pattern)
    assert.match(report.why, /read-only ownership review/)
    const ownership = await reconcileWriter(project, quest(), read(), "inspect")
    assert.equal(ownership.state, "blocked")
    assert.equal(ownership.why, report.why)
    console.log(report.why, { reads })
  }

  try {
    await Promise.all([step(), step()])
    assert.equal(settled().failedRepair?.saved, saved)
    assert.deepEqual(reservations.map(t => t.repairEvidence?.reads), [1, 2])
    assert.equal(reservations[0]!.repairEvidence!.attempt, reservations[1]!.repairEvidence!.attempt)
    console.log("Terminal receipt and fault before settlement after one interrupted read")

    const interrupted = reservations[0]!
    restore(interrupted)
    mode = "lost"
    await step()
    assert.deepEqual(reservations.map(t => t.repairEvidence?.reads), [2, 3])
    const last = reservations.at(-1)!
    await blocked(/three reads/, 3)
    restore(last)
    await step()
    assert.equal(reservations.length, 0)
    await blocked(/three reads/, 3)

    restore(interrupted)
    save("server", { ...server, agent: { ...server.agent!, joined: server.agent!.joined + 1 } })
    await step()
    assert.equal(reservations.length, 0)
    await blocked(/original worker changed/, 1)

    for (mode of ["invalid", "malformed"]) {
      restore()
      await step()
      assert.equal(reservations.length, 1)
      await blocked(/history or clean checkout/, 1)
    }
    for (mode of ["stale", "owner", "instance"]) {
      restore()
      await step()
      assert.equal(reservations.length, 1)
      assert.equal(settlements.length, 0)
      assert.equal(faults().length, 0)
      assert.equal(read().failedRepair, undefined)
      if (mode === "stale") {
        assert.equal(read().tries, 2)
        assert.equal(read().repairEvidence, undefined)
      }
    }
    restore()
    mode = "valid"
    const store = await import("../../src/store.ts")
    let denied = false
    const barrier = spyOn(store, "confirmRepairWrites").mockImplementation(async () => {
      if (read().state !== "stuck") return true
      denied = true
      return false
    })
    try {
      await step()
      assert.ok(denied && read().failedRepair && faults().length === 1)
      assert.equal(settlements.length, 0, "Unconfirmed terminal writes must not settle")
      resume()
      assert.equal(settlements.length, 0, "Dependency reset cannot bypass confirmation")
    } finally { barrier.mockRestore() }
    assert.equal(sends, 0)
    console.log("Stale attempt, owner and instance rejected with zero submissions")
  } finally { settle.mockRestore() }
})
