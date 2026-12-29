/** Real scheduling, billing and setup against local services. Only scheduler time advances in two-second ticks. */
import { strict as assert } from "node:assert"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project, Server, Settings } from "../../src/types.ts"
import { setupReply } from "../rent-handshake-fixture.ts"

type Instance = { id: string; status: string; metadata: { ichor: string; server: string; project: string } }
const instances = new Map<string, Instance>(), paid: string[] = [], slept: string[] = []
const orderKeys: string[] = []
const billing = { balance_usd: 100, past_due: false, memory_limit_gb: 96 }
let walletGate: Promise<void> | undefined, walletReads = 0
let installGate: Promise<void> | undefined, installing = false
let lostReply = false
let retryWake = false
const fixture = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname, [, , , id, action] = path.split("/")
    if (path.endsWith("/info/refs")) return new Response("ok")
    if (path.endsWith("/exec")) {
      const { command } = await request.json() as { command: string }
      if (installGate && Buffer.from(command.match(/printf %s '([^']+)' \| base64 -d > \$d\/s/)?.[1] ?? "", "base64").toString().includes("/agent/install")) {
        installing = true
        await installGate
      }
      return Response.json({ exit_code: 0, stdout: setupReply(command) ?? "@done\n", stderr: "" })
    }
    if (path === "/v1/template-builds/ready") return Response.json({ id: "ready", status: "succeeded", template: { name: "fixture-tools", revision: 2 } })
    if (path.startsWith("/v1/template-builds")) return Response.json({ error: "not_found" }, { status: 404 })
    if (path === "/v1/billing") { walletReads++; await walletGate; return Response.json(billing) }
    if (path === "/v1/usage") return Response.json({ instances: [] })
    if (path === "/v1/instances" && request.method === "GET") return Response.json({ data: [...instances.values()] })
    if (path === "/v1/instances" && request.method === "POST") {
      const { metadata } = await request.json() as Instance
      orderKeys.push(request.headers.get("idempotency-key") ?? "")
      const prior = instances.get("new-" + metadata.server)
      if (prior) return Response.json(prior)
      const made = { id: "new-" + metadata.server, metadata, status: "running" }
      instances.set(made.id, made)
      paid.push("create")
      if (lostReply) return Response.json({ error: "unknown" }, { status: 500 })
      return Response.json(made)
    }
    const machine = id && instances.get(id)
    if (!machine) return Response.json({ error: "not_found" }, { status: 404 })
    if (action === "start" && retryWake) { retryWake = false; return Response.json({ error: "try_again" }, { status: 503 }) }
    if (action === "start") { paid.push("wake " + machine.id); machine.status = "running" }
    else if (action === "sleep") { slept.push(machine.id); machine.status = "sleeping" }
    else if (request.method === "DELETE") { machine.status = "deleted"; instances.delete(machine.id) }
    return Response.json(machine)
  },
})
const home = mkdtempSync(join(tmpdir(), "ichor-auto-"))
const wall = Date.now
const originalFetch = globalThis.fetch
let now = wall(), code = 0
const failed: string[] = []
const check = (yes: unknown, why: string) => { if (!yes) failed.push(why) }
const until = async (ok: () => unknown) => {
  for (const end = wall() + 5_000; !ok(); await Bun.sleep(2)) assert(wall() < end, "Local Agent 37 did not finish.")
}
try {
  Date.now = () => now
  for (const key of ["TS_KEY", "TAILSCALE_ID", "TAILSCALE_SECRET", "AGENT37_KEY", "GITHUB_TOKEN", "MODEL_KEY"]) {
    delete process.env[key]
    delete process.env[key + "_FILE"]
  }
  const url = "http://127.0.0.1:" + fixture.port
  // Do not advance the simulated clock between an order and its local HTTP reply.
  let pending = 0
  globalThis.fetch = Object.assign(async (...args: Parameters<typeof fetch>) => {
    const target = args[0] instanceof Request ? args[0].url : String(args[0])
    assert.equal(new URL(target).origin, url, "This test may only contact its own fixture")
    pending++
    try {
      const r = await originalFetch(...args)
      return new Response(await r.arrayBuffer(), { status: r.status, headers: r.headers })
    } finally { pending-- }
  }, originalFetch)
  Object.assign(process.env, { ICHOR_HOME: home, ICHOR_RENT_NAME: "fixture", ICHOR_RENT_IMAGE: "fixture-tools", ICHOR_ORIGIN: "https://ichor.example.test",
    AGENT37_URL: url + "/v1", AGENT37_EXEC_URL: url + "/x", AGENT37_KEY: "fixture", MODEL_URL: url,
    MODEL_KEY: "fixture", GITHUB_TOKEN: "fixture", ICHOR_GITHUB_URL: url })
  const { get, save, remove, all, openStore } = await import("../../src/store.ts")
  const { place, reserve, forgetWaiting } = await import("../../src/servers.ts")
  const { runElastic, controlRental, stopAll, go } = await import("../../src/elastic.ts")
  const { reach } = await import("../../src/rent-reach.ts")
  const { defaults, MORE } = await import("../../src/rent-sizes.ts")
  const { takeShop } = await import("../../src/shop.ts")
  const { wanted } = await import("../../src/agent37.ts")
  await openStore()
  const rent = (options: Partial<Settings["rent"]> = {}) => save("settings", {
    ...get("settings", "main"), id: "main", rent_images: { shared: { tried: now } },
    rent: { ...defaults, ...large, on: true, day_usd: 90, month_usd: 900, ...options },
  })
  let p!: Project
  const large = { type: "performance" as const, cpu: 8, memory_gb: 32, disk_gb: 40 }
  const machine = (id: string, small = false, awake = false, extra: Partial<NonNullable<Server["rented"]>> = {}) => {
    const size = small ? MORE : large
    instances.set(id, { id, status: awake ? "running" : "sleeping", metadata: { ichor: "fixture", server: id, project: p.id } })
    return save("server", { id, on: awake, ssh: null, rented: { instance: id, state: awake ? "awake" : "asleep", project: p.id,
      size, more: small, made: now - 100_000, idle_since: now, shop: awake, ...extra } })
  }
  const load = (busy: boolean) => ({ at: now, online: true, cores: 8, load1: busy ? 8 : 0, totalGb: 32, freeGb: busy ? 1 : 30, diskGb: 40 })
  const own = (busy = true) => save("server", { id: "own", on: true, ssh: null, load: load(busy) })
  const scenario = async (id: string) => {
    for (const old of all("project")) { forgetWaiting(old.id); remove("project", old.id) }
    for (const s of all("server")) remove("server", s.id)
    instances.clear(); orderKeys.length = paid.length = slept.length = 0; wanted.clear()
    billing.memory_limit_gb = 96; billing.past_due = false; billing.balance_usd = 100
    now += 10_000
    rent()
    p = save("project", { id, name: id, url: "https://github.com/local/" + id, branch: "main", rule: "any", servers: [],
      push: "ask", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
    own()
    await until(() => reach(p)?.ok)
  }
  // One iteration per simulated polling interval. Network and storage still run normally.
  const tick = async (advance = 2_000) => {
    now += advance
    const ac = new AbortController()
    const loop = runElastic({ tickMs: 1, lookMs: Infinity, agentWaitMs: 0, signal: ac.signal })
    ac.abort()
    await loop
    if (!walletGate && !installGate) await until(() => !pending)
  }
  const ready = () => all("server").find(s => s.on && s.rented?.shop)
  const miss = () => place(p, undefined, "codex/x")
  const awaitDispatch = async (ask: () => unknown, seconds = 64) => {
    const start = now, before = paid.length
    for (let n = 0; n <= seconds && paid.length === before; n += 2) {
      own()
      ask()
      await tick(n ? 2_000 : 0)
    }
    if (paid.length > before) await until(ready)
    return paid.length > before ? now - start : null
  }
  for (const kind of ["warm-agent", "warm-test", "cold-agent"]) {
    const times: (number | null)[] = []
    for (let i = 0; i < 3; i++) {
      await scenario(kind + i)
      if (kind.startsWith("warm")) machine("sleeper")
      const ask = kind === "warm-test" ? () => takeShop(p, "proof") : miss
      times.push(await awaitDispatch(ask))
      assert.deepEqual(paid, [kind === "cold-agent" ? "create" : "wake sleeper"])
    }
    console.log(JSON.stringify({ kind, schedulerMsToOrder: times, startsPerRun: 1 }))
    check(times.every(ms => ms !== null && ms <= (kind === "cold-agent" ? 6_000 : 2_000)), kind + " missed its dispatch window")
  }

  await scenario("one-shot")
  machine("disk")
  takeShop(p, "single proof")
  for (let i = 0; i < 4; i++) await tick()
  check(paid.join() === "wake disk", "the one-shot workshop request expired before a wake")

  await scenario("size")
  rent({ wait_s: 0 })
  machine("large")
  machine("small", true)
  billing.memory_limit_gb = 16
  await awaitDispatch(miss, 6)
  check(paid.join() === "wake small", "an unaffordable sleeper blocked the 16 GB disk")
  console.log("16 GB account, 32 GB disk listed first, orders", JSON.stringify(paid))

  await scenario("small-first")
  billing.memory_limit_gb = 16
  await awaitDispatch(miss, 8)
  check(ready()?.rented?.size?.memory_gb === 16 && paid.join() === "create", "the first cold order did not fit a 16 GB account")
  console.log("16 GB account, no disk, first machine memory", ready()?.rented?.size?.memory_gb)

  await scenario("lost-order")
  rent({ wait_s: 0 })
  lostReply = true
  miss()
  await tick()
  lostReply = false
  await tick(301_000)
  own()
  miss()
  await tick()
  check(paid.join() === "create" && all("server").some(s => s.rented?.state === "making" && !s.rented.instance),
    "a provider error after accepting an order caused a duplicate lease")
  console.log("Accepted order with lost response, orders after retry window", JSON.stringify(paid))

  await scenario("image")
  save("settings", { ...get("settings", "main")!, rent_images: { shared: {
    use: "fixture-tools@1", tested: now, tried: now, building: { id: "ready", at: now, mark: "replacement" },
  } } })
  lostReply = true
  await tick(20_000)
  lostReply = false
  await tick(121_000)
  check(orderKeys.length === 2 && !!orderKeys[0] && orderKeys[0] === orderKeys[1] && paid.join() === "create",
    "the image trial retried a lost order with a new idempotency key")
  check(!instances.size && !all("server").some(s => s.rented) && get("settings", "main")?.rent_images?.shared?.use === "fixture-tools@1",
    "failed image trial leaked a lease or replaced the trusted image")
  console.log("Image trial attempts", orderKeys.length, "unique orders", new Set(orderKeys).size, "retained machines", instances.size)

  await scenario("price")
  rent({ wait_s: 0 })
  machine("costly")
  machine("cheap", true)
  await awaitDispatch(miss, 6)
  check(paid.join() === "wake cheap", "one writer paid for unnecessary cores")

  await scenario("burst")
  rent({ wait_s: 0 })
  machine("little", true)
  machine("many")
  await awaitDispatch(() => { for (const name of ["a", "b", "c"]) takeShop(p, name) }, 6)
  check(paid.join() === "wake many", "three workshops started on a two-job disk")
  console.log("Three waiting workshops, orders", JSON.stringify(paid))

  await scenario("reserve")
  const held = machine("held", false, true, { idle_since: now - 300_000 })
  const release = reserve(held.id, "launch")
  await tick()
  check(!slept.length && get("server", held.id)?.on, "a reserved launch lost its worker before the thread appeared")
  release()
  await tick()
  await tick(121_000)
  check(slept.join() === held.id, "the released reservation prevented idle sleep")
  console.log("Reservation released, sleep calls", JSON.stringify(slept))

  await scenario("covered")
  rent({ wait_s: 0, idle_min: 0.01 })
  machine("covered")
  takeShop(p, "withdrawn")
  await tick(0)
  await until(ready)
  const once = ready()!
  save("server", { ...once, load: load(false) })
  for (let i = 0; i < 4; i++) await tick(1_000)
  check(paid.join() === "wake covered", "a covered workshop miss woke the same disk again after idle sleep")
  console.log("One workshop miss, repeated idle cycles, orders", JSON.stringify(paid))

  await scenario("growth")
  rent({ wait_s: 0 })
  machine("growth")
  miss()
  await tick()
  await until(ready)
  const full = ready()!
  save("server", { ...full, load: load(true) })
  await tick()
  check(paid.join() === "wake growth", "one worker request leased two machines")
  miss()
  await tick()
  check(paid.join() === "wake growth,create", "a fresh miss on a measured full worker did not grow the pool")
  console.log("Full first reading, one renewed request, orders", JSON.stringify(paid))

  await scenario("unmeasured")
  rent({ wait_s: 0 })
  machine("stale", false, true)
  const stale = get("server", "stale")!
  save("server", { ...stale, load: { ...load(true), at: now - 120_000 } })
  for (let i = 0; i < 3; i++) { miss(); await tick() }
  check(!paid.length, "stale load triggered a second lease")

  await scenario("backoff")
  rent({ wait_s: 0 })
  machine("cooled", true, false, { modelRetryAt: { "codex/x": now + 100_000 } })
  machine("healthy")
  await awaitDispatch(miss, 6)
  check(paid.join() === "wake healthy", "a sleeping machine in model backoff was preferred")

  await scenario("late-off")
  rent({ wait_s: 0 })
  machine("late")
  let completeInstall!: () => void
  installGate = new Promise<void>(resolve => { completeInstall = resolve })
  miss()
  await tick()
  await until(() => installing)
  rent({ on: false })
  installGate = undefined
  completeInstall()
  await until(() => !pending)
  check(!get("server", "late")?.on && slept.join() === "late", "turning renting off during setup still admitted the machine")
  console.log("Off during setup, admitted", get("server", "late")?.on, "sleep calls", JSON.stringify(slept))

  await scenario("off")
  const sleeping = machine("off", false, true)
  save("server", { ...sleeping, load: load(false) })
  rent({ on: false })
  check("full" in miss() && !takeShop(p, "disabled proof"), "a disabled worker accepted new work before the next scheduler tick")
  await tick()
  check(!get("server", sleeping.id)?.on && slept.join() === "off", "a disabled idle rental kept taking work")

  await scenario("spent")
  const drain = machine("drain", false, true, { drain: true })
  save("server", { ...drain, on: false })
  rent({ day_usd: 0, wait_s: 0 })
  miss()
  await tick()
  check(!get("server", drain.id)?.on && !paid.length, "renewed demand reopened a drained rental after its budget ran out")

  await scenario("cancel")
  machine("cancel")
  let releaseWallet!: () => void
  walletGate = new Promise<void>(resolve => { releaseWallet = resolve })
  const before = walletReads
  wanted.add("cancel")
  await tick()
  await until(() => walletReads > before)
  wanted.delete("cancel")
  walletGate = undefined
  releaseWallet()
  await until(() => !pending)
  check(!paid.length, "a withdrawn recovery request still woke its disk")
  console.log("Recovery canceled during billing, orders", JSON.stringify(paid))

  await scenario("old-order")
  machine("old-order")
  walletGate = new Promise<void>(resolve => { releaseWallet = resolve })
  const oldReads = walletReads
  const oldOrder = controlRental("old-order", "wake").then(() => "admitted", () => "canceled")
  await until(() => walletReads > oldReads)
  await stopAll()
  go()
  walletGate = undefined
  releaseWallet()
  const result = await oldOrder
  await until(() => !pending)
  check(!paid.length && result === "canceled", "Go revived a manual order from before the emergency stop")
  console.log("Stop and Go during a manual order", result, JSON.stringify(paid))

  await scenario("stop-retry")
  rent({ wait_s: 0 })
  machine("pending-wake")
  retryWake = true
  miss()
  await tick()
  assert(!retryWake, "the provider did not receive an initial start")
  await stopAll()
  check(!paid.length && !get("server", "pending-wake")?.on, "the provider retried a paid wake after Stop")
  console.log("Accepted starts after a 503 and Stop", JSON.stringify(paid))
  go()

  // A controller restart loses the in-memory workshop reservation. Preserve
  // bounded admission only for a matching native proof on the same machine.
  const { began } = await import("../../src/shop.ts")
  const use = await import("../../src/rent-use.ts")
  const { latelyMs } = use.timing
  const startup = began.from
  use.timing.latelyMs = 5_000
  for (const kind of ["cpu", "image-proof", "restart", "lock", "manual-proof", "spent-proof", "disabled-proof", "paused-proof"]) {
    await scenario(kind)
    const candidate = machine(kind, false, true, { from: "old@1", job: "Test of 1", idle_since: now - 300_000 })
    save("server", { ...candidate, load: { ...load(false), load1: 0.7 } })
    if (kind === "cpu") {
      const peer = machine("peer", false, true, { idle_since: now })
      save("server", { ...peer, load: { ...load(false), load1: 2 } })
    }
    const resumed = kind === "restart" || kind === "lock" || kind === "paused-proof"
    const lease = resumed ? undefined : takeShop(p, "Test of 1", "rented", candidate.id)
    assert(resumed || lease?.server.id === kind)
    const commit = "1".repeat(40), trying = { commits: "1 " + commit, server: kind,
      join: "@main " + "2".repeat(40) + "\n@head " + commit + " " + "3".repeat(40) + "\n@in 1" }
    began.from = now - (kind === "restart" || kind === "paused-proof" ? 1_000 : 60_000)
    const why = "Server " + kind + " is already compiling this revision."
    save("quest", { id: "proof", n: 1, state: kind === "paused-proof" ? "paused" : "judging",
      project: p.id, title: "Proof", goal: "", at: now, commit, trying, round: 1,
      events: [{ what: "step", step: "test", server: kind, at: now - 3_000 },
        ...(kind === "lock" ? [{ what: "waits", cause: "room", at: now - 500, why }] : [])],
      ...(kind === "lock" && { wait: { key: "workshop:candidate", at: now - 500 } }),
      proofs: [{ id: "P1", state: "runs", what: { run: "dotnet build app.sln" } }] } as import("../../src/engine/kept.ts").Kept)
    const setting = rent({ idle_min: 1, ...(kind === "spent-proof" && { day_usd: 0 }), ...(kind === "disabled-proof" && { on: false }) })
    if (kind !== "cpu") save("settings", { ...setting, rent_images: { shared: { use: "fixture-tools@2", at: now, tried: now, tested: now, mark: "m" } } })
    if (kind === "manual-proof") await controlRental(kind, "sleep")
    for (let n = 0; n < 3; n++) await tick()
    const current = get("server", kind)
    const expected = ["image-proof", "cpu", "restart", "lock"].includes(kind)
    console.log("Proof handoff", kind, { on: current?.on, drain: current?.rented?.drain, slept: [...slept], paid: [...paid] })
    check(!!current?.on === expected && (!expected || !current?.rented?.drain), kind + " proof admission changed unexpectedly")
    if (!expected && kind !== "paused-proof") check(!takeShop(p, "new", "rented"), kind + " admitted another proof")
    if (kind === "spent-proof") check(slept.includes(kind), "the limit did not stop a proof")
    check(!paid.length, "protecting proof ordered a machine")
    lease?.leave()
    if (!resumed) remove("quest", "proof")
    await tick(began.ms + 1_000)
    await tick()
    await tick(70_000)
    await tick()
    check(slept.includes(kind) || !get("server", kind), kind + " proof prevented eventual sleep")
    remove("quest", "proof")
  }
  use.timing.latelyMs = latelyMs
  began.from = startup

  await scenario("manual")
  const parked = machine("manual", false, true)
  const busy = reserve(parked.id)
  await controlRental(parked.id, "sleep")
  await tick()
  check(!get("server", parked.id)?.on && !slept.length, "manual sleep interrupted a start")
  busy()
  await tick()
  await tick()
  check(slept.join() === "manual", "manual sleep did not finish after the final reservation")
  await stopAll()
  wanted.add("manual")
  miss()
  await tick()
  assert(!paid.length, "emergency stop was ignored")
  go()
  await tick()
  assert(!paid.length, "Go created work without a demand")
  console.log("Failures", JSON.stringify(failed))
  assert.deepEqual(failed, [])
} catch (e) {
  console.error(e)
  code = 1
} finally {
  Date.now = wall
  globalThis.fetch = originalFetch
  fixture.stop(true)
  rmSync(home, { recursive: true, force: true })
  process.exit(code)
}
