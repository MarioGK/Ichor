/** Bryta Q36 needed a 25-minute build after the Angel identified its missing result. */
import { angelProofMinutes } from "../../src/angel-proof-minutes.ts"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const dir = mkdtempSync(join(tmpdir(), "ichor-angel-budget-"))
process.env.ICHOR_HOME = dir
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const { prove } = await import("../../src/proving.ts")
  const { save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const base = "a".repeat(40), tree = "b".repeat(40)
  const project = save("project", { id: "retry", name: "Angel proof", url: dir, branch: "main", rule: "any", servers: [], push: "ask", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const server = save("server", { id: "local", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 16, diskGb: 100 } })
  const wants = [{ run: "build", minutes: 25 }, { run: "other", minutes: 25 }]
  const limits = new Map<string, [string | undefined, string | undefined]>()
  byAgent.run = async (_on, _script, env) => {
    if (!env.CMD) return { ok: true, out: `@commit-sha ${base}\n@commit-tree ${tree}\n@prep-ok\n`, err: "" }
    limits.set(env.CMD, [env.LIMIT, env.BOUNDED])
    const late = env.LIMIT === "240"
    return { ok: true, out: `@commit ${base}\n@tree ${tree}\n@code ${late ? "" : 0}\n@ms ${late ? 240000 : 335000}\n@late ${late ? 1 : 0}\n@size 0\n@all \n@proof-done\n`, err: "" }
  }
  const check = { on: server, commit: base, wants, most: 240 }
  const first = await prove(project, check)
  assert.ok("proofs" in first)
  assert.deepEqual(first.proofs.map(p => p.state), ["none", "none"])
  const q = { proofs: first.proofs, asked: first.proofs.map((p, i) => ({
    of: i + 1, what: p.what.run!, there: i !== 0, saw: "review", proofs: [p.id],
  })) }
  const fullMinutes = angelProofMinutes([q], false)
  assert.deepEqual([...fullMinutes], ["build"])
  assert.equal(angelProofMinutes([q, q], false).size, 0)
  assert.equal(angelProofMinutes([q], true).size, 0)
  assert.equal(angelProofMinutes([{ ...q, asked: undefined }], false).size, 0)
  const result = await prove(project, { ...check, previous: first.proofs, fullMinutes })
  assert.ok("proofs" in result)
  console.log("Proof limits in seconds and workshop cutoffs", [...limits])
  assert.deepEqual(result.proofs.map(p => p.state), ["ok", "none"])
  assert.deepEqual(limits.get("build"), ["1500", undefined])
  assert.deepEqual(limits.get("other"), ["240", "1"])
} finally {
  rmSync(dir, { recursive: true, force: true })
}
