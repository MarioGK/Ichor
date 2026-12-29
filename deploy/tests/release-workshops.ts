/** A slow release check on one worker leaves finished workshops available. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { Shop } from "../../src/shop.ts"

const home = mkdtempSync(join(tmpdir(), "release-workshops-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_REPO: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  await import("../../src/quests.ts")
  const { testLanding } = await import("../../src/engine/land.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { get, save } = await import("../../src/store.ts")
  const { shopJobs, takeOwnShop } = await import("../../src/shop.ts")
  const p = save("project", { id: "p", name: "Proof", url: "https://example.test/proof", branch: "main", rule: "any", servers: [], push: "alone",
    models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const other = save("project", { ...p, id: "next" })
  const workers = ["husk", "delta", "third", "fourth"]
  const active = () => shopJobs().filter(job => job.project === p.id).map(job => job.server).sort()
  const until = async (done: () => boolean) => {
    const limit = Date.now() + 1500
    while (!done() && Date.now() < limit) await Bun.sleep(5)
  }
  async function run(n: number, order: string[], mode: "ok" | "retry" | "wait" | "timeout") {
    const id = "q" + n, head = n.toString(16).padStart(40, "0"), tree = "b".repeat(40)
    for (const server of workers) save("server", { id: server, on: order.includes(server), ssh: null,
      load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 80 } })
    const checks = Array.from({ length: 3 * order.length - 2 }, (_, i) => ({ run: "check-" + n + "-" + i }))
    save("task", { id: "t" + n, quest: id, n: 1, title: id, brief: "", state: "done", after: [], tries: 1, commit: head, prove: checks })
    const q = save("quest", { id, project: p.id, n, title: id, goal: "", state: "pushing", round: 1, at: Date.now(), commit: head }) as Kept
    const j = { head, main: head, tree, newer: true, in: [n], there: [], later: [], subject: "", clash: new Map(), files: new Map() }
    const gates = new Map(order.map(server => [server, Promise.withResolvers<void>()]))
    const retries: string[] = [], started = new Set<string>(), borrowed: Shop[] = []
    let calls = 0
    byAgent.run = async (server, _script, env) => {
      if (!env.CMD) return { ok: true, out: `@commit-sha ${head}\n@commit-tree ${tree}\n@prep-ok\n`, err: "" }
      calls++
      started.add(server.id)
      await gates.get(server.id)!.promise
      if (env.AGAIN) retries.push(server.id)
      if (env.CMD === checks[0]!.run && mode !== "ok") {
        if (mode === "wait") return { ok: false, out: "", err: "Worker disconnected." }
        if (mode === "timeout" || !env.AGAIN) return { ok: false, out: "", err: "It took too long." }
      }
      return { ok: true, out: `@commit ${head}\n@tree ${tree}\n@code 0\n@ms 5\n@late 0\n@size 0\n@all \n@proof-done\n`, err: "" }
    }
    const pending = testLanding(p, [q], j, () => true)
    try {
      await until(() => started.size === order.length)
      assert.deepEqual(active(), [...order].sort())
      for (const server of order.slice(0, -1)) {
        gates.get(server)!.resolve()
        await until(() => !active().includes(server))
        const next = takeOwnShop(other, "Next quest", undefined, server)
        console.log({ mode, finished: server, next: next?.server.id, occupied: active() })
        assert(next, "a completed workshop remained reserved for another worker's proof")
        borrowed.push(next)
        assert.equal((get("quest", id) as Kept).tested, undefined, "a peer is still checking the candidate")
      }
      const last = order.at(-1)!
      assert.deepEqual(active(), [last])
      gates.get(last)!.resolve()
      const passed = mode === "ok" || mode === "retry"
      assert.equal(await pending, passed)
      assert.deepEqual(active(), [])
      assert.deepEqual(shopJobs().map(job => job.server).sort(), order.slice(0, -1).sort())
      assert.deepEqual(retries, mode === "retry" || mode === "timeout" ? [last] : [])
      assert.equal(calls, checks.length + retries.length)
      const current = get("quest", id) as Kept
      assert.equal(current.tested?.commit, passed ? head : undefined)
      if (passed) assert.equal(current.proofs?.filter(pr => pr.state === "ok").length, checks.length)
      if (mode === "timeout") assert.equal(current.state, "stuck")
      console.log({ mode, calls, retries, tested: !!current.tested, state: current.state })
    } finally {
      for (const gate of gates.values()) gate.resolve()
      await pending
      for (const shop of borrowed) shop.leave()
    }
    assert.deepEqual(shopJobs(), [])
  }
  await run(1, ["husk", "delta"], "retry")
  await run(2, ["delta", "husk"], "ok")
  await run(3, workers, "retry")
  await run(4, ["husk", "delta"], "wait")
  await run(5, ["husk", "delta"], "timeout")
} finally { rmSync(home, { recursive: true, force: true }) }
