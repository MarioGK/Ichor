/** The Servers action is an owner-only offer for one protected disk, checked both sides of billing. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Server } from "../../src/types.ts"
import { defaults } from "../../src/rent-sizes.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-recovery-offer-"))
let reads = 0, starts = 0, onBilling = () => {}
const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
  if (new URL(req.url).pathname === "/v1/billing") {
    reads++
    onBilling()
    return Response.json({ balance_usd: 200, past_due: true, memory_limit_gb: 48 })
  }
  starts++
  return new Response("Unexpected order", { status: 400 })
} })
try {
  for (const key of ["TS_KEY", "GITHUB_TOKEN", "AGENT37_KEY", "MODEL_KEY"]) {
    delete process.env[key]
    delete process.env[key + "_FILE"]
  }
  const origin = provider.url.origin
  Object.assign(process.env, { ICHOR_HOME: home, ICHOR_ORIGIN: "https://ichor.example.test", GITHUB_TOKEN: "fixture",
    ICHOR_GITHUB_URL: origin, AGENT37_URL: origin + "/v1", AGENT37_EXEC_URL: origin, MODEL_URL: origin,
    MODEL_KEY: "fixture", AGENT37_KEY: "fake-private-provider-credential" })
  const { save, get, openStore } = await import("../../src/store.ts")
  await import("../../src/god.ts")
  const { docsFor } = await import("../../src/shared.ts")
  const { orders } = await import("../../src/orders/rent.ts")
  const { orders: machineOrders } = await import("../../src/orders/server.ts")
  await openStore()
  const now = Date.now()
  const owner = { id: "operator", owner: true, session: "test" }
  const member = { id: "bryta-owner", owner: false, session: "other" }
  const p = save("project", { id: "bryta", name: "Bryta", rule: "any", branch: "main", servers: [], push: "ask",
    members: [member.id], owners: [member.id], url: "https://github.com/fixture/bryta",
    models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const settings = save("settings", { id: "main", rent: { ...defaults, on: true },
    rent_state: { at: now, day_usd: 0, month_usd: 0, balance_usd: 200 }, rent_images: { shared: { use: "tools@2" } } })
  const size = { type: defaults.type, cpu: defaults.cpu, memory_gb: defaults.memory_gb, disk_gb: defaults.disk_gb }
  const r: NonNullable<Server["rented"]> = { instance: "disk", project: p.id, made: now - 20_000, idle_since: now,
    state: "asleep", size, from: "tools@1", why: "It is kept: a failed backup" }
  const disk = (patch: Partial<typeof r> = {}) => save("server", { id: "r-1", on: false, ssh: null, rented: { ...r, ...patch } })
  const projected = (who = owner) => docsFor(who).server.find(s => s.id === "r-1")
  const offer = () => projected()?.rentalRecovery
  disk()
  assert.throws(() => machineOrders.server({ id: "r-1", on: true }), /rented/, "Generic resume cannot admit a sleeping machine")
  save("server", { ...get("server", "r-1")!, rented: { ...r, state: "awake", drain: true, recoveryUntil: now + 5000 } })
  assert.throws(() => machineOrders.server({ id: "r-1", on: true }), /rented/, "Generic resume cannot admit an inspection worker")
  assert.equal(get("server", "r-1")!.on, false)
  disk()
  const backup = offer()
  assert.equal(backup?.mode, "backup", "eligible protected disk has no scoped recovery action")
  assert.match(backup!.revision, /^[a-f0-9]{64}$/)
  assert.deepEqual(Object.keys(backup!).sort(), ["mode", "revision"])
  assert.equal(get("server", "r-1")!.rentalRecovery, undefined)
  assert.equal(projected(member)?.rentalRecovery, undefined)
  assert.equal(docsFor({ ...owner, trying: true }).server.find(s => s.id === "r-1")?.rentalRecovery, undefined)
  assert(!JSON.stringify(projected()).includes("fake-private-provider-credential"))
  const request = (patch: object = {}) => orders["rent.wake"]({ id: "r-1", ...backup, ...patch })
  const denied = async (patch: object = {}) => assert.rejects(async () => request(patch), /changed|recover|workspace machine|match/i)
  await denied({ mode: "parked" })
  await denied({ revision: undefined })
  await denied({ mode: undefined })
  await denied({ revision: "0".repeat(64) })
  for (const changed of [{ instance: "other" }, { made: now }, { more: true }, { idle_since: now + 1 }, { sleepCycle: "other" },
    { why: "It is kept: another warning" }, { size: { ...size, disk_gb: 50 } }]) {
    disk(changed)
    await denied()
  }
  for (const changed of [{ size: undefined }, { size: { ...size, disk_gb: 0 } }, { state: "making" as const },
    { key: "missing" }, { instance: "" }, { project: "image" }, { why: undefined }]) {
    disk(changed)
    assert.equal(offer(), undefined, JSON.stringify(changed))
    await denied()
  }
  disk({ from: "tools@2" })
  assert.equal(offer()?.mode, "backup", "an unsaved disk on the current image needs its owner too")
  disk({ from: "tools@2", why: undefined })
  assert.equal(offer(), undefined, "a saved disk on the current image wakes by itself")
  disk({ from: "tools@2", size: { ...size, cpu: 4, memory_gb: 16 } })
  assert.equal(offer()?.mode, "backup")
  disk()
  save("settings", { ...settings, rent_state: { ...settings.rent_state!, halted: true } })
  assert.equal(offer(), undefined)
  save("settings", { ...settings, rents: { bryta: { own: { on: false } } } })
  assert.equal(offer(), undefined)
  save("settings", settings)
  save("project", { ...p, archived: now })
  assert.equal(offer(), undefined)
  save("project", p)
  assert.equal(reads, 0)
  console.log("Owner-only backup offer bound to disk, image, rate, warning, sleep cycle and active workspace. Stale confirmations reached no wallet.")
  disk({ why: undefined })
  save("quest", { id: "old", n: 45, project: p.id, title: "Checkout", goal: "", state: "working", round: 1, at: now } as never)
  const run = { server: "r-1", branch: "ichor/q45-1-abcde", thread: "prior", started: now - 5000, ended: now, model: "test", link: "" }
  const task = { id: "old-1", quest: "old", n: 1, title: "Builder", brief: "", state: "waiting", run, tries: 1, after: [],
    parked: { from: run.server, thread: run.thread, branch: run.branch, verifyTerminal: true } }
  save("task", { ...task, parked: { ...task.parked, thread: "wrong" } } as never)
  assert.equal(offer(), undefined)
  save("task", task as never)
  const parked = offer()
  assert.equal(parked?.mode, "parked")
  disk({ why: undefined, size: { ...size, disk_gb: 50 } })
  assert.equal(offer(), undefined)
  disk({ why: undefined })
  onBilling = () => { save("task", { ...task, state: "done" } as never) }
  await denied(parked)
  assert.equal(reads, 1)
  assert.equal(offer(), undefined)
  disk()
  onBilling = () => { disk({ instance: "reused" }) }
  await denied()
  assert.equal(reads, 2)
  disk()
  onBilling = () => {}
  await assert.rejects(request(), /past due/)
  assert.equal(reads, 3)
  assert.equal(starts, 0)
  console.log("Only a matching unfinished checkout permitted inspection. Completion and disk replacement during billing canceled it. Past-due wallet refused. Zero starts.")
} finally {
  provider.stop(true)
  rmSync(home, { recursive: true, force: true })
}
