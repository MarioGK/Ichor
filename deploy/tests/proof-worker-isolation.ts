/** A second submission may encounter a running proof after a restart.
 * Its deadline never grants permission to terminate the first submission. */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomBytes } from "node:crypto"

const home = mkdtempSync(join(tmpdir(), "ichor-proof-isolation-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { byAgent } = await import("../../src/servers.ts")
  const { save } = await import("../../src/store.ts")
  const { prove, timing } = await import("../../src/proving.ts")
  const salt = randomBytes(20).toString("hex")
  const project = save("project", { id: "p-" + salt, name: "Isolated", url: home, branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const on = save("server", { id: "local", on: true, ssh: null,
    load: { at: Date.now(), online: true, cores: 8, load1: 1, freeGb: 16, totalGb: 32, diskGb: 90 } })
  timing.seconds = 1
  const failures: string[] = []
  for (const test of ["same", "fresh", "other-job"]) {
    const worker = join(home, test), root = join(worker, "ichor/proofs")
    for (const name of ["done", "shop"]) mkdirSync(join(root, name), { recursive: true })
    const env = { PATH: process.env.PATH!, HOME: worker, ROOT: root }
    const cmd = "echo " + salt + test
    let intact = false, calls = 0
    byAgent.run = async (_target, script, vars) => {
      if (!vars.CMD) return { ok: true, out: `@commit-sha ${salt}\n@commit-tree ${salt}\n@prep-ok\n`, err: "" }
      calls++
      assert.ok(vars.KEY && vars.JOB && vars.JOB !== "light")
      // Each sentinel has a random key, generated only inside this fixture.
      const held = test === "other-job"
        ? 'printf %s "$JOB" > "$ROOT/shop/run-$$"'
        : 'exec 8>"$ROOT/done/$KEY.lock"; flock -n 8'
      const owner = Bun.spawn(["bash", "-ec", held + '\ntouch "$ROOT/ready"; exec sleep 25'], {
        env: { ...env, KEY: vars.KEY, JOB: "original-" + salt }, stdout: "ignore", stderr: "ignore",
      })
      try {
        for (const end = Date.now() + 3_000; !existsSync(join(root, "ready")); await Bun.sleep(5)) assert.ok(Date.now() < end)
        const run = Bun.spawn(["bash", "-c", script], { env: { ...env, ...vars }, stdout: "pipe", stderr: "pipe" })
        const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited])
        intact = owner.exitCode === null && owner.signalCode === null
        return { ok: code === 0, out, err }
      } finally {
        if (owner.exitCode === null && owner.signalCode === null) owner.kill()
        await owner.exited
      }
    }
    const result = await prove(project, { on, commit: salt, wants: [{ run: cmd }], noRetry: true, freshRun: test === "fresh" ? cmd : undefined })
    const wait = "wait" in result && result.cause === "room" && result.wait === "Server local is finishing another job."
    console.log(test, { intact, calls, wait, result: "wait" in result ? result.wait.slice(0, 96) : result.proofs[0]?.state })
    if (!intact || calls !== 1 || !wait) failures.push(test)
  }
  assert.deepEqual(failures, [])

  // A suspended shell can wake after its flock helper got the key on time.
  // Delay the handoff after a real flock, before this checkout could start.
  const worker = join(home, "suspended")
  mkdirSync(worker)
  const rental = save("server", { ...on, id: "rental",
    rented: { state: "awake", project: project.id, shop: true, made: Date.now(), instance: "fixture" } })
  let paused = false
  byAgent.run = async (_target, script, vars) => {
    if (!vars.CMD) return { ok: true, out: `@commit-sha ${salt}\n@commit-tree ${salt}\n@prep-ok\n`, err: "" }
    assert(vars.ICHOR_RENTED && vars.ICHOR_DOTNET_CANDIDATE)
    const delay = 'flock() { command flock "$@" || return $?; if [ "${!#}" = 8 ]; then touch "$HOME/held"; sleep 1.2; fi; }\n'
    const child = Bun.spawn(["bash", "-c", delay + script], {
      env: { ...vars, HOME: worker, PATH: process.env.PATH! }, stdout: "pipe", stderr: "pipe",
    })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    paused = existsSync(join(worker, "held"))
    return { ok: code === 0, out, err }
  }
  const delayed = await prove(project, { on: rental, commit: salt, wants: [{ run: "dotnet build Example" }], noRetry: true })
  const deferred = "wait" in delayed && delayed.wait === "Server rental is finishing another job."
  console.log("Suspended shell", { paused, deferred })
  assert(paused && deferred, "an expired detached submission continued into checkout")
} finally { rmSync(home, { recursive: true, force: true }) }
