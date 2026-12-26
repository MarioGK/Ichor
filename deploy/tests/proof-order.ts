/** Real proof scheduler with a two-slot worker and simulated command durations. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Proof } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-proof-order-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { prove, timing } = await import("../../src/proving.ts")
  const { save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const project = save("project", { id: "queue", name: "Queue", url: home, branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const on = save("server", { id: "own", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 16, diskGb: 100 } })
  timing.slots = 2
  const commit = "a".repeat(40), tree = "b".repeat(40)
  const samples: number[] = [], orders: string[][] = []
  for (let n = 0; n < 3; n++) {
    const names = ["gate", "short-1", "short-2", "long"].map(key => key + "-" + n)
    const wants = names.map(run => ({ run }))
    const history = (project: string, ms: number[], at: number) => {
      const proofs: Proof[] = wants.map((what, i) => ({
        id: "P" + i, state: "ok", what, now: { key: "old", commit, tree: "old", at, server: on.id, last: "", ms: ms[i]!, code: 0 },
      }))
      save("quest", { id: project + at, n: at, title: "Old", goal: "Old", project, at, state: "delivered", round: 1, proofs })
    }
    history(project.id, [1, 100_000, 1, 1], 1)
    history(project.id, [1, 20_000, 20_000, 40_000], 2)
    history("another-workspace", [1, 90_000, 1, 1], 3)
    const order: string[] = []
    let active = 0, peak = 0, gate = false
    byAgent.run = async (_, _script, env) => {
      if (!env.CMD) return { ok: true, out: `@commit-sha ${commit}\n@commit-tree ${tree}\n@prep-ok\n`, err: "" }
      const i = names.indexOf(env.CMD)
      assert.ok(i === 0 || gate)
      order.push(env.CMD)
      peak = Math.max(peak, ++active)
      const ms = [10, 200, 200, 400][i]!
      await Bun.sleep(ms)
      gate = true
      active--
      return { ok: true, out: `@commit ${commit}\n@tree ${tree}\n@code 0\n@ms ${ms}\n@late 0\n@size 0\n@all \n@proof-done\n`, err: "" }
    }
    const start = performance.now()
    const result = await prove(project, { on, commit, wants, first: [0] })
    samples.push(Math.round(performance.now() - start))
    orders.push(order)
    assert.ok("proofs" in result)
    assert.deepEqual(result.proofs.map(pr => pr.what.run), names)
    assert.ok(result.proofs.every(pr => pr.state === "ok"))
    assert.equal(peak, 2)
  }
  console.log("Two proof slots with a prerequisite, three samples (ms)", samples, orders)
  for (const [i, order] of orders.entries()) assert.equal(order[1], "long-" + i)
} finally {
  rmSync(home, { recursive: true, force: true })
}
