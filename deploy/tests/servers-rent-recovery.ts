/** Headless Chrome against the real Servers page and a local socket. No order can reach a provider. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { defaults } from "../../src/rent-sizes.ts"
import { findChromium, serveModule, withPage } from "../page-kit.ts"

if (!findChromium()) { console.log("SKIP Servers recovery, no Chromium"); process.exit(0) }
const home = mkdtempSync(join(tmpdir(), "ichor-servers-recovery-"))
process.on("exit", () => rmSync(home, { recursive: true, force: true }))
const web = resolve(import.meta.dir, "../../src/web")
const entry = join(home, "page.tsx")
writeFileSync(entry, `
  import "${web}/style.css"
  import "${web}/icons.css"
  import "${web}/game/kit.css"
  import { createRoot } from "react-dom/client"
  import { Servers } from "${web}/game/servers.tsx"
  import { useLiveStore } from "${web}/live.ts"
  function Live() {
    const live = useLiveStore(s => s.snap)
    return <Servers live={window.offline ? {...live, state: "closed"} : live} own={null} />
  }
  createRoot(document.getElementById("app")).render(<Live />)
`)
const site = await serveModule({ entry, bodyHtml: '<div id="app" style="display:flex;flex-direction:column"></div>' })
const now = Date.now(), secret = "ghp_fakeCredential0000000000000000"
const me = { id: "operator", role: "owner", name: "Operator" }
const project = { id: "bryta", name: "Bryta", rule: "any", servers: [] }
const main = { id: "main", rent: { ...defaults, on: true },
  rent_state: { at: now, balance_usd: 42.50, day_usd: 1.25, month_usd: 9.75 }, rents: {
    bryta: { key: { own: true }, state: { day_usd: 1.25, month_usd: 9.75, at: now } },
  } }
const disk = (id: string, mode?: "parked" | "backup", rev = "a") => ({
  id, ssh: null, on: false,
  rented: { project: "bryta", instance: "i-" + id, made: now - 60 * 60_000, idle_since: now - 20 * 60_000, state: "asleep",
    from: "tools@1", size: { cpu: 8, type: "performance", memory_gb: 32, disk_gb: 40 }, ...(mode === "backup" && { why: "Save failed " + secret }) },
  ...(mode && { rentalRecovery: { mode, revision: rev.repeat(64) } }),
})
const backup = disk("a37-alder", "backup"), parked = disk("a37-birch", "parked", "b"), normal = disk("a37-cedar")
const snapshot = (role = "owner") => JSON.stringify({ hello: "test", me: { ...me, role, id: role },
  docs: { project: [{ ...project, projectOwner: role === "member" }], server: [backup, parked, normal], settings: [main] } })
const orders: { order: string; id?: string; mode?: string; revision?: string }[] = []
let queries = 0
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  websocket: {
    open(ws) { ws.subscribe("live"); ws.send(snapshot()) },
    message(ws, data) {
      if (!String(data).startsWith("{")) return
      const { ack, ...body } = JSON.parse(String(data))
      if (!body.order?.startsWith("rent")) return
      orders.push(body)
      if (body.order === "rent.stop" || body.order === "rent.go")
        ws.send(JSON.stringify({ kind: "settings", doc: { ...main, rent_state: { ...main.rent_state, halted: body.order === "rent.stop" } } }))
      ws.send(JSON.stringify({ ack, ...(body.order === "rent.wake" && { wrong: "The machine changed " + secret }) }))
    },
  },
  async fetch(req, srv) {
    const url = new URL(req.url)
    if (url.pathname === "/live" && srv.upgrade(req)) return
    if (url.pathname === "/about/keys") {
      queries++
      if (queries === 1) return Response.json({ wrong: secret }, { status: 503 })
      return Response.json({ store: true, signin: true, github: true, models: true, rent: true, speech: false })
    }
    return fetch(site.url + url.pathname)
  },
})
const send = (kind: string, doc: object) => server.publish("live", JSON.stringify({ kind, doc }))
try {
  await withPage(async page => {
    const wait = (expression: string) => page.waitFor(`Boolean(${expression})`, { timeout: 5500 })
    const target = (name: string) => `[...document.querySelectorAll("button, summary")].find(b => b.textContent.trim() === ${JSON.stringify(name)})`
    const tap = async (name: string) => {
      await wait(`!!${target(name)}`)
      const point = await page.eval<{ x: number; y: number }>(`(() => {
        const b = ${target(name)}
        b.scrollIntoView({block:"center"})
        const r = b.getBoundingClientRect()
        return { x: r.left + r.width/2, y: r.top + r.height/2 }
      })()`)
      await page.tap(point)
    }
    const shot = async (name: string) => {
      if (process.env.RENT_SHOTS) await page.shot(join(process.env.RENT_SHOTS, name + ".png"))
    }
    const audit = async () => {
      const report = await page.eval<{ width: number; overflow: number; height: number; count: number; unsafe: boolean }>(`(() => {
        const focus = [...document.querySelectorAll(".srp-panel button, .srp-panel summary, .srp-recovery button")]
        return { width: innerWidth, overflow: Math.max(...[document.documentElement, ...document.querySelectorAll(".sv-page,.sv-main,.srp-panel,.sv-machine,.srp-costs")].map(e => e.scrollWidth - e.clientWidth)),
          height: focus.length ? Math.min(...focus.map(b => b.getBoundingClientRect().height)) : 0,
          count: document.querySelectorAll(".srp-recovery button").length,
          unsafe: !!document.querySelector('[href*="settings/rent"],.srp-panel input, .sv-machine .sv-m-actions') ||
            document.body.innerText.includes(${JSON.stringify(secret)}) ||
            /End all|Wake now|Size, limits|Costs nothing now|Use again|Run command/.test(document.body.innerText) }
      })()`)
      assert(report.overflow <= 1 && !report.unsafe, JSON.stringify(report))
      if (report.height) assert(report.height >= 44, JSON.stringify(report))
      return report
    }
    await page.setViewport({ width: 360, height: 800, mobile: true, touch: true })
    await page.goto(server.url.origin)
    await wait("document.querySelectorAll('.sv-machine').length === 3")
    for (const width of [360, 390, 1440]) {
      await page.setViewport({ width, height: width === 360 ? 800 : width === 390 ? 844 : 900, mobile: width < 600, touch: width < 600 })
      await page.eval("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
      const layout = await audit()
      assert.equal(layout.count, 2)
      assert.equal(await page.eval("document.querySelectorAll('.sv-machine')[2].querySelectorAll('button').length"), 0)
      assert(await page.eval("document.body.innerText.includes('for disk storage')"))
      console.log("Operator", JSON.stringify(layout))
      await shot("servers-" + width)
    }
    assert.equal(queries, 0)
    await page.setViewport({ width: 360, height: 800, mobile: true, touch: true })
    await tap("Retry backup")
    await wait("document.querySelector('.srp-recovery [data-armed]')")
    await audit()
    await shot("confirm-360")
    assert.equal(orders.length, 0)
    const changed = disk(backup.id, "backup", "c")
    send("server", changed)
    await wait("!document.querySelector('.srp-recovery [data-armed]')")
    await tap("Retry backup")
    await tap("Confirm $0.16/h")
    await wait("document.querySelector('.srp-recovery [role=alert]')")
    await audit()
    assert.deepEqual(orders[0], { order: "rent.wake", id: backup.id, ...changed.rentalRecovery })
    await tap("Inspect disk")
    await tap("Confirm $0.16/h")
    await wait("document.querySelectorAll('.srp-recovery [role=alert]').length === 2")
    assert.deepEqual(orders[1], { order: "rent.wake", id: parked.id, ...parked.rentalRecovery })
    await tap("Stop")
    await wait("document.querySelector('.srp-head [data-armed]')")
    await audit()
    assert.equal(orders.length, 2)
    await tap("Stop all rented work?")
    await wait(`!!${target("Resume")} && !document.querySelector('.srp-recovery')`)
    await shot("stopped-360")
    await tap("Resume")
    await tap("Resume spending?")
    await wait("document.querySelectorAll('.srp-recovery').length === 2")
    assert.deepEqual(orders.slice(2), [{ order: "rent.stop" }, { order: "rent.go" }])
    console.log("Two taps required. A new sleep disarmed the old offer. Only scoped backup, inspection, Stop and Resume were sent.")
    await tap("Usage & connections")
    await wait(`!!${target("Try again")}`)
    await audit()
    await tap("Try again")
    await wait("document.querySelector('.srp-services')?.innerText.includes('Missing')")
    await audit()
    assert.equal(queries, 2)
    await tap("Usage & connections")
    send("settings", { ...main, rent_state: { ...main.rent_state, balance_usd: 0 } })
    await wait("!document.querySelector('.srp-recovery')")
    send("settings", main)
    await wait("document.querySelectorAll('.srp-recovery').length === 2")
    send("project", { ...project, rule: "only", servers: [] })
    await wait("!document.querySelector('.srp-recovery')")
    send("project", project)
    await wait("document.querySelectorAll('.srp-recovery').length === 2")
    await page.eval("window.offline = true")
    send("project", { ...project, name: "Offline" })
    await wait("document.querySelector('.srp-head')?.innerText.includes('Offline') && !document.querySelector('.srp-recovery')")
    await page.eval("window.offline = false")
    send("settings", { ...main, rent: { ...main.rent, on: false } })
    await wait("document.querySelector('.srp-head')?.innerText.includes('Off') && !document.querySelector('.srp-recovery')")
    send("project", { ...project, archived: now })
    send("settings", main)
    await wait("document.querySelector('.srp-head')?.innerText.includes('Automatic') && !document.querySelector('.srp-recovery')")
    for (const role of ["member", "guest"]) {
      server.publish("live", snapshot(role))
      await wait("!document.querySelector('.srp-panel,.srp-recovery') && document.querySelectorAll('.sv-machine').length === 3")
      const report = await audit()
      assert(!await page.eval("document.body.innerText.includes('$')"))
      console.log(role, JSON.stringify(report))
      await shot(role + "-360")
    }
    assert.equal(orders.length, 4)
    console.log("Lazy service status. No actions offline, disabled, archived, low wallet, disallowed worker, workspace owner or guest. No raw failures or keys.")
  })
} finally {
  server.stop(true)
  site.close()
}
