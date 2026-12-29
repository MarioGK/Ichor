/** Verify rented-VM slot/memory caps, compiler serialization, prep-timeout markers, and OOM 137 vs @busy preemption. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "ichor-proving-limits-"))
Object.assign(process.env, { HOME: home, ICHOR_HOME: home, ICHOR_REPO: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const { perServer, roomForMore, independentTypecheck, timing } = await import("../../src/proving.ts")
  const { save } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")

  const p = save("project", {
    id: "lim", name: "Ichor", url: home, branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "", leader: "", party: "", judge: "", helper: "" },
  })

  const makeLoad = (cores: number, totalGb: number, load1 = 0, freeGb = totalGb) => ({
    at: Date.now(), online: true, cores, load1, freeGb, totalGb, diskGb: 100,
  })

  // 1. perServer caps on rented VMs (memory + core bounded) vs owned servers.
  timing.slots = undefined
  const r4c8 = save("server", { id: "r-4c8", ssh: null, on: true, rented: { project: p.id, instance: "i1", made: 1, state: "awake" }, load: makeLoad(4, 8) })
  const r2c8 = save("server", { id: "r-2c8", ssh: null, on: true, rented: { project: p.id, instance: "i2", made: 1, state: "awake" }, load: makeLoad(2, 8) })
  const r1c4 = save("server", { id: "r-1c4", ssh: null, on: true, rented: { project: p.id, instance: "i3", made: 1, state: "awake" }, load: makeLoad(1, 4) })
  const r8c16 = save("server", { id: "r-8c16", ssh: null, on: true, rented: { project: p.id, instance: "i4", made: 1, state: "awake" }, load: makeLoad(8, 16) })
  const r0 = save("server", { id: "r-0", ssh: null, on: true, rented: { project: p.id, instance: "i5", made: 1, state: "awake" } })
  const owned = save("server", { id: "own-64", ssh: null, on: true, load: makeLoad(64, 128) })

  assert.equal(perServer(r4c8.id), 3, "4c/8GB rented VM capped at 3 (not 6)")
  assert.equal(perServer(r2c8.id), 2, "2c/8GB rented VM capped by cores")
  assert.equal(perServer(r1c4.id), 1, "1c/4GB rented VM capped at 1")
  assert.equal(perServer(r8c16.id), 6, "8c/16GB rented VM capped at floor(16/2.5)=6")
  assert.equal(perServer(r0.id), 3, "unmeasured rented VM defaults to safe non-zero cap")
  assert.equal(perServer(owned.id), 5, "owned 64-core server unchanged")

  // 2. roomForMore must not oversubscribe rented VMs past cores.
  assert.equal(roomForMore(r4c8, 3), true, "3 active on 4c rented VM with low load & free mem can start 4th")
  assert.equal(roomForMore(r4c8, 4), false, "4 active on 4c rented VM must not oversubscribe past cores")
  assert.equal(roomForMore(owned, 3), false, "owned server never uses rented roomForMore")
  assert.equal(roomForMore({ ...r4c8, load: makeLoad(4, 8, 3.5, 5) }, 3), false, "high load blocks roomForMore")
  const r4c16 = save("server", { id: "r-4c16", ssh: null, on: true, rented: { project: p.id, instance: "i6", made: 1, state: "awake" }, load: makeLoad(4, 16, 0.5, 2.6) })
  assert.equal(roomForMore({ ...r4c8, load: makeLoad(4, 8, 0.5, 2.0) }, 3), false, "low free memory blocks roomForMore")
  assert.equal(roomForMore(r4c16, 1), false, "16GB rental at 2.6GB free is below its 3.2GB host reserve")
  assert.equal(roomForMore({ ...r4c16, load: makeLoad(4, 16, 0.5, 3.5) }, 1), true, "16GB rental above its 3.2GB host reserve allows extra command")

  // 3. Serialize independent TypeScript compiler runs on rented <= 12 GB VMs (even with beside = true).
  const commit = "a".repeat(40), tree = "b".repeat(40)
  let active = 0, peak = 0
  let capturedScript = ""
  const jobs: string[] = []
  const nodeOpts: (string | undefined)[] = []
  byAgent.run = async (_, script, env) => {
    if (env.COMMIT) return { ok: true, out: `@commit-sha ${commit}\n@commit-tree ${tree}\n@prep-ok\n`, err: "" }
    capturedScript = script
    jobs.push(env.JOB!)
    nodeOpts.push(env.NODE_OPTIONS)
    active++
    peak = Math.max(peak, active)
    await Bun.sleep(40)
    active--
    return {
      ok: true,
      err: "",
      out: `@prepared ${env.KEY}\n@executed ${env.KEY}\n@prov 3\n@commit ${commit}\n@tree ${tree}\n@code 0\n@late 0\n@ms 40\n@size 0\n@all \n@proof-done\n`,
    }
  }
  const results = await Promise.all([
    independentTypecheck(p, r4c8, commit, tree, "bun x tsc --noEmit", "console.log('no-incremental')", false),
    independentTypecheck(p, r4c8, commit, tree, "bun x tsc --noEmit", "console.log('no-incremental')", true),
    independentTypecheck(p, r4c8, commit, tree, "bun x tsc --noEmit", "console.log('no-incremental')", true),
  ])
  assert(results.every(r => "run" in r && r.run.code === 0))
  assert.equal(peak, 1, "rented 8GB VM must run at most 1 concurrent spec.coverage compiler")
  assert.deepEqual(jobs, ["light", "light", "light"], "rented VM keeps JOB=light so it never evicts other jobs")
  assert.deepEqual(nodeOpts, ["--max-old-space-size=4096", "--max-old-space-size=4096", "--max-old-space-size=4096"], "spec.coverage raises V8 heap limit to prevent exit 134 OOM")

  // 4. Inspect & syntax-check the real generated strict RUN_SCRIPT.
  assert(capturedScript.length > 0, "RUN_SCRIPT was captured")
  const syntax = Bun.spawnSync(["bash", "-n"], { stdin: Buffer.from(capturedScript) })
  assert.equal(syntax.exitCode, 0, `RUN_SCRIPT syntax error: ${syntax.stderr.toString()}`)
  assert(capturedScript.includes("timeout -k 5 120 bun -e \"$COVERAGE\""), "coverage timeout raised to 120s")
  assert(capturedScript.includes("@prep-timeout json"), "json prep timeout marker present")
  assert(capturedScript.includes("@prep-timeout install"), "install prep timeout marker present")
  assert(capturedScript.includes("@prep-timeout coverage"), "coverage prep timeout marker present")
  assert(capturedScript.includes("@killed 137"), "non-preempted early 137 emits @killed 137")
  assert(capturedScript.includes("preempt-"), "preemption marker file present")

  // 5. Execute the real early-kill distinction logic in bash.
  const killFnStart = capturedScript.indexOf("report_early_kill()")
  assert(killFnStart >= 0)
  const killFnEnd = capturedScript.indexOf("\n}", killFnStart) + 2
  const reportEarlyKill = capturedScript.slice(killFnStart, killFnEnd)
  const shopDir = join(home, "shop")
  mkdirSync(shopDir, { recursive: true })
  const outFile = join(home, "out")
  writeFileSync(outFile, "")

  // Without preemption marker -> @killed 137
  const oomRes = Bun.spawnSync(["bash", "-e", "-c", `
    shop="$SHOP"; out="$OUT"; ksafe="testkey"
    ${reportEarlyKill}
    report_early_kill
  `], { env: { ...process.env, SHOP: shopDir, OUT: outFile } })
  assert.equal(oomRes.exitCode, 0)
  assert.equal(oomRes.stdout.toString().trim(), "@killed 137", "early 137 without preemption marker is @killed 137, not @busy")

  // With preempt-$$ marker -> @busy (and removes marker)
  const busyRes = Bun.spawnSync(["bash", "-e", "-c", `
    shop="$SHOP"; out="$OUT"; ksafe="testkey"
    : > "$shop/preempt-$$"
    ${reportEarlyKill}
    report_early_kill
  `], { env: { ...process.env, SHOP: shopDir, OUT: outFile } })
  assert.equal(busyRes.exitCode, 0)
  assert.equal(busyRes.stdout.toString().trim(), "@busy", "early 137 with preemption marker is @busy")

  // With newer preempt-key-* marker -> @busy
  const keyBusyRes = Bun.spawnSync(["bash", "-e", "-c", `
    shop="$SHOP"; out="$OUT"; ksafe="testkey"
    sleep 0.02
    : > "$shop/preempt-key-$ksafe"
    ${reportEarlyKill}
    report_early_kill
  `], { env: { ...process.env, SHOP: shopDir, OUT: outFile } })
  assert.equal(keyBusyRes.exitCode, 0)
  assert.equal(keyBusyRes.stdout.toString().trim(), "@busy", "early 137 with newer key preemption marker is @busy")

  // 6. Verify prep-timeout coverage does not set executionTimeout: true.
  byAgent.run = async (_, __, env) => env.COMMIT
    ? { ok: true, out: `@commit-sha ${commit}\n@commit-tree ${tree}\n@prep-ok\n`, err: "" }
    : { ok: true, out: "@prep-timeout coverage\n", err: "" }
  const pt = await independentTypecheck(p, r4c8, commit, tree, "bun x tsc --noEmit", "console.log('no-incremental')")
  assert("wait" in pt)
  assert.equal(pt.reason, "prep-timeout:coverage")
  assert.equal(pt.executionTimeout, undefined, "prep-timeout must not masquerade as tsc executionTimeout")

  delete byAgent.run
  console.log("Rented VM caps, compiler serialization, 120s coverage prep markers, and OOM 137 vs @busy passed")
} finally {
  rmSync(home, { recursive: true, force: true })
}
