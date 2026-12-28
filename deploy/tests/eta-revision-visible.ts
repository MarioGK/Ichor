/** Exercise the real hook and observer with deterministic presentation times and intersections. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { findChromium, serveModule, withPage } from "../page-kit.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Chromium unavailable; visible revision checks skipped.")
  process.exit(0)
}
const web = resolve(import.meta.dir, "../../src/web")
const dir = mkdtempSync(join(tmpdir(), "ichor-revision-"))
const entry = join(dir, "harness.tsx")
writeFileSync(entry, `
import { createElement } from "react"
import { createRoot } from "react-dom/client"
import { flushSync } from "react-dom"
import { useEtaRevision } from ${JSON.stringify(join(web, "eta-revision.ts"))}
import { useLiveStore } from ${JSON.stringify(join(web, "live.ts"))}
import { etaSeenRef } from ${JSON.stringify(join(web, "eta-seen.ts"))}

const requests = []
window.fetch = async (_, init) => {
  requests.push(JSON.parse(init.body))
  return new Response(null, { status: 204 })
}
let active = true
Object.defineProperty(document, "hidden", { get: () => !active })
Object.defineProperty(document, "visibilityState", { get: () => active ? "visible" : "hidden" })
function tab(value) {
  active = value
  flushSync(() => document.dispatchEvent(new Event("visibilitychange")))
}
const observers = []
window.IntersectionObserver = class {
  constructor(cb) { this.cb = cb }
  observe(node) { this.node = node; observers.push(this) }
  disconnect() { this.stopped = true }
}
function fire(key = "a", intersect = true, stale = false) {
  flushSync(() => {
    for (const io of [...observers]) {
      if (io.node.id === key && (stale || !io.stopped)) io.cb([{target: io.node, isIntersecting: intersect}])
    }
  })
}
function login(id = "one", role = "owner", archived = false, state = "open") {
  flushSync(() => useLiveStore.setState({
    me: {id, role}, state, seen: true,
    quest: [{id:"q", project:"p", state:"building"}],
    project: [{id:"p", archived: archived ? 1 : undefined}],
  }))
}
function Line({name, est}) {
  const {ref, revision} = useEtaRevision(est)
  return createElement("p", {ref, id:name, "data-pair":JSON.stringify(revision)}, est.text)
}
const roots = new Map()
function show(n, tick = 0, key = "a", target = "live") {
  if (!roots.has(key)) roots.set(key, createRoot(document.body.appendChild(document.createElement("div"))))
  const est = n ? {
    known:true, issuedAt: 1800000000000 + tick * 60000, middle:n*60000, high:n*60000, low:n*60000,
    presentation:{quest:"q", middleMin:n, start:"shown", target, version:"eta-2:kept"},
    text:(target === "live" ? "Live" : "Done") + " in about " + n + " min",
  } : {known:false, text:"Too early to say"}
  flushSync(() => roots.get(key).render(createElement(Line, {name:key, est})))
}
function drop(key = "a") {
  flushSync(() => roots.get(key).unmount())
  roots.delete(key)
}
function pair(key = "a") {
  return JSON.parse(document.getElementById(key).dataset.pair ?? "null")
}
function short() {
  const el = document.body.appendChild(document.createElement("span"))
  el.id = "short"
  el.textContent = "· about 11 min"
  etaSeenRef("q", "short", "about 11 min")(el)
  fire("short")
}
Object.assign(window, {login, showEta:show, fire, drop, tab, pair, requests, short})
`)

let server: Awaited<ReturnType<typeof serveModule>> | undefined
try {
  server = await serveModule({entry, title: "Visible revisions", bodyHtml: "<main></main>"})
  await withPage({chromeBin, viewport: "desktop"}, async page => {
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
      source: "window.WebSocket = class { send() {} close() {} }",
    })
    await page.goto(server!.url)
    await page.waitFor("!!window.showEta", {label: "revision harness"})
    const check = async (script: string, previousMin?: number, currentMin?: number, deltaMin?: number) => {
      assert.deepEqual(await page.eval(script + "; pair()"), previousMin === undefined ? null :
        {bound:"middleMin", previousMin, currentMin, deltaMin}, script)
    }
    await check('login(); short(); showEta(11); fire(); showEta(10,1); fire()')
    await check('showEta(18,1); fire("a",false); tab(false); fire()')
    await check('showEta(13,1); fire(); tab(true)', 10, 13, 3)
    await check('fire(); tab(true); showEta(13,1); fire(); drop(); showEta(13,1); fire("a",true,true)', 10, 13, 3)
    await check('fire("a",true,true); showEta(12,2); fire()', 10, 13, 3)
    await check('showEta(12,2,"b"); fire("b"); showEta(8,2); fire(); fire("b"); tab(true)', 12, 8, -4)
    await check('showEta(16,1,"b"); fire("b"); drop("b"); showEta(14,2); fire()', 8, 14, 6)
    await check('showEta(15,2,"a","done"); fire()')
    await check('showEta(0); showEta(12,3,"a","done"); fire()')
    assert.deepEqual(await page.eval("requests"), [{quest:"q", form:"short", text:"about 11 min"}])

    await page.eval('drop()')
    await check('login("two"); showEta(9,3,"a","done"); fire("a",true,true)')
    await check('showEta(10,3,"a","done"); fire()', 9, 10, 1)
    for (const denied of ['login("two","member")', 'login("two","guest")', 'login("ichor-try")',
      'login("two","owner",true)', 'login("two","owner",false,"closed")']) {
      await check(denied + '; showEta(17,4); fire("a",true,true); showEta(16,4); fire()')
      await check('drop(); login("two"); showEta(11,4); fire()')
      await check('showEta(12,4); fire()', 11, 12, 1)
    }
    await check('showEta(15,4); document.getElementById("a").hidden = true; fire()')
    await check('document.getElementById("a").hidden = false; showEta(18,4); fire("a",false)')
    await check('document.getElementById("a").textContent = "wrong"; fire()')
    await check('showEta(14,4); fire("a",true,true)', 12, 14, 2)
  })
  console.log("Visible ETA comparisons passed across countdowns, remounts, visibility and owner scope changes.")
} finally {
  server?.close()
  rmSync(dir, {recursive:true, force:true})
}
