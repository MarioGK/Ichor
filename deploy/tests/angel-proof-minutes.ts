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

  // The template has the same tools as an owned host, but less memory. Two
  // identical compiler kills on that one machine cannot establish a code fault.
  const rental = save("server", { ...server, id: "rental", rented: {
    instance: "test", state: "awake", made: Date.now(), shop: true, from: "ichor-tools@1", project: project.id,
  } })
  const attempts: string[] = []
  byAgent.run = async (on, _script, env) => {
    if (!env.CMD) return { ok: true, out: `@commit-sha ${base}\n@commit-tree ${tree}\n@prep-ok\n`, err: "" }
    attempts.push(on.id)
    const killed = on.id === rental.id
    const output = killed ? 'error MSB6006: "csc" exited with code 137.' : "Build succeeded."
    return { ok: true, out: `@commit ${base}\n@tree ${tree}\n@code ${killed ? 1 : 0}\n@ms 1407724\n@late 0\n@size ${output.length}\n@all ${Buffer.from(output).toString("base64")}\n@proof-done\n`, err: "" }
  }
  const rerun = { ...check, on: rental, wants: [{ run: "release", minutes: 25 }], fullMinutes: new Set(["release"]) }
  const confirmed = await prove(project, rerun)
  assert.ok("proofs" in confirmed)
  console.log("Long Angel check after a compiler kill", attempts, confirmed.proofs[0]?.state)
  assert.deepEqual(attempts, ["rental", "local"])
  assert.equal(confirmed.proofs[0]?.state, "ok")
  attempts.length = 0
  const pinned = await prove(project, { ...rerun, stay: true, wants: [{ run: "pinned", minutes: 25 }], fullMinutes: new Set(["pinned"]) })
  assert.ok("proofs" in pinned)
  assert.deepEqual(attempts, ["rental", "rental"])
  assert.equal(pinned.proofs[0]?.state, "bad")
} finally {
  rmSync(dir, { recursive: true, force: true })
}
