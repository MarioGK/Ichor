import assert from "node:assert/strict"
import { rmSync, writeFileSync } from "node:fs"
import type { KeptTask } from "../../src/engine/kept.ts"
import type { RepairEvidence } from "../../src/repair-evidence.ts"
import { branch, withRepairFixture } from "../failed-repair-fixture.ts"

type Task = KeptTask & { repairEvidence?: RepairEvidence }
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x))
process.env.AGENT37_KEY = "isolated-test-provider"
process.env.AGENT37_URL = "https://provider.invalid"
process.env.AGENT37_EXEC_URL = "https://provider.invalid"

await withRepairFixture(async ({ step, get, save, read, quest, resume, tree, git, url, base, saved }) => {
  await step()
  const original: Task = clone(read()), q = clone(quest()), f = original.failedRepair!
  assert.ok(f?.turns && original.run?.seenCount === 2)
  const server = clone(get("server", original.run.server)!), instance = server.rented!.instance
  const current = () => get("server", server.id)
  const evidence = () => (read() as Task).repairEvidence
  const { byAgent } = await import("../../src/servers.ts")
  const { beforeRepairSleep, recordRepairRemoval, recordRepairSleep, receiptSeal } = await import("../../src/failed-repair-backup.ts")
  const worker = byAgent.run!
  const { endAll, stopAll, runElastic } = await import("../../src/elastic.ts")
  let mode = "once", probes = 0, backups = 0
  const reservations: Task[] = []
  byAgent.run = async (...args) => {
    const [, script, env] = args
    if ("PARK_TOKEN" in env) {
      backups++
      return { ok: mode !== "backup", out: mode === "backup" ? "@no unsaved" : "@done", err: "" }
    }
    if (env.REPAIR_TURNS) {
      probes++
      reservations.push(clone(read()))
      if (mode === "resume") {
        resume()
        save("task", { ...read(), summary: "concurrent edit" })
      }
      if (mode === "active") save("task", { ...read(), state: "running", run: { ...original.run!, ended: undefined } })
      if (mode === "replace") save("server", { ...server, rented: { ...server.rented!, instance: "new" } })
      if (mode === "stale") save("task", { ...read(), tries: 2, run: { ...original.run!, started: Date.now() }, failedRepair: undefined } as Task)
      if (mode === "unknown") throw new Error("private " + tree)
      if (mode === "lost" || (mode === "once" && probes === 1)) return { ok: false, lost: true, err: tree, out: "" }
    }
    assert.doesNotMatch(script, /thread (send|start)/)
    return worker(...args)
  }
  // Same entry point on the old revision. The first lost response used to
  // discard an authenticated repair even with the original worker available.
  assert.equal((await beforeRepairSleep(server)).length, 1, "Lost backup read must recover on the original worker")
  assert.equal(probes, 2)
  assert.deepEqual(reservations.map(t => t.repairEvidence?.reads), [1, 2])
  const interrupted = reservations[0]!
  const { remove } = await import("../../src/store.ts")
  const calls: string[] = []
  const fetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname
    if (path === "/instances") return Response.json({ data: mode === "absent" ? [] : [{ id: instance, status: "sleeping" }] })
    if (path === "/billing") return Response.json({ balance_usd: 100, past_due: false })
    if (path === "/usage") return Response.json({ instances: [] })
    calls.push(init?.method + " " + path)
    if (path === "/instances/" + instance + "/sleep") {
      if (mode === "sleep-error") return Response.json({ error: "refused" }, { status: 400 })
      if (mode === "sleep-replaced") save("server", { ...server, rented: { ...server.rented!, instance: "new" } })
      if (mode === "woke") save("server", clone(server))
      if (mode === "sleep-unknown") return Response.json({})
      if (mode === "sleep-resume") resume()
      if (mode === "changed-receipt") save("task", { ...read(), failedRepair: { ...f, history: "changed" } } as Task)
      if (mode === "accepted") return Response.json({ id: instance, status: "sleeping" }, { status: 202 })
      return Response.json({ id: instance, status: "sleeping" })
    }
    if (init?.method === "DELETE" && path === "/instances/" + instance) {
      if (mode === "missing") return Response.json({ error: "missing" }, { status: 404 })
      if (mode === "refused") return Response.json({ error: "refused" }, { status: 400 })
      if (mode === "delete-unknown") return Response.json({ id: instance, status: "deleting" })
      if (mode === "delete-replaced") save("server", { ...server, rented: { ...server.rented!, instance: "new" } })
      if (mode === "delete-resume") resume()
      return new Response(null, { status: 204 })
    }
    throw new Error("Unexpected provider request")
  }) as typeof fetch
  const reset = (next: string, t = original) => {
    mode = next
    save("quest", clone(q))
    save("task", clone(t))
    save("server", clone(server))
    probes = backups = calls.length = 0
  }
  const reload = () => {
    save("task", clone(read()))
    save("quest", clone(quest()))
    if (current()) save("server", clone(current()!))
  }
  const complete = () => {
    reload()
    const t = read(), receipt = t.failedRepair!
    assert.equal(current(), undefined)
    assert.ok(receipt.asleep && receipt.removed && receipt.resume?.delivery)
    assert.equal(receiptSeal(receipt), f.seal)
    assert.equal(receipt.seal, f.seal)
    assert.equal(t.tries, 0)
    assert.equal(evidence()?.confirmed, receipt.removed)
    assert.equal(evidence()?.reason, undefined)
  }
  const tick = async () => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 50)
    await runElastic({ signal: controller.signal, tickMs: 5, lookMs: 0 })
  }
  try {
    for (const order of ["resume", "sleep-resume", "delete-resume", "after"]) {
      reset(order)
      await endAll()
      reload()
      if (order === "after") resume()
      complete()
      if (order === "resume") assert.equal(read().summary, "concurrent edit")
      assert.equal(backups, 1)
      assert.deepEqual(calls, ["POST /instances/fixture/sleep", "DELETE /instances/fixture"])
    }
    reset("normal", interrupted)
    await endAll()
    assert.equal(probes, 1)
    assert.equal(evidence()?.reads, 2)
    resume()
    complete()
    reset("lost", interrupted)
    await endAll()
    assert.equal(probes, 2)
    assert.equal(evidence()?.reads, 3)
    assert.ok(evidence()?.reason && !JSON.stringify(evidence()).includes(tree))
    assert.equal(current(), undefined)
    assert.equal(read().failedRepair?.removed, undefined)
    reset("backup")
    await endAll()
    assert.match(current()!.rented!.why!, /unsaved/)
    assert.equal(probes, 0)
    assert.equal(calls.length, 1)
    for (const problem of ["unknown", "dirty", "ref"]) {
      reset(problem)
      if (problem === "dirty") writeFileSync(tree + "/extra", "unsaved")
      if (problem === "ref") git("--git-dir", url, "update-ref", "refs/heads/" + branch, base)
      await endAll()
      assert.equal(probes, 1)
      assert.ok(evidence()?.reason && !JSON.stringify(evidence()).includes(tree))
      assert.equal(read().failedRepair?.asleep, undefined)
      assert.equal(current(), undefined, "Proof alone cannot keep a disk")
      if (problem === "dirty") rmSync(tree + "/extra")
      if (problem === "ref") git("--git-dir", url, "update-ref", "refs/heads/" + branch, saved)
    }
    for (const failure of ["sleep-error", "sleep-unknown", "accepted", "changed-receipt", "missing", "delete-unknown", "refused"]) {
      reset(failure)
      await endAll()
      assert.ok(evidence()?.reason)
      assert.equal(read().failedRepair?.removed, undefined)
      if (failure.startsWith("sleep") || failure === "accepted" || failure === "changed-receipt") assert.equal(read().failedRepair?.asleep, undefined)
      if (failure === "refused") {
        assert.equal(current()?.rented?.state, "leaving")
        reload()
        mode = "retry"
        await tick()
        resume()
        complete()
      }
    }
    reset("absent")
    await stopAll()
    const asleep = clone(current()!)
    await tick()
    assert.equal(current(), undefined)
    await recordRepairRemoval(asleep)
    assert.equal(read().failedRepair?.removed, undefined)
    for (const stale of ["replace", "sleep-replaced", "delete-replaced", "woke", "stale"]) {
      reset(stale)
      await endAll()
      assert.equal(read().failedRepair?.removed, undefined)
      if (stale === "stale") assert.equal(read().tries, 2)
      else assert.equal(current()?.rented?.instance, stale === "woke" ? instance : "new")
    }
    reset("active")
    await stopAll()
    assert.equal(read().state, "running")
    assert.equal(read().run?.ended, undefined)
    assert.equal(read().failedRepair?.asleep, undefined)
    reset("sleep-unknown")
    await stopAll()
    reload()
    const pending = current()!
    assert.equal(read().failedRepair?.asleep, undefined)
    await recordRepairSleep(asleep)
    assert.equal(read().failedRepair?.asleep, undefined, "Earlier cycle cannot confirm this sleep")
    await tick()
    assert.equal(read().failedRepair?.asleep, pending.rented!.idle_since)
    await endAll()
    const final = clone(read())
    await recordRepairSleep(pending)
    await recordRepairRemoval(pending)
    assert.deepEqual(clone(read()), final)
    assert.ok(final.failedRepair?.removed)
    reset("document")
    await stopAll()
    const gone = current()!
    remove("server", server.id)
    await recordRepairRemoval(gone)
    assert.equal(read().failedRepair?.removed, undefined)
    console.log("Verified bounded reads, interrupted sleep and removal, dependency delivery, stale callbacks and unsaved-work holds.")
  } finally {
    globalThis.fetch = fetch
    byAgent.run = worker
  }
})
