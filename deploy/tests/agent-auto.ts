/** Automatic setup against the real local installer and a failing SSH shim. Never contact the fleet. */
import assert from "node:assert/strict"
import { mkdirSync, symlinkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { freePort } from "../side.ts"

if (!process.env.ICHOR_AGENT_AUTO_TEST) {
  for (const mode of ["local", "ssh"]) {
    const home = mkdtempSync("/tmp/ichor-auto-")
    const port = freePort()
    mkdirSync(join(home, ".bun/bin"), { recursive: true })
    symlinkSync(process.execPath, join(home, ".bun/bin/bun"))
    try {
      const child = Bun.spawnSync([process.execPath, import.meta.path], {
        env: {
          ICHOR_AGENT_AUTO_TEST: mode, ICHOR_HOME: home, HOME: home, ICHOR_EMPTY: "1", ICHOR_AGENT_NO_SERVICE: "1",
          ICHOR_OWNER: "owner@example.invalid", ICHOR_PORT: String(port), ICHOR_HOST: "127.0.0.1",
          ICHOR_ORIGIN: mode === "local" ? `http://127.0.0.1:${port}` : "https://auto.example.invalid",
          PATH: `${home}:${dirname(process.execPath)}:${process.env.PATH}`,
        }, stdout: "inherit", stderr: "inherit", timeout: 45_000,
      })
      assert.equal(child.exitCode, 0, mode)
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 4 })
    }
  }
  process.exit(0)
}

const { all, get, save, home } = await import("../../src/store.ts")
const agents = await import("../../src/agents.ts")
const { codesTable, keysTable, recordJoin } = await import("../../src/agents/machine-state.ts")
const { checkMachineAgents } = await import("../../src/agents/machine-auto.ts")
const { sha } = await import("../../src/auth.ts")
await import("../../src/main.ts")
save("server", { id: "paused", on: false, ssh: null })
save("server", { id: "paired", on: true, ssh: "paired.invalid", agent: { only: true, joined: 0 } })
save("server", { id: "rental", on: true, ssh: null, rented: { instance: "fake", state: "awake", made: 1 } })
save("server", { id: "blocked", on: true, ssh: null })
agents.revoke("blocked")
await checkMachineAgents()
assert.ok(all("server").every(s => !s.agent?.why && !s.agent?.joined), "unmanaged servers left alone")
assert.equal(codesTable.all().length, 0)

if (process.env.ICHOR_AGENT_AUTO_TEST === "local") {
  const machine = { id: "local", on: true, ssh: null }
  save("server", machine)
  try {
    await Promise.all([checkMachineAgents(), checkMachineAgents()])
    assert.ok(agents.connected(machine.id), get("server", machine.id)?.agent?.why)
    assert.deepEqual(agents.list().map(j => j.via), ["automatic"])
    const key = keysTable.get(machine.id)
    assert.ok(key)
    assert.equal(codesTable.all().length, 0)
    agents.drop(machine.id)
    await checkMachineAgents()
    assert.ok(agents.connected(machine.id))
    assert.deepEqual(keysTable.get(machine.id), key)
    assert.equal(agents.list().length, 1)
    console.log("Reconnection kept the original key and one join record.")
    const { run } = await import("../../src/servers.ts")
    const result = await run(machine, "echo ready")
    assert.ok(result.ok && result.out.trim() === "ready")
    await checkMachineAgents()
    assert.equal(agents.list().length, 1)
    agents.revoke(machine.id)
    await checkMachineAgents(Date.now() + 600_000)
    assert.equal(agents.list().length, 1)
    assert.ok(!keysTable.has(machine.id) && !agents.connected(machine.id))
    save("server", machine) // Older records dropped the entire agent field on revoke.
    agents.onStart()
    assert.ok(get("server", machine.id)?.agent?.revoked)
    console.log("A real agent installed once, connected, ran a command, and stayed revoked across startup.")
  } finally {
    agents.revoke(machine.id)
    const pid = Number(await Bun.file(join(home, ".ichor/agent/keep.pid")).text().catch(() => ""))
    if (pid > 1) try { process.kill(-pid, "SIGTERM") } catch {}
  }
} else {
  // Fail before executing the payload. No join code belongs on the process command line.
  writeFileSync(join(home, "ssh"), `#!/bin/sh
echo "$@" >>"$HOME/calls"
cat >/dev/null
echo "private error that must not reach the page" >&2
exit 1
`, { mode: 0o700 })
  const machine = { id: "beta-gods", on: true, only: "gods" as const, ssh: "ssh://god@beta:18422" }
  save("server", machine)
  const attempts = () => readFileSync(join(home, "calls"), "utf8").trim().split("\n")
  await Promise.all([checkMachineAgents(), checkMachineAgents()])
  assert.equal(attempts().length, 1)
  assert.ok(attempts()[0]?.includes(machine.ssh) && !attempts()[0]?.includes("ICHOR_CODE"))
  assert.equal(get("server", machine.id)?.agent?.why, "Agent setup failed. Using SSH. Retrying automatically.")
  assert.equal(codesTable.all().length, 0)
  await checkMachineAgents()
  assert.equal(attempts().length, 1)
  await checkMachineAgents(Date.now() + 60_000)
  assert.equal(attempts().length, 2)
  for (const change of [{ on: false }, { ssh: "other" }]) {
    save("server", machine)
    const c = agents.code(machine.id, "automatic")
    save("server", { ...machine, ...change })
    assert.equal(recordJoin(sha(c.code), Date.now(), "localhost", "test"), undefined)
  }
  save("server", machine)
  const pending = agents.code(machine.id, "automatic")
  const manual = agents.code(machine.id)
  assert.ok(recordJoin(sha(manual.code), Date.now(), "localhost", "test"))
  const established = keysTable.get(machine.id)
  assert.equal(recordJoin(sha(pending.code), Date.now(), "localhost", "test"), undefined)
  assert.deepEqual(keysTable.get(machine.id), established)
  assert.equal(codesTable.all().length, 0)
  console.log("SSH retries were deduplicated, delayed and redacted. A pause or address change blocked a pending join.")
}
process.exit(0)
