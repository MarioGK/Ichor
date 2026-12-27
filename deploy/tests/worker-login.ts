/** A noninteractive worker can have a failing ~/.bash_logout (for example clear_console). */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const home = mkdtempSync("/tmp/ichor-worker-login-")
Object.assign(process.env, { HOME: home, ICHOR_TEST: "1", ICHOR_HOME: join(home, "state") })
const { PICKUP } = await import("../../src/park.ts")
const { byAgent, run } = await import("../../src/servers.ts")
const server = { id: "test", on: true, ssh: null }
const env = { HOME: home, B: "quest", NEW: "retry-parked", PARKED: "refs/ichor/parked/thread" }
try {
  writeFileSync(join(home, ".bash_logout"), "false\n")
  const setup = Bun.spawnSync(["bash", "-c", "git init -q --bare remote.git && git init -q && git remote add origin remote.git"], { cwd: home })
  assert.equal(setup.exitCode, 0, setup.stderr.toString())
  const pickup = `set -e
cd "$HOME"
echo @ready
${PICKUP}`

  for (const mode of ["local", "agent"]) {
    if (mode === "agent") byAgent.run = async (_, script, vars, input) => {
      const r = Bun.spawnSync(["bash", "-lc", script], { env: { ...process.env, ...vars }, stdin: Buffer.from(input) })
      return { ok: r.exitCode === 0, out: r.stdout.toString(), err: r.stderr.toString() }
    }
    const result = await run(server, pickup, env)
    assert.equal(result.out, "@ready\n@none\n")
    assert.equal(result.ok, true, `${mode}: logout changed a successful pickup into a failure`)
    const bad = await run(server, "set -e; false; echo unreachable", env)
    assert.equal(bad.ok, false)
    assert.equal(bad.out, "")
    const explicit = await run(server, 'set -e; cat; echo failure >&2; exit 47', env, "input")
    assert.equal(explicit.ok, false)
    assert.equal(explicit.out, "input")
    assert.equal(explicit.err.trim(), "failure")
    console.log(`${mode}: pickup succeeded despite failing logout. Real failures and stdin survived.`)
  }
} finally {
  byAgent.run = undefined
  rmSync(home, { recursive: true, force: true })
}
process.exit(0)
