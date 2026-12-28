import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { KeptTask } from "../../src/engine/kept.ts"
import { storeFaults, type Operation } from "../store-faults.ts"

const task: KeptTask = {
  id: "repair", quest: "fixture", n: 1, title: "Repair", brief: "Fixture", after: [], state: "stuck", tries: 0,
  failedRepair: {
    seal: "fixture", starts: 2, brief: "Fixture", identity: "attempt", rental: "instance", runId: "second",
    answer: "fault", reason: "dependency", author: 1, authorEnd: 2, saved: "a".repeat(40),
    checkout: "checkout", history: "history",
  },
}
const accepted = { ...task, failedRepair: { ...task.failedRepair!, asleep: 3, removed: 4 } }
const home = mkdtempSync(join(tmpdir(), "ichor-repair-writes-"))
Object.assign(process.env, { HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1", TS_KEY_FILE: "" })
const mode = process.argv[2]
async function child(name: string, env: Record<string, string>) {
  const proc = Bun.spawn([process.execPath, import.meta.path, name], {
    env: { PATH: process.env.PATH!, ...env }, stdout: "inherit", stderr: "inherit",
  })
  assert.equal(await proc.exited, 0, name)
}

async function exercise() {
  if (mode === "memory") {
    process.env.TS_KEY = ""
    const store = await import("../../src/store.ts")
    assert.equal(store.db, undefined)
    store.save("task", task)
    assert.equal(await store.confirmRepairWrites(0), true)
    return
  }
  if (mode === "reload") {
    assert.match(process.env.TS_URL!, /^http:\/\/127\.0\.0\.1:\d+$/)
    assert.equal(process.env.TS_KEY, "fake-ts-key")
    const store = await import("../../src/store.ts")
    await store.openStore()
    assert.deepEqual(store.get("task", task.id), accepted)
    return
  }

  await child("memory", {})
  const driver = await storeFaults()
  const { hooks, ts } = driver
  Object.assign(process.env, driver.env)
  const put = (op: Operation) => op.collection === "tasks" && op.op === "Upsert"
  const first = Promise.withResolvers<void>(), reply = Promise.withResolvers<void>()
  const next = Promise.withResolvers<void>(), send = Promise.withResolvers<void>()
  try {
    const store = await import("../../src/store.ts")
    await store.openStore()
    hooks.after = async ops => {
      if (ops.some(put)) { first.resolve(); await reply.promise }
      return undefined
    }
    store.save("task", task)
    assert.equal(await store.confirmRepairWrites(0), false, "queued")
    await first.promise
    assert.deepEqual(ts.get("task", task.id), task)
    assert.equal(await store.confirmRepairWrites(40), false, "commit without reply")
    let finished = false
    const barrier = store.confirmRepairWrites(5000).then(ok => { finished = true; return ok })
    hooks.before = async ops => {
      if (ops.some(put)) { next.resolve(); await send.promise }
      return undefined
    }
    const sleeping: KeptTask = { ...task, failedRepair: { ...task.failedRepair!, asleep: 3 } }
    store.save("task", sleeping)
    store.save("task", accepted)
    reply.resolve()
    await next.promise
    assert.equal(await store.confirmRepairWrites(40), false, "replacement still pending")
    assert.equal(finished, false, "old acknowledgement released the barrier")
    assert.deepEqual(ts.get("task", task.id), task)
    send.resolve()
    assert.equal(await barrier, true)
    assert.equal(driver.committed.filter(put).length, 2)
    await child("reload", ts.env)

    hooks.after = undefined
    const refused = Promise.withResolvers<void>()
    hooks.before = ops => {
      if (ops.some(put)) { refused.resolve(); return "unavailable" }
    }
    store.save("task", { ...task, id: "retry" })
    await refused.promise
    assert.equal(await store.confirmRepairWrites(50), false)
    assert.equal(ts.get("task", "retry"), undefined)
    hooks.before = undefined
    assert.equal(await store.confirmRepairWrites(5000), true, "normal retry confirms")
    assert.deepEqual(ts.get("task", "retry"), { ...task, id: "retry" })

    // Lose the reply, then observe a different writer winning recovery.
    hooks.after = ops => {
      if (!ops.some(put)) return
      const rows = ts.rawCollection("tasks")
      const row = rows.get("race")!
      rows.set("race", { ...row, rev: Number(row.rev) + 1, failedRepair: { ...task.failedRepair, runId: "other" } })
      return "reset"
    }
    store.save("task", { ...task, id: "race" })
    assert.equal(await store.confirmRepairWrites(5000), false, "remote winner cannot acknowledge local evidence")
    assert.equal((store.get("task", "race") as KeptTask).failedRepair?.runId, "other")
    assert.deepEqual(driver.errors, [])
  } finally {
    reply.resolve()
    send.resolve()
    await driver.close()
  }
}

try {
  await exercise()
  if (!mode) console.log("Repair writes confirmed across coalescing, retries and restart. Missing and superseded receipts blocked.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
process.exit(0)
