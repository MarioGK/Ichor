/** The quota page in real browsers: the owner signs in once inside the frame and stays signed in, no other page can show it, and a member gets no frame. */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { firstRead } from "../quota-frame.ts"
import { ChromiumBrowser, findWebKit, WebKitBrowser, type PageHandle } from "../phone.ts"
import { findChromium } from "../page-kit.ts"
import { startLive } from "../live-kit.ts"
import { FAKE_SECRETS, FAKE_QUOTA_PASS, FAKE_QUOTA_USER, startFakeQuota } from "../quota-fake.ts"

const assets = process.env.QUOTA_DIR
const required = ["login.html", "quota.html", "quota-assets/quota.js", "quota-assets/quota-core.js", "quota-assets/quota.css"]
if (assets) {
  const missing = required.filter(file => !existsSync(join(assets, file)))
  if (missing.length) throw new Error(`Real Quota unverified: missing in ${assets}: ${missing.join(", ")}`)
  console.log(`Real Quota assets from ${assets} with synthetic accounts`)
} else console.log("Fixture only: QUOTA_DIR unset. External Disabled, Gemini chips and failure details unverified.")
const chrome = findChromium(), webkit = findWebKit().bin
if (!chrome) console.log("Chromium absent: Chromium checks skipped.")
if (!webkit) console.log("WebKit absent: WebKit checks skipped.")
if (!chrome && !webkit) { console.log("No browser: embedded page unverified."); process.exit(0) }
const need = (yes: unknown, what: string) => { if (!yes) throw new Error(what) }
/** `QUOTA_DIR` is the folder of the real page in the HomeLab; `OUT` a folder for pictures. */
const out = process.env.OUT, dir = mkdtempSync("/tmp/ichor-quota-page-")
if (out) mkdirSync(out, { recursive: true })
const framed = (p: PageHandle) => p.waitFor(`!!document.querySelector(".qf-box iframe[data-here]")`, "the frame")
/** WebKit still answers from the page before while the next one comes. */
async function open(p: PageHandle, base: string, mark: string) {
  await p.eval("window.before = true").catch(() => {})
  await p.navigate(`${base}/?${mark}#quota`)
  await p.waitFor(`!window.before && document.readyState === "complete"`, `the page ${mark}`)
}
/** Waits until the page in the frame says that it is at `path`. */
async function inside(p: PageHandle, path: string, ms = 10_000) {
  await p.eval(`window.__said = ""; if (!window.__hears) { window.__hears = true; addEventListener("message", e => { if (e.data?.quota) window.__said = e.data.quota }) } 1`)
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(80)) if (await p.eval(`document.querySelector("iframe")?.contentWindow.postMessage("what", "*"); window.__said`) === path) return true
  return false
}
type Servers = { fake: ReturnType<typeof startFakeQuota>; ichor: NonNullable<Awaited<ReturnType<typeof startLive>>>; elsewhere: string }
async function tryIt(name: string, p: PageHandle, { fake, ichor, elsewhere }: Servers) {
  const shot = async (what: string) => { const take = p.screenshot ?? p.picture; if (out && take) await Bun.write(`${out}/${name}-${what}.png`, await take()) }
  fake.setFrame(ichor.url)
  await p.setCookie("ichor", "owner", ichor.url)
  await p.setViewport(390, 844, "dark")
  await open(p, ichor.url, "first")
  await framed(p)
  need(await p.eval(`document.querySelector(".qf-box iframe").src === ${JSON.stringify(fake.url + "/")}`) && await inside(p, "/login"),
    `${name}: first owner navigation did not reach the gateway sign-in`)
  for (const [w, h] of [[360, 740], [390, 844], [1440, 900]] as const) {
    // Opened anew at each width: WebKit without a window does not lay an open page out again when it gets narrower.
    await p.setViewport(w, h, "dark"); await open(p, ichor.url, `w=${w}`); await framed(p); await p.waitFor(`innerWidth === ${w} && document.documentElement.scrollWidth <= innerWidth`, `${w} px without scrolling sideways`, 8_000); await Bun.sleep(150)
    const s = await p.eval<{ wide: number; frame: number[]; box: number[]; bar: number; small: string[] }>(`(() => {
      const r = e => { const b = e.getBoundingClientRect(); return [b.left, b.top, b.right, b.bottom].map(Math.round) }
      const bar = document.querySelector(".mn-phonebar"), seen = e => e.getClientRects().length > 0
      return { wide: document.documentElement.scrollWidth, frame: r(document.querySelector(".qf-box iframe")), box: r(document.querySelector("main")), bar: bar && seen(bar) ? r(bar)[1] : innerHeight,
        small: [...document.querySelectorAll(".qf-page a, .qf-page button")].filter(e => seen(e) && e.getBoundingClientRect().height < 44).map(e => e.textContent) } })()`)
    need(s.wide <= w, `${name} ${w}: scrolls sideways (${s.wide})`)
    need(s.frame[0] === s.box[0] && s.frame[2] === s.box[2] && s.frame[3] === s.bar && s.frame[1]! <= 170, `${name} ${w}: the frame does not fill the page: ${JSON.stringify(s)}`)
    need(!s.small.length, `${name} ${w}: too small for a thumb: ${s.small}`)
    await shot(`login-${w}`)
  }
  // Signing in once, in the frame, is enough: also after opening Ichor anew.
  need(await inside(p, "/login"), `${name}: the frame does not show the sign-in`)
  fake.resetCounts()
  await p.eval(`document.querySelector("iframe").contentWindow.postMessage(${JSON.stringify({ user: FAKE_QUOTA_USER, password: FAKE_QUOTA_PASS })}, "*")`)
  need(await inside(p, "/"), `${name}: signing in inside the frame does not work`)
  const reopen = async (mark: string) => {
    await open(p, ichor.url, mark); await framed(p)
    need(await inside(p, "/") && !fake.counts.login, `${name}: one has to sign in again`)
  }
  need(fake.counts.login === 1, `${name}: expected one frame login`)
  if (assets) await firstRead(name, p, fake, reopen, shot)
  fake.resetCounts()
  await reopen("again")
  await p.eval(`fetch("/quota").then(r => r.json()).then(q => { window.readerSignedIn = q.line.reads }); 1`)
  await p.waitFor("window.readerSignedIn === false", "frame sign-in leaves the shared reader signed out")
  for (const [w, h] of [[360, 740], [390, 844], [1440, 900]] as const) { await p.setViewport(w, h, "dark"); await open(p, ichor.url, `in=${w}`); await framed(p); await Bun.sleep(assets ? 1500 : 200); await shot(`in-${w}`) }

  // It cannot be reached, and comes back with one tap.
  fake.setMode("redirect_other_host")
  await open(p, ichor.url, `away`)
  await p.waitFor(`document.querySelector(".qf-over[role=alert]")?.textContent.includes("does not answer") && !document.querySelector("iframe")`, "the sentence")
  await p.setViewport(390, 844, "dark"); await shot("away-390")
  fake.setMode("ok")
  await p.eval(`document.querySelector(".qf-over button").click()`); await framed(p)

  // Another page: the browser itself refuses. The same page shows it when the rules let it, so the test can see it.
  await open(p, elsewhere, "other"); await Bun.sleep(500)
  need(!await inside(p, "/", 1_500), `${name}: another page can show the quota page`)
  fake.setFrame(elsewhere); await open(p, elsewhere, "let"); await Bun.sleep(500)
  need(await inside(p, "/"), `${name}: the test for another page sees nothing`)
  fake.setFrame(ichor.url)

  // A member: what is left, no frame, and the address nowhere.
  await p.clearCookies(); await p.setCookie("ichor", "mem", ichor.url)
  await open(p, ichor.url, `mem`)
  await p.waitFor(`!!document.querySelector(".qf-left .qf-dim")`, "the page of the member"); await Bun.sleep(500)
  need(await p.eval(`!document.querySelector("iframe, .qf-tab") && !document.documentElement.outerHTML.includes(${JSON.stringify(fake.url)})`), `${name}: a member gets the frame or its address`)
  await p.eval(`fetch("/quota").then(r => r.ok && r.json()).then(q => { window.memberQuota = q }); 1`)
  await p.waitFor("Array.isArray(window.memberQuota?.models)", "the restricted member readings")
  const member = await p.eval<string>(`JSON.stringify(window.memberQuota) + document.documentElement.outerHTML`)
  need(![fake.url, "@example.com", ...Object.values(FAKE_SECRETS)].some(value => member.includes(value)),
    `${name}: a member received private Quota data`)
  await shot("member-390")
  await p.clearCookies()
}

/** Each browser has an Ichor, a quota page and another page of its own, so that both are tried at the same time. */
async function browser(name: string, launch: () => Promise<{ newPage(o?: object): Promise<PageHandle>; close(): Promise<void> }>) {
  const fake = startFakeQuota({ dir: assets }), ichor = await startLive({}, false, { QUOTA_URL: fake.url })
  // A made-up other page that wants to show the quota page too.
  const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(`<!doctype html><iframe src="${fake.url}/login" style="width:300px;height:300px"></iframe>`, { headers: { "content-type": "text/html" } }) })
  const b = await launch()
  try {
    if (!ichor) { console.log("No python3 here: embedded page unverified."); return true }
    await tryIt(name, await b.newPage({ ignoreHttpErrors: true }), { fake, ichor, elsewhere: `http://127.0.0.1:${other.port}` })
    console.log(`ok   ${name} (${assets ? "real assets" : "fixture only"})`)
    return true
  } catch (e) { console.log(`FAIL ${name}: ${e instanceof Error ? e.message : e}`); return false } finally { await b.close(); await ichor?.close(); fake.stop(); other.stop(true) }
}
const done = await Promise.all([
  ...(chrome ? [browser("chromium", () => ChromiumBrowser.launch(chrome, dir))] : []),
  ...(webkit ? [browser("webkit", () => WebKitBrowser.launch(webkit))] : []),
])
rmSync(dir, { recursive: true, force: true })
process.exit(done.every(Boolean) ? 0 : 1)
