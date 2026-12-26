/**
 * Verifies beta's own CPU and memory card on the Servers page:
 * - cgroup v2 reading, two-sample CPU calculation, cache vs real short-memory warning, missing/"max" handling
 * - beta never enters all("server"), place(), agentsFit() or sums, and cannot be paused or removed
 * - live socket streams { own } to owner and member (without addresses), never to a guest in no God
 * - real browser page shows beta beside working servers, updates within 5s without reload, zero overflow at 360/390/1440
 *
 * Usage:
 *   bun deploy/tests/own-server.ts
 *   bun deploy/tests/own-server.ts --out /path/to/dir
 */
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { ownName, readOwnUse, type OwnUse } from "../../src/own-use.ts"
import { OwnServerCard } from "../../src/web/game/own-server.tsx"
import { Servers } from "../../src/web/game/servers.tsx"
import type { State } from "../../src/web/live.ts"
import { findChromium, startIchor, withPage } from "../page-kit.ts"

const outIdx = process.argv.indexOf("--out")
const OUT_DIR = outIdx >= 0 && process.argv[outIdx + 1] ? resolve(process.argv[outIdx + 1]!) : undefined
if (OUT_DIR) mkdirSync(OUT_DIR, { recursive: true })

let bad = 0
const ok = (what: string, yes: unknown, more: unknown = "") => {
  console.log(`${yes ? "ok  " : "FAIL"} ${what}${more === "" ? "" : `: ${more}`}`)
  if (!yes) bad++
}
const sha = (s: string) => createHash("sha256").update(s).digest("hex")
const until = async (f: () => unknown, ms = 8_000) => {
  const end = Date.now() + ms
  while (!f()) {
    if (Date.now() > end) return false
    await Bun.sleep(20)
  }
  return true
}

function writeCgroup(dir: string, files: {
  memMax?: string
  memCurrent?: string
  memStat?: string
  cpuMax?: string
  cpuStat?: string
}) {
  if (files.memMax !== undefined) writeFileSync(join(dir, "memory.max"), `${files.memMax}\n`)
  if (files.memCurrent !== undefined) writeFileSync(join(dir, "memory.current"), `${files.memCurrent}\n`)
  if (files.memStat !== undefined) writeFileSync(join(dir, "memory.stat"), files.memStat)
  if (files.cpuMax !== undefined) writeFileSync(join(dir, "cpu.max"), `${files.cpuMax}\n`)
  if (files.cpuStat !== undefined) writeFileSync(join(dir, "cpu.stat"), files.cpuStat)
}

const tmpRoot = mkdtempSync(join(tmpdir(), "ichor-own-test-"))
const cgroupDir = join(tmpRoot, "cgroup")
const emptyCgroupDir = join(tmpRoot, "cgroup-empty")
const unlimitedCgroupDir = join(tmpRoot, "cgroup-unlimited")
const unitStoreHome = join(tmpRoot, "unit-home")
mkdirSync(cgroupDir, { recursive: true })
mkdirSync(emptyCgroupDir, { recursive: true })
mkdirSync(unlimitedCgroupDir, { recursive: true })
mkdirSync(unitStoreHome, { recursive: true })

// ============================================================================
// 1. PURE CGROUP V2 READER UNIT CHECKS (src/own-use.ts)
// ============================================================================
const TWO_GB = 2 * 1024 * 1024 * 1024 // 2147483648
writeCgroup(cgroupDir, {
  memMax: String(TWO_GB),
  memCurrent: "491184128",
  memStat: "anon 380000000\nactive_file 40000000\ninactive_file 60000000\nslab_reclaimable 11184128\n",
  cpuMax: "400000 100000",
  cpuStat: "usage_usec 10000000\nuser_usec 7000000\nsystem_usec 3000000\n",
})

const r1 = readOwnUse({ dir: cgroupDir, now: 1_000_000 })
ok("reads cgroup files accurately and omits busy on first reading", !!r1
  && r1.use.name === "beta"
  && r1.use.cores === 4
  && r1.use.usedBytes === 491184128
  && r1.use.maxBytes === TWO_GB
  && r1.use.fixedBytes === 491184128 - 40000000 - 60000000 - 11184128
  && r1.use.short === false
  && !("busy" in r1.use),
  r1 ? JSON.stringify(r1.use) : "undefined")

// Second reading 2000 ms later with +1,600,000 usage_usec => 0.8 busy cores
writeCgroup(cgroupDir, { cpuStat: "usage_usec 11600000\n" })
const r2 = readOwnUse({ dir: cgroupDir, now: 1_002_000, prev: r1?.sample })
ok("computes busy cores from two readings", !!r2 && typeof r2.use.busy === "number" && Math.abs(r2.use.busy - 0.8) < 1e-6, r2?.use.busy)

// Earlier sample with the same usage_usec => measured 0 is still sent as 0
const rZero = readOwnUse({ dir: cgroupDir, now: 1_003_000, prev: r2?.sample })
ok("measured zero CPU is sent as 0", !!rZero && "busy" in rZero.use && rZero.use.busy === 0, rZero ? JSON.stringify(rZero.use) : "undefined")

// Earlier sample with higher usage_usec => key busy is omitted
const rBack = readOwnUse({ dir: cgroupDir, now: 1_003_500, prev: { at: 1_003_000, usageUsec: 99_999_999 } })
ok("omits busy when usage_usec goes backwards", !!rBack && !("busy" in rBack.use), rBack ? JSON.stringify(rBack.use) : "undefined")

// Lots of file cache (93% used, 74% cache => 19% fixed) must NOT warn
writeCgroup(cgroupDir, {
  memCurrent: "1992294400",
  memStat: "active_file 700000000\ninactive_file 800000000\nslab_reclaimable 100000000\n",
})
const rCache = readOwnUse({ dir: cgroupDir, now: 1_004_000, prev: r2?.sample })
ok("large file cache alone does not warn", !!rCache && rCache.use.usedBytes === 1992294400 && rCache.use.fixedBytes === 392294400 && rCache.use.short === false,
  rCache ? `fixed=${rCache.use.fixedBytes}, short=${rCache.use.short}` : "undefined")

// Real non-cache memory >= 80% DOES warn (~210 MB left)
writeCgroup(cgroupDir, {
  memCurrent: "1992294400",
  memStat: "active_file 30000000\ninactive_file 30000000\nslab_reclaimable 5000000\n",
})
const rShort = readOwnUse({ dir: cgroupDir, now: 1_006_000, prev: rCache?.sample })
ok("real non-cache memory >= 80% warns", !!rShort && rShort.use.fixedBytes === 1927294400 && rShort.use.short === true,
  rShort ? `fixed=${rShort.use.fixedBytes}, short=${rShort.use.short}` : "undefined")

// Missing files => undefined, no crash
ok("missing cgroup files return undefined without crash", readOwnUse({ dir: emptyCgroupDir }) === undefined)

// Unlimited ("max") => undefined, no crash
writeCgroup(unlimitedCgroupDir, {
  memMax: "max",
  memCurrent: "491184128",
  memStat: "active_file 0\ninactive_file 0\nslab_reclaimable 0\n",
  cpuMax: "max 100000",
  cpuStat: "usage_usec 1000\n",
})
ok("unlimited 'max' cgroup returns undefined", readOwnUse({ dir: unlimitedCgroupDir }) === undefined)
ok("ownName defaults to beta and respects ICHOR_NAME", ownName({}) === "beta" && ownName({ ICHOR_NAME: "hub" }) === "hub")

// ============================================================================
// 2. SSR CHECKS: EMPTY OWN SERVERS, STALE (>15s), CACHE NOTE, SHORT WARNING
// ============================================================================
{
  const now = 2_000_000
  const baseLive: State = {
    state: "open", seen: true, wrong: "", note: "", speech: false, here: {}, update: false, first: {}, version: "test", hellos: 1,
    project: [], room: [], quest: [], task: [], leader: [], tavern: [], user: [], message: [], media: [], server: [], routine: [], habit: [], schedule: [], todo: [], settings: [],
  }
  const ownNormal: OwnUse = { name: "beta", at: now - 1_000, cores: 4, busy: 0.2, usedBytes: 491184128, maxBytes: TWO_GB, fixedBytes: 380000000, short: false }
  const htmlEmpty = renderToStaticMarkup(createElement(Servers, { live: baseLive, tasks: [], own: ownNormal, now }))
  ok("beta card shows even when there are no working servers", htmlEmpty.includes("Runs Ichor itself") && htmlEmpty.includes("Machines (0)") && htmlEmpty.includes("468 MB of 2 GB"))

  const ownStale: OwnUse = { ...ownNormal, at: now - 20_000 }
  const htmlStale = renderToStaticMarkup(createElement(OwnServerCard, { own: ownStale, now }))
  ok("numbers older than 15s are marked old instead of live", htmlStale.includes('data-stale="true"') && htmlStale.includes("Numbers are old") && !htmlStale.includes(">Live<"))

  const ownBigCache: OwnUse = { name: "beta", at: now - 1_000, cores: 4, busy: 0.1, usedBytes: 1992294400, maxBytes: TWO_GB, fixedBytes: 392294400, short: false }
  const htmlCache = renderToStaticMarkup(createElement(OwnServerCard, { own: ownBigCache, now }))
  ok("big cache keeps the memory value and bar", htmlCache.includes("1.9 GB of 2 GB") && htmlCache.includes('aria-valuenow="93"'))
  ok("big cache adds no note or warning", !htmlCache.includes("cache") && !htmlCache.includes('data-short="true"') && !htmlCache.includes("memory is short"))

  const ownShort: OwnUse = { name: "beta", at: now - 1_000, cores: 4, busy: 0.4, usedBytes: 1992294400, maxBytes: TWO_GB, fixedBytes: TWO_GB - 210 * 1024 * 1024, short: true }
  const htmlShort = renderToStaticMarkup(createElement(OwnServerCard, { own: ownShort, now }))
  ok("short memory shows red frame and exact left MB", htmlShort.includes('data-short="true"') && htmlShort.includes("210 MB left") && htmlShort.includes("stops and starts again"))

  const ownMeasuring: OwnUse = { name: "beta", at: now - 1_000, cores: 4, usedBytes: 491184128, maxBytes: TWO_GB, fixedBytes: 380000000, short: false }
  let htmlMeasuring = ""
  let measuringErr = ""
  try {
    htmlMeasuring = renderToStaticMarkup(createElement(OwnServerCard, { own: ownMeasuring, now }))
  } catch (e) {
    measuringErr = e instanceof Error ? e.message : String(e)
  }
  ok("card without busy shows measuring state without 0.0",
    !measuringErr
    && htmlMeasuring.includes("CPU · being measured")
    && htmlMeasuring.includes('data-measuring="true"')
    && htmlMeasuring.includes("468 MB of 2 GB")
    && !htmlMeasuring.includes("CPU · 0.0")
    && !htmlMeasuring.includes('aria-label="CPU · '),
    measuringErr || htmlMeasuring)

  const ownZero: OwnUse = { ...ownMeasuring, busy: 0 }
  const htmlZero = renderToStaticMarkup(createElement(OwnServerCard, { own: ownZero, now }))
  ok("card with measured busy 0 shows CPU 0.0 / 4 without measuring state",
    htmlZero.includes("CPU · 0.0 / 4") && !htmlZero.includes("data-measuring"),
    htmlZero)
}

// ============================================================================
// 3. POOL ISOLATION: all("server"), place(), agentsFit(), hearOwn()
// ============================================================================
{
  // Reset cgroupDir to normal values
  writeCgroup(cgroupDir, {
    memMax: String(TWO_GB),
    memCurrent: "491184128",
    memStat: "active_file 40000000\ninactive_file 60000000\nslab_reclaimable 10000000\n",
    cpuMax: "400000 100000",
    cpuStat: "usage_usec 20000000\n",
  })
  process.env.ICHOR_HOME = unitStoreHome
  process.env.ICHOR_TEST = "1"
  process.env.ICHOR_CGROUP = cgroupDir
  process.env.ICHOR_OWN_EVERY_MS = "200"
  delete process.env.TS_KEY
  delete process.env.TS_KEY_FILE

  const { all, save } = await import("../../src/store.ts")
  const { agentsFit, agentsFitOn, place } = await import("../../src/servers.ts")
  const { hearOwn } = await import("../../src/own.ts")

  const now = Date.now()
  const gamma = save("server", { id: "gamma", ssh: "ops@gamma", on: true, load: { at: now, online: true, cores: 16, load1: 2, freeGb: 40, totalGb: 64, diskGb: 100 } })
  const delta = save("server", { id: "delta", ssh: "ops@delta", on: true, load: { at: now, online: true, cores: 8, load1: 1, freeGb: 20, totalGb: 32, diskGb: 80 } })
  save("user", { id: "mem", name: "Mem", email: "mem@example.invalid", role: "guest", at: 1 } as never)
  save("user", { id: "stranger", name: "Stranger", email: "stranger@example.invalid", role: "guest", at: 1 } as never)
  const proj = save("project", {
    id: "p1", name: "Harbor", url: "https://example.invalid/harbor.git", branch: "main",
    rule: "any", servers: [], push: "ask", models: { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" },
    members: ["mem"],
  } as never)

  const ownerGot: string[] = [], memberGot: string[] = [], guestGot: string[] = []
  const off1 = hearOwn({ id: "owner", owner: true, session: "" } as never, t => ownerGot.push(t))
  const off2 = hearOwn({ id: "mem", owner: false, session: "" } as never, t => memberGot.push(t))
  const off3 = hearOwn({ id: "stranger", owner: false, session: "" } as never, t => guestGot.push(t))

  ok("hearOwn sends to owner and member immediately", await until(() => ownerGot.length > 0 && memberGot.length > 0, 3_000))
  ok("hearOwn sends nothing to guest in no God", guestGot.length === 0)
  const firstOwner = ownerGot[0] ? JSON.parse(ownerGot[0]).own : undefined
  ok("hearOwn first message to owner omits busy", !!firstOwner && !("busy" in firstOwner), ownerGot[0])
  const gotBusy = await until(() => ownerGot.some(t => typeof JSON.parse(t).own?.busy === "number"), 3_000)
  ok("hearOwn later message to owner includes numeric busy", gotBusy, ownerGot[ownerGot.length - 1])
  ok("all('server') never contains beta", !all("server").some(s => s.id === "beta") && all("server").length === 2)
  const placed1 = place(proj)
  ok("place() never picks beta when working servers exist", "id" in placed1 && placed1.id !== "beta", "id" in placed1 ? placed1.id : placed1.full)
  ok("agentsFit() counts only working servers, never beta", agentsFit(proj) === agentsFitOn(gamma) + agentsFitOn(delta), `${agentsFit(proj)} === ${agentsFitOn(gamma)} + ${agentsFitOn(delta)}`)

  // Turn off gamma and delta: place() must still NEVER pick beta
  save("server", { ...gamma, on: false })
  save("server", { ...delta, on: false })
  const placedOff = place(proj)
  ok("place() never picks beta even when all working servers are off", "full" in placedOff && !("id" in placedOff))

  off1(); off2(); off3()

  // After all pages have left, listening again has no earlier sample => first message omits busy again
  const ownerAgain: string[] = []
  const offAgain = hearOwn({ id: "owner", owner: true, session: "" } as never, t => ownerAgain.push(t))
  await until(() => ownerAgain.length > 0, 1_000)
  const firstAgain = ownerAgain[0] ? JSON.parse(ownerAgain[0]).own : undefined
  ok("hearOwn after all pages leave omits busy on first message again", !!firstAgain && !("busy" in firstAgain), ownerAgain[0])
  offAgain()
}

// ============================================================================
// 4. REAL RUNNING ICHOR: SOCKET RIGHTS, ORDERS, LIVE UPDATES & BROWSER CHECKS
// ============================================================================
const now = Date.now()
const models = { god: "claudeAgent/a:b", leader: "claudeAgent/a:b", party: "claudeAgent/a:b", judge: "claudeAgent/a:b", helper: "claudeAgent/a:b" }
const docs: Array<{ kind: string; id: string; doc: Record<string, unknown> }> = [
  { kind: "user", id: "owner", doc: { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: 1 } },
  { kind: "user", id: "mem", doc: { id: "mem", name: "Mem", email: "mem@example.invalid", role: "guest", at: 1 } },
  { kind: "user", id: "guest", doc: { id: "guest", name: "Guest", email: "guest@example.invalid", role: "guest", at: 1 } },
  { kind: "project", id: "harbor", doc: { id: "harbor", name: "Harbor", url: "https://example.invalid/harbor.git", branch: "main", rule: "any", servers: [], push: "ask", models, members: ["mem"] } },
  { kind: "project", id: "attic", doc: { id: "attic", name: "Attic", url: "https://example.invalid/attic.git", branch: "main", rule: "any", servers: [], push: "ask", models, members: ["guest"], archived: 1 } },
  { kind: "server", id: "gamma", doc: { id: "gamma", ssh: "ops@10.9.8.7", on: true, load: { at: now, online: true, cores: 16, load1: 3.2, freeGb: 42, totalGb: 64, diskGb: 180, turns: 1 } } },
  { kind: "server", id: "delta", doc: { id: "delta", ssh: "ops@delta", on: true, load: { at: now, online: true, cores: 8, load1: 1.6, freeGb: 20, totalGb: 32, diskGb: 95, turns: 0 } } },
]

writeCgroup(cgroupDir, {
  memMax: String(TWO_GB),
  memCurrent: "491184128",
  memStat: "active_file 40000000\ninactive_file 60000000\nslab_reclaimable 10000000\n",
  cpuMax: "400000 100000",
  cpuStat: "usage_usec 20000000\n",
})

function seedSessions(home: string) {
  const auth = new Database(join(home, "auth.db"), { create: true })
  auth.run("CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, user TEXT, email TEXT, via TEXT, until INTEGER)")
  for (const [id, email] of [["owner", "owner@example.invalid"], ["mem", "mem@example.invalid"], ["guest", "guest@example.invalid"]]) {
    auth.run("INSERT OR REPLACE INTO sessions VALUES (?, ?, ?, 'ts', ?)", [sha(id!), id!, email!, Date.now() + 3_600_000])
  }
  auth.close()
}

function connectWs(port: number, url: string, user: string) {
  const told: any[] = []
  const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie: `ichor=${user}`, origin: url } } as never)
  ws.onmessage = e => { told.push(JSON.parse(String(e.data))) }
  const wait = async <T>(find: (m: any) => T, ms = 5_000): Promise<NonNullable<T> | undefined> => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      for (const m of told) { const v = find(m); if (v) return v as NonNullable<T> }
      await Bun.sleep(20)
    }
    return undefined
  }
  const send = (order: string, x: object = {}) => ws.send(JSON.stringify({ order, ...x }))
  return { told, wait, send, close: () => ws.close() }
}

const ichor = await startIchor({
  docs,
  env: { ICHOR_CGROUP: cgroupDir, ICHOR_OWNER: "owner@example.invalid" },
  beforeStart: seedSessions,
})
const ichorEmpty = await startIchor({
  docs,
  env: { ICHOR_CGROUP: emptyCgroupDir, ICHOR_OWNER: "owner@example.invalid" },
  beforeStart: seedSessions,
})

try {
  const wsOwner = connectWs(ichor.port, ichor.url, "owner")
  const wsMem = connectWs(ichor.port, ichor.url, "mem")
  const wsGuest = connectWs(ichor.port, ichor.url, "guest")

  const ownerHello = await wsOwner.wait(m => m.docs && m)
  const memHello = await wsMem.wait(m => m.docs && m)
  const guestHello = await wsGuest.wait(m => m.docs && m)
  ok("owner, member, and guest without an open God connect to /live", !!ownerHello && !!memHello && !!guestHello && guestHello.me?.role === "guest")
  ok("hello.docs.server never includes beta", !ownerHello?.docs?.server?.some((s: any) => s.id === "beta"))

  const ownerOwn = await wsOwner.wait(m => m.own)
  ok("owner receives { own } matching cgroup files", !!ownerOwn && ownerOwn.name === "beta" && ownerOwn.cores === 4 && ownerOwn.usedBytes === 491184128 && ownerOwn.maxBytes === TWO_GB)
  ok("owner first { own } omits busy", !!ownerOwn && !("busy" in ownerOwn), JSON.stringify(ownerOwn))
  const ownerOwnBusy = await wsOwner.wait(m => m.own && typeof m.own.busy === "number" ? m.own : undefined, 6_000)
  ok("owner later receives { own } with numeric busy", !!ownerOwnBusy && typeof ownerOwnBusy.busy === "number", JSON.stringify(ownerOwnBusy))
  const memOwn = await wsMem.wait(m => m.own && typeof m.own.busy === "number" ? m.own : undefined, 6_000)
  const ownKeys = memOwn ? Object.keys(memOwn).sort().join(",") : ""
  const memOwnJson = JSON.stringify(memOwn ?? {})
  ok("member receives { own } with exact fields and no address/path/container id",
    ownKeys === "at,busy,cores,fixedBytes,maxBytes,name,short,usedBytes"
    && !memOwnJson.includes("/") && !memOwnJson.includes("@") && !memOwnJson.includes("10.9.8.7") && !memOwnJson.includes("cgroup"),
    ownKeys)

  // Wait > 2.5s to confirm guest in no God receives NO { own } message
  await Bun.sleep(2_600)
  ok("guest in no God receives no { own } message", !wsGuest.told.some(m => "own" in m))

  // Orders "server" and "server.gone" refuse beta
  wsOwner.told.length = 0
  wsOwner.send("server", { id: "beta", on: false })
  const refSwitch = await wsOwner.wait(m => m.wrong)
  ok("order 'server' refuses switching beta off", typeof refSwitch === "string" && refSwitch.includes("beta") && refSwitch.includes("Ichor itself"), refSwitch)

  wsOwner.told.length = 0
  wsOwner.send("server.gone", { id: "beta" })
  const refGone = await wsOwner.wait(m => m.wrong)
  ok("order 'server.gone' refuses removing beta", typeof refGone === "string" && refGone.includes("beta") && refGone.includes("Ichor itself"), refGone)

  wsMem.told.length = 0
  wsMem.send("server", { id: "beta", on: false })
  const refMem = await wsMem.wait(m => m.wrong)
  ok("member cannot switch beta off", refMem === "There is no such server.", refMem)

  // API state has no beta server document
  const apiState = await (await fetch(`${ichor.url}/api/state`, { headers: { authorization: `Bearer ${ichor.key}` } })).json() as { servers: { id: string }[] }
  ok("no server document written for beta", !apiState.servers.some(s => s.id === "beta") && apiState.servers.length === 2)

  wsOwner.close(); wsMem.close(); wsGuest.close()

  // Missing cgroup files on running Ichor => no crash, no { own } message
  const wsEmpty = connectWs(ichorEmpty.port, ichorEmpty.url, "owner")
  const emptyHello = await wsEmpty.wait(m => m.docs && m)
  await Bun.sleep(2_400)
  ok("missing cgroup files send no { own } message and keep Ichor healthy", !!emptyHello && !wsEmpty.told.some(m => "own" in m))
  wsEmpty.close()

  // ============================================================================
  // 5. REAL HEADLESS CHROMIUM BROWSER CHECKS
  // ============================================================================
  const chromeBin = findChromium()
  if (!chromeBin) {
    console.log("Chromium not installed; skipping browser checks in deploy/tests/own-server.ts.")
  } else {
    await withPage({ viewport: { width: 1440, height: 900, scale: 1, mobile: false, touch: false }, chromeBin }, async page => {
      await ichor.signIn(page, "servers")
      await page.waitFor(`!!document.querySelector('[data-own="true"]')`, { timeout: 8_000, label: "beta card rendered" })
      await page.waitFor(`(document.querySelector('[data-own="true"]')?.textContent || '').includes('/ 4')`, { timeout: 8_000, label: "beta card measured CPU" })

      // Check initial card content, no button, sums exclude beta
      const init = await page.eval<{
        text: string
        buttons: number
        line: string
        heading: string
        machines: number
        shortAttr: string | null
      }>(`(() => {
        const card = document.querySelector('[data-own="true"]');
        const line = document.querySelector('.sv-line')?.textContent?.replace(/\\s+/g, ' ').trim() || '';
        const heading = document.querySelector('[aria-label="All servers"] .sv-sec-title')?.textContent?.replace(/\\s+/g, ' ').trim() || '';
        const machines = document.querySelectorAll('[aria-label="All servers"] .sv-machines > .sv-machine').length;
        return {
          text: card?.textContent?.replace(/\\s+/g, ' ').trim() || '',
          buttons: card ? card.querySelectorAll('button').length : -1,
          line,
          heading,
          machines,
          shortAttr: card?.getAttribute('data-short') ?? null,
        };
      })()`)

      ok("beta card stands beside gamma and delta (3 cards in grid)", init.machines === 3, `cards=${init.machines}`)
      ok("beta card shows name, Runs Ichor itself, CPU and Memory matching files",
        init.text.includes("beta") && init.text.includes("Runs Ichor itself") && init.text.includes("/ 4") && init.text.includes("468 MB of 2 GB"),
        init.text)
      ok("beta card has no button", init.buttons === 0, `buttons=${init.buttons}`)
      ok("sums and the count of machines leave beta out",
        init.line.includes("2 of 2 awake") && init.line.includes("62 GB free") && init.heading.includes("Machines (2)"),
        `${init.line} | ${init.heading}`)
      ok("normal state has no short-memory warning", init.shortAttr === null && !init.text.includes("memory is short"))

      // Live update without reload: update cgroup files and assert change within 5 seconds
      writeCgroup(cgroupDir, {
        memCurrent: "734003200", // 700 MB
        cpuStat: "usage_usec 23200000\n", // +3.2s over ~2s => ~1.6 cores busy
      })
      const liveChanged = await page.waitFor<boolean>(`(() => {
        const t = document.querySelector('[data-own="true"]')?.textContent || '';
        return t.includes('700 MB of 2 GB') && /CPU · (?!0\\.0)\\d/.test(t);
      })()`, { timeout: 5_000, label: "beta card live update within 5s" }).catch(() => false)
      ok("beta card updates live within 5s without reload", liveChanged)

      // High file cache updates without warning
      writeCgroup(cgroupDir, {
        memCurrent: "1992294400", // 1.9 GB
        memStat: "active_file 700000000\ninactive_file 800000000\nslab_reclaimable 100000000\n",
      })
      const cacheUpdated = await page.waitFor<boolean>(`(() => {
        const c = document.querySelector('[data-own="true"]');
        const t = c?.textContent || '';
        return t.includes('1.9 GB of 2 GB') && !t.includes('cache') && !c?.hasAttribute('data-short');
      })()`, { timeout: 5_000, label: "cache update without warning" }).catch(() => false)
      ok("high file cache adds no note or warning on live page", cacheUpdated)

      if (OUT_DIR) {
        for (const [width, height] of [[360, 800], [390, 844], [1440, 900]] as const) {
          const mobile = width < 1440
          await page.setViewport({ width, height, scale: 1, mobile, touch: mobile })
          await page.eval(`document.querySelector('[data-own="true"]').scrollIntoView({ block: 'center' })`)
          await Bun.sleep(300)
          await page.shot(join(OUT_DIR, `cache-${width}.png`))
        }
      }

      // Restore normal beta values for layout checks & normal screenshots
      writeCgroup(cgroupDir, {
        memCurrent: "491184128", // 468 MB
        memStat: "active_file 40000000\ninactive_file 60000000\nslab_reclaimable 10000000\n",
        cpuStat: "usage_usec 23600000\n", // ~0.2 cores
      })
      await page.waitFor(`(document.querySelector('[data-own="true"]')?.textContent || '').includes('468 MB of 2 GB')`, { timeout: 5_000, label: "normal values restored" })

      const checkViewport = async (w: number, h: number, mobile: boolean, label: string, shotFile?: string) => {
        await page.setViewport({ width: w, height: h, scale: mobile ? 2 : 1, mobile, touch: mobile })
        await Bun.sleep(100)
        const m = await page.eval<{ scrollW: number; innerW: number; cardW: number; bg: string }>(`(() => {
          const line = document.querySelector('.sv-line');
          const card = document.querySelector('[data-own="true"]');
          if (${mobile} && line) line.scrollIntoView({ block: 'start' });
          else if (card) card.scrollIntoView({ block: 'nearest' });
          const r = card ? card.getBoundingClientRect() : { width: 0 };
          return {
            scrollW: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
            innerW: window.innerWidth,
            cardW: Math.round(r.width),
            bg: getComputedStyle(document.body).backgroundColor,
          };
        })()`)
        ok(`no horizontal overflow at ${label} (${w}px)`, m.scrollW <= m.innerW + 1 && m.cardW > 100, `scrollW=${m.scrollW}, innerW=${m.innerW}, cardW=${m.cardW}`)
        if (shotFile) await page.shot(shotFile, { fullPage: mobile })
      }

      await checkViewport(360, 800, true, "normal phone 360", OUT_DIR ? join(OUT_DIR, "normal-360.png") : undefined)
      await checkViewport(390, 844, true, "normal phone 390", OUT_DIR ? join(OUT_DIR, "normal-390.png") : undefined)
      await checkViewport(1440, 900, false, "normal desktop 1440", OUT_DIR ? join(OUT_DIR, "normal-1440.png") : undefined)

      // Short memory warning state: real use leaves 210 MB
      const left210 = 210 * 1024 * 1024
      const fixedShort = TWO_GB - left210
      writeCgroup(cgroupDir, {
        memCurrent: String(fixedShort + 50_000_000),
        memStat: "active_file 20000000\ninactive_file 20000000\nslab_reclaimable 10000000\n",
        cpuStat: "usage_usec 24200000\n",
      })
      const shortShown = await page.waitFor<boolean>(`(() => {
        const c = document.querySelector('[data-own="true"]');
        const t = c?.textContent || '';
        return c?.getAttribute('data-short') === 'true' && t.includes("Ichor's memory is short: 210 MB left");
      })()`, { timeout: 5_000, label: "short memory warning on live page" }).catch(() => false)
      ok("short memory warning appears live with red frame", shortShown)

      await checkViewport(360, 800, true, "short phone 360", OUT_DIR ? join(OUT_DIR, "short-360.png") : undefined)
      await checkViewport(390, 844, true, "short phone 390", OUT_DIR ? join(OUT_DIR, "short-390.png") : undefined)
      await checkViewport(1440, 900, false, "short desktop 1440", OUT_DIR ? join(OUT_DIR, "short-1440.png") : undefined)

      // Member view on real page: sees beta without any address
      await page.cdp("Network.clearBrowserCookies")
      await page.cdp("Network.setCookie", { name: "ichor", value: "mem", url: ichor.url })
      await page.goto(`${ichor.url}/?as=mem#servers`)
      await page.waitFor(`!!document.querySelector('[data-own="true"]')`, { timeout: 8_000, label: "member sees beta card" })
      const memPageText = await page.eval<string>(`document.querySelector('[data-own="true"]')?.textContent || ''`)
      const allPageText = await page.eval<string>(`document.body.textContent || ''`)
      ok("member sees beta card without any address",
        memPageText.includes("beta") && memPageText.includes("Runs Ichor itself")
        && !allPageText.includes("10.9.8.7") && !allPageText.includes("ops@") && !allPageText.includes("cgroup"))

      // Missing cgroup files on running Ichor => no beta card shown on page
      await page.cdp("Network.clearBrowserCookies")
      await ichorEmpty.signIn(page, "servers")
      await page.waitFor(`document.querySelectorAll('[aria-label="All servers"] .sv-machine').length === 2`, { timeout: 8_000, label: "servers rendered on empty cgroup" })
      await Bun.sleep(2_200)
      const emptyOwnCards = await page.eval<number>(`document.querySelectorAll('[data-own="true"]').length`)
      ok("missing cgroup files show no beta card on page", emptyOwnCards === 0, `cards=${emptyOwnCards}`)

      // Measuring state on real page: long interval keeps the first reading unmeasured (take before 15s stale)
      writeCgroup(cgroupDir, {
        memMax: String(TWO_GB),
        memCurrent: "491184128",
        memStat: "active_file 40000000\ninactive_file 60000000\nslab_reclaimable 10000000\n",
        cpuMax: "400000 100000",
        cpuStat: "usage_usec 24200000\n",
      })
      await ichorEmpty.close()
      await ichor.close()
      const ichorSlow = await startIchor({
        docs,
        env: { ICHOR_CGROUP: cgroupDir, ICHOR_OWNER: "owner@example.invalid", ICHOR_OWN_EVERY_MS: "60000" },
        beforeStart: seedSessions,
      })
      try {
        await page.cdp("Network.clearBrowserCookies")
        await page.setViewport({ width: 360, height: 800, scale: 2, mobile: true, touch: true })
        await ichorSlow.signIn(page, "servers")
        await page.waitFor(`!!document.querySelector('[data-own="true"]')`, { timeout: 8_000, label: "beta card rendered in measuring state" })
        const meas = await page.eval<{ text: string; measuring: boolean }>(`(() => {
          const card = document.querySelector('[data-own="true"]');
          return {
            text: card?.textContent?.replace(/\\s+/g, ' ').trim() || '',
            measuring: !!card?.querySelector('[data-measuring="true"]'),
          };
        })()`)
        ok("beta card first renders CPU as being measured without 0.0",
          meas.measuring
          && meas.text.includes("CPU · being measured")
          && meas.text.includes("468 MB of 2 GB")
          && meas.text.includes("Live")
          && !meas.text.includes("CPU · 0.0"),
          meas.text)

        await checkViewport(360, 800, true, "measuring phone 360", OUT_DIR ? join(OUT_DIR, "measuring-360.png") : undefined)
        await checkViewport(390, 844, true, "measuring phone 390")
        await checkViewport(1440, 900, false, "measuring desktop 1440")
      } finally {
        await ichorSlow.close()
      }
    })
  }
} finally {
  await ichor.close()
  await ichorEmpty.close()
  rmSync(tmpRoot, { recursive: true, force: true })
}

console.log(bad ? `FAIL: ${bad} wrong` : "Own server card and live cgroup checks passed.")
process.exit(bad ? 1 : 0)
