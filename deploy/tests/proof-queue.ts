/** Two occupied slots, a waiting batch, and two unrelated candidates ready for the Angel. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "ichor-queue-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_REPO: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { prove, timing } = await import("../../src/proving.ts")
  const { queued } = await import("../../src/shop.ts")
  const { runIchorTypecheck, validIchorTypecheck } = await import("../../src/ichor-typecheck.ts")
  const { save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const p = save("project", { id: "p", name: "Ichor", url: home, branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const on = save("server", { id: "worker", on: true, ssh: null })
  timing.slots = 2
  const tree = "f".repeat(40)
  const samples: number[] = [], orders: string[][] = [], waiting: number[] = []
  for (let i = 0; i < 3; i++) {
    let active = 0, peak = 0
    const order: string[] = []
    const full = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    byAgent.run = async (_, _script, env) => {
      if (env.COMMIT) return { ok: true, out: `@commit-sha ${env.COMMIT}\n@commit-tree ${tree}\n@prep-ok\n`, err: "" }
      const prefix = env.COVERAGE ? `@prepared ${env.KEY}\n@executed ${env.KEY}\n@prov 3\n` : ""
      order.push(env.COVERAGE ? env.CHECKOUT![0]! : env.CMD!)
      peak = Math.max(peak, ++active)
      if (order.length === 2) full.resolve()
      await release.promise
      await Bun.sleep(80)
      active--
      return { ok: true, err: "", out: prefix + `@commit ${env.CHECKOUT}\n@tree ${tree}\n@code 0\n@late 0\n@ms 80\n@size 0\n@all \n@proof-done\n` }
    }
    const wants = Array.from({ length: 12 }, (_, j) => ({ run: `test-${i}-${j}` }))
    const batch = prove(p, { on, commit: "a".repeat(40), wants })
    await full.promise
    const checks = ["b", "c"].map(async label => {
      const head = label.repeat(40)
      const result = await runIchorTypecheck(p, on, head, tree)
      assert("now" in result && validIchorTypecheck([result], head, tree))
    })
    await Bun.sleep(5)
    waiting.push(queued.get(on.id) ?? 0)
    const start = performance.now()
    release.resolve()
    await Promise.all(checks)
    samples.push(Math.round(performance.now() - start))
    const result = await batch
    assert("proofs" in result && result.proofs.every(pr => pr.state === "ok"))
    assert.deepEqual(result.proofs.map(pr => pr.what.run), wants.map(w => w.run))
    assert.equal(peak, 2)
    assert.equal(queued.get(on.id) ?? 0, 0)
    orders.push(order)
  }
  console.log("Both independent receipts ready (ms)", samples, "queue depths", waiting)
  console.log("Compiler positions", orders.map(order => [order.indexOf("b"), order.indexOf("c")]))
  for (const order of orders) {
    assert.equal(order.indexOf("b"), 2)
    assert.ok(order.indexOf("c") >= 4 && order.indexOf("c") <= 5)
  }
  assert.deepEqual(waiting, [12, 12, 12])
} finally { rmSync(home, { recursive: true, force: true }) }
