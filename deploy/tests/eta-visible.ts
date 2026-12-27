/**
 * Visible owner ETA acknowledgement through the real EtaLine ref:
 * a mounted, visible, intersecting numeric estimate submits its exact first text once;
 * hidden tabs/elements, off-screen, detached, unmounted, guest, member, trying, closed
 * and unknown content sends nothing; failed observations survive rerenders, keep the
 * first pending payload, coalesce by quest and retry transient failures with bounded backoff.
 */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { etaSeenRef } from "../../src/web/eta-seen.ts"
import { findChromium, serveModule, withPage, type Page } from "../page-kit.ts"

assert.equal(typeof etaSeenRef, "function", "src/web/eta-seen.ts must export etaSeenRef")
assert.equal(typeof etaSeenRef("q", "full", "Too early to say"), "function", "unknown text must still return a ref callback")
assert.equal(typeof etaSeenRef("q", "full", "Live in about 20 min, at most 25 min"), "function", "numeric text returns a ref callback")
etaSeenRef("q", "full", "Live in about 20 min, at most 25 min")(null)

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Chromium unavailable; visible ETA checks skipped.")
  process.exit(0)
}

type RequestRecord = {
  url: string
  method: string
  headers: Record<string, string>
  credentials: string
  redirect: string
  body: { quest: string; form: "full" | "short"; text: string }
  at: number
}

const repo = resolve(import.meta.dir, "../..")
const web = join(repo, "src/web")
const dir = mkdtempSync(join(tmpdir(), "ichor-eta-visible-"))
const entry = join(dir, "harness.tsx")
writeFileSync(entry, `
import { createElement } from "react"
import { flushSync } from "react-dom"
import { createRoot } from "react-dom/client"
import { EtaLine } from ${JSON.stringify(join(web, "now.tsx"))}
import { useLiveStore } from ${JSON.stringify(join(web, "live.ts"))}

const app = document.getElementById("app")
let visible = true
Object.defineProperty(document, "hidden", { configurable: true, get: () => !visible })
Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visible ? "visible" : "hidden" })

const io = {
  all: [],
  fire(el, isIntersecting, includeDisconnected = false) {
    for (const observer of [...io.all]) {
      if (!includeDisconnected && observer.disconnected) continue
      if (!observer.targets.includes(el)) continue
      observer.cb([{ target: el, isIntersecting, intersectionRatio: isIntersecting ? 1 : 0 }], observer)
    }
  },
}
window.IntersectionObserver = class {
  constructor(cb, opts) {
    this.cb = cb
    this.opts = opts
    this.targets = []
    this.disconnected = false
    io.all.push(this)
  }
  observe(el) { this.targets.push(el) }
  unobserve(el) { this.targets = this.targets.filter(target => target !== el) }
  disconnect() { this.disconnected = true }
}

const net = {
  requests: [],
  mode: "ok",
  status: 503,
  failuresLeft: 0,
  retryAfter: "",
  reset(mode = "ok", status = 503, failuresLeft = 0, retryAfter = "") {
    this.requests.length = 0
    this.mode = mode
    this.status = status
    this.failuresLeft = failuresLeft
    this.retryAfter = retryAfter
  },
  respond() {
    if (net.mode === "throw") throw new TypeError("offline")
    if (net.mode === "fail" || (net.mode === "failOnce" && net.failuresLeft-- > 0)) {
      const headers = {}
      if (net.retryAfter) headers["retry-after"] = net.retryAfter
      return new Response(null, { status: net.status, headers })
    }
    return new Response(null, { status: 204 })
  },
}
const realFetch = window.fetch.bind(window)
window.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  if (url !== "/eta/seen") return realFetch(input, init)
  let body
  try { body = JSON.parse(String(init.body)) } catch { body = String(init.body) }
  net.requests.push({
    url,
    method: init.method,
    headers: Object.fromEntries(new Headers(init.headers ?? {}).entries()),
    credentials: init.credentials,
    redirect: init.redirect,
    body,
    at: performance.now(),
  })
  return net.respond()
}

const entries = new Map()
let seq = 0
function unmount(key) {
  const entry = entries.get(key)
  if (!entry) return
  flushSync(() => entry.root.unmount())
  entry.host.remove()
  entries.delete(key)
}
function clear() {
  for (const key of [...entries.keys()]) unmount(key)
}
function make(opts) {
  const key = opts.key ?? "k" + (++seq)
  const host = document.createElement("div")
  host.dataset.etaHost = key
  if (!opts.detached) app.appendChild(host)
  const root = createRoot(host)
  const render = (quest, text, extra = {}) => {
    const eta = opts.noEta
      ? undefined
      : opts.unknown
        ? { known: false, middle: 0, low: 0, high: 0, text: "Too early to say", ...extra }
        : {
            known: true,
            middle: 1_200_000,
            low: 600_000,
            high: 1_500_000,
            text,
            ...(quest ? { presentation: { quest, middleMin: 20, upperMin: 25, start: "shown", target: "live", version: "eta-1:kept" } } : {}),
            ...extra,
          }
    flushSync(() => root.render(createElement(EtaLine, { eta, large: opts.large, id: opts.id })))
  }
  render(opts.quest, opts.text, opts.extra)
  entries.set(key, { host, root, render })
  return key
}
function setLive(me, state = "open") {
  const cur = useLiveStore.getState()
  const seen = state === "open"
  useLiveStore.setState({ me, state, seen, snap: { ...cur.snap, me, state, seen } })
}
const testApi = {
  io,
  net,
  resetRequests(mode, status = 503, failuresLeft = 0, retryAfter = "") {
    net.reset(mode, status, failuresLeft, retryAfter)
  },
  setLive,
  owner(id = "owner-1") { return { id, name: "Owner", email: "owner@example.invalid", role: "owner", at: 1 } },
  guest(id = "guest-1") { return { id, name: "Guest", email: "guest@example.invalid", role: "guest", at: 1 } },
  member(id = "member-1") { return { id, name: "Member", email: "member@example.invalid", role: "member", at: 1 } },
  trying() { return { id: "ichor-try", name: "", email: "", role: "owner", at: 0 } },
  mount(opts) { return make(opts) },
  update(key, quest, text, extra = {}) {
    const entry = entries.get(key)
    if (entry) entry.render(quest, text, extra)
  },
  unmount,
  clear,
  node(key) { return entries.get(key)?.host.querySelector(".eta-line-main") ?? null },
  text(key) { return testApi.node(key)?.textContent ?? null },
  hide(key, mode = "display") {
    const host = entries.get(key)?.host
    if (!host) return
    if (mode === "display") host.style.display = "none"
    else if (mode === "hidden") host.hidden = true
    else host.style.visibility = "hidden"
  },
  show(key) {
    const host = entries.get(key)?.host
    if (!host) return
    host.style.display = ""
    host.hidden = false
    host.style.visibility = ""
  },
  setVisible(value) {
    visible = value
    document.dispatchEvent(new Event("visibilitychange"))
  },
}
window.__etaTest = testApi
`)

const requests = (page: Page) => page.eval<RequestRecord[]>("window.__etaTest.net.requests")
const waitRequests = (page: Page, count: number, timeout = 4000) =>
  page.waitFor(`window.__etaTest.net.requests.length === ${count}`, { timeout, label: `${count} ETA request(s)` })

let server: Awaited<ReturnType<typeof serveModule>> | undefined
try {
  server = await serveModule({ entry, title: "ETA Visible Test", bodyHtml: '<div id="app"></div>' })
  const url = server.url
  await withPage({ chromeBin, viewport: "desktop" }, async page => {
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
      source: `
        class FakeWebSocket {
          static OPEN = 1
          static CLOSED = 3
          readyState = 1
          onopen = null
          onclose = null
          onmessage = null
          onerror = null
          constructor(url) { this.url = url }
          send() {}
          close() { this.readyState = 3 }
        }
        Object.defineProperty(window, "WebSocket", { configurable: true, writable: true, value: FakeWebSocket })
      `,
    })
    await page.goto(url)
    await page.waitFor("Boolean(window.__etaTest)", { label: "ETA visibility harness ready" })

    // 1. A visible owner EtaLine submits its exact full text once, and memo identity follows the quest.
    await page.eval(`window.__etaTest.clear()
      window.__etaTest.setLive(window.__etaTest.owner("owner-visible"))
      window.__etaTest.resetRequests("ok")`)
    await page.eval(`window.__etaTest.mount({
      key: "visible",
      quest: "q-visible",
      text: "Live in about 20 min, at most 25 min",
      extra: { stepText: "Build: about 5 min more, at most 10 min", longer: "Takes longer: a new plan was needed" },
    })`)
    assert.equal(await page.eval(`window.__etaTest.text("visible")`), "Live in about 20 min, at most 25 min")
    assert.equal((await requests(page)).length, 0, "a mounted estimate waits for intersection")
    await page.eval(`window.__etaTest.io.fire(window.__etaTest.node("visible"), true)`)
    await waitRequests(page, 1)
    const first = (await requests(page))[0]!
    assert.equal(first.url, "/eta/seen")
    assert.equal(first.method, "POST")
    assert.equal(first.headers["content-type"], "application/json")
    assert.equal(first.credentials, "same-origin")
    assert.equal(first.redirect, "error")
    assert.deepEqual(first.body, { quest: "q-visible", form: "full", text: "Live in about 20 min, at most 25 min" })

    await page.eval(`window.__etaTest.io.fire(window.__etaTest.node("visible"), true)
      window.__etaTest.setVisible(true)`)
    await Bun.sleep(80)
    assert.equal((await requests(page)).length, 1, "duplicate intersections do not resend")

    await page.eval(`window.__etaTest.update("visible", "q-visible", "Live in about 15 min, at most 20 min")`)
    assert.equal(await page.eval(`window.__etaTest.text("visible")`), "Live in about 15 min, at most 20 min")
    await page.eval(`window.__etaTest.io.fire(window.__etaTest.node("visible"), true)`)
    await Bun.sleep(80)
    assert.equal((await requests(page)).length, 1, "a completed observation survives rerenders without resending")

    await page.eval(`window.__etaTest.update("visible", "q-visible", "Live in about 20 min, at most 25 min")`)
    await page.eval(`window.__etaTest.io.fire(window.__etaTest.node("visible"), true)`)
    await Bun.sleep(50)
    assert.equal((await requests(page)).length, 1, "the handled quest stays handled")
    await page.eval(`window.__etaTest.update("visible", "q-memo-2", "Live in about 20 min, at most 25 min")`)
    await page.eval(`window.__etaTest.io.fire(window.__etaTest.node("visible"), true)`)
    await waitRequests(page, 2)
    assert.deepEqual((await requests(page))[1]!.body, {
      quest: "q-memo-2", form: "full", text: "Live in about 20 min, at most 25 min",
    })

    // 2. Hidden, off-screen, detached, unmounted, closed, guest, member, trying and unknown content sends nothing.
    await page.eval(`window.__etaTest.clear()
      window.__etaTest.setLive(window.__etaTest.owner("owner-exclusions"))
      window.__etaTest.resetRequests("ok")`)
    await page.eval(`window.__etaTest.setVisible(false)
      window.__etaTest.mount({ key: "tab", quest: "q-tab", text: "Live in about 10 min, at most 12 min" })
      window.__etaTest.io.fire(window.__etaTest.node("tab"), true)`)
    await Bun.sleep(60)
    assert.equal((await requests(page)).length, 0, "a hidden tab sends nothing")
    await page.eval(`window.__etaTest.setVisible(true)`)
    await page.waitFor(`window.__etaTest.net.requests.some(r => r.body.quest === "q-tab")`, { label: "visible tab observes" })

    await page.eval(`window.__etaTest.mount({ key: "hiddenDisplay", quest: "q-hidden-display", text: "Live in about 10 min, at most 12 min" })
      window.__etaTest.hide("hiddenDisplay", "display")
      window.__etaTest.io.fire(window.__etaTest.node("hiddenDisplay"), true)
      window.__etaTest.mount({ key: "hiddenAttr", quest: "q-hidden-attr", text: "Live in about 10 min, at most 12 min" })
      window.__etaTest.hide("hiddenAttr", "hidden")
      window.__etaTest.io.fire(window.__etaTest.node("hiddenAttr"), true)
      window.__etaTest.mount({ key: "hiddenVis", quest: "q-hidden-vis", text: "Live in about 10 min, at most 12 min" })
      window.__etaTest.hide("hiddenVis", "visibility")
      window.__etaTest.io.fire(window.__etaTest.node("hiddenVis"), true)`)
    await Bun.sleep(80)
    assert.deepEqual((await requests(page)).filter(r => r.body.quest.startsWith("q-hidden")).length, 0, "hidden elements send nothing")
    await page.eval(`window.__etaTest.show("hiddenDisplay")
      window.__etaTest.io.fire(window.__etaTest.node("hiddenDisplay"), true)`)
    await page.waitFor(`window.__etaTest.net.requests.some(r => r.body.quest === "q-hidden-display")`, { label: "shown element observes" })

    await page.eval(`window.__etaTest.mount({ key: "off", quest: "q-offscreen", text: "Live in about 10 min, at most 12 min" })
      window.__etaTest.io.fire(window.__etaTest.node("off"), false)
      window.__etaTest.mount({ key: "detached", detached: true, quest: "q-detached", text: "Live in about 10 min, at most 12 min" })
      window.__etaTest.io.fire(window.__etaTest.node("detached"), true)
      window.__etaTest.mount({ key: "stale", quest: "q-unmounted", text: "Live in about 10 min, at most 12 min" })
      window.__staleNode = window.__etaTest.node("stale")
      window.__etaTest.unmount("stale")
      window.__etaTest.io.fire(window.__staleNode, true, true)`)
    await Bun.sleep(80)
    const excludedSpace = (await requests(page)).filter(r => ["q-offscreen", "q-detached", "q-unmounted"].includes(r.body.quest))
    assert.equal(excludedSpace.length, 0, "off-screen, detached and unmounted nodes send nothing")
    await page.eval(`window.__etaTest.io.fire(window.__etaTest.node("off"), true)`)
    await page.waitFor(`window.__etaTest.net.requests.some(r => r.body.quest === "q-offscreen")`, { label: "on-screen element observes" })

    await page.eval(`window.__etaTest.setLive(window.__etaTest.owner("owner-closed"), "closed")
      window.__etaTest.mount({ key: "closed", quest: "q-closed", text: "Live in about 10 min, at most 12 min" })
      window.__etaTest.io.fire(window.__etaTest.node("closed"), true)`)
    await page.eval(`window.__etaTest.setLive(window.__etaTest.guest("guest-exclusions"))
      window.__etaTest.mount({ key: "guest", quest: "q-guest", text: "Live in about 10 min, at most 12 min" })
      window.__etaTest.io.fire(window.__etaTest.node("guest"), true)`)
    await page.eval(`window.__etaTest.setLive(window.__etaTest.member("member-exclusions"))
      window.__etaTest.mount({ key: "member", quest: "q-member", text: "Live in about 10 min, at most 12 min" })
      window.__etaTest.io.fire(window.__etaTest.node("member"), true)`)
    await page.eval(`window.__etaTest.setLive(window.__etaTest.trying())
      window.__etaTest.mount({ key: "try", quest: "q-try", text: "Live in about 10 min, at most 12 min" })
      window.__etaTest.io.fire(window.__etaTest.node("try"), true)`)
    await page.eval(`window.__etaTest.setLive(window.__etaTest.owner("owner-unknown"))
      window.__etaTest.mount({ key: "unknown", quest: "q-unknown", unknown: true })
      window.__etaTest.io.fire(window.__etaTest.node("unknown"), true)
      window.__etaTest.mount({ key: "legacy", quest: undefined, text: "Live in about 10 min, at most 12 min" })
      window.__etaTest.io.fire(window.__etaTest.node("legacy"), true)`)
    await Bun.sleep(100)
    const allowed = (await requests(page)).map(r => r.body.quest)
    assert.deepEqual(allowed, ["q-tab", "q-hidden-display", "q-offscreen"], "only actual visible owner estimates are sent")

    // 3. A failed observation survives rerenders, keeps the first payload and retries while the displayed forecast updates.
    await page.eval(`window.__etaTest.clear()
      window.__etaTest.setLive(window.__etaTest.owner("owner-retry"))
      window.__etaTest.resetRequests("failOnce", 503, 1)`)
    await page.eval(`window.__etaTest.mount({ key: "retry", quest: "q-retry", text: "Live in about 20 min, at most 25 min" })
      window.__etaTest.io.fire(window.__etaTest.node("retry"), true)`)
    await waitRequests(page, 1)
    await page.eval(`window.__etaTest.update("retry", "q-retry", "Live in about 15 min, at most 20 min")`)
    assert.equal(await page.eval(`window.__etaTest.text("retry")`), "Live in about 15 min, at most 20 min")
    await page.eval(`window.__etaTest.mount({ key: "retryDup", quest: "q-retry", text: "Live in about 10 min, at most 12 min" })
      window.__etaTest.io.fire(window.__etaTest.node("retry"), true)
      window.__etaTest.io.fire(window.__etaTest.node("retryDup"), true)`)
    await Bun.sleep(80)
    assert.equal((await requests(page)).length, 1, "a pending observation waits for its retry and coalesces by quest")
    await waitRequests(page, 2, 3000)
    const retried = await requests(page)
    assert.deepEqual(retried[1]!.body, retried[0]!.body, "the retry sends the original first payload")
    assert.deepEqual(retried[0]!.body, { quest: "q-retry", form: "full", text: "Live in about 20 min, at most 25 min" })
    assert.equal(await page.eval(`window.__etaTest.text("retry")`), "Live in about 15 min, at most 20 min")
    await Bun.sleep(450)
    assert.equal((await requests(page)).length, 2, "the successful retry is not repeated")

    await page.eval(`window.__etaTest.clear()
      window.__etaTest.resetRequests("throw")`)
    await page.eval(`window.__etaTest.mount({ key: "net", quest: "q-network", text: "Live in about 20 min, at most 25 min" })
      window.__etaTest.io.fire(window.__etaTest.node("net"), true)`)
    await waitRequests(page, 1)
    await page.eval(`window.__etaTest.net.mode = "ok"`)
    await waitRequests(page, 2, 3000)
    const network = await requests(page)
    assert.deepEqual(network[1]!.body, network[0]!.body, "a network failure retries the original payload")
    await Bun.sleep(450)
    assert.equal((await requests(page)).length, 2, "a recovered network observation is not repeated")

    await page.eval(`window.__etaTest.clear()
      window.__etaTest.resetRequests("fail", 400)`)
    await page.eval(`window.__etaTest.mount({ key: "refused", quest: "q-refused", text: "Live in about 20 min, at most 25 min" })
      window.__etaTest.io.fire(window.__etaTest.node("refused"), true)`)
    await waitRequests(page, 1)
    await Bun.sleep(550)
    assert.equal((await requests(page)).length, 1, "a refused observation is not retried")
    await page.eval(`window.__etaTest.mount({ key: "refusedDup", quest: "q-refused", text: "Live in about 15 min, at most 20 min" })
      window.__etaTest.io.fire(window.__etaTest.node("refusedDup"), true)`)
    await Bun.sleep(80)
    assert.equal((await requests(page)).length, 1, "a refused quest is settled")

    await page.eval(`window.__etaTest.clear()
      window.__etaTest.resetRequests("fail", 503)`)
    await page.eval(`window.__retryDelays = []
      window.__realSetTimeout = window.setTimeout.bind(window)
      window.setTimeout = function (fn, ms, ...args) {
        if ([300, 600, 1200, 2400, 4000].includes(ms)) {
          window.__retryDelays.push(ms)
          return window.__realSetTimeout(fn, 5, ...args)
        }
        return window.__realSetTimeout(fn, ms, ...args)
      }
      window.__etaTest.mount({ key: "bound", quest: "q-bound", text: "Live in about 20 min, at most 25 min" })
      window.__etaTest.io.fire(window.__etaTest.node("bound"), true)`)
    await waitRequests(page, 6, 3000)
    await Bun.sleep(60)
    assert.equal((await requests(page)).length, 6, "transient retries stop at the bounded limit")
    assert.deepEqual(await page.eval(`window.__retryDelays`), [300, 600, 1200, 2400, 4000], "exponential backoff stays bounded")
    await page.eval(`window.setTimeout = window.__realSetTimeout`)

    // 4. Account changes drop pending observations rather than carrying them to the new account.
    await page.eval(`window.__etaTest.clear()
      window.__etaTest.setLive(window.__etaTest.owner("account-a"))
      window.__etaTest.resetRequests("fail", 503)`)
    await page.eval(`window.__etaTest.mount({ key: "acct", quest: "q-account", text: "Live in about 20 min, at most 25 min" })
      window.__etaTest.io.fire(window.__etaTest.node("acct"), true)`)
    await waitRequests(page, 1)
    await page.eval(`window.__savedNode = window.__etaTest.node("acct")
      window.__etaTest.setLive(window.__etaTest.owner("account-b"))
      window.__etaTest.io.fire(window.__savedNode, true, true)`)
    await Bun.sleep(550)
    assert.equal((await requests(page)).length, 1, "an account change cancels pending retries and drops old observations")
  })
  console.log("Visible owner ETA checks passed: first text once, exclusions silent, retries preserved and bounded across rerenders.")
} finally {
  server?.close()
  rmSync(dir, { recursive: true, force: true })
}
