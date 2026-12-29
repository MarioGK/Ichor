/** Run unchanged on both revisions. Print all three cold samples before failing on an early load. */
import { bundleWeb, DIFF_WORKER_PREFIX } from "../../src/bundle.ts"
import { startLive } from "../live-kit.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"
import { FAKE_QUOTA_PASS, FAKE_QUOTA_USER, startFakeQuota } from "../quota-fake.ts"

const errors = new Set<string>()
const check = (ok: boolean, message: string) => { if (!ok) errors.add(message) }
const markers = [
  { label: "Sign Ichor in", test: /Sign Ichor in/ },
  { label: "What is left of the models that work for you.", test: /What is left of the models that work for you\./ },
  // Match Quota's CSS rule, not route-motion's ".qf-page" selector string in the app shell.
  { label: ".qf-page rule", test: /\.qf-page\s*\{/ },
  { label: ".qf-box", test: /\.qf-box/ },
]
const schedules = "Shortens notes and instructions, joins doubles, and drops what is outdated."
const assets = new Map<string, string>()
const files = await bundleWeb()
const html = await files.get("/")!.body.text()
for (const [path, file] of files) {
  if (!path.startsWith(DIFF_WORKER_PREFIX) && /\.(?:js|css)$/.test(path)) assets.set(path, await file.body.text())
}

function contains(paths: Set<string>, marker: string | RegExp) {
  return [...paths].some(path => {
    const text = assets.get(path)
    return text !== undefined && (typeof marker === "string" ? text.includes(marker) : marker.test(text))
  })
}

function before(paths: Set<string>, phase: string) {
  for (const path of paths) for (const marker of markers) {
    check(!marker.test.test(assets.get(path)!), `${phase} already includes ${marker.label} in ${path}`)
  }
}

// Follow static imports and re-exports even when the HTML only names a small entry module.
function initialGraph() {
  const js = new Bun.Transpiler({ loader: "js" })
  const graph = new Set<string>()
  function visit(specifier: string, from = "/") {
    const path = new URL(specifier, "http://ichor" + from).pathname
    if (graph.has(path)) return
    graph.add(path)
    const source = assets.get(path)
    if (!source) throw new Error(`Missing production asset ${path} from ${from}`)
    if (path.endsWith(".js")) {
      for (const dep of js.scanImports(source)) if (dep.kind === "import-statement") visit(dep.path, path)
    } else {
      for (const match of source.matchAll(/@import\s*(?:url\()?["']([^"']+)["']/g)) visit(match[1]!, path)
    }
  }
  for (const match of html.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)=["']([^"']+)["']/gi)) {
    if (/\.(js|css)$/.test(match[1]!)) visit(match[1]!)
  }
  for (const ext of [".js", ".css"]) check([...graph].some(p => p.endsWith(ext)), `No initial ${ext} found`)
  return graph
}

const graph = initialGraph()
before(graph, "initial graph")
for (const marker of markers) {
  const found = [...assets].filter(([, text]) => marker.test.test(text)).map(([path]) => path)
  console.log(marker.label, found.join(", "))
  check(found.some(path => !graph.has(path)), `No deferred asset for ${marker.label}`)
  check(!marker.test.test(html), `Inline Quota in HTML: ${marker.label}`)
}

// A stylesheet shipped as text in a JS chunk contributes only to that chunk's gzip size.
const sizes = new Map<string, number>()
function report(label: string, paths: Set<string>) {
  let js = 0, css = 0
  for (const path of paths) {
    const size = sizes.get(path) ?? Bun.gzipSync(Buffer.from(assets.get(path)!)).byteLength
    sizes.set(path, size)
    if (path.endsWith(".css")) css += size
    else js += size
  }
  console.log(`${label} gzip bytes JS=${js} CSS=${css} total=${js + css} resources=${paths.size}`)
}
report("static graph", graph)

// loadRest schedules the next idle callback only after p.load().catch(...).then(...) settles.
// Hold the first callback for the initial snapshot. Observe the last promise chained synchronously
// inside each callback, restoring then before any module executes. A queued successor counts as
// pending already, even on the old revision where Quota follows Schedules.
const observe = `(() => {
  if (window !== top) return
  // Test idle prefetch on a fast link; Chromium's default localhost downlink can be < 2.5 Mbps.
  Object.defineProperty(navigator, "connection", {
    configurable: true,
    value: Object.assign(new EventTarget(), { effectiveType: "4g", downlink: 10, rtt: 50, saveData: false }),
  })
  performance.setResourceTimingBufferSize(5000)
  const idle = window.idleRun = { queued: 0, finished: 0, media: 0, reads: 0 }
  const fetch = window.fetch
  window.fetch = function(input, init) {
    const url = new URL(input.url || input, location.href)
    if (url.origin === location.origin && url.pathname === "/quota" && (init?.method || input.method || "GET") === "GET")
      idle.reads++
    return fetch.apply(this, arguments)
  }
  const schedule = window.requestIdleCallback.bind(window)
  window.requestIdleCallback = (callback, options) => {
    // scheduleMediaPrefetch waits once before loading and once after each of five imports.
    if (options?.timeout === 4000) return schedule(deadline => {
      callback(deadline)
      idle.media++
    }, options)
    if (options?.timeout !== 2000) return schedule(callback, options)
    idle.queued++
    const run = deadline => {
      const then = Promise.prototype.then
      let tail
      Promise.prototype.then = function(...args) { return tail = then.apply(this, args) }
      try { callback(deadline) } finally { Promise.prototype.then = then }
      tail.then(() => idle.finished++)
    }
    if (idle.queued > 1) return schedule(run, options)
    idle.release = () => schedule(run, options)
    return 0
  }
})()`

async function snapshot(page: Page) {
  const { paths, reads } = await page.eval<{ paths: string[]; reads: number }>(`(() => {
    const urls = performance.getEntriesByType("resource").map(e => new URL(e.name))
    const paths = urls.filter(u => u.origin === location.origin).map(u => u.pathname)
    return { paths, reads: Math.max(idleRun.reads, paths.filter(p => p === "/quota").length) }
  })()`)
  const resources = new Set(paths.filter(p => /\.(js|css)$/.test(p) && p !== "/sw.js"))
  for (const path of resources) if (!assets.has(path)) throw new Error(`Unaccounted browser asset ${path}`)
  return { paths: resources, reads }
}

async function sample(page: Page, url: string, role: "owner" | "mem", run: number) {
  const label = `${role} #${run}`
  await page.cdp("Network.setCookie", { name: "ichor", value: role, url, path: "/", httpOnly: true })
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: observe })
  await page.goto(url + "/#w/harbor/chat")
  const button = `[...document.querySelectorAll(".mn-foot-btn")].find(b => b.lastElementChild?.textContent === "Quota")`
  await page.waitFor(`idleRun.release && document.querySelector(".chatpane") && !!${button}`)
  const initial = await snapshot(page)
  report(label + " initial", initial.paths)
  for (const path of graph) check(initial.paths.has(path), `${label} did not request ${path}`)
  await page.eval("idleRun.release()")
  const count = await page.waitFor<number>("idleRun.media >= 6 && idleRun.finished === idleRun.queued && idleRun.finished", { timeout: 30_000 })
  const idle = await snapshot(page)
  report(label + ` after idle (${count} pages)`, idle.paths)
  check(count >= 8 && !contains(initial.paths, schedules) && contains(idle.paths, schedules), `${label} missing idle Schedules`)
  before(idle.paths, label + " through idle")
  check(idle.reads === 0, `${label} GET /quota before opening`)

  await page.eval(`${button}.click()`)
  const owner = role === "owner"
  await page.waitFor(owner ? '!!document.querySelector(".qf-box iframe[data-here]")'
    : 'document.querySelector(".qf-left section")?.textContent.includes("Claude")')
  const open = await snapshot(page)
  const added = new Set([...open.paths].filter(path => !idle.paths.has(path)))
  report(label + " opening increment", added)
  for (const marker of markers) check(contains(added, marker.test), `${label} opening did not fetch ${marker.label}`)
  check(open.reads > idle.reads, `${label} no new GET /quota`)
  const styled = await page.eval<boolean>(`(() => {
    const root = document.querySelector(".qf-page")
    const content = root.querySelector("${owner ? ".qf-box" : ".qf-left"}")
    const style = getComputedStyle(root)
    return root.checkVisibility() && content.clientHeight > 0 && style.display === "flex" &&
      style.flexDirection === "column" && ${owner ? 'getComputedStyle(content).position === "relative"'
        : 'getComputedStyle(content).display === "grid" && !root.querySelector("iframe, .qf-tab")'}
  })()`)
  check(styled, `${label} Quota not visible with its role's layout`)
  console.log(`${label} GET /quota before=${idle.reads} after=${open.reads} styled=${styled} added=${[...added].join(",")}`)
}

async function measure() {
  const fake = startFakeQuota()
  try {
    const live = await startLive({}, false, { QUOTA_URL: fake.url })
    if (!live) return console.log("No python3. Browser requests, applied styles and cold samples NOT PROVEN.")
    try {
      fake.setFrame(live.url)
      const login = await fetch(live.url + "/quota/login", {
        method: "POST", headers: { cookie: "ichor=owner", origin: live.url, "content-type": "application/json" },
        body: JSON.stringify({ user: FAKE_QUOTA_USER, password: FAKE_QUOTA_PASS }),
      })
      if (!login.ok || !(await login.json() as { reads: boolean }).reads) throw new Error("Fake Quota login failed")
      for (let run = 1; run <= 3; run++) for (const role of ["owner", "mem"] as const) {
        await withPage({ viewport: "desktop" }, page => sample(page, live.url, role, run))
      }
    } finally { await live.close() }
  } finally { fake.stop() }
}

if (findChromium()) await measure()
else console.log("No Chromium. Browser requests, applied styles and cold samples NOT PROVEN.")
if (errors.size) throw new Error([...errors].join("\n"))
console.log("Quota is outside the initial production graph.")
