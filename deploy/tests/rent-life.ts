/**
 * The life of a rented machine through the real loop, against a made-up Agent 37 and GitHub: it is made only for a workspace
 * whose repository the key can write to, works for no other one and only with agents it has, sleeps, wakes, and is deleted.
 * Also the price of the dear kinds, the memory that an account may use at once, and the count of money when an answer is late.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setupReply } from "../rent-handshake-fixture.ts"

const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }
type Made = { id: string; status: string; type: string; metadata: Record<string, string>; resources: { cpu: number; memory: number; disk: number } }
const instances: Made[] = []
const billing = { balance_usd: 25, past_due: false, memory_limit_gb: 36 }
const did: string[] = [], bodies: Record<string, any>[] = []
const LONG = Buffer.from("äöü€ long output\n".repeat(60_000))
let blockBackup = false, rejectStart = false
let fault = "", probes = 0, activations = 0, changedTarget = false, foreignRequests = 0
let walletGate: Promise<void> | undefined, walletCalls = 0
let gate: Promise<void> | undefined, githubTries = 0, keyDead = true

const away = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(r) {
    const u = new URL(r.url)
    if (u.pathname.includes("/instances/foreign")) foreignRequests++
    if (u.pathname.endsWith("/info/refs")) {
      githubTries++
      if (u.searchParams.get("service") !== "git-receive-pack") return new Response("read only", { status: 200 })
      if (keyDead) return new Response("Bad credentials", { status: 401 })
      // A public repository: anybody reads it, this key does not write there.
      return new Response("", { status: u.pathname.startsWith("/mine/") ? 200 : 403 })
    }
    if (u.pathname.endsWith("/exec")) {
      const b = await r.json() as { command: string; user?: string }
      if (b.user === "root") did.push("root")
      const setup = setupReply(b.command)
      if (setup) {
        let stdout = setup
        if (setup.startsWith("@ichor-setup")) {
          activations++
          did.push("setup")
          if (fault === "missing-ready") stdout = ""
        } else {
          probes++
          if (fault === "missing") stdout = ""
          if (fault === "stale") stdout = setup.replace(/[0-9a-f-]{36}/, crypto.randomUUID())
          if (fault === "duplicate") stdout += setup
          if (fault === "wrong-version") stdout = setup.replace("tools 1", "tools 2")
          if (fault === "wrong-workspace") changedTarget = true
        }
        return Response.json({ exit_code: 0, stdout, stderr: "" })
      }
      // One that says more than Agent 37 lets through at once: it is fetched in parts.
      const inner = Buffer.from(b.command.match(/printf %s '([^']+)' \| base64 -d > \$d\/s/)?.[1] ?? "", "base64").toString(), mark = b.command.match(/@long-[0-9a-f-]+/)?.[0]
      if (inner.includes(".ichor/setup.lock") || inner.includes("/agent/install") || inner.includes(".ichor/skills.json")) did.push("setup")
      if (inner.includes("@recovery-t3")) did.push("inspect")
      if (inner.includes("/agent/install")) did.push("agent")
      if (blockBackup && inner.includes("PARK_TOKEN")) return Response.json({ exit_code: 0, stdout: "@no task: check failed\n@done\n", stderr: "" })
      if (inner.includes("LONG")) return Response.json({ exit_code: 0, stdout: `${mark} ${LONG.length} /tmp/ichor-1234567890/o\n`, stderr: "" })
      const part = b.command.match(/^tail -c \+(\d+) \/tmp\/ichor-1234567890\/o \| head -c (\d+)/)
      if (part) return Response.json({ exit_code: 0, stdout: LONG.subarray(+part[1]! - 1, +part[1]! - 1 + +part[2]!).toString("base64"), stderr: "" })
      return Response.json({ exit_code: 0, stdout: "@recovery-t3\n@load 0.1 8 0 100 1 200\n@mem 30000000 32000000\n@disk 40000000\n@t3 200\n@done\n", stderr: "" })
    }
    const [, , , id, what] = u.pathname.split("/")
    if (u.pathname === "/v1/billing") {
      walletCalls++
      await walletGate
      return Response.json(billing)
    }
    // The image has a test of its own (rent-image.ts). Here none can be built, and machines come from the plain one.
    if (u.pathname.startsWith("/v1/template-builds")) return Response.json({ error: "not_found" }, { status: 404 })
    if (u.pathname === "/v1/usage") return Response.json({ instances: [] })
    if (r.method === "GET") return Response.json({ data: changedTarget
      ? instances.map(i => ({ ...i, metadata: { ...i.metadata, project: "elsewhere" } })) : instances })
    if (r.method === "POST" && !id) {
      const b = await r.json() as Record<string, any>
      bodies.push(b); did.push("create")
      if (b.metadata.project === "mismatch") {
        const foreign = { id: "foreign", status: "running", type: b.type, metadata: { ichor: "another-installation" }, resources: b.resources }
        instances.push(foreign)
        return Response.json(foreign)
      }
      await gate
      const made: Made = { id: `i${instances.length}${bodies.length}`, status: "running", type: b.type, metadata: b.metadata, resources: b.resources }
      instances.push(made)
      return Response.json(made)
    }
    const i = instances.find(x => x.id === id)
    if (!i) return Response.json({ error: "not_found" }, { status: 404 })
    did.push(r.method === "DELETE" ? "delete" : what!)
    if (what === "start" && rejectStart) {
      rejectStart = false
      return Response.json({ error: "refused" }, { status: 400 })
    }
    if (r.method === "DELETE") instances.splice(instances.indexOf(i), 1)
    else i.status = what === "sleep" ? "sleeping" : "running"
    return Response.json(i)
  },
})

const tmp = mkdtempSync(join(tmpdir(), "ichor-rent-life-")), ac = new AbortController()
let code = 0
try {
  const at = `http://127.0.0.1:${away.port}`
  Object.assign(process.env, { ICHOR_HOME: tmp, ICHOR_ORIGIN: "https://ichor.example.test", AGENT37_URL: `${at}/v1`, AGENT37_EXEC_URL: `${at}/x`, AGENT37_KEY: "k", MODEL_URL: at, MODEL_KEY: "m", GITHUB_TOKEN: "g", ICHOR_GITHUB_URL: at })
  const store = await import("../../src/store.ts")
  const servers = await import("../../src/servers.ts")
  const elastic = await import("../../src/elastic.ts")
  const { hourly } = await import("../../src/rent-sizes.ts")
  await store.openStore()

  // The prices of agent37.com/docs/agents-api/billing.md, for a month awake.
  const month = (type: "default" | "performance", cpu: number, memory_gb: number, disk_gb: number) => +(hourly({ type, cpu, memory_gb, disk_gb }) * 730).toFixed(2)
  need(month("default", 2, 4, 4) === 4.72 && month("default", 4, 8, 6) === 9.28 && month("default", 4, 32, 24) === 27.52, "The price of a usual machine is wrong.")
  need(month("performance", 8, 32, 100) === 123.2, "A performance machine does not count four times its cores and memory.")

  const models = { god: "", leader: "", party: "", judge: "", helper: "" }
  const project = (id: string, owner: string) => store.save("project", { id, name: id, url: `https://github.com/${owner}/${id}`, branch: "main", rule: "any", servers: [], push: "ask", models })
  const mine = project("a", "mine"), other = project("b", "mine"), theirs = project("c", "public")
  const own = () => store.save("server", { id: "own", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 1, load1: 4, freeGb: 1, totalGb: 8, diskGb: 50 } })
  own()
  const rent = (x: Partial<typeof elastic.defaults> = {}) => store.save("settings", { ...store.get("settings", "main"), id: "main", rent: { ...elastic.defaults, on: true, day_usd: 5, type: "performance", cpu: 8, memory_gb: 32, disk_gb: 40, ...x } })
  const state = () => store.get("settings", "main")?.rent_state
  const rented = () => store.all("server").filter(s => s.rented)
  let asks: (() => unknown)[] = []
  const roomy = () => store.save("server", { id: "own", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 8, load1: 1, freeGb: 20, totalGb: 32, diskGb: 50 } })
  let available = false
  const keep = setInterval(() => { if (available) roomy(); else own(); for (const f of asks) f() }, 20)
  const until = async (what: string, ok: () => unknown, ms = 6_000) => { for (let end = Date.now() + ms, late = 0; !ok(); await Bun.sleep(10)) if (Date.now() > end && ++late > 100) throw new Error(`${what} ${JSON.stringify({ did, state: state(), rented: rented() })}`) }

  rent()
  const loop = elastic.runElastic({ tickMs: 10, patienceMs: 30, retryMs: 100, lookMs: 60, settleMs: 0, shopMs: 50, signal: ac.signal })

  // A key that GitHub does not know is said at once and to the owner, also when nothing waits.
  await until("A dead key is not said at once.", () => state()?.why?.includes("does not know Ichor's key any more"))
  need(state()?.owner === true, "A dead key does not ask for the owner.")
  need(!did.includes("create"), "A machine is made with a dead key.")
  keyDead = false
  process.env.GITHUB_TOKEN = "g2"
  await until("A new key does not clear it.", () => !state()?.why)

  // A repository that everybody can read and the key cannot write to gets no machine.
  asks = [() => servers.place(theirs)]
  await until("GitHub is not asked before a machine is made.", () => githubTries > 0)
  await Bun.sleep(300)
  need(!did.includes("create"), "A machine is made for a repository that the key cannot write to.")
  need(state()?.why?.startsWith("c: Ichor's key for GitHub works, but it may not write to public/c") && !state()?.owner, `Too few rights are not said: ${JSON.stringify(state())}`)

  // An agent that no rented machine has is no reason to rent one.
  asks = [() => servers.place(mine, undefined, "antigravity/x")]
  await Bun.sleep(300)
  need(!did.includes("create"), "A machine is made for an agent that it does not have.")

  // The account poll can hold just one billing call. A second simultaneous call is the launch check.
  const pauseBilling = async (ask: () => void) => {
    let release = () => {}
    walletGate = new Promise<void>(resolve => { release = resolve })
    const before = walletCalls
    ask()
    await until("No launch reached its wallet check.", () => walletCalls >= before + 2)
    return () => { walletGate = undefined; release() }
  }
  const paidCalls = () => did.filter(x => x === "start" || x === "create").length
  asks = []
  const releaseCreate = await pauseBilling(() => servers.place(mine, undefined, "claudeAgent/x"))
  available = true
  roomy()
  releaseCreate()
  await Bun.sleep(180)
  need(!paidCalls(), "A stale worker miss created a rental after owned capacity returned during billing.")
  servers.forgetWaiting(mine.id)
  available = false
  own()

  // The answer to the making is late, and its money counts meanwhile.
  let open = () => {}
  gate = new Promise(r => { open = r })
  asks = [() => servers.place(mine, undefined, "claudeAgent/x")]
  await until("No machine is made for work that waits.", () => did.includes("create"))
  asks.push(() => servers.place(mine, undefined, "codex/x"))
  await Bun.sleep(150)
  need(paidCalls() === 1, "Concurrent requests duplicated a pending create.")
  const before = state()?.day_usd ?? 0
  store.save("settings", { ...store.get("settings", "main")!, rent: { ...store.get("settings", "main")!.rent, day_usd: 6 } })
  await until("A machine that is being made costs nothing in the count.", () => (state()?.day_usd ?? 0) > before, 65_000)
  open(); gate = undefined
  await until("The machine does not get ready.", () => rented()[0]?.rented?.state === "awake" && rented()[0]?.on)
  need(bodies[0]!.type === "performance" && bodies[0]!.resources.memory === 32 && bodies[0]!.metadata.project === "a", `The wrong machine is ordered: ${JSON.stringify(bodies[0])}`)

  billing.memory_limit_gb = 80
  await Bun.sleep(180)
  need(paidCalls() === 1, "Another rental started before the first load reading.")
  const one = () => store.get("server", rented()[0]!.id)!
  const load = () => store.show("server", { ...one(), load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 30, totalGb: 32, diskGb: 40 } })
  asks = []
  load()
  await Bun.sleep(180)
  need(paidCalls() === 1, "Unclaimed requests duplicated an awake worker with room.")
  billing.memory_limit_gb = 36
  const placed = (p: typeof mine, model?: string) => { const s = servers.place(p, undefined, model); return "full" in s ? undefined : s.id }
  need(placed(mine, "claudeAgent/x") === one().id && placed(mine, "opencode/cliproxy/opencode-go/deepseek-v4.1-flash") === one().id, "Work of its workspace does not go to the machine.")
  need(!placed(mine, "antigravity/x"), "An agent that the machine does not have is sent there.")
  need(!placed(other, "claudeAgent/x") && !placed(theirs), "Another workspace gets the machine.")

  // Two of this size are more memory than the account may use at once.
  asks = [() => servers.place(other, undefined, "claudeAgent/x")]
  await until("The memory limit of the account is not said.", () => state()?.why?.includes("36 GB of memory awake at once"))
  need(did.filter(x => x === "create").length === 1, "A second machine is ordered above the memory limit.")

  asks = []
  servers.forgetWaiting("b")
  rent({ idle_min: 0.001 })
  await until("An idle machine does not sleep.", () => one().rented!.state === "asleep")
  await until("It sleeps only in Ichor's own list.", () => instances[0]!.status === "sleeping")

  rent()
  const shop = await import("../../src/shop.ts")
  available = true
  roomy()
  const heldForBilling = shop.takeShop(mine, "held during billing", "own")!
  const releaseWake = await pauseBilling(() => shop.takeShop(mine, "waiting during billing"))
  heldForBilling.leave()
  releaseWake()
  await Bun.sleep(180)
  need(paidCalls() === 1, "A stale workshop miss woke a sleeper after an owned workshop reopened.")
  const resumed = shop.takeShop(mine, "waiting during billing")
  need(resumed?.server.id === "own", "The waiting workshop job could not resume at home.")
  resumed!.leave()
  available = false
  own()

  // A restart loses the in-memory lock, but retains an order whose provider reply is unknown.
  billing.memory_limit_gb = 80
  store.save("server", { id: "pending", ssh: null, on: false, rented: { ...one().rented!, instance: "", state: "making", made: Date.now() } })
  asks = [() => servers.place(mine, undefined, "claudeAgent/x")]
  await Bun.sleep(200)
  need(paidCalls() === 1, "A pending order after restart did not hold back a second wake.")
  rejectStart = true
  store.remove("server", "pending")
  await until("The sleeping machine is not woken after a refusal.", () => one().rented!.state === "awake" && one().on)
  need(did.filter(x => x === "create").length === 1 && paidCalls() === 3, "Expected one refused wake and one successful retry on the same disk.")
  billing.memory_limit_gb = 36
  console.log("One create through concurrent misses, zero stale launches, one refused wake and one retry.")

  asks = []
  servers.forgetWaiting("a")
  rent({ idle_min: 0.001, delete_days: 0 })
  await until("The machine is not deleted.", () => !rented().length && !instances.length)

  // A test that waits for a workshop gets a machine as one more, though agents find room at home.
  clearInterval(keep)
  roomy()
  rent({ idle_min: 0.001 })
  const mine_ = shop.takeShop(mine, "the first test")!
  need(mine_.server.id === "own", "The first test does not run at home.")
  let second: ReturnType<typeof shop.takeShop>
  const ask = setInterval(() => { roomy(); if (rented()[0]?.rented?.state === "awake" && rented()[0]!.on) load(); second ??= shop.takeShop(mine, "the second test") }, 20)
  await until("No machine is made for a test that waits.", () => second)
  need(second!.server.rented?.project === "a", "The second test runs somewhere else.")
  await Bun.sleep(300)
  need(one().rented!.state === "awake", "The machine falls asleep in the middle of a test.")
  const { exec } = await import("../../src/agent37.ts")
  const long = await exec(one().rented!.instance, "echo LONG")
  need(long.ok && long.out === LONG.toString(), `Long output does not come back whole: ${long.out.length} of ${LONG.toString().length}`)
  rent({ idle_min: 30 })
  await elastic.controlRental(one().id, "sleep")
  await Bun.sleep(100)
  need(!one().on && one().rented!.state === "awake", "Sleep interrupted a running test or admitted more work.")
  clearInterval(ask)
  second!.leave(); mine_.leave()
  await until("It does not sleep after the test.", () => one().rented!.state === "asleep")
  await until("The provider did not sleep.", () => instances[0]?.status === "sleeping")
  await Bun.sleep(100)
  const starts = () => did.filter(x => x === "start").length
  const beforeWake = starts()
  for (const off of [true, false]) {
    rent({ on: !off })
    billing.past_due = !off
    const reason = await elastic.controlRental(one().id, "wake").then(() => "", e => e.message)
    need(reason.includes(off ? "off" : "past due") && starts() === beforeWake, `Wake ignored a limit: ${reason}`)
  }
  billing.past_due = false
  await elastic.controlRental(one().id, "wake")
  await until("Manual wake did not start the machine.", () => one().rented!.state === "awake" && one().on)
  need(starts() === beforeWake + 1, "Manual wake started more than one machine.")
  await elastic.controlRental(one().id, "sleep")
  await until("Manual sleep ignored.", () => one().rented!.state === "asleep")
  console.log("Sleep waited for active work. Wake obeyed off and past due. One manual start.")
  // No credential on a missing, replayed, duplicate or unsupported receipt or changed worker identity.
  for (const kind of ["missing", "stale", "duplicate", "wrong-version", "wrong-workspace", "missing-ready"]) {
    await until("The provider did not sleep before a setup check.", () => instances[0]?.status === "sleeping")
    await Bun.sleep(100)
    const before = { probes, activations, calls: did.length }
    fault = kind
    await elastic.controlRental(one().id, "wake")
    await until(`Invalid setup was accepted: ${kind}`, () => probes > before.probes && one().rented!.state === "asleep")
    fault = ""; changedTarget = false
    need(activations === before.activations + Number(kind === "missing-ready"), `Unexpected credential delivery: ${kind}`)
    need(!one().on && !did.slice(before.calls).includes("agent"), `An unverified machine received a join code: ${kind}`)
  }
  console.log("Setup rejected absent, stale, duplicate and unknown receipts, workspace drift and missing activation confirmation.")
  // A protected disk can predate the current size or image. Retry its save without offering it work.
  await until("The provider did not sleep before recovery.", () => instances[0]?.status === "sleeping")
  await Bun.sleep(100)
  const protectedDisk = one()
  store.save("server", { ...protectedDisk, rented: { ...protectedDisk.rented!, why: "It is kept: possible key" } })
  rent({ cpu: 4, memory_gb: 16 })
  const recoveryStart = starts()
  const beforeRecovery = did.length
  blockBackup = true
  await elastic.controlRental(protectedDisk.id, "wake")
  await until("Failed backup lost the warning.", () => starts() > recoveryStart && one().rented!.state === "asleep" && one().rented!.why?.includes("check failed"))
  await Bun.sleep(100)
  blockBackup = false
  await elastic.controlRental(protectedDisk.id, "wake")
  await until("Recovery did not save and sleep.", () => starts() > recoveryStart && one().rented!.state === "asleep" && !one().rented!.why)
  await Bun.sleep(150)
  need(one().rented!.recovered && !one().on && instances[0]?.status === "sleeping", "Recovery offered work or removed the disk.")
  need(starts() === recoveryStart + 2 && !did.slice(beforeRecovery).some(x => x === "setup" || x === "create"),
    "Backup-only recovery ran setup, synchronized skills or requested extra capacity.")
  console.log("Protected outdated disk saved and asleep. No replacement or deletion.")
  // The original disk has an older image but still holds the checkout of a timed-out builder.
  rent()
  const oldImages = store.get("settings", "main")!.rent_images
  store.save("settings", { ...store.get("settings", "main")!, rent_images: { shared: { use: "newer" } } })
  const wakeProblem = () => elastic.controlRental(protectedDisk.id, "wake").then(() => "", e => String(e))
  need((await wakeProblem()).includes("no longer matches"), "An old image without parked work could wake.")
  store.save("quest", { id: "old", n: 45, project: mine.id, title: "Old checkout", goal: "", state: "working", round: 1, at: Date.now() } as never)
  const prior = { server: protectedDisk.id, branch: "ichor/q45-1-abcde", thread: "prior", started: Date.now(), ended: Date.now(), model: "codex/x", link: "" }
  const waiting = { id: "old-1", quest: "old", n: 1, title: "Builder", brief: "", state: "waiting", run: prior, tries: 1, after: [],
    parked: { from: prior.server, thread: prior.thread, branch: prior.branch, verifyTerminal: true } }
  store.save("task", { ...waiting, parked: { ...waiting.parked, thread: "another" } } as never)
  need((await wakeProblem()).includes("no longer matches"), "A mismatched checkout allowed recovery.")
  store.save("task", waiting as never)
  rent({ disk_gb: 80 })
  need((await wakeProblem()).includes("no longer matches"), "A disk size change allowed recovery.")
  rent()
  billing.past_due = true
  need((await wakeProblem()).includes("past due"), "A recovery wake skipped the wallet check.")
  billing.past_due = false
  let pending!: Promise<string>
  const release = await pauseBilling(() => { pending = wakeProblem() })
  store.save("task", { ...waiting, state: "done" } as never)
  release()
  need((await pending).includes("no longer matches"), "Parked work resolved during billing still allowed recovery.")
  store.save("task", waiting as never)
  const beforeInspect = did.length
  await elastic.controlRental(prior.server, "wake")
  await until("The recovery agent did not start.", () => one().rented!.state === "awake" && one().rented!.drain)
  await Bun.sleep(120)
  need(!one().on && one().rented!.drain && !one().rented!.shop && !one().rented!.answers && starts() === recoveryStart + 3,
    "A recovery-only machine accepted work or slept immediately.")
  need(did.slice(beforeInspect).join() === "start,inspect,setup,agent", "Unexpected recovery setup: " + did.slice(beforeInspect))
  const { recoveryPass } = await import("../../src/parked-rental.ts")
  const { relay } = await import("../../src/relay.ts")
  const inspecting = one(), pass = recoveryPass(inspecting, mine.id)!
  need(pass?.token && recoveryPass(inspecting, mine.id)?.token === pass.token && !recoveryPass(inspecting, other.id),
    "Verified pickups did not share one workspace-scoped pass.")
  const allowed = async (path: string) => {
    const url = new URL(path, pass.origin)
    const authorization = path.startsWith("/relay/git") ? "Basic " + btoa("x:" + pass.token) : "Bearer " + pass.token
    const response = await relay(new Request(url, { headers: { authorization } }), url, "local", () => {})
    await response.text()
    return response.status
  }
  const upload = "/relay/git/mine/a/info/refs?service=git-receive-pack"
  need(await allowed(upload) === 200 && await allowed("/relay/git/mine/b/info/refs?service=git-receive-pack") === 403 &&
    await allowed("/relay/git/mine/a/info/refs?service=git-upload-pack") === 403 && await allowed("/relay/model/v1/models") === 401,
    "Recovery needs only permission to park this workspace's files.")
  store.save("server", { ...one(), rented: { ...one().rented!, recoveryUntil: Date.now() - 1 } })
  await until("The recovery window never expired.", () => instances[0]?.status === "sleeping")
  await Bun.sleep(100)
  need(!recoveryPass(inspecting, mine.id) && await allowed(upload) === 403, "The recovery pass outlived this wake.")
  store.save("task", { ...waiting, workerStart: { server: prior.server }, parked: { branch: prior.branch, thread: prior.thread } } as never)
  await elastic.controlRental(prior.server, "wake")
  await until("The legacy launch could not be inspected.", () => one().rented!.state === "awake" && one().rented!.drain)
  store.remove("task", waiting.id)
  await until("Resolved work did not return to sleep.", () => instances[0]?.status === "sleeping")
  await Bun.sleep(100)
  need(one().rented!.recovered && !one().on && !one().rented!.drain && !one().rented!.recoveryUntil, "Recovery state leaked after sleep.")
  console.log("Older image recovered parked work only. Wallet and checkout rechecked. Expiry and resolution both slept.")
  store.remove("quest", "old")
  store.save("settings", { ...store.get("settings", "main")!, rent_images: oldImages })
  store.save("server", protectedDisk)
  // Another size: the one that sleeps is ended, so that the next one has it.
  rent({ idle_min: 5, cpu: 4, memory_gb: 16 })
  await until("A sleeping machine of another size stays.", () => !rented().length && !instances.length)
  const before2 = did.length
  await Bun.sleep(400)
  need(!did.slice(before2).includes("start"), "It is woken although no test waits any more.")
  // Confirmed work ahead can wake a sleeper, but cannot order speculative new hardware.
  rent({ adaptive: true, idle_min: 10, wait_s: 5 })
  roomy()
  const miss = servers.place(mine, "upcoming", "codex/compatible", () => false)
  need("full" in miss && miss.cause === "room", "A local model gap blocked the compatible rental.")
  await until("A supported model did not get a rental.", () => rented().some(s => s.rented?.state === "awake"))
  servers.forgetWaiting("a")
  load()
  const paid = servers.place(mine, "upcoming", "codex/compatible", s => !!s.rented)
  need("id" in paid && paid.id === one().id, "Ignored an already paid compatible server.")
  const local = servers.place(mine, "upcoming", "codex/compatible", () => true)
  need("id" in local && local.id === "own", "An awake rental displaced an eligible owned worker.")
  await elastic.controlRental(one().id, "sleep")
  await until("The sleeper was not saved.", () => instances[0]?.status === "sleeping")
  const beforeForecast = starts()
  store.save("quest", { id: "upcoming", n: 1, project: mine.id, title: "Upcoming checks", goal: "", state: "working", round: 1, at: Date.now() } as never)
  for (const n of [1,2]) store.save("task", { id: "t" + n, quest: "upcoming", n, title: "test", brief: "", state: "running", run: { server: "own", thread: "t" + n, link: "", started: Date.now(), model: "codex/x" }, after: [], tries: 1, prove: [{run:"test"}] })
  await Bun.sleep(150)
  need(starts() === beforeForecast, "Woke with a local workshop free.")
  const firstBurst = shop.takeShop(mine, "first burst", "own")!
  const releaseForecast = await pauseBilling(() => {})
  firstBurst.leave()
  releaseForecast()
  await Bun.sleep(180)
  need(starts() === beforeForecast, "Forecast survived an open workshop during billing.")
  const held = shop.takeShop(mine, "busy", "own")!
  await until("Tests ahead did not warm a machine.", () => one().rented!.state === "awake", 8_000)
  need(starts() === beforeForecast + 1 && instances.length === 1, "Speculation created new hardware.")
  held.leave()
  store.save("quest", { ...store.get("quest", "upcoming")!, state: "delivered" })
  await until("Warm server never went idle.", () => one().rented?.idle_since)
  own()
  servers.place(other, "new", "codex/x")
  await until("A genuine shortage did not reach the account limit.", () => state()?.why?.includes("36 GB of memory awake at once"))
  roomy()
  const donor = one()
  store.save("server", { ...donor, rented: { ...donor.rented!, idle_since: Date.now() - 35_000 } })
  await Bun.sleep(180)
  need(one().on && one().rented!.state === "awake" && instances.length === 1, "Returned capacity still forced an idle donor to sleep.")
  own()
  const askOther = setInterval(() => { own(); servers.place(other, "new", "codex/x") }, 20)
  await until("No idle memory released for another workspace.", () => rented().some(s => s.rented?.project === other.id && s.rented.state === "awake"))
  clearInterval(askOther)
  need(store.get("server", donor.id)?.rented?.state === "asleep" && store.get("server", donor.id)?.rented?.project === mine.id, "A borrowed disk crossed workspaces.")
  console.log("Model gap routed. Owned capacity preferred. Upcoming tests woke one sleeper. Idle memory released across workspaces with separate disks.")
  billing.memory_limit_gb = 200
  const mismatch = project("mismatch", "mine")
  own()
  const askMismatch = setInterval(() => { own(); servers.place(mismatch, "wrong", "codex/x") }, 20)
  await until("Unexpected provider identity was not rejected.", () =>
    store.get("settings", "main")?.rents?.[mismatch.id]?.state?.why?.includes("order did not match"))
  clearInterval(askMismatch)
  need(foreignRequests === 0 && instances.some(i => i.id === "foreign"), "Setup or cleanup contacted a machine belonging to another installation.")
  console.log("A foreign create reply received no provisioning, credentials or deletion.")
  ac.abort()
  await loop
  console.log(`The life of a rented machine works: ${did.join(", ")}.`)
} catch (e) {
  console.error(e)
  code = 1
} finally {
  away.stop(true)
  rmSync(tmp, { recursive: true, force: true })
  process.exit(code)
}
