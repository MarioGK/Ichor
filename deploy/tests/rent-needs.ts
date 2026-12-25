/**
 * Tests rented-machine barring through the real elastic() loop against a made-up Agent 37 HTTP server:
 * - Low balance (< 1 day of a machine) with no running machine -> rent_state.owner:true, low-balance moneyTitle,
 *   openNeeds() money need, one push notification, and stable `since` across refreshes.
 * - Month limit crossed while asking for a machine (0 awake machines so spending does not grow on its own) ->
 *   rent_state.owner:true, monthly-limit moneyTitle, openNeeds() money need, and one push notification.
 * - Day limit crossed while asking for a machine -> rent_state.owner:false, zero money needs, zero pushes.
 * - Waking a sleeping machine with low balance -> barred with owner:true without calling /start.
 * - Topping up the wallet clears the barred state on the next billing refresh.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }
const eq = <T>(actual: T, expected: T, what: string) => {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

// --- Made-up Agent 37 API ---
let billing = { balance_usd: 0, past_due: false }
let instances: { id: string; status: string; metadata?: Record<string, string>; resources?: { cpu: number; memory: number; disk: number } }[] = []
let createCalls = 0
let startCalls = 0
let billingCalls = 0

const a37Server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const u = new URL(req.url)
    // The made-up GitHub: the key may write here.
    if (u.pathname === "/owner/ichor.git/info/refs") return new Response("ok")
    if (req.headers.get("authorization") !== "Bearer test-agent37-key") {
      return Response.json({ error: "unauthorized" }, { status: 401 })
    }
    if (req.method === "GET" && u.pathname === "/v1/instances") {
      return Response.json({ data: instances })
    }
    if (req.method === "GET" && u.pathname === "/v1/billing") {
      billingCalls++
      return Response.json(billing)
    }
    if (req.method === "GET" && u.pathname === "/v1/usage") {
      return Response.json({ instances: [] })
    }
    if (req.method === "POST" && u.pathname === "/v1/instances") {
      createCalls++
      return Response.json({ error: { code: "should_not_create", message: "barred machine should not be created" } }, { status: 400 })
    }
    if (req.method === "POST" && u.pathname.endsWith("/start")) {
      startCalls++
      return Response.json({ error: { code: "should_not_start", message: "barred machine should not be started" } }, { status: 400 })
    }
    return Response.json({ error: "not_found" }, { status: 404 })
  },
})

const tmp = mkdtempSync(join(tmpdir(), "ichor-rent-needs-"))
const ac = new AbortController()
let exitCode = 0

try {
  process.env.ICHOR_HOME = tmp
  process.env.ICHOR_OWNER = "owner@example.com"
  process.env.ICHOR_ORIGIN = "https://ichor.example.test"
  process.env.AGENT37_URL = `http://127.0.0.1:${a37Server.port}/v1`
  process.env.AGENT37_KEY = "test-agent37-key"
  process.env.ICHOR_GITHUB_URL = `http://127.0.0.1:${a37Server.port}`
  process.env.MODEL_URL = "http://127.0.0.1:1/v1"
  process.env.MODEL_KEY = "test-model-key"
  process.env.GITHUB_TOKEN = "test-gh-token"

  const auth = await import("../../src/auth.ts")
  const store = await import("../../src/store.ts")
  const servers = await import("../../src/servers.ts")
  const needs = await import("../../src/needs.ts")
  const push = await import("../../src/push.ts")
  const elastic = await import("../../src/elastic.ts")

  await store.openStore()

  // Seed owner, project, waiting quest (no own servers with room), and one owner push device.
  let clock = Date.UTC(2026, 6, 15, 12, 0, 0)
  const owner = store.save("user", { id: "owner", name: "Owner", email: "owner@example.com", role: "owner", at: clock })
  const project = store.save("project", {
    id: "p1", name: "Ichor", url: "https://github.com/owner/ichor", branch: "main",
    rule: "any", servers: [], push: "ask",
    models: { god: "a/m1", leader: "a/m1", party: "a/m1", judge: "a/m1", helper: "a/m1" },
  })
  // One offline own server so place() reports cause "room" and registers project as wanting().
  store.save("server", {
    id: "own-busy", ssh: null, on: true,
    load: { at: Date.now(), online: true, cores: 1, load1: 4, freeGb: 1, totalGb: 8, diskGb: 50 },
  })
  const waitingQuest = store.save("quest", {
    id: "q-wait", n: 1, project: project.id, title: "Need a machine", goal: "g", state: "working", round: 1, at: clock,
    events: [{ at: clock, what: "posted" }, { at: clock, what: "waits", cause: "room" }],
  })

  // Subscribe one v2 owner device for end-to-end push verification.
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))
  const sec = crypto.getRandomValues(new Uint8Array(16))
  const key = readFileSync(join(tmp, "key"), "utf8").trim()
  const tok = `tok-rent-${Math.random()}`
  const hash = auth.sha(tok)
  auth.db.run("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)", [hash, owner.id, owner.email, `key:${auth.sha(key).slice(0, 16)}`, Date.now() + 86_400_000])
  const me = auth.live(hash)!
  await push.start(false, () => clock)
  const ep = "https://fcm.googleapis.com/fcm/send/rent-owner"
  await push.subscribe(me, {
    endpoint: ep,
    p256dh: Buffer.from(pub).toString("base64url"),
    auth: Buffer.from(sec).toString("base64url"),
    tz: "UTC",
    v: 2,
  }, clock)

  type Sent = { title: string; body: string; url: string; close?: true }
  const sent: Sent[] = []
  const recordSend: Parameters<typeof push.flushOnce>[1] = async (_sub, payload) => {
    sent.push(JSON.parse(String(payload)) as Sent)
    return 201
  }

  const saveRent = (over: Partial<typeof elastic.defaults> = {}) => {
    const cur = store.get("settings", "main")
    store.save("settings", {
      ...cur,
      id: "main",
      rent: { ...elastic.defaults, on: true, most: 2, day_usd: 1, month_usd: 10, ...over },
    })
  }

  saveRent()

  // Keep wanting() fresh while the loop waits its patience window (just like the real engine).
  const keepWanting = setInterval(() => {
    const q = store.get("quest", waitingQuest.id)
    if (q?.state === "working") servers.place(project, q.id)
  }, 20)
  servers.place(project, waitingQuest.id)

  const runElastic = (elastic as Record<string, unknown>).runElastic as
    | ((opts: { tickMs?: number; patienceMs?: number; retryMs?: number; lookMs?: number; signal?: AbortSignal }) => Promise<void>)
    | undefined
  const fastLoop = typeof runElastic === "function"
  const loopDone = fastLoop
    ? runElastic({ tickMs: 25, patienceMs: 50, retryMs: 250, lookMs: 140, signal: ac.signal })
    : (() => { void elastic.elastic(); return Promise.resolve() })()

  async function waitFor(what: string, pred: () => boolean, ms = fastLoop ? 3_000 : 20_000) {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (pred()) return
      await Bun.sleep(25)
    }
    const rs = store.get("settings", "main")?.rent_state
    throw new Error(`Timed out waiting for ${what}. rent_state=${JSON.stringify(rs)}`)
  }

  const currentMoneyNeeds = () => needs.openNeeds({
    quests: store.all("quest"),
    tasks: store.all("task"),
    messages: store.all("message"),
    projects: store.all("project"),
    users: store.all("user"),
    settings: store.get("settings", "main"),
  }).filter(n => n.kind === "money")

  try {
    // 1. Low balance (< 1 day) with 0 machines -> owner:true, low-balance title, 1 push, stable since across refreshes
    billing = { balance_usd: 0, past_due: false }
    await waitFor("low-balance rent_state.why", () =>
      Boolean(store.get("settings", "main")?.rent_state?.why?.includes("balance at Agent 37 (0.00 USD)")),
    )
    const rsBal = store.get("settings", "main")?.rent_state
    eq(Boolean(rsBal?.owner), true, "Low balance must mark rent_state.owner=true")
    need(rsBal?.since !== undefined, "Low balance must record rent_state.since")
    eq(createCalls, 0, "Low balance must not call POST /v1/instances")

    const balNeeds = currentMoneyNeeds()
    eq(balNeeds.length, 1, "Low balance with waiting quest must open 1 money need")
    eq(balNeeds[0]!.title, "Ichor: rented server balance is too low", "Low balance moneyTitle")
    eq(balNeeds[0]!.url, "/#servers", "Low balance url")

    await push.flushOnce(clock, recordSend)
    await push.flushOnce(clock + push.WAIT_MS, recordSend)
    const balPush = sent.filter(s => !s.close)
    eq(balPush.length, 1, "Low balance must send 1 push after 2m")
    eq(balPush[0]!.title, "Ichor: rented server balance is too low", "Low balance push title")
    sent.length = 0

    // Let periodic refresh + retry run while balance stays 0 -> since & key must stay stable, no duplicate push!
    const callsBefore = billingCalls
    const sinceBefore = rsBal!.since
    await waitFor("billing refresh while still low balance", () => billingCalls >= callsBefore + 2)
    eq(store.get("settings", "main")?.rent_state?.owner, true, "Low balance must remain owner:true across refreshes")
    eq(store.get("settings", "main")?.rent_state?.since, sinceBefore, "Low balance since must not reset across retries")
    clock += 10 * 60_000
    await push.flushOnce(clock, recordSend)
    await push.flushOnce(clock + push.WAIT_MS, recordSend)
    eq(sent.filter(s => !s.close).length, 0, "Low balance must not notify a second time after refresh/retry")
    sent.length = 0

    // 2. Month limit crossed while asking for a machine (0 awake machines, healthy balance) -> owner:true, 1 push
    billing = { balance_usd: 25, past_due: false }
    // 15 minutes (idle_min + 5) of default 4c/8g/20d costs ~0.00356 USD > 0.002 USD, while 0 awake machines costs 0 < 0.002 USD!
    saveRent({ month_usd: 0.002, day_usd: 1 })
    await waitFor("month-limit rent_state.why", () =>
      Boolean(store.get("settings", "main")?.rents?.p1?.state?.why?.includes("limit for this month")),
    )
    const rsMonth = store.get("settings", "main")?.rents?.p1?.state
    need(!store.get("settings", "main")?.rent_state?.why, "The limit of one workspace is not said for all")
    eq(Boolean(rsMonth?.owner), true, "Month limit met while asking for a machine must mark its state.owner=true")
    eq(createCalls, 0, "Month limit must not call POST /v1/instances")

    const monthNeeds = currentMoneyNeeds()
    eq(monthNeeds.length, 1, "Month limit with waiting quest must open 1 money need")
    eq(monthNeeds[0]!.title, "Ichor: its limit for rented machines this month is reached", "Month limit moneyTitle")
    eq(monthNeeds[0]!.url, "/#w/p1/setup", "Month limit url")

    clock += 10 * 60_000
    await push.flushOnce(clock, recordSend)
    sent.length = 0 // ignore settled-elsewhere close from previous low-balance need
    await push.flushOnce(clock + push.WAIT_MS, recordSend)
    const monthPush = sent.filter(s => !s.close)
    eq(monthPush.length, 1, "Month limit met while asking for a machine must send 1 push after 2m")
    eq(monthPush[0]!.title, "Ichor: its limit for rented machines this month is reached", "Month limit push title")
    sent.length = 0

    // 3. Day limit crossed while asking for a machine (0 awake machines) -> owner:false, 0 money needs, 0 pushes
    saveRent({ month_usd: 10, day_usd: 0.002 })
    await waitFor("day-limit rent_state.why", () =>
      Boolean(store.get("settings", "main")?.rents?.p1?.state?.why?.includes("limit for one day")),
    )
    const rsDay = store.get("settings", "main")?.rents?.p1?.state
    eq(Boolean(rsDay?.owner), false, "Day limit met while asking for a machine must stay owner:false")
    eq(createCalls, 0, "Day limit must not call POST /v1/instances")
    eq(currentMoneyNeeds().length, 0, "Day limit must not open a money need")

    clock += 10 * 60_000
    await push.flushOnce(clock, recordSend)
    await push.flushOnce(clock + push.WAIT_MS, recordSend)
    eq(sent.filter(s => !s.close).length, 0, "Day limit must send zero notifications")
    sent.length = 0

    // 4. Waking a sleeping machine with low balance -> owner:true without calling /start
    instances = [{ id: "i-sleep", status: "sleeping", metadata: { ichor: "ichor-rent", server: "a37-sleep" }, resources: { cpu: 4, memory: 8, disk: 20 } }]
    store.save("server", {
      id: "a37-sleep", ssh: null, on: false,
      rented: { instance: "i-sleep", state: "asleep", made: Date.now() - 60_000, idle_since: Date.now() - 60_000, project: project.id },
    })
    billing = { balance_usd: 0.05, past_due: false }
    saveRent({ month_usd: 10, day_usd: 1 })
    await waitFor("wake low-balance rent_state.why", () =>
      Boolean(store.get("settings", "main")?.rent_state?.why?.includes("balance at Agent 37 (0.05 USD)")),
    )
    eq(Boolean(store.get("settings", "main")?.rent_state?.owner), true, "Low balance on wake() must mark rent_state.owner=true")
    eq(startCalls, 0, "Low balance on wake() must not call POST /v1/instances/:id/start")
    eq(currentMoneyNeeds().length, 1, "Low balance on wake() must open 1 money need")
    eq(currentMoneyNeeds()[0]!.title, "Ichor: rented server balance is too low", "Wake low balance moneyTitle")

    // 5. Topping up the balance clears rent_state.owner and rent_state.why on the next periodic refresh
    store.save("quest", { ...waitingQuest, state: "stopped" })
    servers.forgetWaiting(project.id)
    billing = { balance_usd: 25, past_due: false }
    await waitFor("top-up clearing rent_state.owner", () => !store.get("settings", "main")?.rent_state?.owner && !store.get("settings", "main")?.rent_state?.why)
    eq(createCalls, 0, "No machine should be created during barred tests")
    eq(startCalls, 0, "No machine should be started during barred tests")
  } finally {
    clearInterval(keepWanting)
    ac.abort()
    await loopDone
  }

  console.log("All rent-needs tests passed (real elastic loop + fake Agent 37: low balance -> owner:true & low-balance title & push, month limit on make -> owner:true & push, day limit -> owner:false, wake low balance -> owner:true, top-up clears).")
} catch (e) {
  console.error(e)
  exitCode = 1
} finally {
  a37Server.stop(true)
  rmSync(tmp, { recursive: true, force: true })
  process.exit(exitCode)
}
