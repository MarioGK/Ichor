/** Addresses in words, tried in a browser: opened, loaded again, back and forward, an old link, a click, a new name, signing in and a notification.
 *  In Chromium and, where it is there, in WebKit, at 360, 390 and 1440 px. Harbor is shared with Mem, Quarry is the owner's alone. */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startIchor } from "../page-kit.ts"
import { ChromiumBrowser, findChromium, findWebKit, WebKitBrowser, type PageHandle } from "../phone.ts"
import { freePort } from "../side.ts"

function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what) }
const now = Date.now(), port = freePort(), url = `http://127.0.0.1:${port}`

// Serve sign-in on the same origin as the seeded TerraScale database.
let databaseUrl: string | undefined
const fake = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(r, proxy): Promise<Response> {
    const at = new URL(r.url)
    if (at.pathname === "/oauth/authorize") { const q = at.searchParams; return new Response(null, { status: 303, headers: { location: `${q.get("redirect_uri")}?code=${q.get("nonce")}&state=${q.get("state")}` } }) }
    if (at.pathname === "/oauth/userinfo") return Response.json({ sub: "boss", email: "owner@example.com", email_verified: true, name: "Boss" })
    if (at.pathname !== "/oauth/token") {
      if (!databaseUrl) return new Response("Test database is not ready", { status: 503 })
      const response = await fetch(new Request(new URL(at.pathname + at.search, databaseUrl), r))
      // A quiet database subscription can legitimately wait between events.
      // Preserve ordinary request deadlines, including sign-in and navigation.
      if (response.headers.get("content-type")?.startsWith("text/event-stream")) proxy.timeout(r, 0)
      return response
    }
    const claims = { iss: `http://127.0.0.1:${fake.port}`, aud: "ichor", exp: Date.now() / 1000 + 60, sub: "boss", nonce: new URLSearchParams(await r.text()).get("code") }
    return Response.json({ access_token: "token", id_token: `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x` })
  },
})

const models = { god: "p/m", leader: "p/m", party: "p/m", judge: "p/m", helper: "p/m" }
const god = (id: string, name: string, x = {}) => ({ kind: "project", id, doc: { id, name, url: `https://example.invalid/${id}.git`, branch: "main", rule: "any", servers: [], push: "ask", models, ...x } })
const quest = (id: string, n: number, project: string, title: string) => ({ kind: "quest", id, doc: { id, n, project, title, goal: "A goal", state: "stopped", round: 1, at: now - n * 60_000, ended: now } })
const HARBOR = "0190000000010000000000aa", QUARRY = "0190000000020000000000bb"
const server = await startIchor({
  docs: [god(HARBOR, "Harbor", { members: ["mem"], was: ["old-room"] }), god(QUARRY, "Quarry"), quest("q-83", 83, HARBOR, "Paint the long pier"), quest("q-84", 84, QUARRY, "Cut the stone"),
    quest("harbor-one", 1, HARBOR, "Mend the sail"), quest("quarry-one", 1, QUARRY, "Polish the marble"),
    { kind: "user", id: "mem", doc: { id: "mem", name: "Mem", email: "mem@example.com", role: "guest", at: 1 } }],
  env: { ICHOR_PORT: `${port}`, ICHOR_ORIGIN: url, ICHOR_OWNER: "owner@example.com", TS_URL: `http://127.0.0.1:${fake.port}`, TS_OAUTH: JSON.stringify({ client_id: "ichor", client_secret: "secret" }) },
  beforeStart: (_home, ts) => {
    databaseUrl = ts.url
    for (const [id, email] of [["boss", "owner@example.com"], ["mem", "mem@example.com"]]) {
      ts.seedSession({ token: id!, user: id!, email: email!, via: "ts", until: now + 3_600_000 })
    }
  },
}).catch(error => {
  fake.stop(true)
  throw error
})
const dir = mkdtempSync(join(tmpdir(), "ichor-address-")), browsers: { close(): Promise<void> }[] = []

// --- What the server gives ---
const get = (path: string, accept = "text/html,application/xhtml+xml") => fetch(url + path, { headers: { accept }, redirect: "manual" })
const app = await (await get("/")).text()
for (const path of ["/harbor", "/harbor/83-paint", "/never-was", "/settings/models", "/folder/a/b.md", "/harbor/83-x/changes/quest/src/app.js"]) {
  const r = await get(path)
  need(r.status === 200 && r.headers.get("content-security-policy") && await r.text() === app, `${path} does not give the app`)
}
need(![...app.matchAll(/(?:src|href)="([^"]+)"/g)].some(m => !m[1]!.startsWith("/")), "The page loads something by a relative address")
const rules = async (path: string) => (await fetch(url + path, { headers: { accept: "text/html", cookie: "ichor=boss" } })).headers.get("content-security-policy")
need(await rules("/") !== (await get("/")).headers.get("content-security-policy") && await rules("/") === await rules("/harbor/83"), "The owner's page has other rules at another address")
need((await fetch(`${url}/quota`, { headers: { cookie: "ichor=mem" } })).headers.get("content-type")?.includes("json") && await (await get("/quota")).text() === app, "The quota is a page and an answer")
for (const [path, accept] of [["/chunk-gone.js", undefined], ["/harbor", "*/*"], ["/agents/x", undefined], ["/api/state", undefined], ["/media/x", undefined], ["/live", undefined], ["/eta/seen", undefined]] as const) need((await get(path, accept)).status >= 400, `${path} gives the app`)

// Chrome can discard a DOM read while the old document is being replaced.
// Repeat only an observation, once within the same deadline. Never replay a
// click, sign-in, history operation or navigation when its outcome is unknown.
async function waitForDocument(page: PageHandle, expression: string, label: string) {
  const end = Date.now() + 25_000
  try { await page.waitFor(expression, label, 25_000) }
  catch (error) {
    const left = end - Date.now()
    if (page.engine !== "chromium" || left <= 0 || !(error instanceof Error) ||
        error.message !== "Inspected target navigated or closed") throw error
    await page.waitFor(expression, label, left)
  }
}

async function tryIt(name: string, page: PageHandle, width: number) {
  const said = (what: string) => `${name}, ${width} px: ${what}`
  const steps: string[] = []
  const at = async (path: string, shows = "true") => {
    await waitForDocument(page, `location.pathname + location.search + location.hash === ${JSON.stringify(path)} && document.querySelector(".app") && (${shows})`, said(`${path} with ${shows}`))
      .catch(async e => { throw new Error(`${(e as Error).message}, but the page is at ${await page.eval("location.href")} after ${steps.join(", ")}`) })
    steps.push(path)
  }
  // A new page, not the one from before that still stands there for a moment.
  const open = async (to: string) => {
    await page.eval("window.before = true").catch(() => {})
    await page.navigate(to)
    await waitForDocument(page, `!window.before && document.readyState === "complete"`, said(`opening ${to}`))
  }
  const QUEST = `document.querySelector(".gq-page, .questpage")?.textContent.includes("Paint the long pier")`
  const NOWHERE = `document.querySelector(".gt-inline-wrap, main.center")?.innerText`
  await page.setViewport(width, width < 700 ? 844 : 900, "dark")

  // Signing in comes back to the address that one wanted.
  await page.clearCookies()
  await open(`${url}/harbor/83-paint`)
  // In one step: the page draws itself anew while it tries to connect.
  await page.waitFor(`(() => { const a = document.querySelector('a[href^="/auth/login?to="]'); a?.click(); return !!a })()`, said("the way to sign in"))
  await at("/harbor/83", QUEST)

  // Loaded again in the middle of a quest, an old title, only the number.
  await page.eval("window.before = true; location.reload()")
  await waitForDocument(page, "!window.before", said("loading it again"))
  await at("/harbor/83", QUEST)
  await open(`${url}/harbor/83`)
  await at("/harbor/83", QUEST)

  const harborOne = `document.querySelector(".gq-page")?.textContent.includes("Mend the sail")`
  const quarryOne = `document.querySelector(".gq-page")?.textContent.includes("Polish the marble")`
  async function checkScope(owner: boolean) {
    await open(url + "/harbor/1-old-title")
    await at("/harbor/1", harborOne)
    await page.eval("window.before = true; location.reload()")
    await waitForDocument(page, "!window.before", said("reloading Harbor Q1"))
    await at("/harbor/1", harborOne)
    await page.eval(owner ? `location.hash = "#w/${QUARRY}/quest/quarry-one"` : `location.hash = "#w/${HARBOR}/quest/q-83"`)
    await at(owner ? "/quarry/1" : "/harbor/83", owner ? quarryOne : QUEST)
    await page.eval("history.back()")
    await at("/harbor/1", harborOne)

    // Even inside a valid row a mismatched link must not inherit the row's actions.
    await page.eval(`(() => {
      const row = document.createElement("div")
      row.dataset.quest = "harbor-one"
      const link = document.createElement("a")
      link.textContent = "Quest"
      row.append(link)
      document.querySelector(".app").append(row)
      window.tryMenu = href => {
        link.href = href
        return !(href ? link : row).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }))
      }
    })()`)
    for (const href of ["", "/harbor/1"]) {
      await page.waitFor(`window.tryMenu(${JSON.stringify(href)})`, said("quest menu ready"))
      await page.waitFor(`document.querySelector(".context-menu [data-action=copy-number]") && document.querySelector(".context-menu strong").textContent.includes("Mend the sail")`, said("Harbor Q1 actions"))
      await page.eval(`document.querySelector('.context-menu [aria-label="Close menu"]').click()`)
      await page.waitFor(`!document.querySelector(".context-menu")`, said("menu closed"))
    }
    const wrong = ["/harbor/quest/quarry-one", "/harbor/84-cut-the-stone"]
    for (const path of wrong) {
      need(!await page.eval<boolean>(`window.tryMenu(${JSON.stringify(path)})`), said("unexpected actions for " + path))
    }
    for (const path of wrong) {
      await open(url + path)
      await at(path, `document.querySelector(".gq-page[data-missing]")?.textContent.includes("This quest is gone")`)
    }
  }
  await checkScope(true)
  await open(url + "/harbor")
  await at("/harbor/chat", 'document.querySelector(".gchat")')
  await page.eval(`location.hash = "#w/${HARBOR}/city/old%2Fname/q-83"`)
  await at("/harbor/83", QUEST)
  await page.eval("history.back()")
  await at("/harbor/chat", 'document.querySelector(".gchat")')
  await page.eval("history.forward()")
  await at("/harbor/83", QUEST)
  await open(url + "/harbor/city/old%2Fname/quarry-one")
  await at("/harbor/chat", 'document.querySelector(".gchat")')
  await open(url + "/#r/old-room/quest/harbor-one")
  await at("/harbor/1", harborOne)

  // Links from before turn into words, on a fresh page and inside of an open one, and leave no step of their own behind.
  await open(`${url}/#w/${HARBOR}/quest/q-83`)
  await at("/harbor/83", QUEST)
  await page.eval(`location.hash = "#w/${HARBOR}/board"`)
  await at("/harbor/board")
  await page.eval(`location.hash = "#w/${QUARRY}/setup"`)
  await at("/quarry/settings", `document.querySelector(".st-side")`)
  await page.eval("history.back()"); await at("/harbor/board")
  await page.eval("history.back()"); await at("/harbor/83", QUEST)
  await page.eval("history.forward()"); await at("/harbor/board")
  await open(`${url}/#r/old-room`)
  await at("/harbor/chat")

  // A link in the page: its words are there before it is opened in a new tab or copied, and a click stays in the page.
  await open(`${url}/harbor/board`)
  await at("/harbor/board", `document.querySelector("aside")`)
  const link = await page.eval<string>(`(() => {
    window.stays = true
    const a = document.createElement("a"); a.id = "try"; a.href = "#w/${HARBOR}/quest/q-83"; a.textContent = "x"; document.body.append(a)
    a.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))
    return a.href })()`)
  need(link === `${url}/harbor/83`, said(`a link says ${link}`))
  await page.eval(`document.getElementById("try").click()`)
  await at("/harbor/83", `window.stays && ${QUEST}`)
  await page.eval("history.back()"); await at("/harbor/board", "window.stays")

  // A click on a notification, a new one and one that was sent before.
  for (const [to, there] of [["/quarry/84", "/quarry/84"], ["/quarry/84-cut-the-stone", "/quarry/84"], [`/#w/${HARBOR}/quest/q-83`, "/harbor/83"]]) {
    await page.eval(`navigator.serviceWorker ? navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: { go: ${JSON.stringify(url + to)} } })) : location.assign(${JSON.stringify(url + to)})`)
    await at(there!)
  }

  // One's own pages, and the first page.
  for (const path of ["/servers", "/quota", "/schedules", "/settings/models", "/menu", "/"]) { await open(url + path); await at(path) }
  const wide = await page.eval<number>("document.documentElement.scrollWidth - innerWidth")
  need(wide <= 0, said(`the page scrolls ${wide} px sideways`))

  // A workspace that one may not see looks like one that never was.
  await page.clearCookies(); await page.setCookie("ichor", "mem", url)
  await checkScope(false)
  const seen: string[] = []
  for (const path of ["/quarry", "/never-was", "/quarry/84-cut-the-stone", "/never-was/84-cut-the-stone", "/quarry/1", "/never-was/1"]) {
    await open(url + path); await at(path, NOWHERE)
    seen.push(await page.eval<string>(`document.querySelector("main").innerText`))
  }
  need(seen[0] === seen[1] && seen[2] === seen[3] && seen[4] === seen[5] && !/quarry|stone|marble/i.test(seen.join()), said(`a workspace of somebody else: ${JSON.stringify(seen)}`))
  await open(`${url}/harbor/83-x`); await at("/harbor/83", QUEST)
  // WebKit calls a load that ended with its page a matter of access control.
  const faults = (await page.takeErrors()).filter(e => !/401|403|404|WebSocket|due to access control checks/i.test(e))
  need(!faults.length, said(`errors: ${faults.join("; ")}`))
}

try {
  const chrome = findChromium(), webkit = findWebKit()
  need(chrome, "There is no Chromium here.")
  const one = async (name: string, b: { newPage(o?: { ignoreHttpErrors?: boolean }): Promise<PageHandle>; close(): Promise<void> }) => {
    browsers.push(b)
    for (const width of [360, 390, 1440]) { const page = await b.newPage({ ignoreHttpErrors: true }); await tryIt(name, page, width); await page.close(); console.log(`${name} at ${width} px, ${Math.round((Date.now() - now) / 1000)} s`) }
  }
  const b = await ChromiumBrowser.launch(chrome, dir)
  await Promise.all([one("Chromium", b), webkit.bin && WebKitBrowser.launch(webkit.bin).then(w => one("WebKit", w))])
  if (!webkit.bin) console.log(`WebKit was not tried: ${webkit.why}`)

  // A new name while the page is open: the bar follows, and the old address still leads there.
  const page = await b.newPage({ ignoreHttpErrors: true })
  await page.setViewport(390, 844, "dark"); await page.setCookie("ichor", "boss", url)
  await page.navigate(`${url}/harbor/board`)
  await waitForDocument(page, `document.querySelector(".app")`, "the board")
  const ws = new WebSocket(`${url.replace("http", "ws")}/live`, { headers: { cookie: "ichor=boss", origin: url } } as never)
  await new Promise(r => { ws.onopen = r })
  ws.send(JSON.stringify({ order: "project", id: HARBOR, name: "Größe Bucht" }))
  await page.waitFor(`location.pathname === "/grosse-bucht/board"`, "the new name in the bar")
  await page.navigate(`${url}/harbor/83`)
  await waitForDocument(page, `location.pathname === "/grosse-bucht/83"`, "the old name still leads there")
  ws.close()
  console.log(`Addresses in words in ${webkit.bin ? "Chromium and WebKit" : "Chromium"}: opened, loaded again, back, old links, signing in, notifications, new name.`)
} finally {
  for (const b of browsers) await b.close().catch(() => {})
  await server.close(); fake.stop(true)
  rmSync(dir, { recursive: true, force: true })
}
process.exit(0)
