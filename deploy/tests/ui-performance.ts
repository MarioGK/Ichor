/**
 * Strict regression tests for Ichor UI & animation runtime performance:
 * 1. Unit/contract checks: ImpactFrameCache reuse & selective invalidation,
 *    page-activity WAAPI pause/resume when hidden, scoped :has() selectors,
 *    stepped pulse token, and adaptive elapsed clock pause-on-hidden.
 * 2. Real Chrome (sandbox active, --headless=new, one browser at a time) checks:
 *    - Hidden-tab zero-work gate (0 RAF, 0 timers, 0 style recalcs, 0 layouts).
 *    - Visible-idle timer & layout gate on aged quests (0 RAF, 0 1s timers, 0 layouts).
 *    - Chat hover isolation (ChatRowShell keeps sibling rows untouched, 0 list rebuilds).
 *    - 60-quest board impact animation (Scene 0): < 1.0 layouts/frame and
 *      main-thread script+style+layout <= 6.94 ms/frame (144 Hz CPU headroom budget).
 */
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fakeLive, god, leader, part, quest } from "../fake-live.ts"
import { createImpactFrameCache } from "../../src/web/effects/frame-cache.ts"
import { syncPageHidden } from "../../src/web/effects/page-activity.ts"

const REPO = resolve(import.meta.dir, "../..")
const REQUIRE_BROWSER = process.argv.includes("--require-browser")

// --- 1. Unit & Static Contract Checks ---

function testFrameCache() {
  const listeners = new Map<string, Set<EventListener>>()
  const vvListeners = new Map<string, Set<EventListener>>()
  type Observed = (records: Array<{ type: string; addedNodes: Array<{ nodeType: number }>; removedNodes: Array<{ nodeType: number }> }>) => void
  const observer: { callback?: Observed } = {}
  let observerDisconnected = false

  const origWindow = (globalThis as Record<string, unknown>).window
  const origDocument = (globalThis as Record<string, unknown>).document
  const origMO = (globalThis as Record<string, unknown>).MutationObserver

  const fakeWin = {
    addEventListener(type: string, fn: EventListener) {
      let s = listeners.get(type)
      if (!s) listeners.set(type, (s = new Set()))
      s.add(fn)
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn)
    },
    visualViewport: {
      addEventListener(type: string, fn: EventListener) {
        let s = vvListeners.get(type)
        if (!s) vvListeners.set(type, (s = new Set()))
        s.add(fn)
      },
      removeEventListener(type: string, fn: EventListener) {
        vvListeners.get(type)?.delete(fn)
      },
    },
  }

  let captionQueries = 0
  const fakeDoc = {
    querySelectorAll(sel: string) {
      if (sel === "[data-effect-caption]") captionQueries++
      return []
    },
  }

  class FakeMO {
    constructor(cb: Observed) { observer.callback = cb }
    observe() {}
    disconnect() { observerDisconnected = true }
  }

  ;(globalThis as Record<string, unknown>).window = fakeWin
  ;(globalThis as Record<string, unknown>).document = fakeDoc
  ;(globalThis as Record<string, unknown>).MutationObserver = FakeMO

  try {
    const root = {} as HTMLElement
    const cache = createImpactFrameCache(root)

    // Clip caching across frames
    let clipCalls = 0
    const clipRect = { left: 10, top: 20, right: 310, bottom: 220, width: 300, height: 200 }
    const c1 = cache.clip(() => { clipCalls++; return clipRect })
    assert.equal(clipCalls, 1)
    assert.deepEqual(c1, clipRect)

    // Adjacent caching across frames
    let adjQueries = 0
    const card = { contains: () => false } as unknown as HTMLElement
    const sibling = {
      contains: () => false,
      getBoundingClientRect: () => ({ left: 10, top: 40, right: 310, bottom: 90, width: 300, height: 50 }),
    }
    const pane = {
      querySelectorAll() { adjQueries++; return [card, sibling] },
    } as unknown as HTMLElement
    const a1 = cache.adjacent(pane, card, clipRect as DOMRect)
    assert.equal(adjQueries, 1)
    assert.equal(a1.length, 1)

    // Caption caching
    cache.captions()
    assert.equal(captionQueries, 1)

    cache.commit()
    assert.equal(cache.isDirty(), false)

    // Next frames reuse all cached geometry with zero DOM queries
    cache.clip(() => { clipCalls++; return clipRect })
    cache.adjacent(pane, card, clipRect as DOMRect)
    cache.captions()
    assert.equal(clipCalls, 1, "clip should stay cached after commit")
    assert.equal(adjQueries, 1, "adjacent should stay cached after commit")
    assert.equal(captionQueries, 1, "captions should stay cached after commit")

    // Pure text-node mutation (e.g., percentage counter tick) must NOT invalidate cache
    assert.ok(observer.callback, "cache registers a mutation observer")
    observer.callback([{ type: "childList", addedNodes: [{ nodeType: 3 }], removedNodes: [{ nodeType: 3 }] }])
    assert.equal(cache.isDirty(), false, "text-only mutation must not invalidate geometry cache")

    // Structural element mutation MUST invalidate cache
    observer.callback([{ type: "childList", addedNodes: [{ nodeType: 1 }], removedNodes: [] }])
    assert.equal(cache.isDirty(), true, "structural element mutation must invalidate geometry cache")
    cache.commit()

    // Scroll event MUST invalidate cache
    for (const fn of listeners.get("scroll") ?? []) fn({} as Event)
    assert.equal(cache.isDirty(), true, "scroll event must invalidate geometry cache")

    // syncCanvas writes style & size only when changed and returns dpr=1
    let styleWrites = 0
    const backing: Record<string, string> = {}
    const styleProxy = new Proxy(backing, {
      set(t, k, v) { styleWrites++; t[String(k)] = String(v); return true },
    })
    const fakeCanvas = { width: 0, height: 0, style: styleProxy } as unknown as HTMLCanvasElement
    const dpr1 = cache.syncCanvas(fakeCanvas, clipRect)
    assert.equal(dpr1, 1, "pixel-art impact canvas should use 1x backing store")
    assert.equal(fakeCanvas.width, 300)
    assert.equal(fakeCanvas.height, 200)
    assert.equal(styleWrites, 4)

    const dpr2 = cache.syncCanvas(fakeCanvas, clipRect)
    assert.equal(dpr2, 1)
    assert.equal(styleWrites, 4, "unchanged clip must cause zero style writes")

    cache.dispose()
    assert.equal(observerDisconnected, true, "dispose must disconnect MutationObserver")
    assert.equal(listeners.get("scroll")?.size ?? 0, 0, "dispose must remove scroll listener")
    assert.equal(vvListeners.get("resize")?.size ?? 0, 0, "dispose must remove visualViewport listener")
  } finally {
    ;(globalThis as Record<string, unknown>).window = origWindow
    ;(globalThis as Record<string, unknown>).document = origDocument
    ;(globalThis as Record<string, unknown>).MutationObserver = origMO
  }
}

function testPageActivity() {
  const origDocument = (globalThis as Record<string, unknown>).document
  const runningAnim = {
    playState: "running" as AnimationPlayState,
    pauses: 0,
    plays: 0,
    pause() { this.pauses++; this.playState = "paused" },
    play() { this.plays++; this.playState = "running" },
  }
  const alreadyPausedAnim = {
    playState: "paused" as AnimationPlayState,
    pauses: 0,
    plays: 0,
    pause() { this.pauses++; this.playState = "paused" },
    play() { this.plays++; this.playState = "running" },
  }

  let hidden = false
  const fakeDoc = {
    get hidden() { return hidden },
    getAnimations: () => [runningAnim, alreadyPausedAnim],
  }
  ;(globalThis as Record<string, unknown>).document = fakeDoc

  try {
    hidden = true
    syncPageHidden()
    assert.equal(runningAnim.playState, "paused")
    assert.equal(runningAnim.pauses, 1)
    assert.equal(alreadyPausedAnim.pauses, 0, "must not touch already-paused animation")

    hidden = false
    syncPageHidden()
    assert.equal(runningAnim.playState, "running")
    assert.equal(runningAnim.plays, 1)
    assert.equal(alreadyPausedAnim.plays, 0, "must not resume animations paused by other code")
  } finally {
    ;(globalThis as Record<string, unknown>).document = origDocument
  }
}

function testStaticPerfContracts() {
  const tokensCss = readFileSync(join(REPO, "src/web/design/tokens.css"), "utf8")
  assert.match(tokensCss, /--pulse:\s*2s\s+steps\(2,\s*end\)/, "pulse token should use stepped keyframes for low idle CPU")
  assert.doesNotMatch(tokensCss, /\[data-page-hidden="true"\]\s*\*/, "must not add universal hidden selector overhead")

  const replyCss = readFileSync(join(REPO, "src/web/reply.css"), "utf8")
  for (const m of replyCss.matchAll(/\.scroller:has\(([^)]+)\)/g)) {
    assert.ok(m[1]!.trim().startsWith(">"), `scroller :has() must be direct-child scoped, found: ${m[0]}`)
  }

  const foldTs = readFileSync(join(REPO, "src/web/game/chat/use-reply-fold.ts"), "utf8")
  assert.ok(foldTs.includes('!root.hasAttribute("aria-hidden")'), "fold fast-path must guard collapsed aria-hidden elements")

  const clockTsx = readFileSync(join(REPO, "src/web/game/kit/clock.tsx"), "utf8")
  assert.ok(clockTsx.includes("export function useElapsedClock"), "useElapsedClock must be exported for adaptive elapsed timers")
  assert.ok(clockTsx.includes('document.addEventListener("visibilitychange"'), "clocks must pause on hidden visibilitychange")
}

// --- 2. Real Chrome (Sandbox Active) Runtime Performance Checks ---

function findRealChrome(): string | null {
  for (const p of [
    process.env.ICHOR_CHROME,
    "/usr/local/bin/google-chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  ]) {
    if (p && existsSync(p)) return p
  }
  return null
}

async function freePort(): Promise<number> {
  return await new Promise((ok, fail) => {
    const s = createServer()
    s.once("error", fail)
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address()
      const p = typeof addr === "object" && addr ? addr.port : 0
      s.close(() => ok(p))
    })
  })
}

class CDP {
  private ws: WebSocket
  private nextId = 1
  private pending = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void }>()

  constructor(url: string) {
    this.ws = new WebSocket(url)
    this.ws.onmessage = ev => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; error?: { code: number; message: string }; result?: unknown }
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!
        this.pending.delete(msg.id)
        if (msg.error) p.fail(new Error(`CDP ${msg.error.code}: ${msg.error.message}`))
        else p.ok(msg.result)
      }
    }
    this.ws.onclose = () => {
      for (const p of this.pending.values()) p.fail(new Error("CDP closed"))
      this.pending.clear()
    }
  }

  async ready() {
    if (this.ws.readyState === 1) return
    await new Promise<void>((ok, fail) => {
      this.ws.onopen = () => ok()
      this.ws.onerror = () => fail(new Error("CDP ws error"))
    })
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++
    return new Promise((ok, fail) => {
      this.pending.set(id, { ok: ok as (v: unknown) => void, fail })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  close() {
    try { this.ws.close() } catch {}
  }
}

async function getMetrics(cdp: CDP): Promise<Record<string, number>> {
  const res = await cdp.send<{ metrics: Array<{ name: string; value: number }> }>("Performance.getMetrics")
  const out: Record<string, number> = {}
  for (const m of res.metrics) out[m.name] = m.value
  return out
}

async function evalJs<T = unknown>(cdp: CDP, expression: string): Promise<T> {
  const res = await cdp.send<{ result?: { value: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>(
    "Runtime.evaluate",
    { expression, awaitPromise: true, returnByValue: true },
  )
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "eval error")
  }
  return res.result?.value as T
}

async function waitFor(cdp: CDP, expr: string, label: string, timeoutMs = 15_000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    if (await evalJs<boolean>(cdp, expr)) return
    await Bun.sleep(60)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function createWorkspaceFeed() {
  const now = Date.now()
  const h = 3600e3
  const quests = Array.from({ length: 60 }, (_, i) => {
    const n = i + 1
    const state = i < 10 ? "asking" : i < 30 ? "working" : i < 40 ? "posted" : "delivered"
    // All quests aged > 15 min so adaptive elapsed clock keeps idle board off the 1s timer.
    return quest(n, "Lantern", state, {
      hero: i % 2 === 0 ? "Rowan" : "Sable",
      title: `Optimize rendering pipeline and state sync for subsystem ${n}`,
      at: now - (75 - i) * 180_000,
      ...(state === "delivered" ? { ended: now - (i < 48 ? 0.5 : 4) * h, built: `Delivered subsystem ${n}.` } : {}),
      ...(state === "asking" ? {
        plan: { summary: `Plan ready for subsystem ${n}.`, tests: [], risks: [], assumed: [] },
        events: [{ at: now - h, what: "planned" }],
      } : {}),
      ...(state === "working" ? { events: [{ at: now - 45 * 60_000, what: "taken" }] } : {}),
    })
  })
  const tasks = Array.from({ length: 20 }, (_, i) => {
    const qn = i + 11
    return [
      part(qn, 1, "done", { run: { started: now - 30 * 60_000, ended: now - 20 * 60_000, server: "gamma", model: "a/b" } }),
      part(qn, 2, "running", { run: { started: now - 15 * 60_000, server: "gamma", model: "a/b" } }),
      part(qn, 3, "waiting"),
    ]
  }).flat()
  const messages = Array.from({ length: 80 }, (_, i) => ({
    id: `m${i + 1}`,
    project: "Lantern",
    from: i % 2 === 1 ? "god" : "you",
    by: i % 2 === 1 ? undefined : "me",
    at: now - (100 - i) * 60_000,
    text: i % 5 === 0
      ? `Detailed update ${i + 1}: verified navigation transitions, board filters, scroll behavior, and layout stability across phone and desktop widths without losing focus or selection.\n\nSecond paragraph confirming checks passed cleanly.`
      : `Workspace message ${i + 1}: checking frame timing and UI smoothness.`,
  }))
  return fakeLive({
    user: [{ id: "me", name: "Olive", email: "o@example.invalid", role: "owner", at: 1, feast: now - 60_000 }],
    project: [god("Lantern", { live: "https://lantern.example.invalid" })],
    leader: [leader("Rowan", "Lantern", { level: 3, streak: 5, wins: 12 }), leader("Sable", "Lantern", { level: 2, streak: 2, wins: 7 })],
    quest: quests,
    task: tasks,
    message: messages,
  })
}

async function runBrowserPerfChecks() {
  const chromeBin = findRealChrome()
  if (!chromeBin) {
    if (REQUIRE_BROWSER) throw new Error("Real Google Chrome not found for --require-browser")
    console.log("skip browser checks (real google-chrome not installed)")
    return
  }

  const live = await createWorkspaceFeed()
  const profileDir = mkdtempSync(join(tmpdir(), "ichor-perf-test-"))
  const cdpPort = await freePort()
  // Real Google Chrome headless with sandbox active (NO --no-sandbox).
  const proc = Bun.spawn([
    chromeBin,
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-sync",
    "--mute-audio",
    "--autoplay-policy=no-user-gesture-required",
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profileDir}`,
    "about:blank",
  ], { stdout: "ignore", stderr: "pipe" })

  let cdp: CDP | undefined
  try {
    let wsUrl = ""
    for (let i = 0; i < 120; i++) {
      if (proc.exitCode !== null) break
      try {
        const targets = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then(r => r.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>
        const page = targets.find(t => t.type === "page" && t.webSocketDebuggerUrl)
        if (page?.webSocketDebuggerUrl) { wsUrl = page.webSocketDebuggerUrl; break }
      } catch {}
      await Bun.sleep(100)
    }
    assert.ok(wsUrl, "Failed to connect to real Google Chrome CDP (sandbox active)")

    cdp = new CDP(wsUrl)
    await cdp.ready()
    await cdp.send("Page.enable")
    await cdp.send("Runtime.enable")
    await cdp.send("Performance.enable")
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
    })

    // Instrument RAF & timer counters before app loads.
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `
        localStorage.setItem("effects", JSON.stringify({ strength: "strong", sound: false, offered: true }));
        window.__perf = { raf: 0, intervals: 0, timeouts: 0 };
        const _raf = window.requestAnimationFrame.bind(window);
        window.requestAnimationFrame = cb => _raf(ts => { window.__perf.raf++; return cb(ts); });
        const _setInterval = window.setInterval.bind(window);
        window.setInterval = (fn, ms, ...rest) => _setInterval((...a) => { window.__perf.intervals++; return typeof fn === "function" ? fn(...a) : undefined; }, ms, ...rest);
        const _setTimeout = window.setTimeout.bind(window);
        window.setTimeout = (fn, ms, ...rest) => _setTimeout((...a) => { window.__perf.timeouts++; return typeof fn === "function" ? fn(...a) : undefined; }, ms, ...rest);
      `,
    })

    await cdp.send("Page.navigate", { url: `${live.url}/#w/Lantern` })
    await waitFor(cdp, `document.querySelectorAll(".gchat-item").length >= 80 && !!document.querySelector(".gb-row") && window.__ichorEffects?.stageReady === true`, "initial desktop workspace & lazy stage settled")
    await evalJs(cdp, `document.fonts.ready`)
    await Bun.sleep(500)

    // --- Check A: Visible idle on aged workspace (1.5s) ---
    await evalJs(cdp, `window.__perf.raf = 0; window.__perf.intervals = 0; window.__perf.timeouts = 0`)
    const vis0 = await getMetrics(cdp)
    await Bun.sleep(1500)
    const vis1 = await getMetrics(cdp)
    const visCounts = await evalJs<{ raf: number; intervals: number; timeouts: number }>(cdp, `window.__perf`)
    const visLayN = Math.round((vis1.LayoutCount ?? 0) - (vis0.LayoutCount ?? 0))
    console.log(`idle-visible(1.5s): raf=${visCounts.raf} intervals=${visCounts.intervals} timeouts=${visCounts.timeouts} layN=${visLayN} task=${(((vis1.TaskDuration ?? 0) - (vis0.TaskDuration ?? 0)) * 1000).toFixed(2)}ms`)
    assert.equal(visCounts.raf, 0, "visible idle must run zero RAF callbacks")
    assert.equal(visCounts.intervals, 0, "visible idle with aged quests must run zero 1s interval callbacks")
    assert.equal(visLayN, 0, "visible idle must trigger zero layouts")

    // --- Check B: Hidden tab zero-work gate (1.5s) ---
    await evalJs(cdp, `
      Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    `)
    await evalJs(cdp, `new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`)
    await Bun.sleep(200)
    await evalJs(cdp, `window.__perf.raf = 0; window.__perf.intervals = 0; window.__perf.timeouts = 0`)
    const hid0 = await getMetrics(cdp)
    await Bun.sleep(1500)
    const hid1 = await getMetrics(cdp)
    const hidCounts = await evalJs<{ raf: number; intervals: number; timeouts: number }>(cdp, `window.__perf`)
    const hidStyN = Math.round((hid1.RecalcStyleCount ?? 0) - (hid0.RecalcStyleCount ?? 0))
    const hidLayN = Math.round((hid1.LayoutCount ?? 0) - (hid0.LayoutCount ?? 0))
    const hidJsMs = ((hid1.ScriptDuration ?? 0) - (hid0.ScriptDuration ?? 0)) * 1000
    const hidCssMs = ((hid1.RecalcStyleDuration ?? 0) - (hid0.RecalcStyleDuration ?? 0)) * 1000
    console.log(`idle-hidden(1.5s): raf=${hidCounts.raf} intervals=${hidCounts.intervals} timeouts=${hidCounts.timeouts} styN=${hidStyN} layN=${hidLayN} js=${hidJsMs.toFixed(2)}ms css=${hidCssMs.toFixed(2)}ms`)
    assert.equal(hidCounts.raf, 0, "hidden tab must run zero RAF callbacks")
    assert.equal(hidCounts.intervals, 0, "hidden tab must run zero interval callbacks")
    assert.equal(hidCounts.timeouts, 0, "hidden tab must run zero timeout callbacks")
    assert.equal(hidStyN, 0, "hidden tab must run zero CSS style recalculations")
    assert.equal(hidLayN, 0, "hidden tab must run zero layouts")
    assert.ok(hidJsMs < 5, `hidden tab JS time too high: ${hidJsMs.toFixed(2)}ms`)
    assert.ok(hidCssMs < 1, `hidden tab CSS recalc time too high: ${hidCssMs.toFixed(2)}ms`)

    // Restore visibility
    await evalJs(cdp, `
      Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
    `)
    await Bun.sleep(150)

    // --- Check C: Chat hover isolation (ChatRowShell) ---
    const hoverPoints = await evalJs<Array<{ x: number; y: number }>>(cdp, `(() => {
      const items = [...document.querySelectorAll(".gchat-item")];
      window.__chatItemsBefore = items;
      window.__listMutations = 0;
      const list = document.querySelector(".gchat-list");
      window.__listObs = new MutationObserver(rs => { window.__listMutations += rs.length; });
      if (list) window.__listObs.observe(list, { childList: true });
      return items.slice(-8).map(el => {
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + Math.min(20, r.height / 2)) };
      }).filter(p => p.y > 80 && p.y < 820);
    })()`)
    assert.ok(hoverPoints.length >= 4, "expected at least 4 visible chat items for hover test")
    let sawHoverTools = 0
    for (const pt of hoverPoints) {
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y })
      await Bun.sleep(20)
      const toolsCount = await evalJs<number>(cdp, `document.querySelectorAll(".gchat-item .msg-actions").length`)
      if (toolsCount === 1) sawHoverTools++
    }
    const hoverCheck = await evalJs<{ sameNodes: boolean; listMutations: number }>(cdp, `(() => {
      window.__listObs?.disconnect();
      const after = [...document.querySelectorAll(".gchat-item")];
      const sameNodes = after.length === window.__chatItemsBefore.length
        && after.every((el, i) => el === window.__chatItemsBefore[i]);
      return { sameNodes, listMutations: window.__listMutations };
    })()`)
    console.log(`chat-hover-isolation: hovered=${hoverPoints.length} sawSingleTools=${sawHoverTools} sameNodes=${hoverCheck.sameNodes} listMutations=${hoverCheck.listMutations}`)
    assert.ok(sawHoverTools >= 1, "hovering chat rows should reveal ItemActions on the hovered row")
    assert.equal(hoverCheck.sameNodes, true, "hovering chat rows must not replace chat row DOM nodes")
    assert.equal(hoverCheck.listMutations, 0, "hovering chat rows must cause zero chat list childList mutations")

    // --- Check D: 60-quest board Impact Animation (Scene 0) CPU & Layout Budget ---
    // Scroll running quest q11 into view on the board.
    await evalJs(cdp, `(() => {
      const row = document.querySelector('.gb-row[data-quest="q11"]');
      if (row) row.scrollIntoView({ block: "center" });
    })()`)
    await Bun.sleep(200)

    // Trigger live Scene 0 (vein) by completing task t11-2 on running quest q11.
    live.change("task", "t11-2", { state: "done" })
    await waitFor(cdp, `!!document.querySelector('#effect[data-impact="0"]')`, "Scene 0 impact mounted", 8_000)
    await Bun.sleep(150)

    // Measure steady-state animation frames without CDP polling noise inside the window.
    await evalJs(cdp, `window.__impactFrames = 0; window.__countingImpact = true;
      (function tick() {
        if (!window.__countingImpact) return;
        window.__impactFrames++;
        requestAnimationFrame(tick);
      })();
    `)
    const m0 = await getMetrics(cdp)
    await Bun.sleep(900)
    const m1 = await getMetrics(cdp)
    const impactFrames = await evalJs<number>(cdp, `(window.__countingImpact = false, window.__impactFrames)`)
    await waitFor(cdp, `!document.querySelector('#effect[data-impact="0"]')`, "Scene 0 impact finished", 8_000)

    const jsMs = ((m1.ScriptDuration ?? 0) - (m0.ScriptDuration ?? 0)) * 1000
    const cssMs = ((m1.RecalcStyleDuration ?? 0) - (m0.RecalcStyleDuration ?? 0)) * 1000
    const layMs = ((m1.LayoutDuration ?? 0) - (m0.LayoutDuration ?? 0)) * 1000
    const layN = Math.round((m1.LayoutCount ?? 0) - (m0.LayoutCount ?? 0))
    const mainThreadPerFrame = (jsMs + cssMs + layMs) / Math.max(1, impactFrames)
    const layoutsPerFrame = layN / Math.max(1, impactFrames)

    console.log(
      `effects-impact(Scene 0, 60-quest board): frames=${impactFrames} js+css+lay=${mainThreadPerFrame.toFixed(2)}ms/f ` +
      `(js=${(jsMs / Math.max(1, impactFrames)).toFixed(2)} css=${(cssMs / Math.max(1, impactFrames)).toFixed(2)} lay=${(layMs / Math.max(1, impactFrames)).toFixed(2)}) ` +
      `lay/f=${layoutsPerFrame.toFixed(2)}`,
    )
    assert.ok(impactFrames >= 15, `expected >= 15 animation frames, saw ${impactFrames}`)
    assert.ok(layoutsPerFrame < 1.0, `expected < 1.0 layouts/frame during cached impact, got ${layoutsPerFrame.toFixed(2)}`)
    assert.ok(
      mainThreadPerFrame <= 6.94,
      `Scene 0 script+style+layout ${mainThreadPerFrame.toFixed(2)}ms/f exceeded 6.94ms/f (144 Hz main-thread headroom target)`,
    )
  } finally {
    cdp?.close()
    try { proc.kill() } catch {}
    try { await proc.exited } catch {}
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    live.close()
  }
}

testFrameCache()
testPageActivity()
testStaticPerfContracts()
console.log("ok   ui-performance unit & static contracts")
await runBrowserPerfChecks()
console.log("ok   ui-performance browser checks")
