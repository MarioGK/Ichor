/** Replay Q111 and Q114. Only the Git worker reply is simulated. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"

const home = mkdtempSync(join(tmpdir(), "pressure-resume-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_REPO: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { save, get, remove } = await import("../../src/store.ts")
  const { testTick, testing } = await import("../../src/engine/together.ts")
  const { wait } = await import("../../src/engine/waits.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { PRESSURE_WAIT } = await import("../../src/proof-pressure.ts")
  const { began, landWaits, shopJobs } = await import("../../src/shop.ts")
  const p = save("project", { id: "p", name: "Demo", url: home, branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const at = Date.now()
  const load = { at, online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 24, diskGb: 100 }
  const rental = save("server", { id: "rental", ssh: null, on: true, load,
    rented: { state: "awake", project: p.id, shop: true, made: at, instance: "fixture" } })
  byAgent.run = async () => ({ ok: false, out: "", err: "Worker offline" })
  const scenarios = ["pressure", "busy", "restart", "prior-controller", "other-worker", "hot", "reserved", "paused", "only-rental", "lost", "ordinary"]
  for (const [i, mode] of scenarios.entries()) {
    const n = 111 + i, commit = n.toString(16).padStart(40, "0"), id = "q" + n
    began.from = mode === "restart" || mode === "prior-controller" ? at : at - 90_000
    save("server", { id: "own", ssh: null, on: mode !== "only-rental", load: { ...load, load1: mode === "hot" ? 8 : 0 } })
    if (mode === "reserved") landWaits.set(p.id, at)
    const what = { run: mode === "ordinary" ? "echo short" : "dotnet build", minutes: 12 }
    const q = save("quest", { id, n, project: p.id, title: "Quest", goal: "Test", state: mode === "paused" ? "paused" : "judging",
      commit, round: 1, at, trying: { server: rental.id, commits: n + " " + commit, join: "" },
      asked: [{ of: 1, what: "Proof", there: true, saw: "Already present", proofs: ["P1"] }],
      proofs: [{ id: "P1", state: "runs", what }],
      events: [{ at: at - 55_000, what: "step", step: "test", server: mode === "other-worker" ? "other" : rental.id }],
    } as Kept)
    save("task", { id: "t" + n, quest: id, n: 1, title: "Check", brief: "", role: "builder", state: "done",
      tries: 1, after: [], prove: [what] })
    if (mode !== "restart") wait(q, { cause: "room", wait: mode === "busy" ? "Server rental is already compiling this revision."
      : mode === "lost" ? "Server rental failed: connection lost" : PRESSURE_WAIT })
    testTick(p)
    const selected = shopJobs().map(j => j.server)
    console.log(mode, selected)
    assert.deepEqual(selected, mode === "paused" ? [] : [mode === "pressure" ? "own" : "rental"])
    for (let turn = 0; turn < 100 && testing.size; turn++) await Bun.sleep(5)
    assert.equal(testing.size + shopJobs().length, 0)
    assert.equal((get("quest", id) as Kept).provedCommit, undefined)
    remove("task", "t" + n)
    remove("quest", id)
    landWaits.clear()
  }
} finally { rmSync(home, { recursive: true, force: true }) }
