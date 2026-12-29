/**
 * Owned workers first, no paid retry of a failed model, one boot for a verified image and saved copies that survive
 * a refused wake. The real scheduler runs against a local provider double. Only the scheduler clock is simulated.
 */
import { strict as assert } from "node:assert"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project, Server, Settings } from "../../src/types.ts"
import { setupReply } from "../rent-handshake-fixture.ts"

type Instance = { id: string; status: string; metadata: { ichor: string; server: string; project: string } }
const instances = new Map<string, Instance>(), paid: string[] = [], slept: string[] = []
/** What the model probe finds, the delay of each command, and how the provider refuses a start. */
let probe = "ok", execMs = 0, refuse = 0, parts: string[] = [], browser = true
const fixture = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname, [, , , id, action] = path.split("/")
    if (path.endsWith("/info/refs")) return new Response("ok")
    if (path.endsWith("/exec")) {
      const { command } = await request.json() as { command: string }
      const read = (file: string) => Buffer.from(command.match(new RegExp(`printf %s '([^']+)' \\| base64 -d > \\$d/${file}`))?.[1] ?? "", "base64").toString()
      const script = read("s")
      const setup = setupReply(command)
      const looks = script.includes("MiniBrowser")
      parts.push(setup ? "setup" : script.includes("/agent/install") ? "agent" : looks ? "browser" : script.includes("fc-match") ? "font" : script.includes("Call sum with") ? "model" : "other")
      if (execMs) await Bun.sleep(execMs)
      if (looks && !browser) return Response.json({ exit_code: 1, stdout: "", stderr: "not found" })
      if (script.includes("Call sum with")) return Response.json({ exit_code: 0, stderr: "",
        stdout: read("i").trim().split("\n").map(l => probe === "ok" ? `@answers ${l.split(" ")[0]}\n` : `@silent ${l.split(" ")[0]} ${probe}\n`).join("") })
      return Response.json({ exit_code: 0, stdout: setup ?? "@done\n", stderr: "" })
    }
    if (path.startsWith("/v1/template-builds")) return Response.json({ error: "not_found" }, { status: 404 })
    if (path === "/v1/billing") return Response.json({ balance_usd: 100, past_due: false, memory_limit_gb: 96 })
    if (path === "/v1/usage") return Response.json({ instances: [] })
    if (path === "/v1/instances" && request.method === "GET") return Response.json({ data: [...instances.values()] })
    if (path === "/v1/instances") {
      const { metadata } = await request.json() as Instance
      const made = { id: "new-" + metadata.server, metadata, status: "running" }
      instances.set(made.id, made)
      paid.push("create")
      return Response.json(made)
    }
    const machine = id && instances.get(id)
    if (!machine) return Response.json({ error: "not_found" }, { status: 404 })
    if (action === "start") {
      if (refuse) return Response.json({ error: "refused" }, { status: refuse })
      paid.push("wake " + machine.id); machine.status = "running"
    } else if (action === "sleep") { slept.push(machine.id); machine.status = "sleeping" }
    else if (request.method === "DELETE") { machine.status = "deleted"; instances.delete(machine.id) }
    return Response.json(machine)
  },
})
const home = mkdtempSync(join(tmpdir(), "ichor-capacity-"))
const wall = Date.now, originalFetch = globalThis.fetch
let now = wall(), code = 0, pending = 0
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
  const { place, forgetWaiting } = await import("../../src/servers.ts")
  const { runElastic, controlRental } = await import("../../src/elastic.ts")
  const { reach } = await import("../../src/rent-reach.ts")
  const { defaults } = await import("../../src/rent-sizes.ts")
  const { answers } = await import("../../src/rent-models.ts")
  const { rentalRecovery } = await import("../../src/rent-recovery.ts")
  const { sleepingCopy } = await import("../../src/worker-backup.ts")
  const { expectRelease, takeReleaseShop, takeShop } = await import("../../src/shop.ts")
  const { wanted } = await import("../../src/agent37.ts")
  await openStore()
  const claude = "claudeAgent/claude-opus-5-6"
  const image = "fixture-tools@2"
  const rent = (options: Partial<Settings["rent"]> = {}, use?: string) => save("settings", { id: "main", rent_images: { shared: { tried: now, tested: now, ...(use && { use }) } },
    rent: { ...defaults, on: true, day_usd: 90, month_usd: 900, ...options } })
  let p!: Project
  const size = { type: defaults.type, cpu: defaults.cpu, disk_gb: defaults.disk_gb, memory_gb: defaults.memory_gb }
  const project = (id: string) => save("project", { id, name: id, url: "https://github.com/local/" + id, branch: "main", rule: "any", servers: [],
    push: "ask", models: { god: "", leader: claude, party: "", judge: "", helper: "" } })
  const machine = (id: string, awake = false, extra: Partial<NonNullable<Server["rented"]>> = {}) => {
    instances.set(id, { id, status: awake ? "running" : "sleeping", metadata: { ichor: "fixture", server: id, project: p.id } })
    return save("server", { id, on: awake, ssh: null, ...(awake && { load: load(false) }), rented: { instance: id, state: awake ? "awake" : "asleep", project: p.id,
      size, made: now - 100_000, idle_since: now - 1_000, shop: awake, ...extra } })
  }
  const load = (busy: boolean, at = now) => ({ at, online: true, cores: 8, load1: busy ? 8 : 0, totalGb: 32, freeGb: busy ? 1 : 30, diskGb: 40 })
  const own = (busy = true, at = now) => save("server", { id: "husk", on: true, ssh: null, load: load(busy, at) })
  const scenario = async (id: string) => {
    for (const old of all("project")) { forgetWaiting(old.id); remove("project", old.id) }
    for (const kind of ["task", "quest", "server"] as const) for (const x of all(kind)) remove(kind, x.id)
    instances.clear(); paid.length = slept.length = 0; parts = []; wanted.clear()
    probe = "ok"; execMs = refuse = 0; browser = true
    // Longer than any memory of a failed model, so that no scenario profits from the one before.
    now += 40 * 60_000
    rent()
    p = project(id)
    own()
    await until(() => reach(p)?.ok)
    await tick(0)
  }
  const tick = async (advance = 2_000) => {
    now += advance
    const ac = new AbortController()
    const loop = runElastic({ tickMs: 1, lookMs: Infinity, agentWaitMs: 0, signal: ac.signal })
    ac.abort()
    await loop
    await until(() => !pending)
    await Bun.sleep(5)
    await until(() => !pending)
  }

  // An owned worker whose reading is late gets one bounded chance before a paid machine starts.
  await scenario("late-reading")
  machine("paid")
  let asked = now, ordered = -1
  const silentAt = now - 61_000
  own(false, silentAt)
  for (let n = 0; n < 20 && !paid.length; n++) { takeShop(p, "proof"); await tick(); if (paid.length) ordered = now - asked }
  console.log("Husk silent for a minute, test waiting, ms to paid order", ordered)
  check(ordered >= 16_000, "a late reading of an owned worker started a paid machine at once")
  check(ordered >= 0 && ordered <= 30_000, "an owned worker that stays silent held the queue without end")
  await scenario("late-return")
  machine("paid")
  own(false, now - 61_000)
  for (let n = 0; n < 3; n++) { takeShop(p, "proof"); await tick() }
  own(false)
  const back = takeShop(p, "proof")
  await tick()
  check(back?.server.id === "husk" && !paid.length, "a paid machine started although the owned worker answered again")
  console.log("Husk answers after 6 s, takes", back?.server.id ?? null, "orders", JSON.stringify(paid))
  back?.leave()

  // A workshop that is held for a release is not free for a test. It waited for as long as the place was held.
  await scenario("release-hold")
  machine("paid")
  const other = project("other-release")
  await until(() => reach(other)?.ok)
  own(false)
  const giveBack = expectRelease(other.id)
  for (let n = 0; n < 5 && !paid.length; n++) { own(false); check(!takeShop(p, "proof"), "a test took the place of a release"); await tick() }
  check(paid.join() === "wake paid", "a test behind a release asked for no other workshop")
  own(false)
  const release = takeReleaseShop(other, "release")
  check(release?.server.id === "husk", "the release lost its reserved owned workshop")
  console.log("Husk held for a release, orders", JSON.stringify(paid), "release takes", release?.server.id ?? null)
  release?.leave(); giveBack()
  // The only thing that waits is the release itself, and its place is free: nothing is bought.
  await scenario("own-release")
  machine("paid")
  own()
  const blocker = expectRelease(p.id)
  takeReleaseShop(p, "release")
  own(false)
  for (let n = 0; n < 2; n++) { own(false); await tick() }
  check(!paid.length, "a release with a reserved free workshop started a paid machine")
  const mineShop = takeReleaseShop(p, "release")
  check(mineShop?.server.id === "husk", "the release did not get its own workshop")
  mineShop?.leave(); blocker()

  // Claude refuses the request on one machine. Another machine on the same relay gets the same answer.
  // Husk has Claude too, but it is full.
  const can = (s: Server) => !s.rented || answers(s, claude) === true
  const wantClaude = async (ticks: number) => {
    for (let n = 0; n < ticks; n++) {
      own()
      for (const s of all("server")) if (s.rented?.state === "awake") save("server", { ...s, load: load(false) })
      place(p, undefined, claude, can)
      await tick()
    }
  }
  for (const [reply, most] of [["400", 0], ["529", 0], ["502", 0], ["timeout", 0], ["no-tool-call", 0], ["missing", 0], ["failed", 0], ["relay-full", 1]] as const) {
    await scenario("claude-" + reply)
    machine("paid", true)
    probe = reply
    await wantClaude(20)
    console.log(`Claude trial says ${reply} on an awake machine with room, further orders in 40 s`, paid.length)
    if (most) check(paid.length === most, `a full local relay should allow one spare, ordered ${paid.length}`)
    else check(paid.length <= most, `a failed Claude trial (${reply}) bought another machine`)
  }
  await scenario("claude-back")
  machine("paid", true)
  probe = "400"
  await wantClaude(3)
  probe = "ok"
  now += 31 * 60_000
  save("server", { ...get("server", "paid")!, rented: { ...get("server", "paid")!.rented!, idle_since: now } })
  await wantClaude(3)
  const again = place(p, undefined, claude, can)
  check("id" in again && again.id === "paid" && !paid.length, "a recovered Claude trial was not used on the machine that is awake")
  console.log("Claude answers after its retry time, work goes to", "id" in again ? again.id : again.full, "orders", JSON.stringify(paid))

  // A verified image has its browsers. The look at them runs beside the agent, so that tests begin with the first admission.
  const boot = async (use?: string, has = true) => {
    await scenario(use ? has ? "gold" : "gold-broken" : "plain")
    rent({}, use)
    browser = has
    execMs = 60
    const start = performance.now()
    let on = 0, shop = 0
    const seen = setInterval(() => { const s = all("server").find(s => s.rented); if (s?.on) on ||= performance.now(); if (s?.on && s.rented!.shop) shop ||= performance.now() }, 1)
    for (let n = 0; n < 4 && !paid.length; n++) { own(); takeShop(p, "proof"); await tick(n ? 2_000 : 0) }
    await until(() => on && (shop || !has))
    clearInterval(seen)
    return { machine: Math.round(on - start), ...(shop && { workshop: Math.round(shop - start), gap: Math.round(shop - on) }), calls: parts.filter(x => x !== "model").join() }
  }
  const gold = [await boot(image), await boot(image), await boot(image)]
  console.log("Verified image, 60 ms per command", JSON.stringify(gold))
  check(gold.every(x => x.gap !== undefined && x.gap <= 30), "a verified image kept tests waiting after it was ready")
  const broken = await boot(image, false)
  await until(() => !pending)
  check(!all("server").some(s => s.rented?.shop), "an image without its browsers became a workshop")
  console.log("Same image without its browsers, commands", broken.calls)

  // The task was saved before its machine slept. A start that the provider refuses changes nothing on that disk.
  const saved = "a".repeat(40)
  const parked = (asleep: number) => {
    const made = get("server", "disk")!.rented!.made
    save("quest", { id: "q", n: 7, project: p.id, title: "Saved", goal: "", state: "working", round: 1, at: now } as never)
    const run = { server: "disk", branch: "ichor/q7-1-abcde", thread: "th", started: made + 1, ended: made + 2, model: claude, link: "" }
    save("task", { id: "t", quest: "q", n: 1, title: "Build", brief: "", state: "waiting", run, tries: 1, after: [],
      parked: { from: "disk", thread: "th", branch: run.branch, verifyTerminal: true },
      sleepCopy: { thread: "th", branch: run.branch, server: "disk", made, asleep, commit: saved } } as never)
    return () => sleepingCopy(p, get("task", "t") as never)
  }
  for (const status of [422, 500]) {
    await scenario("refused-" + status)
    const disk = machine("disk", false, { sleepCycle: "cycle", sleepProof: ["proof"] })
    const copy = parked(disk.rented!.idle_since!)
    assert.equal(copy(), saved)
    refuse = status
    wanted.add("disk")
    await tick()
    await until(() => get("server", "disk")?.rented?.state === "asleep")
    const kept = get("server", "disk")!.rented!
    console.log(`Start refused with ${status}, saved copy usable`, copy() === saved, "sleep evidence kept", kept.sleepCycle === "cycle")
    if (status === 422) check(copy() === saved && kept.sleepCycle === "cycle" && !slept.length, "a refused start threw away the verified copy of a sleeping machine")
    else check(copy() === undefined, "an uncertain start left an old copy trusted")
  }

  // It fell asleep before its work was saved, on the image and size in use. Nobody could reach it and each queue made another machine.
  await scenario("stranded")
  const why = "It is kept: it fell asleep before its work was saved."
  machine("disk", false, { why })
  const offer = rentalRecovery(get("server", "disk")!)
  check(offer?.mode === "backup", "an unsaved disk on the current image had no recovery")
  if (offer) {
    await controlRental("disk", "wake", offer)
    await until(() => slept.length)
    await until(() => get("server", "disk")?.rented?.state === "asleep")
    const s = get("server", "disk")!
    check(!s.on && !s.rented!.why && !parts.includes("setup") && !parts.includes("agent"), "the backup admitted work or was not recorded")
    await assert.rejects(controlRental("disk", "wake", offer), /changed/, "A used offer woke the disk again")
    await tick(5_000)
    paid.length = 0
    for (let n = 0; n < 5 && !paid.length; n++) { own(); place(p, undefined, "codex/x"); await tick() }
  }
  console.log("Unsaved disk on the current image, offer", offer?.mode ?? null, "next queue orders", JSON.stringify(paid))
  check(paid.join() === "wake disk", "the saved disk was not used again")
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
