import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { keyboardChecks } from "../phone-transitions.ts"
import { auditPage, WebKitBrowser, type PageHandle } from "../phone.ts"

const options = {
  pageName: "search", context: "390x664 dark", width: 390, height: 664, theme: "dark",
  checkKeyboard: true, testVisualViewport: true,
} as const

// Drive the runner's actual predicates. Layout, visual height and React's panel
// update on separate observations. The first native restore sticks at 364.
async function keyboard(mode: "normal" | "field error" | "covered" | "always short") {
  let layout = 664, native = 664, bottom = 664, requested = 664
  let fake: number | null = null
  let stuck = true, fieldChecked = false, visualChecked = false
  const visual = () => fake ?? native
  const panel = { getBoundingClientRect: () => ({ top: 0, height: bottom, bottom }) }
  const document = { querySelector: () => panel }
  function evaluate(expr: string) {
    return Function("innerWidth", "innerHeight", "visualViewport", "document", "window", "return " + expr)(
      390, layout, { height: visual() }, document, { innerHeight: layout },
    )
  }
  const page: PageHandle = {
    engine: "webkit",
    async eval(expr) {
      if (expr.includes("const theme =")) return { faults: [] }
      if (expr.includes("const seenKeys")) return [{ idx: 0, label: "Search" }]
      if (expr.includes("el.focus()")) {
        fieldChecked = true
        assert.deepEqual([layout, native, fake, bottom], [364, 364, null, 364])
        if (mode === "field error") throw new Error("field evaluation failed")
        return { faults: [] }
      }
      return evaluate(expr)
    },
    async setViewport(_, height) {
      requested = height
      if (height === 663) stuck = false
    },
    async setFakeVisualViewport(height) {
      if (height !== null) {
        assert.deepEqual([layout, native, bottom], [664, 664, 664])
        visualChecked = true
      }
      fake = height
    },
    async waitFor(expr, label) {
      for (let tick = 0; tick < 6; tick++) {
        if (evaluate(expr)) return
        if (layout !== requested) layout = requested
        else if (native !== layout && !(stuck && layout === 664)) native = layout
        else if (mode !== "covered" || fake === null) bottom = mode === "always short" ? 364 : visual()
      }
      throw new Error("timeout: " + label)
    },
    async takeErrors() { return [] },
    async clearErrors() {}, async close() {}, async navigate() {}, async clearCookies() {}, async setCookie() {},
  }
  const faults = await auditPage(page, options)
  assert.equal(fieldChecked, true)
  assert.deepEqual([layout, native, fake], [664, 664, null])
  if (mode === "always short") {
    assert.equal(visualChecked, false)
    assert.match(JSON.stringify(faults), /restored Search panel/)
    return
  }
  assert.equal(visualChecked, true)
  assert.equal(bottom, 664)
  if (mode === "normal") assert.deepEqual(faults, [])
  else {
    assert.equal(faults.length, 1)
    assert.equal(faults[0]?.kind, "keyboard")
    assert.match(faults[0]!.detail, mode === "covered" ? /Search above the keyboard/ : /field evaluation failed/)
  }
  console.log("Search", mode, JSON.stringify(faults), "restored", layout, native, bottom)
}

// Use an in-memory inspector pipe. Target creation precedes createPage's reply.
// Commit replaces an in-flight evaluation of the previous, same-URL document.
async function navigation() {
  const reader = new EventEmitter()
  const writer = new EventEmitter()
  const url = "http://localhost:1234/"
  const send = (msg: object) => reader.emit("data", Buffer.from(JSON.stringify({ pageProxyId: "p", ...msg }) + "\0"))
  const create = (targetId: string, isProvisional: boolean) => send({
    method: "Target.targetCreated", params: { targetInfo: { targetId, type: "page", isPaused: true, isProvisional } },
  })
  const bootstrapped = new Set<string>(), resumed = new Set<string>()
  let contexts = 0
  const deleted: string[] = []
  let cookies = 0, navigations = 0, probes = 0, gateReads = 0, metrics = 0
  let width = 390, height = 664, visualWidth = 390, visualHeight = 664, fixed = false, touch = true
  const fixedHistory: boolean[] = []
  // Match real VisualViewport where width/height live on the prototype until overridden.
  const visual = Object.create({
    get width() { return visualWidth },
    get height() { return visualHeight },
  }) as { width: number; height: number }
  let missing = false, committed = false, evaluationError = false
  const old = { __phoneURL: url, __phoneBootstrapped: true }
  const current = { __phoneURL: url, __phoneBootstrapped: true, __setFakeVV() {}, __phoneErrors: [] as string[] }
  const document = {
    readyState: "loading",
    querySelector(selector: string) {
      if (selector === ".sr-panel") return {}
      if (selector === ".gt-screen") return { dataset: { gate: "connecting" } }
      if (!selector.includes("a.gk-btn") || missing || ++gateReads < 3) return null
      return { getBoundingClientRect: () => ({ height: 44 }) }
    },
  }
  function dispatch({ method, id, params }: any) {
    let result: any = {}
    if (method === "Playwright.createContext") result.browserContextId = "c" + ++contexts
    if (method === "Playwright.deleteContext") deleted.push(params.browserContextId)
    if (method === "Playwright.createPage") {
      create(contexts === 2 ? "old" : "stalled-" + contexts, false)
      result.pageProxyId = "p"
    }
    if (method === "Playwright.getAllCookies") result.cookies = ++cookies === 1 ? [{ name: "ichor" }] : []
    if (method === "Target.resume") {
      if (!params.targetId.startsWith("stalled-")) assert(bootstrapped.has(params.targetId), "resumed before bootstrap")
      resumed.add(params.targetId)
    }
    if (method === "Playwright.navigate") {
      navigations++
      assert.equal(cookies, 2)
      assert(resumed.has("old"))
      create("new", true)
    }
    if (method === "Emulation.setDeviceMetricsOverride" && committed) {
      metrics++
      // A height-only resize changes layout but leaves WPE's visual rect stale.
      if (width !== params.width) {
        visualWidth = params.width
        visualHeight = params.height
      }
      width = params.width
      height = params.height
      fixed = params.fixedLayout
      fixedHistory.push(Boolean(params.fixedLayout))
    }
    send({ id, result })
    if (method !== "Target.sendMessageToTarget") return
    const target = params.targetId
    const call = JSON.parse(params.message)
    if (target.startsWith("stalled-") && call.method === "Page.enable") {
      return send({
        method: "Target.dispatchMessageFromTarget",
        params: { targetId: target, message: JSON.stringify({ id: call.id, error: { message: "WebKit Page.enable timeout" } }) },
      })
    }
    const reply = (result: object) => send({
      method: "Target.dispatchMessageFromTarget",
      params: { targetId: target, message: JSON.stringify({ id: call.id, result }) },
    })
    // Hold the Runtime reply for one dispatch batch. A slow reply must not
    // block sending the bootstrap, and resume must still wait for the reply.
    if (call.method === "Runtime.enable") {
      queueMicrotask(() => {
        assert(bootstrapped.has(target), "bootstrap queued behind a slow Runtime.enable reply")
        assert(!resumed.has(target), "target resumed before Runtime.enable completed")
        reply({})
      })
      return
    }
    if (call.method === "Page.setBootstrapScript") bootstrapped.add(target)
    if (call.method === "Page.setTouchEmulationEnabled") touch = Boolean(call.params?.enabled)
    if (call.method !== "Runtime.evaluate") return reply({})
    const expr = call.params.expression
    if (target === "old" && navigations && ++probes === 2) {
      committed = true
      send({ method: "Target.didCommitProvisionalTarget", params: { oldTargetId: "old", newTargetId: "new" } })
      send({ method: "Target.targetDestroyed", params: { targetId: "old" } })
      return
    }
    assert(resumed.has(target))
    if (target === "new" && ++probes >= 4) document.readyState = "complete"
    if (missing && !evaluationError && expr.includes("a.gk-btn")) {
      evaluationError = true
      return reply({ wasThrown: true, result: { description: "gate evaluation failed" } })
    }
    const value = Function("window", "document", "location", "innerWidth", "innerHeight", "visualViewport", "return " + expr)(
      target === "old" ? old : current, target === "old" ? { readyState: "complete" } : document, { href: url }, width, height, visual,
    )
    reply({ result: { value } })
  }
  Object.assign(writer, { write(raw: string) { queueMicrotask(() => dispatch(JSON.parse(raw.slice(0, -1)))) } })
  const browser: WebKitBrowser = Reflect.construct(WebKitBrowser, [{ stdio: [null, null, null, writer, reader] }, async () => {}])
  const page = await browser.newPage()
  try {
    assert.deepEqual(deleted, ["c1"])
    assert(resumed.has("old"))
    await page.clearCookies()
    await page.setViewport(390, 664, "dark")
    await page.navigate(url)
    assert.equal(document.readyState, "complete")
    assert.equal(metrics, 1)
    const gate = `document.querySelector('.gt-screen[data-gate="locked"] a.gk-btn')?.getBoundingClientRect().height > 0`
    await page.waitFor(gate, "locked gate")
    assert.equal(gateReads, 3)
    for (const target of [364, 664]) {
      await page.setViewport(390, target, "dark")
      assert.deepEqual([width, height, visual.width, visual.height, fixed, touch], [390, target, 390, target, false, true])
      console.log("WebKit native resize", width, height, visual)
    }
    // Switching between desktop and mobile viewports must toggle touch without
    // ever flipping fixedLayout to true (which zeroes WPE 100dvh/vh/svh).
    await page.setViewport(1440, 900, "dark", false, false)
    assert.deepEqual([width, height, visual.width, visual.height, fixed, touch], [1440, 900, 1440, 900, false, false])
    await page.setViewport(390, 664, "dark", false, true)
    assert.deepEqual([width, height, visual.width, visual.height, fixed, touch], [390, 664, 390, 664, false, true])
    assert.ok(fixedHistory.every(v => v === false), `expected fixedLayout=false throughout, saw ${JSON.stringify(fixedHistory)}`)
    missing = true
    current.__phoneErrors.push("pageerror: startup failed")
    await assert.rejects(page.waitFor(gate, "missing locked gate", 80), /missing locked gate.*connecting.*startup failed.*gate evaluation failed/)
    assert.equal(navigations, 1)
    console.log("WebKit replacement, delayed document and gate, missing gate diagnostics", { navigations, probes, gateReads })
  } finally {
    await page.close()
  }
  await assert.rejects(browser.newPage(), /stalled-4.*Page.enable timeout/)
  assert.deepEqual(deleted, ["c1", "c2", "c3", "c4"])
}

// WPE can update layout without updating the visual rectangle for a height-only
// resize. Restore the emulated visual rectangle until the document is replaced.
for (const keyboardNative of [340, 640]) {
  let width = 360, height = 640, native = 640
  let fake: number | null = null
  const seen: string[] = []
  const evaluate = (expr: string) =>
    Function("innerWidth", "innerHeight", "visualViewport", "document", "return " + expr)(
      width, height, { height: fake ?? native }, {},
    )
  const page: PageHandle = {
    engine: "webkit",
    async eval(expr) {
      if (expr === "check the field") {
        assert.deepEqual([width, height, fake ?? native], [360, 340, 340])
        assert.equal(fake, keyboardNative === 640 ? 340 : null)
        seen.push(expr)
        return { faults: ["Field below keyboard"] }
      }
      return evaluate(expr)
    },
    async setViewport(nextWidth, nextHeight) {
      if (nextHeight === 340) native = keyboardNative
      width = nextWidth
      height = nextHeight
    },
    async setFakeVisualViewport(value) { fake = value },
    async waitFor(expr, label) { assert.ok(evaluate(expr), label) },
    async takeErrors() { return [] },
    async clearErrors() {}, async close() {}, async navigate() {}, async clearCookies() {}, async setCookie() {},
  }
  const faults = await keyboardChecks(page, { ...options, width: 360, height: 640, testVisualViewport: false },
    [{ idx: 0, label: "Name" }], () => "check the field")
  assert.deepEqual(seen, ["check the field"])
  assert.deepEqual([width, height, fake ?? native], [360, 640, 640])
  assert.equal(fake, keyboardNative === 340 ? 640 : null)
  assert.deepEqual(faults.map(f => f.detail), ["Field below keyboard"])
  console.log("WebKit restores the 360 × 640 viewport and reports covered fields.")
}

await keyboard("normal")
await keyboard("field error")
await keyboard("covered")
await keyboard("always short")
await navigation()
