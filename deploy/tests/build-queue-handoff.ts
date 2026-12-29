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
  const stale: string[] = []
  const expirations = ["expired", "expired-owned", "expired-reserved", "expired-restricted", "expired-resume", "expired-direct", "expired-additional"]
  const transfers = ["replaced", "draining", "blocked", "moved", "disabled", "removed", "reconnect", "settings-off", "retired", "recreated"]
  for (const [i, mode] of [...expirations, "persistent", "transient", "stale", "reserved", "teardown", "resume", "already-running", "restricted", "paused", "changed", "direct-paused", "direct-changed", "additional-paused", "additional-changed", ...transfers].entries()) {
    const n = 111 + i, id = "q" + n
    const commit = n.toString(16).padStart(40, "0"), tree = (n + 20).toString(16).padStart(40, "0")
    const prior = "a".repeat(40)
    const cpu = { at: now, online: true, load1: 1.13, totalGb: 7.75, freeGb: 2.27, cores: 4, diskGb: 16 }
    const own = save("server", { id: "own", ssh: null, on: true, load: { ...cpu, cores: 12, totalGb: 32, freeGb: 16 } })
    const held = takeOwnShop(p, "Earlier release")!
    const rental = (freeGb = 2.27) => save("server", { id: "rental", ssh: null, on: true, load: { ...cpu, at: now, freeGb },
      rented: { state: "awake", project: p.id, shop: true, made: cpu.at, instance: "fixture" } })
    const source = (free = 2.27) => {
      const s = rental(free)
      return mode === "expired-owned" ? save("server", { ...s, rented: undefined }) : s
    }
    const runOn = source(6)
    const join = `@main ${base}\n@head ${commit} ${tree}\n@in ${n}`
    const q = save("quest", { id, n, project: p.id, title: "Quest", goal: "", state: "judging", commit, round: 1, at: now,
      ...(mode.endsWith("resume") && { trying: { server: runOn.id, commits: n + " " + commit, join }, proofs: [{ id: "P1", what, state: "runs" }] }) } as Kept)
    const custom = { run: "dotnet build Independent", minutes: 8 }
    const wants = mode.includes("direct") ? [custom] : mode.includes("additional") ? [what, custom] : [what]
    save("task", { id: "t" + n, quest: id, n: 1, title: "Check", brief: "", role: "builder", state: "done",
      tries: 1, after: [], commit, base, prove: wants })
    const read = () => get("quest", id) as Kept
    const parked = () => (queued.get(runOn.id) ?? 0) > 0
    const starts: string[] = []
    let teardown = false
    const gate = Promise.withResolvers<void>()
    byAgent.run = async (server, _script, vars, _input, _ms, recheck) => {
      if (vars.N) return { ok: true, out: "@ready\n" + join + "\n", err: "" }
      if (vars.COMMIT) return { ok: true, out: `@commit-sha ${vars.COMMIT}\n@commit-tree ${tree}\n@base-sha ${base} ${base}\n@base-tree ${base} ${base}\n@prep-ok\n`, err: "" }
      const digest = /Bryta start ([a-f0-9]+)/.exec(vars.CMD ?? "")?.[1]
      if (vars.CMD === "dotnet build Closing") { teardown = true; await gate.promise }
      if (vars.CMD === custom.run) starts.push(server.id + ":independent")
      if (digest) {
        if (mode === "reconnect") {
          save("server", { ...runOn, on: false })
          recheck?.()
        }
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
    if (mode !== "already-running") source()
    testTick(p)
    await until(() => mode === "already-running" ? !!starts.length : parked())
    held.leave()
    if (expirations.includes(mode)) {
      // Ticks below advance the controller clock. The stale compiler never
      // receives a fresh reading. Only its free alternate is measured.
      const tick = async (ms: number) => {
        save("server", { ...own, load: { ...own.load!, at: now + ms } })
        await signal(ms)
      }
      await tick(59_999)
      assert(parked(), "the last measurement is still valid")
      if (mode === "expired-reserved") landWaits.set(p.id, now)
      if (mode === "expired-restricted") save("project", { ...p, rule: "only", servers: [runOn.id] })
      const start = performance.now()
      await tick(1)
      if (mode === "expired-reserved" || mode === "expired-restricted" || mode === "expired-resume") {
        assert(parked(), "a resumed submission or unavailable alternate must keep its place")
        if (mode === "expired-reserved") landWaits.clear()
        if (mode === "expired-restricted") save("project", p)
        await signal(1, 6)
        await until(() => !testing.size)
        assert.deepEqual(starts, [runOn.id])
      } else {
        const stillQueued = parked()
        await until(() => !testing.size)
        const ms = Math.round(performance.now() - start)
        console.log("Expired reading", JSON.stringify({ mode, rented: !!runOn.rented, stillQueued, ms, starts: starts.length, jobs: shopJobs().length }))
        if (stillQueued) stale.push(mode)
        assert.equal(read().provedCommit, undefined)
        assert.deepEqual(starts, [])
        assert.equal(queued.size + shopJobs().length, 0)
        testTick(p)
        await until(() => !testing.size)
        const expected = mode === "expired-direct" ? ["own:independent"]
          : mode === "expired-additional" ? ["own", "own:independent"] : ["own"]
        assert.deepEqual(starts.sort(), expected)
      }
      assert.equal(read().provedCommit, commit)
      assert.equal(queued.size + shopJobs().length, 0)
      remove("task", "t" + n)
      remove("quest", id)
      continue
    }
    if (transfers.includes(mode)) {
      const settings = get("settings", "main")
      if (mode === "settings-off") {
        const { defaults } = await import("../../src/rent-money.ts")
        save("settings", { ...settings, id: "main", rent: { ...defaults, on: false } })
      } else if (mode === "removed") remove("server", runOn.id)
      else if (mode === "blocked") save("project", { ...p, rule: "only", servers: [own.id] })
      else save("server", { ...runOn, on: mode !== "disabled", rented: { ...runOn.rented!,
        ...(mode === "retired" && { shop: false }), ...(mode === "recreated" && { made: now + 1 }),
        ...(mode === "replaced" && { instance: "new-disk" }), ...(mode === "draining" && { drain: true }),
        ...(mode === "moved" && { project: "other-workspace" }) } })
      await signal(3_000, 6)
      const delayed = parked()
      await until(() => !testing.size)
      console.log(mode, { delayed, starts, proved: !!read().provedCommit, jobs: shopJobs().length })
      if (mode === "settings-off") {
        if (settings) save("settings", settings)
        else remove("settings", "main")
      }
      if (delayed || starts.length || read().provedCommit || queued.size + shopJobs().length) stale.push(mode)
      if (mode === "blocked") save("project", p)
      remove("task", "t" + n)
      remove("quest", id)
      continue
    }
    if (mode.endsWith("paused") || mode.endsWith("changed")) {
      save("quest", { ...read(), ...(mode.endsWith("paused") ? { state: "paused" } : { commit: prior }) } as Kept)
      await signal(3_000, 6)
      await until(() => !testing.size)
      console.log(mode, starts, read().state)
      if (starts.length) stale.push(mode)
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
  // A release check uses a native compiler queue without a shared review guard.
  const rental = save("server", { id: "rental", ssh: null, on: true,
    load: { at: now, online: true, load1: 1, totalGb: 7.75, freeGb: 2.27, cores: 4, diskGb: 16 },
    rented: { state: "awake", project: p.id, shop: true, made: now, instance: "release" } })
  const launches: string[] = []
  byAgent.run = async (_server, _script, vars) => {
    if (vars.COMMIT) return { ok: true, out: `@commit-sha ${base}\n@commit-tree ${base}\n@prep-ok\n`, err: "" }
    if (vars.ICHOR_BUILD_CPUS) launches.push("release")
    return { ok: true, err: "", out: "@busy\n" }
  }
  const attempt = prove(p, { commit: base, on: rental, noRetry: true, wants: [what] })
  await until(() => queued.has(rental.id))
  save("server", { ...rental, load: { ...rental.load!, freeGb: 6 }, rented: { ...rental.rented!, instance: "replacement" } })
  await prove(p, { commit: base, on: rental, noRetry: true, wants: [{ run: "echo pulse" }] })
  await attempt
  console.log("Standalone native check after replacement", launches)
  if (launches.length || queued.has(rental.id)) stale.push("standalone")

  // An invalid queued entry must leave even if it is behind another compiler
  // and an unrelated active check still owns the worker's only slot.
  const on = save("server", { ...rental, id: "full", rented: undefined, load: { ...rental.load!, freeGb: 6 } })
  const release = Promise.withResolvers<void>(), order: string[] = []
  timing.slots = 1
  timing.shopWaitMs = 10_000
  let current = true
  byAgent.run = async (_server, _script, env) => {
    if (env.COMMIT) return { ok: true, out: `@commit-sha ${env.COMMIT}\n@commit-tree ${base}\n@prep-ok\n`, err: "" }
    order.push(env.CHECKOUT![0]!)
    await release.promise
    return { ok: true, err: "", out: `@commit ${env.CHECKOUT}\n@tree ${base}\n@code 0\n@late 0\n@ms 80\n@size 0\n@all \n@proof-done\n` }
  }
  const other = save("project", { ...p, id: "other" })
  const check = (label: string) => prove(label === "e" ? other : p, { on, commit: label.repeat(40), noRetry: true,
    wants: [{ run: "dotnet build " + label }], guard: label === "c" ? { current: () => current }
      : label === "f" ? { current: () => true, staleAlternate: () => true } : undefined })
  const first = check("a")
  await until(() => order.length === 1)
  const second = check("b")
  await until(() => queued.get(on.id) === 1)
  const canceled = check("c")
  await until(() => queued.get(on.id) === 2)
  const third = check("d")
  await until(() => queued.get(on.id) === 3)
  const archived = check("e")
  await until(() => queued.get(on.id) === 4)
  const expired = check("f")
  await until(() => queued.get(on.id) === 5)
  const start = performance.now()
  now += 60_000
  current = false
  save("project", { ...other, archived: now })
  const invalid = Promise.all([canceled, archived, expired])
  const early = await Promise.race([invalid, Bun.sleep(3_500)])
  const depth = queued.get(on.id)
  save("server", { ...on, load: { ...on.load!, at: now } })
  console.log("Full worker, canceled, archived and expired", Math.round(performance.now() - start), "ms", depth, "waiting", order)
  release.resolve()
  const kept = await Promise.all([first, second, third])
  assert.deepEqual(stale, [], "a queued build used a stale workshop or held it until timeout")
  assert((await invalid).every(r => "wait" in r))
  assert(kept.every(r => "proofs" in r && r.proofs[0]?.state === "ok"))
  assert.deepEqual(order, ["a", "b", "d"])
  assert.equal(queued.size, 0)
  assert(early && depth === 2, "stale check held until the unrelated compiler finished")
} finally { Date.now = clock; rmSync(home, { recursive: true, force: true }) }
