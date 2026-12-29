/** Replays a shared 56-core worker with synthetic readings and replies.
 * No compiler, remote command, browser or rental is started. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "proof-pressure-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
const realNow = Date.now
try {
  const { get, save, show } = await import("../../src/store.ts")
  const { byAgent, heardLoad, restoreLoads } = await import("../../src/servers.ts")
  const { prove, independentTypecheck, timing } = await import("../../src/proving.ts")
  const { queued, shopServers, shopWait, takeShop, takeReleaseShop, expectRelease, takeAgain } = await import("../../src/shop.ts")
  const p = save("project", { id: "shared", name: "Shared", url: home, branch: "main", rule: "any", servers: [],
    push: "ask", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const node = (id: string) => save("server", { id, ssh: null, on: true })
  node("husk")
  let now = realNow()
  Date.now = () => now
  const husk = () => get("server", "husk")!
  const report = (memoryFull?: number, cpuSome?: number, busy = 12, free = 24) => {
    now += 2_000
    const raw = { sampledAt: now, average: 120.43, cores: 56, ticks: [0, 0, busy, 56], total: 31 * 1048576,
      free: free * 1048576, disk: 200 * 1048576, t3: true, memoryFull, cpuSome }
    heardLoad("husk", raw)
  }
  const head = "a".repeat(40), tree = "b".repeat(40)
  const build = "dotnet build Bryta.slnx -c Release"
  const host = "bash .agents/skills/bryta-debugging/scripts/host-startup.sh"
  const cheap = "git diff --check"
  let running = 0, peak = 0, cheapStarts = 0, builds = 0
  let gate = Promise.withResolvers<void>()
  const candidates: (string | undefined)[] = []
  byAgent.run = async (_server, _script, env) => {
    if (env.COMMIT) return { ok: true, err: "", out: `@commit-sha ${head}\n@commit-tree ${tree}\n@prep-ok\n` }
    if (env.CMD === cheap) cheapStarts++
    else {
      builds++
      if (!env.COVERAGE) candidates.push(env.ICHOR_DOTNET_CANDIDATE)
      peak = Math.max(peak, ++running)
      await gate.promise
      running--
    }
    const prefix = env.COVERAGE ? `@prepared ${env.KEY}\n@executed ${env.KEY}\n` : ""
    return { ok: true, err: "", out: prefix + `@prov 3\n@commit ${head}\n@tree ${tree}\n@code 0\n@late 0\n@ms 1\n@size 0\n@all \n@proof-done\n` }
  }
  const batch = (commands: string[]) => prove(p, { on: husk(), commit: head, light: true, noRetry: true,
    wants: commands.map(run => ({ run })) })
  const tsc = () => independentTypecheck(p, husk(), head, tree, "bun x tsc --noEmit", "synthetic")
  const overlap = async <T>(launch: () => Promise<T>) => {
    gate = Promise.withResolvers<void>()
    peak = 0
    const result = launch()
    await new Promise<void>(r => setImmediate(r))
    gate.resolve()
    const completed = await result
    assert.equal(queued.size, 0)
    return { completed, peak }
  }
  timing.shopWaitMs = 2_000
  report(36.97, 2)
  const offered = shopServers(p).map(s => s.id)
  const why = shopWait(p).wait
  gate.resolve()
  const during = await batch([build, cheap])
  const independent = await tsc()
  const pressureStarts = builds
  report(0, 0)
  const cooling = shopServers(p).length
  report(0, 0)
  report(0, 0)
  const recovered = shopServers(p).length
  const duplicate = await overlap(() => batch([build, host, cheap]))
  const busy = { ...husk(), load: { ...husk().load!, load1: 51, freeGb: 18 } }
  show("server", busy)
  const hot = await overlap(() => Promise.all([tsc(), tsc(), tsc()]))
  report(0, 50, 56)
  const cpu = shopServers(p).length
  console.log("Shared worker", JSON.stringify({ offered, pressureStarts, cheapStarts, cooling, recovered,
    sameCandidatePeak: duplicate.peak, hotTypecheckPeak: hot.peak, cpu }))
  assert.deepEqual(offered, [])
  assert.match(why, /pressure/i)
  assert.ok("wait" in during && during.cause === "room")
  assert.ok("wait" in independent && independent.cause === "room")
  assert.equal(pressureStarts, 0)
  assert.equal(cheapStarts, 2)
  assert.equal(cooling, 0)
  assert.equal(recovered, 1)
  assert.equal(duplicate.peak, 1)
  assert.ok("proofs" in duplicate.completed && duplicate.completed.proofs.every(x => x.state === "ok"))
  assert.ok(candidates[0] && candidates[0] === candidates[1])
  assert.equal(hot.peak, 1)
  assert.ok(hot.completed.every(x => "run" in x))
  assert.equal(cpu, 0)

  // An out-of-order sample with a timestamp far in the future must not
  // leave the next live reading blocked by an invalid pressure deadline.
  heardLoad("husk", { sampledAt: now + 100_000, average: 0, cores: 56, ticks: [],
    total: 31 * 1048576, free: 24 * 1048576, disk: 200 * 1048576, t3: true, memoryFull: 90 })
  assert.equal(husk().load?.online, false)
  report(0, 80, 2)
  assert.equal(shopServers(p).length, 0, "an invalid report cannot shorten a pressure hold")
  report(0, 80, 2)
  report(0, 80, 2)
  assert.equal(shopServers(p).length, 1, "a single CPU stall on an otherwise idle host leaves its spare cores usable")
  report(5, 0)

  const spare = node("spare")
  show("server", { ...spare, load: { at: now, online: true, cores: 4, load1: 0, freeGb: 10, totalGb: 16 } })
  assert.deepEqual(shopServers(p).map(s => s.id), ["spare"])
  const retry = takeAgain(p)!
  assert.equal(retry.server.id, "spare")
  retry.leave()
  const unclaim = expectRelease(p.id)
  assert.equal(takeShop(p, "other check"), undefined)
  const release = takeReleaseShop(p, "release")!
  assert.equal(release.server.id, "spare")
  release.leave()
  unclaim()
  console.log("Pressure spared the other worker and retained its release reservation.")

  report(0, 0, 0)
  report(0, 0, 0)
  report(0, 0, 0)
  report(0, 0, 0)
  const idle = await overlap(() => Promise.all([tsc(), tsc(), tsc()]))
  assert.equal(idle.peak, 3)
  assert.ok(idle.completed.every(x => "run" in x))
  const earlier = builds
  gate = Promise.withResolvers<void>()
  const queuedCheck = batch([build, host])
  await new Promise<void>(r => setImmediate(r))
  assert.equal(queued.get("husk"), 1)
  report(36.97, 0, 0)
  gate.resolve()
  const deferred = await queuedCheck
  assert.ok("wait" in deferred && deferred.cause === "room")
  assert.equal(builds, earlier + 1, "queued work rechecks pressure when the first build completes")
  assert.equal(queued.size, 0)
  now += 12_000
  report(0, 0, 0)
  show("server", { ...husk(), load: undefined })
  restoreLoads(now)
  assert.ok(husk().load?.online)
  timing.shopWaitMs = 75
  const before = builds
  assert.ok("wait" in await tsc())
  assert.equal(builds, before)
  report(undefined, undefined, 0)
  assert.ok("run" in await tsc())
  report(NaN, 999, 0)
  assert.ok("run" in await tsc())
  console.log("Spare TypeScript peak", idle.peak, "Cached readings delayed compilation until a live report. Legacy workers recovered.")
} finally {
  Date.now = realNow
  rmSync(home, { recursive: true, force: true })
}
