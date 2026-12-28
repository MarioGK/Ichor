import assert from "node:assert/strict"
import { mock } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project, Proof } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "proof-workers-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { save } = await import("../../src/store.ts")
  const { takeShop, shopBusy, shopJobs } = await import("../../src/shop.ts")
  const api = await import("../../src/proving.ts")
  const p: Project = { id: "p", name: "Demo", url: "/repo", branch: "main", rule: "but", servers: ["excluded"],
    push: "ask", models: { god: "", leader: "", party: "", judge: "", helper: "" } }
  for (const id of ["first", "second", "third", "busy", "small", "excluded", "hot"]) {
    save("server", { id, ssh: null, on: true, load: { at: Date.now(), online: true, cores: 8,
      load1: id === "hot" ? 8 : 0, totalGb: 16, freeGb: id === "small" ? 3.5 : 10, diskGb: 100 } })
  }
  const primary = takeShop(p, "primary")!
  const occupied = takeShop({ ...p, rule: "only", servers: ["busy"] }, "other")!
  assert.equal(occupied.server.id, "busy")
  const used = new Set<string>()
  let mode = "ok", ended = 0
  const prove: typeof api.prove = async (_, x) => {
    const id = x.on!.id
    used.add(id)
    assert(shopBusy(id))
    for (const [j, w] of x.wants.entries()) {
      const i = Number(w.run)
      assert.equal(x.bases?.[j], "base" + i)
      assert.equal(x.ids?.[j], "id" + i)
      assert.equal(x.news?.includes(j), i % 2 === 0)
      assert.equal(x.freshChecks?.has(j), i === 4)
    }
    if (id === "second" && mode === "throw") throw Error("lost worker")
    await Bun.sleep(id === "third" ? 20 : 1)
    assert(shopBusy(id))
    ended++
    if (id === "second" && mode === "wait") return { wait: "lost worker", cause: "room" }
    const proofs: Proof[] = x.wants.map((what, i) => ({ id: x.ids![i]!, what, state: what.run === "4" ? "bad" : "ok" }))
    x.onUpdate?.(proofs)
    return { proofs }
  }
  mock.module("../../src/proving.ts", () => ({ ...api, prove }))
  const { proveAcross } = await import("../../src/engine/proof-workers.ts")
  const indexes = [0, 1, 2, 3, 4, 5]
  const x = { on: primary.server, commit: "a".repeat(40), bases: indexes.map(i => "base" + i),
    ids: indexes.map(i => "id" + i), wants: indexes.map(i => ({ run: String(i), before: true })),
    news: [0, 2, 4], freshChecks: new Set([4]) }
  const result = await proveAcross(p, x, false)
  assert("proofs" in result)
  assert.deepEqual(result.proofs.map(pr => pr.id), x.ids)
  assert.equal(result.proofs[4]?.state, "bad")
  assert.deepEqual([...used].sort(), ["first", "second", "third"])
  console.log("Proof workshops", [...used], "all IDs, bases, fresh checks and failures preserved")
  used.clear()
  await proveAcross(p, x, true)
  await proveAcross(p, { ...x, first: [0] }, false)
  await proveAcross(p, { ...x, light: true }, false)
  assert.deepEqual([...used], ["first"])
  mode = "wait"
  assert.deepEqual(await proveAcross(p, x, false), { wait: "lost worker", cause: "room" })
  mode = "throw"
  ended = 0
  await assert.rejects(proveAcross(p, x, false), /lost worker/)
  assert.equal(ended, 2)
  assert.deepEqual(shopJobs().map(j => j.what), ["primary", "other"])
  occupied.leave()
  primary.leave()
  assert.equal(shopJobs().length, 0)
  console.log("Release priority, failed checks first, capacity limits and cleanup after interruption passed")
} finally {
  rmSync(home, { recursive: true, force: true })
}
