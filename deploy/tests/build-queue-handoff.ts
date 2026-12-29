/** A pending .NET build can leave the rental before a command has started.
 * Replay a 4-core 7.75 GiB worker with 2.27 GiB free. Simulate worker replies
 * and use an ordinary proof to trigger each pass through the real queue. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"

const home = mkdtempSync(join(tmpdir(), "build-queue-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1", ICHOR_REPO: home })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
const clock = Date.now
try {
  const { save, get, remove } = await import("../../src/store.ts")
  const { testTick, testing } = await import("../../src/engine/together.ts")
  const { byAgent, heardLoad } = await import("../../src/servers.ts")
  const { prove, timing } = await import("../../src/proving.ts")
  const { began, landWaits, queued, takeOwnShop, shopJobs } = await import("../../src/shop.ts")
  const p = save("project", { id: "p", name: "Demo", url: "git@github.com:Bryta-Tech/Bryta.git", branch: "main",
    rule: "any", servers: [], push: "ask", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const what = { run: ".agents/skills/bryta-build/scripts/limited.sh dotnet build Bryta.slnx -c Release", minutes: 8 }
  const base = "e".repeat(40)
  let now = clock(), pulse = 0
  Date.now = () => now
  began.from = now - 100_000
  timing.shopWaitMs = 1200
  const until = async (ready: () => boolean) => {
    for (let i = 0; i < 500 && !ready(); i++) await Bun.sleep(4)
    assert(ready(), "worker did not reach the expected state")
  }
  for (const [i, mode] of ["persistent", "transient", "stale", "reserved", "teardown", "resume", "already-running", "restricted", "paused", "changed"].entries()) {
    const n = 111 + i, id = "q" + n
    const commit = n.toString(16).padStart(40, "0"), tree = (n + 20).toString(16).padStart(40, "0")
    const prior = "a".repeat(40)
    const cpu = { at: now, online: true, load1: 1.13, totalGb: 7.75, freeGb: 2.27, cores: 4, diskGb: 16 }
    const own = save("server", { id: "own", ssh: null, on: true, load: { ...cpu, cores: 12, totalGb: 32, freeGb: 16 } })
    const held = takeOwnShop(p, "Earlier release")!
    const rental = (freeGb = 2.27) => save("server", { id: "rental", ssh: null, on: true, load: { ...cpu, at: now, freeGb },
      rented: { state: "awake", project: p.id, shop: true, made: cpu.at, instance: "fixture" } })
    const runOn = rental(6)
    const join = `@main ${base}\n@head ${commit} ${tree}\n@in ${n}`
    const q = save("quest", { id, n, project: p.id, title: "Quest", goal: "", state: "judging", commit, round: 1, at: now,
      ...(mode === "resume" && { trying: { server: runOn.id, commits: n + " " + commit, join }, proofs: [{ id: "P1", what, state: "runs" }] }) } as Kept)
    save("task", { id: "t" + n, quest: id, n: 1, title: "Check", brief: "", role: "builder", state: "done",
      tries: 1, after: [], commit, base, prove: [what] })
    const read = () => get("quest", id) as Kept
    const parked = () => (queued.get(runOn.id) ?? 0) > 0
    const starts: string[] = []
    let teardown = false
    const gate = Promise.withResolvers<void>()
    byAgent.run = async (server, _script, vars) => {
      if (vars.N) return { ok: true, out: "@ready\n" + join + "\n", err: "" }
      if (vars.COMMIT) return { ok: true, out: `@commit-sha ${vars.COMMIT}\n@commit-tree ${tree}\n@base-sha ${base} ${base}\n@base-tree ${base} ${base}\n@prep-ok\n`, err: "" }
      const digest = /Bryta start ([a-f0-9]+)/.exec(vars.CMD ?? "")?.[1]
      if (vars.CMD === "dotnet build Closing") { teardown = true; await gate.promise }
      if (digest) {
        starts.push(server.id)
        if (mode === "already-running") await gate.promise
      }
      const text = digest ? `Bryta start ${digest}\n== build exit 0, 1s\n  success\nBryta checks ${digest}: 0\n` : ""
      return { ok: true, err: "", out: `@commit ${vars.CHECKOUT}\n@tree ${tree}\n@code 0\n@late 0\n@ms 5\n@size ${text.length}\n@all ${Buffer.from(text).toString("base64")}\n@proof-done\n` }
    }
    const signal = async (ms: number, available?: number) => {
      now += ms
      if (available !== undefined) heardLoad(runOn.id, { sampledAt: now, average: cpu.load1, cores: cpu.cores,
        ticks: [], free: available * 1048576, total: cpu.totalGb * 1048576, disk: cpu.diskGb * 1048576, t3: true })
      await prove(p, { commit, on: runOn, noRetry: true, wants: [{ run: "echo " + ++pulse }] })
      await Bun.sleep(5)
    }
    const closing = mode === "teardown" ? prove(p, { commit: prior, on: runOn, noRetry: true, wants: [{ run: "dotnet build Closing" }] }) : undefined
    if (closing) await until(() => teardown)
    if (mode !== "already-running") rental()
    testTick(p)
    await until(() => mode === "already-running" ? !!starts.length : parked())
    held.leave()
    if (mode === "paused" || mode === "changed") {
      save("quest", { ...read(), ...(mode === "paused" ? { state: "paused" } : { commit: prior }) } as Kept)
      await signal(3_000, 6)
      await until(() => !testing.size)
      console.log(mode, starts, read().state)
      assert.deepEqual(starts, [], "a superseded build left the queue and began")
      assert.equal(read().provedCommit, undefined)
      assert.equal(queued.size + shopJobs().length, 0)
      remove("task", "t" + n)
      remove("quest", id)
      continue
    }
    if (mode === "restricted") save("project", { ...p, rule: "only", servers: [runOn.id] })
    if (mode === "reserved") landWaits.set(p.id, now)
    if (mode === "already-running") {
      await signal(12_000, 2.27)
      testTick(p)
      assert.deepEqual(starts, ["rental"])
      gate.resolve()
    } else {
      if (closing) {
        await signal(14_000, 2.27)
        assert(parked())
        gate.resolve()
        await closing
      }
      await signal(3_000, 2.27)
      assert(parked())
      const stays = mode === "transient" || mode === "resume" || mode === "stale" || mode === "restricted"
      await signal(10_000, mode === "stale" ? undefined : mode === "transient" ? 6 : 2.27)
      if (stays) {
        if (mode !== "transient") { assert(parked()); await signal(1_000, 6) }
      } else {
        if (mode === "reserved") {
          assert(parked())
          landWaits.clear()
          await signal(1_000, 2.27)
        }
        await until(() => !testing.size)
        console.log(mode, "before retry", { started: starts.length, wait: read().wait?.key, jobs: shopJobs().length })
        assert.equal(read().wait?.key, "workshop:pressure")
        assert.equal(read().provedCommit, undefined)
        assert.deepEqual(starts, [])
        assert.equal(queued.size + shopJobs().length, 0)
        testTick(p)
      }
    }
    await until(() => !testing.size)
    console.log(mode, starts, read().provedCommit === commit, read().proofs?.[0]?.now?.code)
    assert.deepEqual(starts, [["persistent", "reserved", "teardown"].includes(mode) ? own.id : runOn.id])
    if (mode === "restricted") save("project", p)
    assert.equal(read().provedCommit, q.commit)
    assert.equal(read().proofs?.[0]?.now?.code, 0)
    assert.equal(queued.size + shopJobs().length, 0)
    remove("task", "t" + n)
    remove("quest", id)
  }
} finally { Date.now = clock; rmSync(home, { recursive: true, force: true }) }
