/** Hold simultaneous dispatches open without launching threads or contacting machines. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Load, Server } from "../../src/types.ts"

const dir = mkdtempSync(join(tmpdir(), "ichor-worker-claims-"))
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = dir

try {
  const { save } = await import("../../src/store.ts")
  const { agentsFit, claimWorker, crowd, firstClaimActive, wanting, wave, outstandingWorkerDemand, forgetWaiting, place } = await import("../../src/servers.ts")
  const { defaults } = await import("../../src/rent-sizes.ts")
  const { wished, answers } = await import("../../src/rent-models.ts")
  const p = save("project", { id: "claims", name: "Claims", url: "https://example.invalid/claims.git",
    branch: "main", rule: "only", servers: ["large", "small"], push: "ask",
    models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const measure = (id: string, freeGb: number, extra: Partial<Load> = {}) => save("server", {
    id, ssh: null, on: true,
    load: { at: Date.now(), online: true, cores: 8, load1: 0, totalGb: 8, freeGb, diskGb: 100, ...extra },
  })
  const claim = (exclude: string[] = [], can: (s: Server) => boolean = () => true, project = p) =>
    claimWorker(project, "q", "codex/test", can, "Build", new Set(exclude))
  const take = (result: ReturnType<typeof claim>, id: string) => {
    assert.ok("server" in result, JSON.stringify(result))
    assert.equal(result.server.id, id)
    return result.release
  }

  measure("large", 3.6)
  measure("small", 2.4)
  measure("outside", 8)
  assert.equal(agentsFit(p), 4)
  const burst = await Promise.all(Array.from({ length: 12 }, async () => claim()))
  const held = burst.flatMap(x => "server" in x ? [x] : [])
  const ids = held.map(x => x.server.id).sort()
  assert.deepEqual(ids, ["large", "large", "large", "small"])
  assert.equal(crowd("large", "q").siblings, 3)
  assert.equal(agentsFit(p), 0)
  const first = held[0]!
  first.release()
  assert.equal(agentsFit(p), 1)
  const replace = take(claim(), first.server.id)
  first.release()
  assert.ok("full" in claim())
  replace()
  for (const x of held) x.release()
  assert.equal(agentsFit(p), 4)
  console.log("12 concurrent requests, 4 slots:", ids.join(" "), "restored:", agentsFit(p))

  measure("large", 8)
  take(claim(), "large")()
  const delayed = await Promise.all(Array.from({ length: 6 }, () => wave("large")))
  try {
    take(claim(), "small")()
    take(claim(["small"]), "large")()
    delayed[0]!()
    take(claim(), "large")()
  } finally {
    for (const finish of delayed) finish()
  }
  measure("large", 8, { at: Date.now() - 120_000 })
  take(claim(), "small")()
  measure("large", 8, { online: false })
  take(claim(), "small")()
  measure("large", 8, { diskGb: 1 })
  take(claim(), "small")()
  measure("large", 8)
  take(claim([], s => s.id === "small"), "small")()
  const missing = claim([], () => false)
  assert.ok("full" in missing && missing.none && missing.cause === "owner")

  save("server", { ...measure("beta-gods", 8), only: "gods" })
  save("server", { ...measure("sick", 8), ill: { [p.id]: { why: "offline", since: 1, next: 2, n: 1 } } })
  save("settings", { id: "main", rent: { ...defaults, on: true, adaptive: true } })
  const any = { ...p, rule: "any" as const }
  const eligible = (s: Server) => s.id !== "outside"
  take(claim(["large"], eligible, any), "small")()
  for (const quest of ["q", undefined]) {
    const exhausted = claimWorker(any, quest, "codex/test", eligible, "Retry", new Set(["large", "small"]))
    assert.ok("full" in exhausted && exhausted.cause === "room" && !exhausted.none)
    assert.ok(!wanting().projects.includes(p.id) && !wished.has(p.id))
  }
  const last = claim(["large"], s => s.id === "large", any)
  assert.ok("full" in last && last.cause === "room" && !last.none)
  assert.ok(!wanting().projects.includes(p.id) && !wished.has(p.id))
  save("server", { ...measure("paid", 7), rented: { instance: "trial", state: "awake", project: p.id, made: Date.now() } })
  take(claim([], eligible, any), "large")()
  take(claim(["paid"], eligible, any), "large")()

  const pool = { ...p, rule: "but" as const, servers: ["outside"] }
  const paid = (load1: number) => save("server", { ...measure("paid", 7, { cores: 2, load1 }),
    rented: { instance: "trial", state: "awake", project: p.id, made: Date.now() } })
  paid(2)
  measure("large", 8, { online: false })
  measure("small", 8, { at: Date.now() - 120_000 })
  const need = (title: string, can: (s: Server) => boolean, quest = "q") =>
    claimWorker(pool, quest, "codex/test", can, title, new Set())
  const flexible = () => true
  const local = (s: Server) => s.id === "large"
  const demand = () => outstandingWorkerDemand(pool)
  assert.ok("full" in place(pool, "q", "codex/test", flexible, true))
  assert.equal(demand(), 0)
  for (let i = 0; i < 3; i++) assert.ok("full" in need("A", flexible))
  assert.ok("full" in need("B", local))
  assert.ok("full" in need("A", flexible, "other"))
  assert.equal(demand(), 3)
  assert.equal(outstandingWorkerDemand(pool, Date.now() + 16_000), 0)
  measure("large", 2.4)
  assert.equal(demand(), 2)
  assert.equal(crowd("large").agents, 0)
  paid(1) // One projected CPU slot. The second flexible request still needs room.
  assert.equal(demand(), 1)
  measure("small", 2.4)
  assert.equal(demand(), 0)
  const release = take(need("B", local), "large")
  assert.equal(demand(), 0)
  paid(2)
  measure("small", 1)
  assert.equal(demand(), 2)
  release()
  take(need("A", flexible), "large")()
  measure("large", 1)
  assert.equal(demand(), 1)
  assert.deepEqual(wanting().projects, [p.id])
  forgetWaiting(p.id)
  assert.equal(demand(), 0)
  assert.deepEqual(wanting().projects, [])

  // A newly awake rental needs a positive model answer. Reading demand cannot request a probe.
  const model = "codex/missing"
  const testModel = (s: Server) => s.rented ? answers(s, model) === true : s.id === "large"
  assert.ok("full" in claimWorker(pool, "q", model, testModel, "Model", new Set()))
  wished.delete(p.id)
  const awake = paid(0)
  assert.equal(demand(), 1)
  assert.ok(!wished.has(p.id))
  save("server", { ...awake, rented: { ...awake.rented!, answers: { [model]: Date.now() } } })
  assert.equal(demand(), 0)
  forgetWaiting(p.id)

  save("quest", { id: "priority", n: 1, project: p.id, title: "First", goal: "First", state: "working",
    round: 1, at: 1, first: { at: 1, with: [] } })
  const priority = () => claimWorker(p, "priority", "codex/test", () => true, "First", new Set())
  measure("large", 1)
  measure("small", 1)
  assert.ok("full" in priority())
  assert.equal(firstClaimActive()?.markedId, "priority")
  measure("large", 8)
  assert.ok("full" in claim())
  take(priority(), "large")()
  assert.equal(firstClaimActive(), undefined)
  console.log("Wave handoff, load changes, eligibility, exhausted retries, rental and priority claims passed.")
} finally {
  rmSync(dir, { recursive: true, force: true })
}
