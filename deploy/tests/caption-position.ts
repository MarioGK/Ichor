/**
 * A real Angel return with a finding shows one compact, dismissible Fold-into-header
 * caption below `.gchat-head` without shifting chat, composer, or navigation.
 *
 * Usage:
 *   bun deploy/tests/caption-position.ts --require-browser
 *   bun deploy/tests/caption-position.ts --full --require-browser --require-webkit
 *   bun deploy/tests/caption-position.ts --require-browser --capture=before
 *   bun deploy/tests/caption-position.ts --require-browser --capture=after
 *
 * Env:
 *   CAPTION_SHOTS  Output directory for matched screenshots (defaults to ~/ichor/shots/caption-position when --capture is set).
 */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fakeLive, god, leader, quest } from "../fake-live.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"
import { findWebKit, WebKitBrowser, type PageHandle } from "../phone.ts"

const FULL = process.argv.includes("--full")
const REQUIRE_BROWSER = process.argv.includes("--require-browser")
const REQUIRE_WEBKIT = process.argv.includes("--require-webkit")
const CAPTURE_ARG = process.argv.find(a => a.startsWith("--capture="))?.split("=")[1]
const CAPTURE: "before" | "after" | undefined =
  CAPTURE_ARG === "before" || CAPTURE_ARG === "after" ? CAPTURE_ARG : undefined
if (CAPTURE_ARG && !CAPTURE) {
  throw new Error(`Invalid --capture=${CAPTURE_ARG} (expected before or after)`)
}
const SHOTS_DIR =
  process.env.CAPTION_SHOTS?.trim() ||
  (CAPTURE ? join(homedir(), "ichor", "shots", "caption-position") : "")

const WIDTHS = [360, 390, 1440] as const

type Engine = "chromium" | "webkit"
type Driver = {
  engine: Engine
  setViewport(width: number, height: number, mobile: boolean): Promise<void>
  setMotion(mode: "normal" | "reduced"): Promise<void>
  setStrength(strength: "none" | "strong"): Promise<void>
  goto(url: string): Promise<void>
  reload(): Promise<void>
  eval<T = any>(expr: string): Promise<T>
  waitFor(expr: string, label: string, timeout?: number): Promise<void>
  shot(file: string): Promise<void>
  tap(selector: string): Promise<void>
  focusAndKey(selector: string, key: "Enter" | " " | "Escape"): Promise<void>
}

function shotPath(width: number, engine: Engine, label?: string): string {
  mkdirSync(SHOTS_DIR, { recursive: true })
  const prefix = CAPTURE ? `${CAPTURE}-` : ""
  const enginePart = engine === "webkit" ? "webkit-" : ""
  const suffix = label ? `-${label}` : ""
  return join(SHOTS_DIR, `${prefix}${enginePart}${width}${suffix}.png`)
}

function wrapChromium(page: Page): Driver {
  return {
    engine: "chromium",
    async setViewport(width, height, mobile) {
      await page.setViewport({ width, height, mobile, touch: mobile, scale: 1 })
    },
    async setMotion(mode) {
      await page.cdp("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-color-scheme", value: "dark" },
          { name: "prefers-reduced-motion", value: mode === "reduced" ? "reduce" : "no-preference" },
        ],
      })
      await page.eval(`(() => {
        const cur = JSON.parse(localStorage.getItem("effects") || '{"strength":"strong","sound":false,"offered":true}')
        const next = { ...cur, anyway: ${mode === "normal"} }
        const val = JSON.stringify(next)
        localStorage.setItem("effects", val)
        dispatchEvent(new StorageEvent("storage", { key: "effects", newValue: val }))
      })()`).catch(() => {})
    },
    async setStrength(strength) {
      await page.eval(`(() => {
        const cur = JSON.parse(localStorage.getItem("effects") || '{"strength":"strong","sound":false,"offered":true}')
        const next = { ...cur, strength: ${JSON.stringify(strength)} }
        const val = JSON.stringify(next)
        localStorage.setItem("effects", val)
        dispatchEvent(new StorageEvent("storage", { key: "effects", newValue: val }))
      })()`)
    },
    goto: url => page.goto(url),
    reload: () => page.reload(),
    eval: expr => page.eval(expr),
    waitFor: async (expr, label, timeout = 14_000) => {
      await page.waitFor(expr, { label, timeout })
    },
    shot: file => page.shot(file),
    async tap(selector) {
      const ok = await page.eval<boolean>(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)})
        if (!el) return false
        el.click()
        return true
      })()`)
      if (!ok) throw new Error(`Missing tap target: ${selector}`)
    },
    async focusAndKey(selector, key) {
      const focused = await page.eval<boolean>(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)})
        if (!(el instanceof HTMLElement)) return false
        el.focus()
        return document.activeElement === el
      })()`)
      if (!focused) throw new Error(`Could not focus ${selector}`)
      await page.press(key === " " ? "Space" : key)
    },
  }
}

function wrapWebKit(handle: PageHandle): Driver {
  return {
    engine: "webkit",
    async setViewport(width, height, mobile) {
      await handle.setViewport(width, height, "dark", false, mobile)
    },
    async setMotion(mode) {
      await handle.eval(`(() => {
        const cur = JSON.parse(localStorage.getItem("effects") || '{"strength":"strong","sound":false,"offered":true}')
        const next = { ...cur, anyway: ${mode === "normal"} }
        const val = JSON.stringify(next)
        localStorage.setItem("effects", val)
        dispatchEvent(new StorageEvent("storage", { key: "effects", newValue: val }))
      })()`).catch(() => {})
    },
    async setStrength(strength) {
      await handle.eval(`(() => {
        const cur = JSON.parse(localStorage.getItem("effects") || '{"strength":"strong","sound":false,"offered":true}')
        const next = { ...cur, strength: ${JSON.stringify(strength)} }
        const val = JSON.stringify(next)
        localStorage.setItem("effects", val)
        dispatchEvent(new StorageEvent("storage", { key: "effects", newValue: val }))
      })()`)
    },
    goto: url => handle.navigate(url),
    reload: async () => {
      await handle.eval("location.reload()")
      await Bun.sleep(400)
    },
    eval: expr => handle.eval(expr),
    waitFor: (expr, label, timeout = 14_000) => handle.waitFor(expr, label, timeout),
    async shot(file) {
      if (!handle.picture) throw new Error("WebKit PageHandle has no picture() method")
      writeFileSync(file, await handle.picture())
    },
    async tap(selector) {
      const ok = await handle.eval<boolean>(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)})
        if (!el) return false
        el.click()
        return true
      })()`)
      if (!ok) throw new Error(`Missing tap target: ${selector}`)
    },
    async focusAndKey(selector, key) {
      const ok = await handle.eval<boolean>(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)})
        if (!(el instanceof HTMLElement)) return false
        el.focus()
        const code = ${JSON.stringify(key === " " ? "Space" : key)}
        const ev = new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, code, bubbles: true, cancelable: true })
        const notCanceled = el.dispatchEvent(ev)
        if (notCanceled && (${JSON.stringify(key)} === "Enter" || ${JSON.stringify(key)} === " ")) el.click()
        return true
      })()`)
      if (!ok) throw new Error(`Could not focus and send ${key} to ${selector}`)
    },
  }
}

function findWebKitBin() {
  const caches = new Set([
    process.env.PLAYWRIGHT_BROWSERS_PATH?.trim(),
    process.env.XDG_CACHE_HOME && join(process.env.XDG_CACHE_HOME, "ms-playwright"),
    "/opt/browsers",
    "/ms-playwright",
  ])
  let webkit = findWebKit()
  for (const cache of caches) {
    if (webkit.bin) break
    if (!cache) continue
    let entries: string[]
    try { entries = readdirSync(cache) } catch { continue }
    const wrappers = entries.filter(name => name.startsWith("webkit-"))
      .map(name => join(cache, name, "pw_run.sh")).filter(path => existsSync(path))
    if (wrappers.length) webkit = findWebKit(wrappers)
  }
  return webkit
}

const LAYOUT_EXPR = `[".gchat-head",".gchat .write",".gchat",".mn-phonebar"].map(s => {
  const box = document.querySelector(s)?.getBoundingClientRect()
  return box && [box.x,box.y,box.width,box.height].map(Math.round)
})`

const ACTION_EXPR = `(() => {
  const items = document.querySelectorAll("[data-effect-caption]")
  const el = items[0]
  if (!el) return { count: 0, pointerEvents: "missing", hasToggle: false, hasDismiss: false, mode: null, quest: null, moment: null, state: "", hasCountdown: false, toggleH: 0, dismissH: 0, toggleW: 0, dismissW: 0, text: "" }
  const toggle = el.querySelector("[data-god-caption-toggle]")
  const dismiss = el.querySelector("[data-god-caption-dismiss]")
  const countdown = el.querySelector("[data-god-caption-countdown]")
  const stateEl = el.querySelector("[data-effect-state]")
  const tr = toggle?.getBoundingClientRect()
  const dr = dismiss?.getBoundingClientRect()
  return {
    count: items.length,
    pointerEvents: getComputedStyle(el).pointerEvents,
    hasToggle: !!toggle && getComputedStyle(toggle).pointerEvents !== "none",
    hasDismiss: !!dismiss && getComputedStyle(dismiss).pointerEvents !== "none",
    mode: el.getAttribute("data-god-caption"),
    quest: el.getAttribute("data-quest"),
    moment: el.getAttribute("data-moment"),
    state: (stateEl?.textContent || "").trim(),
    hasCountdown: !!countdown,
    toggleH: tr?.height || 0,
    dismissH: dr?.height || 0,
    toggleW: tr?.width || 0,
    dismissW: dr?.width || 0,
    text: (el.textContent || "").trim(),
  }
})()`

type ActionInfo = {
  count: number
  pointerEvents: string
  hasToggle: boolean
  hasDismiss: boolean
  mode: string | null
  quest: string | null
  moment: string | null
  state: string
  hasCountdown: boolean
  toggleH: number
  dismissH: number
  toggleW: number
  dismissW: number
  text: string
}

async function seedChat(driver: Driver, width: number, height: number, extraDocs: Record<string, object[]> = {}) {
  const live = await fakeLive({
    project: [god("Lantern"), ...(extraDocs.project ?? [])],
    leader: [leader("Liv", "Lantern", { avatar: 3 }), ...(extraDocs.leader ?? [])],
    quest: [
      quest(63, "Lantern", "judging", {
        title: "Restore skill synchronization on Agent 37 workers",
        hero: "Liv",
      }),
      ...(extraDocs.quest ?? []),
    ],
    message: [
      { id: "m1", project: "Lantern", from: "god", text: "Lantern is ready for work. Scroll and select text here to test caption safety.", at: Date.now() - 10_000 },
      ...(extraDocs.message ?? []),
    ],
  })
  const mobile = width < 500
  await driver.setViewport(width, height, mobile)
  await driver.goto(live.url + "/#w/Lantern")
  await driver.waitFor('document.hasFocus() && !!document.querySelector(".gchat")', `${driver.engine} ${width} chat ready`)
  await driver.setStrength("strong")
  await driver.setMotion("normal")
  await Bun.sleep(350)
  return live
}

function assertActionable(action: ActionInfo, ctx: string) {
  if (action.count !== 1) {
    throw new Error(`${ctx}: expected 1 [data-effect-caption], found ${action.count}`)
  }
  if (action.pointerEvents === "none" || !action.hasToggle || !action.hasDismiss) {
    throw new Error(
      `${ctx}: caption has no actionable target (pointer-events: ${action.pointerEvents}, toggle: ${action.hasToggle}, dismiss: ${action.hasDismiss})`,
    )
  }
}

async function verifyHitTests(driver: Driver, ctx: string) {
  const hit = await driver.eval<{ toggleOk: boolean; dismissOk: boolean; belowHead: boolean; inBounds: boolean; noSideScroll: boolean }>(`(() => {
    const el = document.querySelector("[data-effect-caption]")
    const head = document.querySelector(".gchat-head")
    const toggle = el?.querySelector("[data-god-caption-toggle]")
    const dismiss = el?.querySelector("[data-god-caption-dismiss]")
    if (!el || !head || !toggle || !dismiss) return { toggleOk: false, dismissOk: false, belowHead: false, inBounds: false, noSideScroll: false }
    const er = el.getBoundingClientRect()
    const hr = head.getBoundingClientRect()
    const tr = toggle.getBoundingClientRect()
    const dr = dismiss.getBoundingClientRect()
    const th = document.elementFromPoint(tr.left + tr.width / 2, tr.top + tr.height / 2)
    const dh = document.elementFromPoint(dr.left + dr.width / 2, dr.top + dr.height / 2)
    return {
      toggleOk: !!th && (th === toggle || toggle.contains(th)),
      dismissOk: !!dh && (dh === dismiss || dismiss.contains(dh)),
      belowHead: er.top >= hr.bottom - 1,
      inBounds: er.left >= 0 && er.right <= innerWidth + 1 && er.bottom <= innerHeight + 1,
      noSideScroll: document.documentElement.scrollWidth <= innerWidth + 1,
    }
  })()`)
  assert.ok(hit.toggleOk, `${ctx}: toggle button is covered or not hittable`)
  assert.ok(hit.dismissOk, `${ctx}: dismiss button is covered or not hittable`)
  assert.ok(hit.belowHead, `${ctx}: caption overlaps .gchat-head`)
  assert.ok(hit.inBounds, `${ctx}: caption extends outside viewport`)
  assert.ok(hit.noSideScroll, `${ctx}: page scrolls sideways`)
}

async function runWidth(driver: Driver, width: number, extended: boolean) {
  const tag = `${driver.engine} ${width}px`
  const live = await seedChat(driver, width, 844)
  try {
    const before = await driver.eval(LAYOUT_EXPR)
    live.change("quest", "q63", { state: "working", findings: [{ n: 1, open: true, weight: "must", text: "Repair" }] })
    await driver.waitFor('document.querySelector("[data-effect-caption]")?.textContent.includes("#63")', `${tag} caption #63`)
    await Bun.sleep(600)

    const during = await driver.eval(LAYOUT_EXPR)
    const action = await driver.eval<ActionInfo>(ACTION_EXPR)
    if (SHOTS_DIR) await driver.shot(shotPath(width, driver.engine))
    console.log(tag, "before", JSON.stringify(before), "during", JSON.stringify(during), "mode", action.mode)

    // Fail specifically for missing actionable target before later assertions.
    assertActionable(action, tag)

    assert.deepEqual(during, before, `${tag}: layout shifted when caption appeared`)
    assert.equal(action.quest, "q63", `${tag}: wrong data-quest`)
    assert.ok(action.moment, `${tag}: missing data-moment`)
    assert.equal(action.mode, "card", `${tag}: expected initial card mode`)
    assert.ok(action.state.length > 0, `${tag}: missing readable [data-effect-state]`)
    assert.ok(action.hasCountdown, `${tag}: missing [data-god-caption-countdown] in card mode`)
    assert.ok(action.toggleH >= 43.5 && action.toggleW >= 43.5, `${tag}: toggle tap target < 44px (${action.toggleW}x${action.toggleH})`)
    assert.ok(action.dismissH >= 43.5 && action.dismissW >= 43.5, `${tag}: dismiss tap target < 44px (${action.dismissW}x${action.dismissH})`)
    await verifyHitTests(driver, `${tag} card`)

    // Tap to expand full details.
    await driver.tap("[data-god-caption-toggle]")
    await driver.waitFor('document.querySelector("[data-effect-caption]")?.getAttribute("data-god-caption") === "details"', `${tag} details expanded`)
    const details = await driver.eval<ActionInfo>(ACTION_EXPR)
    assert.ok(details.text.includes("#63") && details.text.includes("Restore skill synchronization on Agent 37 workers"), `${tag}: details missing full title`)
    assert.ok(details.text.includes("Liv"), `${tag}: details missing leader name`)
    if (SHOTS_DIR && CAPTURE === "after") await driver.shot(shotPath(width, driver.engine, "details"))
    await verifyHitTests(driver, `${tag} details`)
    assert.deepEqual(await driver.eval(LAYOUT_EXPR), before, `${tag}: layout shifted in details`)

    // Dismiss immediately from details.
    await driver.tap("[data-god-caption-dismiss]")
    await driver.waitFor('!document.querySelector("[data-effect-caption]")', `${tag} dismissed from details`)
    assert.deepEqual(await driver.eval(LAYOUT_EXPR), before, `${tag}: layout shifted after dismiss`)

    // Verify countdown progress and fold into header on 390px (short) or all widths (full).
    if (extended || width === 390) {
      live.change("quest", "q63", { state: "judging" })
      await driver.waitFor('document.querySelector("[data-effect-caption]")?.getAttribute("data-god-caption") === "card"', `${tag} second caption card`)
      const p1 = await driver.eval<number>('Number(document.querySelector("[data-god-caption-countdown]")?.getAttribute("data-progress") ?? 1)')
      await Bun.sleep(900)
      const p2 = await driver.eval<number>('Number(document.querySelector("[data-god-caption-countdown]")?.getAttribute("data-progress") ?? 1)')
      assert.ok(p2 < p1, `${tag}: countdown did not advance (${p1} -> ${p2})`)

      if (extended) {
        // Foreground pause freezes countdown.
        await driver.eval(`(() => {
          window.dispatchEvent(new Event("blur"))
          Object.defineProperty(document, "hidden", { configurable: true, value: true })
          document.dispatchEvent(new Event("visibilitychange"))
        })()`)
        await Bun.sleep(150)
        const pausedStart = await driver.eval<number>('Number(document.querySelector("[data-god-caption-countdown]")?.getAttribute("data-progress") ?? -1)')
        await Bun.sleep(700)
        const pausedEnd = await driver.eval<number>('Number(document.querySelector("[data-god-caption-countdown]")?.getAttribute("data-progress") ?? -1)')
        assert.ok(Math.abs(pausedEnd - pausedStart) <= 0.02, `${tag}: countdown moved while paused (${pausedStart} -> ${pausedEnd})`)
        await driver.eval(`(() => {
          Object.defineProperty(document, "hidden", { configurable: true, value: false })
          document.dispatchEvent(new Event("visibilitychange"))
          window.dispatchEvent(new Event("focus"))
        })()`)
      }

      // Wait for automatic fold after ~4 foreground seconds.
      await driver.waitFor('document.querySelector("[data-effect-caption]")?.getAttribute("data-god-caption") === "folded"', `${tag} folded after 4s`, 7500)
      const folded = await driver.eval<ActionInfo>(ACTION_EXPR)
      assert.ok(folded.toggleH >= 43.5 && folded.dismissH >= 43.5, `${tag}: folded targets < 44px`)
      if (SHOTS_DIR && CAPTURE === "after") await driver.shot(shotPath(width, driver.engine, "folded"))
      await verifyHitTests(driver, `${tag} folded`)

      // Keyboard toggle and Escape collapse on extended run.
      if (extended) {
        await driver.focusAndKey("[data-god-caption-toggle]", "Enter")
        await driver.waitFor('document.querySelector("[data-effect-caption]")?.getAttribute("data-god-caption") === "details"', `${tag} keyboard expand`)
        await driver.focusAndKey("[data-god-caption-toggle]", "Escape")
        await driver.waitFor('document.querySelector("[data-effect-caption]")?.getAttribute("data-god-caption") === "folded"', `${tag} escape collapse`)
      }

      // Dismiss while folded.
      await driver.tap("[data-god-caption-dismiss]")
      await driver.waitFor('!document.querySelector("[data-effect-caption]")', `${tag} dismissed from folded`)
      assert.deepEqual(await driver.eval(LAYOUT_EXPR), before, `${tag}: layout shifted after folded dismiss`)
    }
  } finally {
    await live.close()
  }
}

async function runExtendedMatrix(driver: Driver) {
  const tag = `${driver.engine} extended`
  const live = await seedChat(driver, 390, 844, {
    project: [god("Other")],
    quest: [
      quest(64, "Lantern", "posted", { title: "Follow-up lantern task", hero: "Liv" }),
      quest(65, "Lantern", "working", { title: "Plan awaiting owner", hero: "Liv" }),
    ],
  })
  try {
    // 1. Burst order + combined findings: strictly one caption at a time.
    live.change("quest", "q63", {
      state: "working",
      findings: [
        { n: 1, open: true, weight: "must", text: "Repair first finding" },
        { n: 2, open: true, weight: "must", text: "Repair second finding" },
      ],
    })
    live.change("quest", "q64", { state: "working", hero: "Liv" })
    await driver.waitFor('document.querySelectorAll("[data-effect-caption]").length === 1', `${tag} single burst caption`)
    const first = await driver.eval<ActionInfo>(ACTION_EXPR)
    assert.equal(first.count, 1, `${tag}: stacked captions during burst`)
    assert.ok(first.text.includes("2") || first.text.includes("problem"), `${tag}: missing combined findings wording`)
    await driver.tap("[data-god-caption-dismiss]")
    await Bun.sleep(250)
    const afterBurstDismiss = await driver.eval<number>('document.querySelectorAll("[data-effect-caption]").length')
    assert.ok(afterBurstDismiss <= 1, `${tag}: stacked after dismissing first burst caption`)
    if (afterBurstDismiss === 1) await driver.tap("[data-god-caption-dismiss]")

    // 2. Protect draft, focus, text selection, scroll anchor, and keyboard-sized viewport.
    await driver.setViewport(390, 420, true)
    await Bun.sleep(250)
    const setup = await driver.eval<{ scrollTop: number; composerRect: number[] | null }>(`(() => {
      const box = document.querySelector(".gchat .write")
      const ta = box?.querySelector("textarea")
      if (ta) {
        ta.focus()
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set
        setter?.call(ta, "Keep this draft")
        ta.dispatchEvent(new Event("input", { bubbles: true }))
      }
      const msg = document.querySelector(".gchat-msg-text")
      if (msg?.firstChild) {
        const range = document.createRange()
        range.setStart(msg.firstChild, 0)
        range.setEnd(msg.firstChild, Math.min(6, msg.textContent?.length || 0))
        const sel = getSelection()
        sel?.removeAllRanges()
        sel?.addRange(range)
      }
      const scroller = document.querySelector(".gchat .scroll, .gchat-scroll")
      const br = box?.getBoundingClientRect()
      return { scrollTop: scroller?.scrollTop ?? 0, composerRect: br ? [br.x, br.y, br.width, br.height].map(Math.round) : null }
    })()`)
    live.change("quest", "q63", { state: "judging" })
    await driver.waitFor('!!document.querySelector("[data-effect-caption]")', `${tag} keyboard-viewport caption`)
    await Bun.sleep(300)
    if (SHOTS_DIR && CAPTURE === "after") await driver.shot(shotPath(390, driver.engine, "keyboard"))
    await verifyHitTests(driver, `${tag} keyboard-viewport`)
    const check = await driver.eval<{ draft: string; hasFocus: boolean; selText: string; scrollTop: number; composerRect: number[] | null }>(`(() => {
      const box = document.querySelector(".gchat .write")
      const ta = box?.querySelector("textarea")
      const scroller = document.querySelector(".gchat .scroll, .gchat-scroll")
      const br = box?.getBoundingClientRect()
      return {
        draft: ta?.value ?? "",
        hasFocus: !!ta && document.activeElement === ta,
        selText: getSelection()?.toString() ?? "",
        scrollTop: scroller?.scrollTop ?? 0,
        composerRect: br ? [br.x, br.y, br.width, br.height].map(Math.round) : null,
      }
    })()`)
    assert.equal(check.draft, "Keep this draft", `${tag}: draft lost`)
    assert.ok(check.hasFocus, `${tag}: composer lost focus`)
    assert.ok(check.selText.length > 0, `${tag}: selected text cleared`)
    assert.equal(check.scrollTop, setup.scrollTop, `${tag}: scroll anchor shifted`)
    assert.deepEqual(check.composerRect, setup.composerRect, `${tag}: composer moved`)
    await driver.tap("[data-god-caption-dismiss]")
    await driver.waitFor('!document.querySelector("[data-effect-caption]")', `${tag} keyboard caption dismissed`)

    // 3. Reduced motion sets data-still="true".
    await driver.setViewport(390, 844, true)
    await driver.setMotion("reduced")
    await Bun.sleep(150)
    live.change("quest", "q63", { state: "working", findings: [{ n: 3, open: true, weight: "must", text: "Check reduced" }] })
    await driver.waitFor('!!document.querySelector("[data-effect-caption]")', `${tag} reduced motion caption`)
    assert.equal(await driver.eval('document.querySelector("[data-effect-caption]")?.getAttribute("data-still")'), "true", `${tag}: missing data-still in reduced motion`)
    await driver.tap("[data-god-caption-dismiss]")
    await driver.setMotion("normal")

    // 4. Effects None suppresses caption.
    await driver.setStrength("none")
    await Bun.sleep(150)
    live.change("quest", "q64", { state: "judging" })
    await Bun.sleep(500)
    assert.equal(await driver.eval('document.querySelectorAll("[data-effect-caption]").length'), 0, `${tag}: caption shown when strength=none`)
    await driver.setStrength("strong")

    // 5. Reload does not resurrect dismissed caption.
    await driver.reload()
    await driver.waitFor('!!document.querySelector(".gchat")', `${tag} reloaded`)
    await Bun.sleep(400)
    assert.equal(await driver.eval('document.querySelectorAll("[data-effect-caption]").length'), 0, `${tag}: dismissed caption returned after reload`)

    // 6. Outstanding decision survives dismissal.
    live.change("quest", "q65", { state: "asking", plan: { summary: "Check plan", assumed: [], risks: [] } })
    await driver.waitFor('!!document.querySelector("[data-effect-caption]")', `${tag} asking caption`)
    await driver.tap("[data-god-caption-dismiss]")
    await driver.waitFor('!document.querySelector("[data-effect-caption]")', `${tag} asking caption dismissed`)
    await driver.goto(live.url + "/#inbox")
    await driver.waitFor('document.body.textContent.includes("#65") || document.body.textContent.includes("Plan awaiting owner")', `${tag} decision still in Inbox`)

    // 7. Navigation isolation (no God header caption on board or another workspace).
    await driver.goto(live.url + "/#w/Other")
    await driver.waitFor('!!document.querySelector(".gchat")', `${tag} switched to Other`)
    live.change("quest", "q64", { state: "delivered", ended: Date.now() })
    await Bun.sleep(400)
    assert.equal(await driver.eval('document.querySelectorAll("[data-god-caption]").length'), 0, `${tag}: Lantern caption leaked into Other`)

    // 8. Authorization loss clears active caption.
    await driver.goto(live.url + "/#w/Lantern")
    await driver.waitFor('!!document.querySelector(".gchat")', `${tag} back to Lantern`)
    live.change("quest", "q63", { state: "stuck", why: "Timed out" })
    await driver.waitFor('!!document.querySelector("[data-effect-caption]")', `${tag} stuck caption before auth loss`)
    live.drop("project", "Lantern")
    await driver.waitFor('!document.querySelector("[data-effect-caption]")', `${tag} caption cleared after auth loss`)
  } finally {
    await live.close()
  }
}

async function main() {
  if (!findChromium()) {
    console.log("SKIP caption placement, Chromium unavailable")
    process.exit(REQUIRE_BROWSER ? 1 : 0)
  }

  await withPage(async page => {
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
      source: 'localStorage.setItem("effects", JSON.stringify({strength:"strong", offered:true, sound:false}))',
    })
    const driver = wrapChromium(page)
    for (const width of WIDTHS) {
      await runWidth(driver, width, FULL)
    }
    if (FULL) await runExtendedMatrix(driver)
  })

  if (FULL || REQUIRE_WEBKIT) {
    const webkit = findWebKitBin()
    if (!webkit.bin) {
      if (REQUIRE_WEBKIT) throw new Error(`Runnable WebKit browser not found (required). ${webkit.why}`)
      console.log(`SKIP WebKit: ${webkit.why}`)
    } else {
      const browser = await WebKitBrowser.launch(webkit.bin)
      try {
        const handle = await browser.newPage()
        try {
          const driver = wrapWebKit(handle)
          for (const width of WIDTHS) {
            await runWidth(driver, width, true)
          }
          await runExtendedMatrix(driver)
        } finally {
          await handle.close()
        }
      } finally {
        await browser.close()
      }
    }
  }
  console.log(`caption-position: OK (${FULL ? "full" : "short"}${CAPTURE ? `, capture=${CAPTURE}` : ""})`)
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
