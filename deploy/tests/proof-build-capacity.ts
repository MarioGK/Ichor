/** The two sides of a .NET regression, explicit TypeScript checks, and a cheap
 * proof all share a worker. Only the expensive commands should queue. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Server } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "proof-build-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { prove, timing } = await import("../../src/proving.ts")
  const { queued } = await import("../../src/shop.ts")
  const { save, show } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const project = save("project", {
    id: "build", name: "Build", url: home, branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "", leader: "", party: "", judge: "", helper: "" },
  })
  const head = "a".repeat(40), tree = "b".repeat(40), base = "c".repeat(40), oldTree = "d".repeat(40)
  const load = { at: Date.now(), online: true, cores: 56, load1: 51, freeGb: 12, totalGb: 31, diskGb: 200 }
  const on = save("server", { id: "husk", ssh: null, on: true, load })
  const report = (values: Partial<typeof load>) => show("server", { ...on, load: { ...load, at: Date.now(), ...values } })
  const command = ".agents/skills/bryta-build/scripts/limited.sh dotnet run --project tests"
  const host = "bash .agents/skills/bryta-debugging/scripts/host-startup.sh"
  const other = "bun x tsc --noEmit"
  const cheap = "git diff --check"
  const gate = () => Promise.withResolvers<void>()
  let release = gate(), cheapDone = gate(), started = gate()
  const starts: string[] = [], cpu: number[] = []
  const locks: string[] = []
  let active = 0, peak = 0, boosted = false, quota = false, fail = ""
  byAgent.run = async (_s, script, env) => {
    if (env.COMMIT) return { ok: true, err: "", out: [
      "@commit-sha " + head, "@commit-tree " + tree,
      "@base-sha " + base + " " + base, "@base-tree " + base + " " + oldTree, "@prep-ok", "",
    ].join("\n") }
    const name = env.CMD === cheap ? "cheap" : env.CMD === other ? "tsc" : env.ROLE!
    const heavy = name !== "cheap"
    starts.push(name)
    if (heavy) {
      boosted ||= script.includes("CPUWeight=5000")
      quota ||= script.includes("CPUQuota=")
      if (env.ICHOR_BRYTA_STARTUP) locks.push(env.CMD!)
      if (name !== "tsc") cpu.push(Number(env.ICHOR_BUILD_CPUS ?? 0))
      peak = Math.max(peak, ++active)
      started.resolve()
      try {
        await release.promise
        if (fail && name === fail) throw new Error("disconnected")
      } finally { active-- }
    } else cheapDone.resolve()
    const exit = name === "before" ? 1 : 0
    return { ok: true, err: "", out: [
      "@prov 3", "@commit " + env.CHECKOUT, "@tree " + (name === "before" ? oldTree : tree),
      "@code " + exit, "@late 0", "@ms 5", "@size 0", "@all ", "@proof-done", "",
    ].join("\n") }
  }
  const reset = () => {
    assert.equal(active, 0)
    assert.equal(queued.size, 0)
    starts.length = cpu.length = peak = 0
    release = gate()
    cheapDone = gate()
    started = gate()
  }
  const run = (server: Server, light = false) => prove(project, {
    on: server, light, commit: head, base, noRetry: true,
    wants: [{ run: command, before: true }, { run: other }, { run: cheap }],
  })
  // Real proof admission and progress with synthetic worker replies. The first
  // heavy command stays open until we have observed the cheap command.
  timing.shopWaitMs = 3_000
  const records = []
  for (const light of [false, true]) for (let repeat = 1; repeat <= 3; repeat++) {
    reset()
    const batch = run(report({}), light)
    await Promise.all([started.promise, cheapDone.promise])
    const admitted = starts.slice(), pending = queued.get(on.id) ?? 0
    release.resolve()
    const result = await batch
    assert.ok("proofs" in result, JSON.stringify(result))
    records.push({ light, repeat, admitted, pending, peak, cpu: cpu.slice(), boosted, states: result.proofs.map(p => p.state) })
  }
  console.log("Hot 56-core worker, 51 busy cores, 12 GiB available", JSON.stringify(records))
  for (const record of records) {
    assert.equal(record.peak, 1, "a loaded worker must not start three builds together")
    assert.deepEqual(record.admitted, ["now", "cheap"])
    assert.equal(record.pending, 2)
    assert.deepEqual(record.cpu, [5, 5])
    assert.deepEqual(record.states, ["ok", "ok", "ok"])
    assert.equal(record.boosted, false)
  }
  assert.ok(quota, "scoped .NET runs should enforce the granted CPU budget")
  reset()
  const idle = run(report({ load1: 0, freeGb: 28 }))
  await cheapDone.promise
  assert.equal(peak, 3)
  release.resolve()
  assert.ok("proofs" in await idle)
  console.log("Spare capacity kept all three compiles in parallel", { peak, cpu })
  reset()
  assert.deepEqual(locks, [])
  const sharedPort = prove(project, {
    on: report({ load1: 0, freeGb: 28 }), commit: head, base, noRetry: true,
    wants: [{ run: host, before: true }, { run: cheap }],
  })
  await cheapDone.promise
  assert.deepEqual(starts, ["now", "cheap"])
  assert.equal(queued.get(on.id), 1)
  release.resolve()
  const checked = await sharedPort
  assert.ok("proofs" in checked && checked.proofs.every(p => p.state === "ok"))
  assert.deepEqual(locks, [host, host])
  assert.equal(peak, 1)
  console.log("An idle worker ran both sides of the startup test in order", starts)
  reset()
  const low = run(report({ load1: 0, freeGb: 7.2 }))
  await cheapDone.promise
  assert.deepEqual(starts, ["now", "cheap"])
  assert.equal(queued.get(on.id), 2)
  release.resolve()
  const complete = await low
  assert.ok("proofs" in complete && complete.proofs.every(p => p.state === "ok"))
  assert.deepEqual(starts, ["now", "cheap", "before", "tsc"])
  console.log("Memory budget and FIFO order", starts)
  reset()
  timing.shopWaitMs = 40
  const stale = await run(report({ at: Date.now() - 61_000 }))
  assert.ok("wait" in stale && stale.cause === "room")
  assert.deepEqual(starts, ["cheap"])
  reset()
  const empty = await run(report({ freeGb: 6.8 }))
  assert.ok("wait" in empty && empty.cause === "room")
  assert.deepEqual(starts, ["cheap"])
  reset()
  timing.shopWaitMs = 3_000
  fail = "now"
  const failed = run(report({}))
  await cheapDone.promise
  release.resolve()
  assert.ok("wait" in await failed)
  assert.deepEqual(starts, ["now", "cheap", "before", "tsc"])
  reset()
  console.log("Stale readings, depleted capacity and a worker disconnect released all reservations.")
} finally { rmSync(home, { recursive: true, force: true }) }
