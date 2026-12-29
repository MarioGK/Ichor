/** A controller can finish starting up while a matching build is still running. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"

const home = mkdtempSync(join(tmpdir(), "proof-lock-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1", ICHOR_REPO: home })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
const clock = Date.now
try {
  const { save, get } = await import("../../src/store.ts")
  const { testTick, testing } = await import("../../src/engine/together.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { began, shopJobs } = await import("../../src/shop.ts")
  const p = save("project", { id: "p", name: "Demo", url: "git@github.com:Bryta-Tech/Bryta.git", branch: "main",
    rule: "any", servers: [], push: "ask", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const what = { run: ".agents/skills/bryta-build/scripts/limited.sh dotnet build Bryta.slnx -c Release", minutes: 8 }
  const commit = "a".repeat(40), tree = "b".repeat(40), main = "c".repeat(40)
  let now = clock()
  Date.now = () => now
  began.from = now - began.ms + 1_000
  const load = { at: now, online: true, load1: 4, totalGb: 8, freeGb: 6, cores: 4, diskGb: 20 }
  const own = save("server", { id: "own", ssh: null, on: true, load: { ...load, load1: 0, cores: 12, totalGb: 32, freeGb: 16 } })
  const rental = save("server", { id: "rental", ssh: null, on: true, load,
    rented: { state: "awake", project: p.id, shop: true, made: now - 90_000, instance: "fixture" } })
  const join = `@main ${main}\n@head ${commit} ${tree}\n@in 1`
  const q = save("quest", { id: "q", n: 1, project: p.id, title: "Quest", goal: "", state: "judging", commit, round: 1, at: now,
    trying: { server: rental.id, commits: "1 " + commit, join }, proofs: [{ id: "P1", what, state: "runs" }],
    events: [{ what: "step", step: "test", server: rental.id, at: began.from - 1_000 }] } as Kept)
  save("task", { id: "task", quest: q.id, n: 1, title: "Check", brief: "", role: "builder", state: "done",
    tries: 1, after: [], commit, base: main, prove: [what] })
  const calls: string[] = []
  const read = () => get("quest", q.id) as Kept
  byAgent.run = async (server, _script, vars) => {
    if (vars.COMMIT) return { ok: true, out: `@commit-sha ${commit}\n@commit-tree ${tree}\n@base-sha ${main} ${main}\n@base-tree ${main} ${main}\n@prep-ok\n`, err: "" }
    calls.push(server.id + (vars.READ_PROOF ? "/read" : "/launch"))
    return vars.READ_PROOF
      ? { ok: true, out: "@running " + vars.READ_PROOF + "\n", err: "" }
      : { ok: true, out: "@busy\n", err: "@busy-reason job" }
  }
  const tick = async (ms: number, finished = false) => {
    now += ms
    testTick(p)
    for (let i = 0; i < 300 && testing.size; i++) await Bun.sleep(5)
    assert.equal(testing.size + shopJobs().length, 0)
    console.log("Controller age", now - began.from, "ms", calls, read().wait?.key)
    if (!finished) assert(!read().provedCommit)
  }
  await tick(0)
  assert.deepEqual(calls, ["rental/read"])
  assert.equal(read().wait?.key, "workshop:candidate")
  await tick(2_000)
  assert.deepEqual(calls, ["rental/read", "rental/read"])
  const waiting = read()
  // Pressure blocks a new dispatch. Once the placement grace expires, even a
  // different workshop must read the original worker's exact lock first.
  save("server", { ...rental, load: { ...load, at: now, proofHoldUntil: now + 8_000 } })
  await tick(1_000)
  assert.equal(calls.length, 2)
  assert.equal(read().wait?.key, "workshop:candidate")
  save("server", { ...own, load: { ...own.load!, at: now + began.ms } })
  await tick(began.ms)
  assert.deepEqual(calls, ["rental/read", "rental/read", "rental/read"])
  assert.equal(read().trying?.server, rental.id)
  assert.equal(read().wait?.key, "workshop:candidate")
  for (const update of [{ on: false }, { rented: { ...rental.rented!, drain: true } },
    { rented: { ...rental.rented!, made: now, instance: "replacement" } }]) {
    save("quest", { ...waiting, events: waiting.events!.map(e => e.what === "waits" ? { ...e, at: now } : e) } as Kept)
    save("server", { ...rental, load: { ...load, at: now }, ...update })
    const n: number = calls.length
    await tick(1)
    assert.deepEqual(calls.slice(n), ["own/launch"])
  }
  const { proofHandoff } = await import("../../src/proof-handoff.ts")
  const reportAt = waiting.events!.at(-1)!.at
  assert.equal(proofHandoff(waiting, rental, reportAt, began), "locked")
  for (const edit of [{ state: "paused" }, { wait: { ...waiting.wait, owner: true } },
    { commit: main }, { project: "other" }, { provedCommit: commit }, { proofs: [] },
    { events: waiting.events!.slice(0, -1) }, { events: waiting.events!.slice(-1) },
    { trying: { ...waiting.trying!, server: "other" } }]) {
    assert.notEqual(proofHandoff({ ...waiting, ...edit } as Kept, rental, reportAt, began), "locked")
  }
  assert.equal(proofHandoff(waiting, rental, reportAt + began.ms, began), undefined)
  console.log("No duplicate launch while the worker reported the lock. Pressure, expiry and replacement respected.")

  // A real remote lock holds each read for 18 seconds. Recheck the assignment
  // after every response, without repeating preparation or filling the timeline.
  const failed: string[] = []
  const reset = () => {
    began.from = now - 10_000
    save("server", { ...rental, load: { ...load, at: now } })
    save("quest", { ...q, events: [{ what: "step", step: "test", server: rental.id, at: now - 12_000 }] } as Kept)
  }
  for (const stop of ["held", "paused", "replaced", "lost", "finished"]) {
    reset()
    let prep = 0, reads = 0, launched = 0
    byAgent.run = async (_on, _script, vars) => {
      if (vars.COMMIT) {
        prep++
        return { ok: true, out: `@commit-sha ${commit}\n@commit-tree ${tree}\n@base-sha ${main} ${main}\n@base-tree ${main} ${main}\n@prep-ok\n`, err: "" }
      }
      if (!vars.READ_PROOF) { launched++; return { ok: true, out: "@busy\n", err: "@busy-reason job" } }
      reads++
      now += 18_000
      if (reads === 2 && stop === "finished") {
        const { sharedChecks } = await import("../../src/shared-checks.ts")
        const digest = sharedChecks(p, [what], [main])![0]!.digest
        const text = `Bryta start ${digest}\n== build exit 0, 1s\n  success\nBryta checks ${digest}: 0\n`
        const out = `@receipt ${vars.READ_PROOF}.e0 ${Math.floor(now / 1000)}.000\n@cached 1\n@prov 3\n@commit ${commit}\n@tree ${tree}\n@code 0\n@late 0\n@ms 500\n@size ${text.length}\n@all ${Buffer.from(text).toString("base64")}\n@proof-done\n`
        return { ok: true, out, err: "" }
      }
      if (reads === 2 && stop === "paused") save("quest", { ...read(), state: "paused" } as Kept)
      if (reads === 2 && stop === "replaced") save("server", { ...rental, rented: { ...rental.rented!, instance: "other" } })
      if (reads === 2 && stop === "lost") return { ok: false, out: "", err: "Disconnected", lost: true }
      return { ok: true, out: "@running " + vars.READ_PROOF + "\n", err: "" }
    }
    await tick(0, stop === "finished")
    const active = read()
    console.log("Watch", stop, { prep, reads, launched, events: active.events?.length, state: active.state, proved: active.provedCommit === commit, wait: active.wait?.key })
    if (prep !== 1 || reads !== (stop === "held" ? 5 : 2) || launched || (active.provedCommit === commit) !== (stop === "finished") || active.events!.length > 3 ||
        (stop === "paused" && active.state !== "paused") ||
        ((stop === "held" || stop === "lost") && active.wait?.key !== "workshop:candidate")) failed.push(stop)
  }
  assert.deepEqual(failed, [], "a matching lock restarted the scheduler or lost its owner")

  // Q108 moved away from Husk while the original compiler could still be
  // active. A lock on a former owned server can defer, but never prove, work.
  const { sift } = await import("../../src/engine/together.ts")
  const { sharedChecks } = await import("../../src/shared-checks.ts")
  const digest = sharedChecks(p, [what], [main])![0]!.digest
  const prior = { ...own, id: "husk", load: { ...own.load!, at: now } }
  for (const mode of ["active", "wrong key", "stale", "changed", "not allowed", "owner", "receipt"]) {
    const events = [{ what: "step", step: "test", server: prior.id, at: now - (mode === "stale" ? 3_600_000 : 60_000) }]
    const ready = save("quest", { ...q, events, trying: { server: prior.id, commits: "1 " + commit, join } } as Kept) as Kept
    const project = save("project", mode === "not allowed" ? { ...p, rule: "only", servers: [own.id] } : p)
    const active = save("server", { ...own, load: { ...own.load!, at: now } })
    save("server", prior)
    const trace: string[] = []
    byAgent.run = async (on, _script, vars) => {
      if (vars.COMMIT) return { ok: true, out: `@commit-sha ${commit}\n@commit-tree ${tree}\n@base-sha ${main} ${main}\n@base-tree ${main} ${main}\n@prep-ok\n`, err: "" }
      trace.push(on.id + "/" + (vars.READ_PROOF ? vars.READ_RELEASE : "launch"))
      if (!vars.READ_PROOF) return { ok: true, out: "@busy\n", err: "@busy-reason job" }
      if (mode === "changed") save("server", { ...prior, ssh: "changed.invalid" })
      if (mode === "owner") save("quest", { ...read(), wait: { key: "owner:deployment", owner: true, cause: "owner", n: 1, at: now } })
      if (mode === "receipt") {
        const text = `Bryta start ${digest}\n== build exit 0, 1s\n  success\nBryta checks ${digest}: 0\n`
        const out = `@receipt ${vars.READ_PROOF}.e0 ${Math.floor(now / 1000)}.000\n@cached 1\n@prov 3\n@commit ${commit}\n@tree ${tree}\n@code 0\n@late 0\n@ms 500\n@size ${text.length}\n@all ${Buffer.from(text).toString("base64")}\n@proof-done\n`
        return { ok: true, out, err: "" }
      }
      return { ok: true, out: "@running " + vars.READ_PROOF + (mode === "wrong key" ? "0" : "") + "\n", err: "" }
    }
    await sift(project, active, [ready])
    console.log("Prior owned worker", mode, trace, read().wait?.key)
    assert.equal(read().provedCommit, undefined)
    const expected = mode === "not allowed" || mode === "stale" ? [] : ["husk/lock"]
    if (mode !== "active" && mode !== "owner") expected.push("own/launch")
    assert.deepEqual(trace, expected)
    if (mode === "active") {
      assert.equal(read().trying?.server, prior.id)
      assert.equal(read().wait?.key, "workshop:candidate")
    }
    if (mode === "owner") assert.equal(read().wait?.owner, true)
  }
} finally { Date.now = clock; rmSync(home, { recursive: true, force: true }) }
