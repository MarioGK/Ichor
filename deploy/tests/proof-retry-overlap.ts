/** Short fresh retries should not postpone slow ones when a command slot is free. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const dir = mkdtempSync(join(tmpdir(), "ichor-proof-retry-"))
process.env.ICHOR_HOME = dir
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const { prove, timing } = await import("../../src/proving.ts")
  const { save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const base = "a".repeat(40), tree = "b".repeat(40)
  const project = save("project", { id: "retry", name: "Proof retries", url: dir, branch: "main", rule: "any", servers: [], push: "ask", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const server = save("server", { id: "local", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 16, diskGb: 100 } })
  timing.slots = 2
  const samples: number[] = []
  let overlap = true
  for (let sample = 0; sample < 3; sample++) {
    const attempts = new Map<string, number>()
    let lastShort = 0, firstSlow = Infinity, active = 0, peak = 0
    let shortRetries = 0, peakShortRetries = 0
    byAgent.run = async (on, _script, env) => {
      assert.equal(on.id, server.id)
      const cmd = env.CMD
      if (!cmd) return { ok: true, out: `@commit-sha ${base}\n@commit-tree ${tree}\n@prep-ok\n`, err: "" }
      const slow = cmd.endsWith("slow")
      const retry = env.AGAIN === "1"
      attempts.set(cmd, (attempts.get(cmd) ?? 0) + 1)
      peak = Math.max(peak, ++active)
      if (slow && retry) firstSlow = performance.now()
      if (!slow && retry) peakShortRetries = Math.max(peakShortRetries, ++shortRetries)
      try {
        await Bun.sleep(retry ? slow ? 500 : 200 : 5)
      } finally {
        active--
        if (!slow && retry) {
          shortRetries--
          lastShort = performance.now()
        }
      }
      const launched = slow && !retry ? 60_000 : 10
      return { ok: true, out: `@commit ${base}\n@tree ${tree}\n@code ${retry ? 0 : 1}\n@ms ${launched}\n@late 0\n@size 0\n@all \n@proof-done\n`, err: "" }
    }

    const start = performance.now()
    const result = await prove(project, {
      on: server, commit: base,
      wants: ["short-a", "short-b", "short-c", "slow"].map(name => ({ run: `check-${sample}-${name}` })),
    })
    samples.push(Math.round(performance.now() - start))
    assert.ok("proofs" in result, JSON.stringify(result))
    assert.deepEqual(result.proofs.map(p => p.state), ["ok", "ok", "ok", "ok"])
    assert.deepEqual([...attempts.values()], [2, 2, 2, 2])
    assert.ok(peak <= 2)
    assert.equal(peakShortRetries, 1)
    overlap &&= firstSlow < lastShort
  }

  console.log("Mixed proof batch with two command slots, three samples (ms)", samples)
  assert.ok(overlap, "A slow retry should start before all short retries finish")
} finally {
  rmSync(dir, { recursive: true, force: true })
}
