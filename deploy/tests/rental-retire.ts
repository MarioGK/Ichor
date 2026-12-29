/** One named rental ends, and nothing else changes. Loopback provider only: no account, no credential, no real machine. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Order } from "../../src/orders.ts"
import type { Server } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-rental-retire-"))
type Box = { id: string; status: string; metadata: Record<string, string> }
let boxes: Box[] = [], calls: string[] = [], reply: "deleted" | "accepted" | "missing" | "refused" = "deleted", hidden = false
let onList = () => {}
const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(r) {
  const path = new URL(r.url).pathname
  if (r.method === "GET" && path === "/v1/instances") {
    onList()
    return Response.json({ data: hidden ? boxes.filter(b => b.id !== "i-old") : boxes })
  }
  if (r.method === "GET" && path === "/v1/instances/i-old") {
    if (reply === "missing") return Response.json({ error: "not_found" }, { status: 404 })
    return Response.json(boxes[0])
  }
  if (path === "/v1/billing") return Response.json({ balance_usd: 50, past_due: false, memory_limit_gb: 500 })
  if (path === "/v1/usage") return Response.json({ instances: [] })
  calls.push(`${r.method} ${path}`)
  const id = path.split("/")[3]
  if (r.method === "DELETE") {
    if (reply === "accepted") return Response.json({ id, status: "deleting" }, { status: 202 })
    if (reply === "refused") return Response.json({ error: "refused" }, { status: 400 })
    if (reply === "missing") return Response.json({ error: "not_found" }, { status: 404 })
    boxes = boxes.filter(b => b.id !== id)
    return new Response(null, { status: 204 })
  }
  return Response.json({ id, status: "sleeping" })
} })
const controller = new AbortController()
try {
  for (const key of ["TS_KEY", "GITHUB_TOKEN", "MODEL_KEY"]) { delete process.env[key]; delete process.env[key + "_FILE"] }
  const at = provider.url.origin
  Object.assign(process.env, { ICHOR_TEST: "1", ICHOR_HOME: home, T3CODE_HOME: home, ICHOR_ORIGIN: "https://ichor.example.test",
    AGENT37_URL: at + "/v1", AGENT37_EXEC_URL: at + "/x", AGENT37_KEY: "isolated-test-key", MODEL_URL: at, MODEL_KEY: "fixture",
    GITHUB_TOKEN: "fixture", ICHOR_GITHUB_URL: at })
  const { all, get, openStore, remove, save } = await import("../../src/store.ts")
  await import("../../src/god.ts")
  const { orders } = await import("../../src/orders/rent.ts") as { orders: Record<string, Order> }
  const { defaults, runElastic } = await import("../../src/elastic.ts")
  const a37 = await import("../../src/agent37.ts")
  await openStore()
  const owner = { id: "operator", owner: true, session: "s" }, now = Date.now(), made = now - 90_000_000
  const project = save("project", { id: "p", name: "P", url: "https://github.com/o/p", branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const size = { type: defaults.type, cpu: defaults.cpu, memory_gb: defaults.memory_gb, disk_gb: defaults.disk_gb }
  const names = { old: "a37-000old", kept: "a37-00kept", busy: "a37-00busy" }
  const rental = (id: string, instance: string, state: "awake" | "asleep", extra: object = {}) => save("server", { id, ssh: null, on: state === "awake",
    rented: { instance, state, made, idle_since: state === "asleep" ? now - 1000 : undefined, project: "p", size, from: "agent37-base", ...extra } } as Server)
  const box = (instance: string, server: string, status: string): Box => ({ id: instance, status, metadata: { ichor: "ichor-rent", server, project: "p" } })
  const reset = (extra: object = {}) => {
    for (const kind of ["quest", "task"] as const) for (const d of all(kind)) remove(kind, d.id)
    save("settings", { id: "main", rent: { ...defaults, on: true, day_usd: 90, month_usd: 900, delete_days: 30 } })
    rental(names.old, "i-old", "asleep", extra)
    rental(names.kept, "i-kept", "asleep")
    rental(names.busy, "i-busy", "awake", { shop: true })
    save("quest", { id: "live", n: 9, project: "p", title: "Live", goal: "", state: "working", round: 1, at: now } as never)
    save("task", { id: "live-1", quest: "live", n: 1, title: "Build", brief: "", after: [], state: "running", tries: 1,
      run: { server: names.busy, thread: "t-live", link: "", model: "claudeAgent/x", started: now } } as never)
    boxes = [box("i-old", names.old, "sleeping"), box("i-kept", names.kept, "sleeping"), box("i-busy", names.busy, "running")]
    calls = []; reply = "deleted"; hidden = false; onList = () => {}
    a37.wanted.clear()
  }
  const others = () => JSON.stringify([get("server", names.kept), get("server", names.busy), get("task", "live-1"), get("settings", "main")])
  const exact = { id: names.old, instance: "i-old", made }
  const retire = async (x: object = exact, me: object = owner) => orders["rent.retire"]!(x as never, me as never)
  const refused = async (what: string, why: RegExp, x: object = exact, me: object = owner) => {
    const before = others(), doc = JSON.stringify(get("server", names.old))
    await assert.rejects(() => retire(x, me), why, what)
    assert.deepEqual([...calls], [], `${what}: nothing may reach the provider`)
    assert.equal(JSON.stringify(get("server", names.old)), doc, `${what}: the record changed`)
    assert.equal(others(), before, `${what}: another machine changed`)
  }

  // A successful HTTP status with no command result cannot authorize readiness or a rerun.
  reset()
  const malformed = await a37.exec("i-busy", "true")
  assert.equal(malformed.ok, false)
  assert.match(malformed.err, /incomplete command result/)
  assert.deepEqual(calls, ["POST /x/instances/i-busy/exec"])
  // The fleet order never takes a request that meant one machine.
  for (const x of [exact, { id: names.old }, { instance: "" }, { machine: null }, { idd: names.old }]) {
    reset()
    const before = others()
    let error: unknown
    try { await orders["rent.end"]!(x as never, owner) } catch (e) { error = e }
    await Bun.sleep(150)
    assert.deepEqual([...calls], [], `rent.end with ${JSON.stringify(x)} reached the provider for the whole fleet`)
    assert.ok(error)
    assert.equal(others(), before)
    assert.equal(get("settings", "main")?.rent_state?.halted, undefined)
  }
  console.log("rent.end with any field refused: no machine stopped or ended.")

  reset()
  for (const x of [{}, { ...exact, id: undefined }, { id: names.old, instance: "i-old" }, { id: names.old, made }, { ...exact, made: String(made) },
    { ...exact, made: made + 0.5 }, { ...exact, id: [names.old] }, { ...exact, all: true }, { ...exact, instance: "" }, { ...exact, id: "*" }]) await refused(`malformed ${JSON.stringify(x)}`, /exactly one machine/, x)
  for (const x of [{ ...exact, id: names.kept }, { ...exact, instance: "i-kept" }, { ...exact, made: made + 1 }, { ...exact, id: "gone" }]) await refused(`stale ${JSON.stringify(x)}`, /not the machine you checked/, x)
  for (const me of [{ ...owner, owner: false }, { ...owner, trying: true }]) await refused("not the operator", /Only the operator/, exact, me)
  await refused("busy machine", /not asleep/, { id: names.busy, instance: "i-busy", made })
  console.log("Malformed, stale, awake and unauthorized requests refused without a provider change.")

  const run = { server: names.old, thread: "t-old", branch: "ichor/q3-1-abcde", link: "", model: "claudeAgent/x", started: made + 1, ended: now - 5000 }
  const quest = (extra: object = {}) => save("quest", { id: "q3", n: 3, project: "p", title: "Old", goal: "", state: "working", round: 1, at: now, ...extra } as never)
  const task = (extra: object = {}) => save("task", { id: "q3-1", quest: "q3", n: 1, title: "Old", brief: "", after: [], state: "waiting", tries: 1, run, ...extra } as never)
  const parked = { from: names.old, thread: run.thread, branch: run.branch }
  const { rentalIdentity } = await import("../../src/failed-repair-backup.ts")
  const repair = (asleep?: number) => ({ role: "repair", state: "stuck", failedRepair: { seal: "x", rental: rentalIdentity(get("server", names.old)!), asleep } })
  const holds: [string, RegExp, () => void][] = [
    ["unsaved", /backup was not confirmed/, () => rental(names.old, "i-old", "asleep", { why: "It is kept: unsaved" })],
    ["leaving without this order", /not asleep/, () => save("server", { ...get("server", names.old)!, rented: { ...get("server", names.old)!.rented!, state: "leaving" } })],
    ["running", /still needs/, () => { quest(); task({ state: "running", run: { ...run, ended: undefined } }) }],
    ["wanted again", /still needs/, () => a37.wanted.add("i-old")],
    ["open question", /question/, () => quest({ state: "asking", questions: [{ id: "a", text: "?", state: "open", server: names.old }] })],
    ["unsent answer", /question/, () => quest({ state: "asking", questions: [{ id: "a", text: "?", state: "answered", server: names.old }] })],
    ["retained", /retained work/, () => { quest({ state: "delivered" }); task({ state: "done", parked, retainedRental: { instance: "i-old", made } }) }],
    ["unproven launch", /retained work/, () => { quest(); task({ run: undefined, workerStart: { server: names.old, title: "x", base: "origin/main", phase: "submit" } }) }],
    ["timeout", /retained work/, () => { quest(); task({ why: "Not done in time." }) }],
    ["parked", /parked or unproven/, () => { quest(); task({ parked }) }],
    ["parked, now elsewhere", /parked or unproven/, () => { quest(); task({ parked, run: { ...run, server: names.busy } }) }],
    ["unproven repair", /repair whose checkout/, () => { quest(); task(repair()) }],
    ["repair proven for another sleep", /repair whose checkout/, () => { quest(); task(repair(now - 2000)) }],
    ["checkout kept at delivery", /kept at delivery/, () => { quest({ state: "delivered", retainedCheckouts: { threads: [run.thread], branches: [], titles: [], snapshots: [] } }); task({ state: "done" }) }],
    ["not listed", /does not show/, () => { hidden = true }],
    ["awake at the provider", /does not show/, () => { boxes[0]!.status = "running" }],
    ["of another installation", /does not show/, () => { boxes[0]!.metadata.ichor = "other" }],
    ["of another server", /does not show/, () => { boxes[0]!.metadata.server = names.kept }],
  ]
  for (const [what, why, arrange] of holds) { reset(); arrange(); await refused(what, why) }
  console.log(`${holds.length} holds refused: ${holds.map(h => h[0]).join(", ")}.`)

  // What arrives while the provider answers is seen before anything is ended.
  reset()
  onList = () => { rental(names.old, "i-new", "asleep") }
  await assert.rejects(retire(), /changed/)
  reset()
  onList = () => { quest(); task({ parked }) }
  await assert.rejects(retire(), /parked or unproven/)
  assert.deepEqual([...calls], [])
  assert.equal(get("server", names.old)?.rented?.retire, undefined)

  reset()
  let before = others()
  const [one, two] = await Promise.allSettled([retire(), retire()])
  assert.deepEqual([one.status, two.status].sort(), ["fulfilled", "rejected"])
  assert.deepEqual(calls, ["DELETE /v1/instances/i-old"])
  assert.equal(get("server", names.old), undefined)
  assert.equal(others(), before)
  await assert.rejects(retire(), /not the machine you checked/)
  assert.equal(calls.length, 1)
  reset()
  quest(); task(repair(now - 1000))
  await retire()
  assert.equal(get("server", names.old), undefined, "A repair proven before this very sleep does not hold the disk")
  reset({ project: undefined })
  boxes[0]!.metadata = { ichor: "ichor-rent", server: names.old }
  await retire()
  assert.equal(get("server", names.old), undefined, "A machine from before workspaces can be ended too")
  console.log("Exactly one DELETE for the named machine. A second order is refused. Kept and busy machines are byte for byte the same.")

  // Neither an accepted deletion nor a shortened list is a deleted machine, also with the automatic loop running.
  reset()
  before = JSON.stringify([get("server", names.kept)?.rented?.state, get("task", "live-1")])
  void runElastic({ signal: controller.signal, tickMs: 5, lookMs: 0, retryMs: 10, patienceMs: 1e9, shopMs: 1e9 })
  reply = "accepted"
  onList = () => { hidden = calls.some(c => c.startsWith("DELETE")) }
  await assert.rejects(retire(), /did not confirm/)
  await Bun.sleep(300)
  assert.equal(get("server", names.old)?.rented?.state, "leaving")
  assert.deepEqual(calls.filter(c => c.startsWith("DELETE")), ["DELETE /v1/instances/i-old"], "The loop must not repeat it")
  onList = () => {}
  hidden = false
  boxes[0]!.status = "running"
  await assert.rejects(retire(), /does not show/, "the provider woke the machine before a repeated order")
  boxes[0]!.status = "sleeping"
  hidden = true
  reply = "refused"
  await assert.rejects(retire(), /did not confirm/)
  assert.deepEqual(calls.filter(c => c.startsWith("DELETE")), ["DELETE /v1/instances/i-old"], "a partial list cannot authorize another deletion")
  reply = "missing"; onList = () => {}; hidden = false
  await assert.rejects(retire(), /did not confirm/, "a 404 while the machine is still listed")
  assert.equal(get("server", names.old)?.rented?.state, "leaving")
  hidden = true
  await retire()
  assert.equal(get("server", names.old), undefined)
  assert.ok(calls.filter(c => c.startsWith("DELETE")).every(c => c === "DELETE /v1/instances/i-old"))
  assert.ok(!calls.some(c => /start|POST \/v1\/instances$/.test(c)), "Nothing was woken or ordered")
  assert.equal(JSON.stringify([get("server", names.kept)?.rented?.state, get("task", "live-1")]), before)
  assert.equal(get("server", names.busy)?.rented?.state, "awake")
  controller.abort()
  await Bun.sleep(50)
  console.log("Accepted, refused and contradictory replies kept the record. Only a 404 for this machine plus its absence settled the repeated order.")

  // The bare order is as before: it answers at once and ends all that sleep safely.
  reset()
  remove("task", "live-1"); remove("server", names.busy)
  assert.equal(orders["rent.end"]!({}, owner), undefined)
  for (const end = Date.now() + 5000; (get("server", names.old) || get("server", names.kept)) && Date.now() < end;) await Bun.sleep(10)
  assert.deepEqual(calls.filter(c => c.startsWith("DELETE")).sort(), ["DELETE /v1/instances/i-kept", "DELETE /v1/instances/i-old"])
  assert.ok(project)
  console.log("Bare rent.end still answers at once and ends every safe machine.")
} finally {
  controller.abort()
  provider.stop(true)
  rmSync(home, { recursive: true, force: true })
}
process.exit(0)
