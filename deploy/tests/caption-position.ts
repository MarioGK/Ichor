/**
 * A real Angel return with a finding shows one compact, dismissible quest update
 * below `.gchat-head` (Fold into header by default, or Side flag per user preference)
 * without shifting chat, composer, or navigation.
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
import { checkAnswerCaption, checkQuestCaption } from "../answer-caption-proof.ts"
import { fakeLive, god, leader, quest, type Docs } from "../fake-live.ts"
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
  pressFocused(selector: string, key: "Enter" | " " | "Escape"): Promise<void>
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
      })()`)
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
    async goto(url) {
      await page.goto(url)
      await page.cdp("Page.bringToFront")
    },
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
    async pressFocused(selector, key) {
      const focused = await page.eval<boolean>(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)})
        if (!(el instanceof HTMLElement)) return false
        return document.activeElement === el
      })()`)
      if (!focused) throw new Error(`Expected focus on ${selector} before ${key}`)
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
      })()`)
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
    async pressFocused(selector, key) {
      const ok = await handle.eval<boolean>(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)})
        if (!(el instanceof HTMLElement)) return false
        if (document.activeElement !== el) return false
        const code = ${JSON.stringify(key === " " ? "Space" : key)}
        const ev = new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, code, bubbles: true, cancelable: true })
        const notCanceled = el.dispatchEvent(ev)
        if (notCanceled && (${JSON.stringify(key)} === "Enter" || ${JSON.stringify(key)} === " ")) el.click()
        return true
      })()`)
      if (!ok) throw new Error(`Expected focus on ${selector} before ${key}`)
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

async function seedChat(driver: Driver, width: number, height: number, extraDocs: Docs = {}) {
  const missing = new Set<string>()
  const live = await fakeLive({
    ...extraDocs,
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
  }, (path, asset) => { if (!asset) missing.add(path) })
  const tag = `${driver.engine} ${width}px`
  try {
    await driver.setViewport(width, height, width < 500)
    await driver.goto(live.url + "/#w/Lantern")
    // Allow the cold WebKit load the same startup budget as effect-caption-page.
    // A completed navigation alone guarantees neither a mounted chat nor focus.
    await driver.waitFor('!!document.querySelector(".gchat .write textarea")', `${tag} chat mounted`, 30_000)
    if (driver.engine === "webkit") await driver.eval("window.focus()")
    await driver.waitFor('document.hasFocus() && !document.hidden && !!document.querySelector(".gchat")', `${tag} chat foreground`)
    await driver.setStrength("strong")
    await driver.setMotion("normal")
    await Bun.sleep(350)
    return live
  } catch (error) {
    if (missing.size) console.error(tag, "missing fixture paths", [...missing])
    await live.close()
    throw error
  }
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

const COUNTDOWN_WIDTH = 'document.querySelector("[data-god-caption-countdown]")?.getBoundingClientRect().width ?? 0'

// Both entrance and fold end at full opacity with no translation or scale.
// Measure that rendered endpoint even when WebKit retains a fill-mode animation.
function captionSettled(mode: "folded" | "card" | "flag" | "details") {
  return `(() => {
    const el = document.querySelector("[data-god-caption=${mode}]")
    if (!el) return false
    const parts = "${mode}" === "flag" ? [el, el.querySelector(".god-cap-body")] : [el]
    for (const part of parts) {
      if (!part) return false
      const { opacity, transform } = getComputedStyle(part)
      if (opacity !== "1" || (transform !== "none" && !new DOMMatrix(transform).isIdentity)) return false
    }
    if ("${mode}" !== "folded") return true
    const head = el.closest(".gchat-head")?.getBoundingClientRect()
    const box = el.getBoundingClientRect()
    return head && box.width > 0 && box.height > 0 && box.top >= head.top && box.bottom <= head.bottom &&
      box.left >= head.left && box.right <= head.right
  })()`
}

async function verifyFoldedLegibility(driver: Driver, ctx: string, questNum: string, expectedState?: string) {
  const info = await driver.eval<{
    exists: boolean
    compact: boolean
    stateText: string
    stateW: number
    stateScrollW: number
    stateClientW: number
    padL: string
    padR: string
    iconW: number
    iconH: number
    numText: string
    numClipped: boolean
    ariaLabel: string
  }>(`(() => {
    const el = document.querySelector("[data-god-caption=folded]")
    if (!el) return { exists: false, compact: false, stateText: "", stateW: 0, stateScrollW: 0, stateClientW: 0, padL: "", padR: "", iconW: 0, iconH: 0, numText: "", numClipped: true, ariaLabel: "" }
    const toggle = el.querySelector("[data-god-caption-toggle]")
    const stateEl = el.querySelector("[data-effect-state]")
    const numEl = el.querySelector(".god-cap-num")
    const iconSvg = el.querySelector(".god-cap-state-icon svg")
    const tr = toggle?.getBoundingClientRect()
    const sr = stateEl?.getBoundingClientRect()
    const nr = numEl?.getBoundingClientRect()
    const ir = iconSvg?.getBoundingClientRect()
    const scs = stateEl ? getComputedStyle(stateEl) : null
    return {
      exists: true,
      compact: el.hasAttribute("data-compact"),
      stateText: (stateEl?.textContent || "").trim(),
      stateW: sr?.width ?? 0,
      stateScrollW: stateEl?.scrollWidth ?? 0,
      stateClientW: stateEl?.clientWidth ?? 0,
      padL: scs?.paddingLeft ?? "",
      padR: scs?.paddingRight ?? "",
      iconW: ir?.width ?? 0,
      iconH: ir?.height ?? 0,
      numText: (numEl?.textContent || "").trim(),
      numClipped: !nr || !tr || nr.width <= 0 || nr.right > tr.right + 1 || nr.left < tr.left - 1,
      ariaLabel: toggle?.getAttribute("aria-label") || "",
    }
  })()`)
  assert.ok(info.exists, `${ctx}: folded caption missing`)
  assert.equal(info.numText, questNum, `${ctx}: expected visible quest number ${questNum}, got "${info.numText}"`)
  assert.ok(!info.numClipped, `${ctx}: quest number ${questNum} is clipped in folded header`)
  assert.ok(info.stateText.length > 0, `${ctx}: missing accessible [data-effect-state] text`)
  if (expectedState) {
    assert.equal(info.stateText, expectedState, `${ctx}: expected state "${expectedState}", got "${info.stateText}"`)
  }
  assert.ok(info.ariaLabel.includes(questNum) && info.ariaLabel.toLowerCase().includes(info.stateText.toLowerCase()), `${ctx}: toggle aria-label missing state or number`)
  assert.equal(info.padL, "0px", `${ctx}: folded state still has left badge padding (${info.padL})`)
  assert.equal(info.padR, "0px", `${ctx}: folded state still has right badge padding (${info.padR})`)
  if (info.compact) {
    assert.ok(info.iconW >= 14 && info.iconH >= 14, `${ctx}: compact folded header missing legible state icon (${info.iconW}x${info.iconH})`)
  } else {
    assert.ok(
      info.stateW >= 16 && info.stateScrollW <= info.stateClientW + 1,
      `${ctx}: folded [data-effect-state] "${info.stateText}" is truncated (${info.stateScrollW} > ${info.stateClientW})`,
    )
  }
}

async function dispatchSwipe(
  driver: Driver,
  selector: string,
  dx: number,
  dy: number,
  end: "up" | "cancel" = "up",
  fireClickAfter = false,
) {
  return driver.eval<boolean>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return false
    const r = el.getBoundingClientRect()
    const x0 = Math.round(r.left + r.width / 2)
    const y0 = Math.round(r.top + r.height / 2)
    const mk = (type, x, y) => new PointerEvent(type, {
      bubbles: true, cancelable: true, isPrimary: true, pointerId: 1, pointerType: "touch",
      clientX: x, clientY: y,
    })
    el.dispatchEvent(mk("pointerdown", x0, y0))
    const steps = 4
    for (let i = 1; i <= steps; i++) {
      el.dispatchEvent(mk("pointermove", Math.round(x0 + (${dx} * i) / steps), Math.round(y0 + (${dy} * i) / steps)))
    }
    el.dispatchEvent(mk(${end === "cancel" ? '"pointercancel"' : '"pointerup"'}, x0 + ${dx}, y0 + ${dy}))
    if (${fireClickAfter}) {
      const target = el.querySelector("[data-god-caption-toggle]") || el
      target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    }
    return true
  })()`)
}

// Screenshots can stall WebKit frames while the foreground clock keeps running.
// Keep the successful sample itself so a subsequent fold cannot change the result.
async function verifyCountdown(driver: Driver, tag: string) {
  const visibleWidth = `(() => {
    const line = document.querySelector('[data-quest="q63"][data-god-caption=card]:not([data-paused]):not([data-still]) [data-god-caption-countdown]')
    if (!line || document.hidden || !document.hasFocus() || getComputedStyle(line).visibility !== "visible") return 0
    const box = line.getBoundingClientRect()
    return box.height > 0 && box.top >= 0 && box.bottom <= innerHeight ? box.width : 0
  })()`
  const initial = await driver.eval<number>(visibleWidth)
  assert.ok(initial > 0, `${tag}: expected a visible, unpaused countdown with motion enabled`)
  const deadline = performance.now() + 4000
  let width = initial
  while (width >= initial && performance.now() < deadline) {
    await Bun.sleep(50)
    width = await driver.eval<number>(visibleWidth)
  }
  console.log(tag, "Angel return countdown px", initial, "->", width)
  assert.ok(width > 0 && width < initial, `${tag}: countdown did not shrink before folding (${initial} -> ${width})`)
}

async function verifyHitTests(driver: Driver, ctx: string, folded = false) {
  const hit = await driver.eval<{ toggleOk: boolean; dismissOk: boolean; placed: boolean; clear: boolean; inBounds: boolean; noSideScroll: boolean }>(`(() => {
    const el = document.querySelector("[data-effect-caption]")
    const head = document.querySelector(".gchat-head")
    const toggle = el?.querySelector("[data-god-caption-toggle]")
    const dismiss = el?.querySelector("[data-god-caption-dismiss]")
    if (!el || !head || !toggle || !dismiss) return { toggleOk: false, dismissOk: false, placed: false, clear: false, inBounds: false, noSideScroll: false }
    const er = el.getBoundingClientRect()
    const hr = head.getBoundingClientRect()
    const tr = toggle.getBoundingClientRect()
    const dr = dismiss.getBoundingClientRect()
    const th = document.elementFromPoint(tr.left + tr.width / 2, tr.top + tr.height / 2)
    const dh = document.elementFromPoint(dr.left + dr.width / 2, dr.top + dr.height / 2)
    return {
      toggleOk: !!th && (th === toggle || toggle.contains(th)),
      dismissOk: !!dh && (dh === dismiss || dismiss.contains(dh)),
      placed: ${folded}
        ? head.contains(el) && er.top >= hr.top && er.bottom <= hr.bottom && er.left >= hr.left && er.right <= hr.right
        : er.top >= hr.bottom - 1,
      clear: [...document.querySelectorAll(".gchat-needs-bar, .gchat .say, .gchat textarea, .gchat input, .gchat-head button, .gchat .chat button")].every(control => {
        if (el.contains(control)) return true
        const r = control.getBoundingClientRect()
        return !r.width || !r.height || r.right <= er.left || r.left >= er.right || r.bottom <= er.top || r.top >= er.bottom
      }),
      inBounds: er.left >= 0 && er.right <= innerWidth + 1 && er.bottom <= innerHeight + 1,
      noSideScroll: document.documentElement.scrollWidth <= innerWidth + 1,
    }
  })()`)
  assert.ok(hit.toggleOk, `${ctx}: toggle button is covered or not hittable`)
  assert.ok(hit.dismissOk, `${ctx}: dismiss button is covered or not hittable`)
  assert.ok(hit.placed, `${ctx}: expected caption ${folded ? "inside" : "below"} .gchat-head`)
  assert.ok(hit.clear, `${ctx}: caption covers another control`)
  assert.ok(hit.inBounds, `${ctx}: caption extends outside viewport`)
  assert.ok(hit.noSideScroll, `${ctx}: page scrolls sideways`)
}

async function runWidth(driver: Driver, width: number, extended: boolean, pass: "interaction" | "cards" = "interaction") {
  const tag = `${driver.engine} ${width}px`
  const captureCards = SHOTS_DIR && (driver.engine === "chromium" || pass === "cards")
  const live = await seedChat(driver, width, 844)
  try {
    const selectLantern = () => driver.eval(`(() => {
      const message = document.querySelector('[data-msg="m1"] .gchat-msg-text')
      const text = document.createTreeWalker(message, NodeFilter.SHOW_TEXT).nextNode()
      getSelection().setBaseAndExtent(text, 0, text, 7)
    })()`)
    if (extended && CAPTURE !== "before") await selectLantern()
    const before = await driver.eval(LAYOUT_EXPR)
    live.change("quest", "q63", { state: "working", findings: [{ n: 1, open: true, weight: "must", text: "Repair" }] })
    await driver.waitFor('document.querySelector("[data-effect-caption]")?.textContent.includes("#63")', `${tag} caption #63`)
    await Bun.sleep(600)

    const during = await driver.eval(LAYOUT_EXPR)
    const action = await driver.eval<ActionInfo>(ACTION_EXPR)
    if (SHOTS_DIR && CAPTURE === "before") await driver.shot(shotPath(width, driver.engine))
    console.log(tag, "before", JSON.stringify(before), "during", JSON.stringify(during), "mode", action.mode)

    // Collect every original frame before reporting the missing target.
    if (CAPTURE === "before") return { action, tag }
    assertActionable(action, tag)
    await driver.waitFor(captionSettled("card"), `${tag} initial card settled`, 4000)

    if (extended) assert.equal(await driver.eval("getSelection().toString()"), "Lantern", `${tag}: message selection lost`)
    assert.deepEqual(during, before, `${tag}: layout shifted when caption appeared`)
    assert.equal(action.quest, "q63", `${tag}: wrong data-quest`)
    assert.equal(action.moment, "back", `${tag}: expected the Angel return`)
    assert.equal(action.mode, "card", `${tag}: expected initial card mode`)
    assert.ok(action.state.length > 0, `${tag}: missing readable [data-effect-state]`)
    assert.ok(action.hasCountdown, `${tag}: missing [data-god-caption-countdown] in card mode`)
    assert.ok(action.toggleH >= 43.5 && action.toggleW >= 43.5, `${tag}: toggle tap target < 44px (${action.toggleW}x${action.toggleH})`)
    assert.ok(action.dismissH >= 43.5 && action.dismissW >= 43.5, `${tag}: dismiss tap target < 44px (${action.dismissW}x${action.dismissH})`)
    const cardGeom = await driver.eval<{ h: number; leftGap: number; rightGap: number; topGap: number; portraitW: number; portraitH: number; barH: number; headlineSize: number; titleSize: number }>(`(() => {
      const el = document.querySelector("[data-god-caption=card]")
      const head = document.querySelector(".gchat-head")
      const chat = document.querySelector(".gchat")
      const portrait = el?.querySelector(".god-cap-portrait")
      const bar = el?.querySelector(".god-cap-countdown-track")
      const headline = el?.querySelector("[data-effect-state]")
      const title = el?.querySelector(".god-cap-title")
      const er = el?.getBoundingClientRect()
      const hr = head?.getBoundingClientRect()
      const cr = chat?.getBoundingClientRect()
      const pr = portrait?.getBoundingClientRect()
      const br = bar?.getBoundingClientRect()
      return {
        h: er?.height ?? 0,
        leftGap: er && cr ? er.left - cr.left : -1,
        rightGap: er && cr ? cr.right - er.right : -1,
        topGap: er && hr ? er.top - hr.bottom : -1,
        portraitW: pr?.width ?? 0,
        portraitH: pr?.height ?? 0,
        barH: br?.height ?? 0,
        headlineSize: headline ? parseFloat(getComputedStyle(headline).fontSize) : 0,
        titleSize: title ? parseFloat(getComputedStyle(title).fontSize) : 0,
      }
    })()`)
    assert.ok(cardGeom.h >= 71, `${tag}: card height < 72px (${cardGeom.h})`)
    if (width < 500) {
      assert.ok(cardGeom.leftGap >= 7 && cardGeom.leftGap <= 11, `${tag}: card left gutter expected ~9px, got ${cardGeom.leftGap}`)
    } else {
      assert.ok(cardGeom.leftGap >= 7, `${tag}: card left gutter expected >=7px, got ${cardGeom.leftGap}`)
    }
    assert.ok(cardGeom.rightGap >= 7 && cardGeom.rightGap <= 11, `${tag}: card right gutter expected ~9px, got ${cardGeom.rightGap}`)
    assert.ok(cardGeom.topGap >= 7 && cardGeom.topGap <= 11, `${tag}: card top gap below header expected ~9px, got ${cardGeom.topGap}`)
    assert.ok(cardGeom.portraitW >= 45 && cardGeom.portraitH >= 45, `${tag}: card portrait expected ~46px, got ${cardGeom.portraitW}x${cardGeom.portraitH}`)
    assert.ok(cardGeom.barH >= 1.5 && cardGeom.barH <= 2.5, `${tag}: countdown track expected 2px, got ${cardGeom.barH}`)
    assert.ok(cardGeom.headlineSize >= 15.5 && cardGeom.headlineSize <= 16.5, `${tag}: card headline expected 16px, got ${cardGeom.headlineSize}`)
    assert.ok(cardGeom.titleSize >= 12.5 && cardGeom.titleSize <= 13.5, `${tag}: card title expected 13px, got ${cardGeom.titleSize}`)
    await verifyHitTests(driver, `${tag} card`)

    const checkFold = extended || width === 390 || CAPTURE === "after"
    if (checkFold) await verifyCountdown(driver, tag)

    // Blur pauses the reading clock. WebKit can suspend painting too.
    const blurWindow = () => driver.eval(`(() => {
      Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false })
      window.dispatchEvent(new Event("blur"))
    })()`)
    const focusWindow = () => driver.eval(`(() => {
      delete document.hasFocus
      window.dispatchEvent(new Event("focus"))
    })()`)
    if (captureCards) {
      await blurWindow()
      await driver.waitFor('!!document.querySelector("[data-god-caption=card][data-paused]")', `${tag} capture paused`)
      await driver.shot(shotPath(width, driver.engine))
      await focusWindow()
      await driver.waitFor('!!document.querySelector("[data-god-caption=card]:not([data-paused])")', `${tag} capture resumed`)
    }

    // Tap to expand full details.
    await driver.tap("[data-god-caption-toggle]")
    await driver.waitFor('document.querySelector("[data-effect-caption]")?.getAttribute("data-god-caption") === "details"', `${tag} details expanded`)
    const details = await driver.eval<ActionInfo>(ACTION_EXPR)
    assert.ok(details.text.includes("#63") && details.text.includes("Restore skill synchronization on Agent 37 workers"), `${tag}: details missing full title`)
    assert.ok(details.text.includes("Angel found a problem"), `${tag}: missing finding on return`)
    assert.ok(details.text.includes("Liv"), `${tag}: details missing leader name`)
    // Check the rendered details themselves. A snapshot need not be followed
    // by another animation frame while the reading clock is stopped.
    await driver.waitFor(captionSettled("details"), `${tag} details settled`)
    if (captureCards && CAPTURE === "after") {
      await driver.shot(shotPath(width, driver.engine, "details"))
      assert.ok(await driver.eval(captionSettled("details")), `${tag}: details changed during capture`)
    }
    await verifyHitTests(driver, `${tag} details`)
    assert.deepEqual(await driver.eval(LAYOUT_EXPR), before, `${tag}: layout shifted in details`)
    if (pass === "cards") {
      assert.equal(await driver.eval("getSelection().toString()"), "Lantern", `${tag}: selection lost during capture`)
      return
    }

    if (checkFold) {
      if (extended) await blurWindow()
      await driver.tap("[data-god-caption-toggle]")
      await driver.waitFor('!!document.querySelector("[data-god-caption-countdown]")', `${tag} countdown restored`)
      if (extended) {
        // The entrance only translates vertically. Its width still proves
        // that the clock stopped, even if the first paint waits for focus.
        const blurred = '!document.hidden && !document.hasFocus() && !!document.querySelector("[data-god-caption=card][data-paused]")'
        await driver.waitFor(blurred, `${tag} paused after details`)
        const stopped = await driver.eval<number>(COUNTDOWN_WIDTH)
        await Bun.sleep(700)
        const held = await driver.eval<number>(COUNTDOWN_WIDTH)
        console.log(tag, "blurred countdown px", stopped, "->", held)
        assert.ok(await driver.eval(blurred) && stopped > 0 && Math.abs(held - stopped) <= 0.02, `${tag}: countdown did not pause on blur`)
        await focusWindow()
        await driver.waitFor(`!document.hidden && document.hasFocus() &&
          !!document.querySelector("[data-god-caption=card]:not([data-paused])") && ${captionSettled("card")}`, `${tag} focused and settled after details`)
        await verifyCountdown(driver, `${tag} after details`)

        // Exercise visibility independently, starting with a running line.
        await driver.eval(`(() => {
          Object.defineProperty(document, "hidden", { configurable: true, value: true })
          document.dispatchEvent(new Event("visibilitychange"))
        })()`)
        await driver.waitFor(`document.hasFocus() && !!document.querySelector("[data-god-caption=card][data-paused]") && ${captionSettled("card")}`, `${tag} paused card settled`)
        assert.ok(await driver.eval('document.querySelector("[data-god-caption-countdown]")?.getAnimations().every(a => a.playState === "paused")'), `${tag}: countdown animation still active while paused`)
        const pausedStart = await driver.eval<number>(COUNTDOWN_WIDTH)
        await Bun.sleep(700)
        const pausedEnd = await driver.eval<number>(COUNTDOWN_WIDTH)
        console.log(tag, "paused countdown px", pausedStart, "->", pausedEnd)
        assert.ok(pausedStart > 0 && Math.abs(pausedEnd - pausedStart) <= 0.02, `${tag}: countdown moved while paused (${pausedStart} -> ${pausedEnd})`)
        await driver.eval(`(() => {
          delete document.hidden
          document.dispatchEvent(new Event("visibilitychange"))
        })()`)
        await driver.waitFor('!!document.querySelector("[data-god-caption=card]:not([data-paused]) [data-god-caption-countdown]")', `${tag} countdown resumed`)
      }

      // Wait for automatic fold after ~4 foreground seconds.
      await driver.waitFor('document.querySelector("[data-effect-caption]")?.getAttribute("data-god-caption") === "folded"', `${tag} folded after 4s`, 7500)
      await driver.waitFor(captionSettled("folded"), `${tag} fold settled`)
      const folded = await driver.eval<ActionInfo>(ACTION_EXPR)
      assert.deepEqual(await driver.eval(LAYOUT_EXPR), before, `${tag}: layout shifted on fold`)
      assert.ok(folded.toggleW >= 43.5 && folded.dismissW >= 43.5, `${tag}: folded targets too narrow`)
      assert.ok(folded.toggleH >= 43.5 && folded.dismissH >= 43.5, `${tag}: folded targets < 44px`)
      await verifyHitTests(driver, `${tag} folded`, true)
      await verifyFoldedLegibility(driver, `${tag} folded #63`, "#63", "Repairs")

      // Cite captures Escape at window level when a message is selected.
      if (extended) {
        const toggle = "[data-god-caption-toggle]"
        assert.equal(await driver.eval("getSelection().toString()"), "Lantern", `${tag}: selection lost before keyboard focus`)
        // WebKit focus clears DOM ranges. Establish keyboard focus first,
        // then leave both focus and selection untouched through Enter and Escape.
        await driver.eval('document.querySelector("[data-god-caption-toggle]").focus()')
        for (const selection of ["Lantern", ""]) {
          const context = `${tag} ${selection ? "with" : "without"} selection`
          if (selection) await selectLantern()
          else await driver.eval("getSelection().removeAllRanges()")
          assert.equal(await driver.eval("getSelection().toString()"), selection, `${context}: selection before Enter`)
          await driver.pressFocused(toggle, "Enter")
          await driver.waitFor('!!document.querySelector("[data-god-caption=details]")', `${context} keyboard expand`)
          assert.equal(await driver.eval("getSelection().toString()"), selection, `${context}: selection before Escape`)
          assert.ok(await driver.eval('document.activeElement.matches("[data-god-caption-toggle]")'), `${context}: focus lost on Enter`)
          await driver.pressFocused(toggle, "Escape")
          await driver.waitFor(captionSettled("folded"), `${context} escape collapse`)
          assert.equal(await driver.eval("getSelection().toString()"), selection, `${context}: selection after Escape`)
          assert.ok(await driver.eval('document.activeElement.matches("[data-god-caption-toggle]")'), `${context}: focus lost on Escape`)
        }
      }

      if (SHOTS_DIR && CAPTURE === "after") await driver.shot(shotPath(width, driver.engine, "folded"))
      // Dismiss while folded.
      await driver.tap("[data-god-caption-dismiss]")
      await driver.waitFor('!document.querySelector("[data-effect-caption]")', `${tag} dismissed from folded`)
      assert.deepEqual(await driver.eval(LAYOUT_EXPR), before, `${tag}: layout shifted after folded dismiss`)

      live.change("quest", "q63", { state: "judging" })
      await driver.waitFor('!!document.querySelector("[data-god-caption=card]")', `${tag} second caption card`)
      await driver.tap("[data-god-caption-toggle]")
      await driver.waitFor('!!document.querySelector("[data-god-caption=details]")', `${tag} second details`)
    }

    // Dismiss immediately from details.
    await driver.tap("[data-god-caption-dismiss]")
    await driver.waitFor('!document.querySelector("[data-effect-caption]")', `${tag} dismissed from details`)
    assert.deepEqual(await driver.eval(LAYOUT_EXPR), before, `${tag}: layout shifted after dismiss`)
  } finally {
    await live.close()
  }
}

async function runExtendedMatrix(driver: Driver) {
  const tag = `${driver.engine} extended`
  const live = await seedChat(driver, 390, 844, {
    project: [god("Other")],
    message: [{
      id: "history", project: "Lantern", from: "god", at: Date.now() - 7_200_000,
      text: "The lantern is ready for the next round of checks. ".repeat(60),
    }],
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
    await driver.waitFor('document.querySelectorAll("[data-effect-caption]").length === 1', `${tag} single burst caption`)
    const first = await driver.eval<ActionInfo>(ACTION_EXPR)
    assert.equal(first.count, 1, `${tag}: stacked captions during burst`)
    assert.equal(first.quest, "q63", `${tag}: wrong first burst caption`)
    // The Angel return loads the effects stage. Send the caption-only update
    // once the first card is visible so we exercise queueing behind it.
    live.change("quest", "q64", { state: "working", hero: "Liv" })
    await driver.tap("[data-god-caption-toggle]")
    await driver.waitFor('!!document.querySelector("[data-god-caption=details]")', `${tag} burst details`)
    const expanded = await driver.eval<ActionInfo>(ACTION_EXPR)
    assert.equal(expanded.count, 1, `${tag}: stacked captions during expansion`)
    assert.equal(expanded.quest, "q63", `${tag}: queued update replaced the Angel return`)
    assert.ok(expanded.text.includes("2 problems"), `${tag}: missing combined findings wording`)
    await driver.tap("[data-god-caption-dismiss]")
    await driver.waitFor('document.querySelector("[data-effect-caption]")?.dataset.quest === "q64"', `${tag} second burst caption`)
    const second = await driver.eval<ActionInfo>(ACTION_EXPR)
    assert.equal(second.count, 1, `${tag}: stacked after first dismissal`)
    assert.equal(second.state, "Liv is building #64", `${tag}: missing follow-up transition`)
    await driver.tap("[data-god-caption-dismiss]")
    await driver.waitFor('!document.querySelector("[data-effect-caption]")', `${tag} burst dismissed`)

    // 2. Protect draft, focus, text selection, scroll anchor, and keyboard-sized viewport.
    await driver.setViewport(390, 420, true)
    await driver.eval(`(() => {
      const box = document.querySelector(".gchat .write")
      const ta = box?.querySelector("textarea")
      if (ta) {
        ta.focus()
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set
        setter?.call(ta, "Keep this draft")
        ta.dispatchEvent(new Event("input", { bubbles: true }))
      }
      ta.setSelectionRange(5, 9)
      // Let ResizeObserver and the chat viewport's queued layout frame run.
      window.chatReady = false
      requestAnimationFrame(() => requestAnimationFrame(() => { window.chatReady = true }))
    })()`)
    await driver.waitFor("window.chatReady", `${tag} keyboard layout`)
    // Leave bottom-follow mode after the draft and keyboard resize. At the
    // end, a quest row changing height can legitimately move scrollTop.
    await driver.eval(`(() => {
      const scroller = document.querySelector(".gchat .chat")
      const history = scroller.querySelector('[data-msg="history"]').getBoundingClientRect()
      scroller.dispatchEvent(Object.assign(new Event("touchmove", { bubbles: true }), { touches: [{ clientX: 100, clientY: 240 }] }))
      scroller.scrollTop += history.top - scroller.getBoundingClientRect().top + history.height / 2
    })()`)
    await driver.waitFor('!!document.querySelector(".gchat .scroller .fresh")', `${tag} reading earlier history`)
    const setup = await driver.eval<{ scrollTop: number; composerRect: number[] | null }>(`(() => {
      const box = document.querySelector(".gchat .write")
      const scroller = document.querySelector(".gchat .chat")
      const br = box?.getBoundingClientRect()
      return { scrollTop: scroller?.scrollTop ?? 0, composerRect: br ? [br.x, br.y, br.width, br.height].map(Math.round) : null }
    })()`)
    assert.ok(setup.scrollTop > 0, `${tag}: missing reading position`)
    live.change("quest", "q63", { state: "judging" })
    await driver.waitFor('!!document.querySelector("[data-effect-caption]")', `${tag} keyboard-viewport caption`)
    await Bun.sleep(300)
    assert.equal((await driver.eval<ActionInfo>(ACTION_EXPR)).moment, "judge", `${tag}: stale burst caption after dismissal`)
    if (SHOTS_DIR && CAPTURE === "after") await driver.shot(shotPath(390, driver.engine, "keyboard"))
    await verifyHitTests(driver, `${tag} keyboard-viewport`)
    const check = await driver.eval<{ draft: string; hasFocus: boolean; selText: string; scrollTop: number; composerRect: number[] | null }>(`(() => {
      const box = document.querySelector(".gchat .write")
      const ta = box?.querySelector("textarea")
      const scroller = document.querySelector(".gchat .chat")
      const br = box?.getBoundingClientRect()
      return {
        draft: ta?.value ?? "",
        hasFocus: !!ta && document.activeElement === ta,
        selText: ta.value.slice(ta.selectionStart, ta.selectionEnd),
        scrollTop: scroller?.scrollTop ?? 0,
        composerRect: br ? [br.x, br.y, br.width, br.height].map(Math.round) : null,
      }
    })()`)
    assert.equal(check.draft, "Keep this draft", `${tag}: draft lost`)
    assert.ok(check.hasFocus, `${tag}: composer lost focus`)
    assert.equal(check.selText, "this", `${tag}: selected text cleared`)
    assert.equal(check.scrollTop, setup.scrollTop, `${tag}: scroll anchor shifted`)
    assert.deepEqual(check.composerRect, setup.composerRect, `${tag}: composer moved`)
    await driver.tap("[data-god-caption-toggle]")
    await driver.waitFor('!!document.querySelector("[data-god-caption=details]")', `${tag} keyboard details`)
    await verifyHitTests(driver, `${tag} keyboard details`)
    await driver.tap("[data-god-caption-dismiss]")
    await driver.waitFor('!document.querySelector("[data-effect-caption]")', `${tag} keyboard caption dismissed`)
    assert.ok(await driver.eval(`(() => {
      const ta = document.querySelector(".gchat .write textarea")
      return document.activeElement === ta && ta.value === "Keep this draft" &&
        ta.selectionStart === 5 && ta.selectionEnd === 9
    })()`), `${tag}: dismissal disturbed the selected draft`)

    // 3. Reduced motion sets data-still="true".
    await driver.setViewport(390, 844, true)
    await driver.setMotion("reduced")
    await Bun.sleep(150)
    live.change("quest", "q63", { state: "working", findings: [{ n: 3, open: true, weight: "must", text: "Check reduced" }] })
    await driver.waitFor('!!document.querySelector("[data-effect-caption]")', `${tag} reduced motion caption`)
    assert.equal(await driver.eval('document.querySelector("[data-effect-caption]")?.getAttribute("data-still")'), "true", `${tag}: missing data-still in reduced motion`)
    assert.equal(await driver.eval('document.querySelector("[data-god-caption]").getAnimations().length'), 0, `${tag}: animated in reduced motion`)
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
    await driver.waitFor(captionSettled("card"), `${tag} decision card settled`)
    await verifyHitTests(driver, `${tag} decision`)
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

async function runFoldedVariants(driver: Driver, width: number) {
  const tag = `${driver.engine} ${width}px folded-variants`
  const live = await seedChat(driver, width, 844, {
    quest: [
      quest(133, "Lantern", "judging", {
        title: "Choose Fold or Side flag across your devices",
        hero: "Liv",
      }),
    ],
  })
  try {
    // 3-digit quest #133 short state ("Working") via Angel return.
    live.change("quest", "q133", { state: "working", findings: [{ n: 1, open: true, weight: "must", text: "Repair" }] })
    await driver.waitFor('!!document.querySelector("[data-quest=\\"q133\\"][data-god-caption=card]")', `${tag} #133 card`)
    await driver.waitFor('!!document.querySelector("[data-quest=\\"q133\\"][data-god-caption=folded]")', `${tag} #133 folded`, 7500)
    await driver.waitFor(captionSettled("folded"), `${tag} #133 fold settled`)
    await verifyHitTests(driver, `${tag} #133`, true)
    await verifyFoldedLegibility(driver, `${tag} #133 Repairs`, "#133", "Repairs")
    if (SHOTS_DIR && CAPTURE === "after") await driver.shot(shotPath(width, driver.engine, "folded-133"))
    await driver.tap("[data-god-caption-dismiss]")
    await driver.waitFor('!document.querySelector("[data-effect-caption]")', `${tag} #133 dismissed`)

    // 3-digit quest #133 long state ("Plan approval requested").
    live.change("quest", "q133", { state: "asking", plan: { summary: "Review style option", tests: [], assumed: [], risks: [] } })
    await driver.waitFor('!!document.querySelector("[data-quest=\\"q133\\"][data-god-caption=card]")', `${tag} #133 long card`)
    await driver.waitFor('!!document.querySelector("[data-quest=\\"q133\\"][data-god-caption=folded]")', `${tag} #133 long folded`, 7500)
    await driver.waitFor(captionSettled("folded"), `${tag} #133 long fold settled`)
    await verifyHitTests(driver, `${tag} #133 long`, true)
    await verifyFoldedLegibility(driver, `${tag} #133 long`, "#133", "Plan")
    if (width === 360) {
      assert.ok(await driver.eval<boolean>(`(() => {
        const model = document.querySelector(".gchat-head .mp-head-btn")
        const r = model?.getBoundingClientRect()
        return !!r && r.width >= 44 && r.height >= 44 &&
          model.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
      })()`), `${tag} #133 long: model picker needs a usable 44px target`)
    }
    if (SHOTS_DIR && CAPTURE === "after") await driver.shot(shotPath(width, driver.engine, "folded-133-long"))
    await driver.tap("[data-god-caption-dismiss]")
    await driver.waitFor('!document.querySelector("[data-effect-caption]")', `${tag} #133 long dismissed`)
  } finally {
    await live.close()
  }
}

async function runFlagWidth(driver: Driver, width: number, extended: boolean) {
  const tag = `${driver.engine} ${width}px flag`
  const live = await seedChat(driver, width, 844, {
    user: [{ id: "me", name: "Olive", email: "o@example.invalid", role: "owner", at: 1, feast: 1, godCaptionStyle: "flag" }],
    quest: [
      quest(133, "Lantern", "judging", {
        title: "Choose Fold or Side flag across your devices",
        hero: "Liv",
      }),
    ],
  })
  try {
    const before = await driver.eval(LAYOUT_EXPR)
    live.change("quest", "q63", { state: "working", findings: [{ n: 1, open: true, weight: "must", text: "Repair" }] })
    await driver.waitFor('!!document.querySelector("[data-quest=\\"q63\\"][data-god-caption=flag]")', `${tag} #63 flag`)
    await driver.waitFor(captionSettled("flag"), `${tag} flag settled`, 4000)

    const during = await driver.eval(LAYOUT_EXPR)
    const action = await driver.eval<ActionInfo>(ACTION_EXPR)
    assertActionable(action, tag)
    assert.deepEqual(during, before, `${tag}: layout shifted when flag appeared`)
    assert.equal(action.quest, "q63", `${tag}: wrong data-quest`)
    assert.equal(action.moment, "back", `${tag}: expected Angel return`)
    assert.equal(action.mode, "flag", `${tag}: expected flag mode`)
    assert.ok(!action.hasCountdown, `${tag}: flag should not show fold countdown bar`)
    assert.ok(action.text.includes("#63"), `${tag}: flag missing visible #63`)
    assert.ok(action.state.length > 0, `${tag}: flag missing accessible [data-effect-state]`)
    assert.ok(action.toggleH >= 43.5 && action.toggleW >= 43.5, `${tag}: flag toggle < 44px (${action.toggleW}x${action.toggleH})`)
    assert.ok(action.dismissH >= 43.5 && action.dismissW >= 43.5, `${tag}: flag dismiss < 44px (${action.dismissW}x${action.dismissH})`)
    const flagInfo = await driver.eval<{ w: number; h: number; rightGap: number; topGap: number }>(`(() => {
      const flag = document.querySelector("[data-god-caption=flag]")
      const chat = document.querySelector(".gchat")
      const head = document.querySelector(".gchat-head")
      const r = flag?.querySelector(".god-cap-state-icon svg")?.getBoundingClientRect()
      const fr = flag?.getBoundingClientRect()
      const cr = chat?.getBoundingClientRect()
      const hr = head?.getBoundingClientRect()
      return {
        w: r?.width ?? 0,
        h: r?.height ?? 0,
        rightGap: fr && cr ? Math.abs(cr.right - fr.right) : 99,
        topGap: fr && hr ? fr.top - hr.bottom : -1,
      }
    })()`)
    assert.ok(flagInfo.w >= 14 && flagInfo.h >= 14, `${tag}: flag missing state icon (${flagInfo.w}x${flagInfo.h})`)
    assert.ok(flagInfo.rightGap <= 2, `${tag}: flag expected flush right, gap was ${flagInfo.rightGap}`)
    assert.ok(flagInfo.topGap >= 8, `${tag}: flag expected below header, gap was ${flagInfo.topGap}`)
    await verifyHitTests(driver, `${tag} initial`)
    if (SHOTS_DIR && CAPTURE === "after") await driver.shot(shotPath(width, driver.engine, "flag"))

    // Tap to expand full details, then collapse back to flag.
    await driver.tap("[data-god-caption-toggle]")
    await driver.waitFor('document.querySelector("[data-effect-caption]")?.getAttribute("data-god-caption") === "details"', `${tag} details expanded`)
    const details = await driver.eval<ActionInfo>(ACTION_EXPR)
    assert.ok(details.text.includes("#63") && details.text.includes("Restore skill synchronization on Agent 37 workers"), `${tag}: details missing full title`)
    assert.ok(details.text.includes("Angel found a problem"), `${tag}: details missing finding`)
    assert.ok(details.text.includes("Liv"), `${tag}: details missing leader name`)
    await driver.waitFor(captionSettled("details"), `${tag} details settled`)
    await verifyHitTests(driver, `${tag} details`)
    if (SHOTS_DIR && CAPTURE === "after") await driver.shot(shotPath(width, driver.engine, "flag-details"))
    await driver.tap("[data-god-caption-toggle]")
    await driver.waitFor('document.querySelector("[data-effect-caption]")?.getAttribute("data-god-caption") === "flag"', `${tag} collapsed back to flag`)

    if (extended) {
      // Flag stays a flag past the 4-second Fold deadline.
      await Bun.sleep(4300)
      assert.equal(await driver.eval('document.querySelector("[data-effect-caption]")?.getAttribute("data-god-caption")'), "flag", `${tag}: flag folded after 4s`)

      // Live style switch without restarting the event.
      live.change("user", "me", { godCaptionStyle: "fold" })
      await driver.waitFor('!!document.querySelector("[data-quest=\\"q63\\"][data-god-caption=folded]")', `${tag} live switch to folded`)
      await driver.waitFor(captionSettled("folded"), `${tag} switched fold settled`)
      await verifyFoldedLegibility(driver, `${tag} live switched folded`, "#63", "Repairs")
      live.change("user", "me", { godCaptionStyle: "flag" })
      await driver.waitFor('!!document.querySelector("[data-quest=\\"q63\\"][data-god-caption=flag]")', `${tag} live switch back to flag`)

      // Vertical scroll intent cancels swipe without dismissing.
      await dispatchSwipe(driver, "[data-god-caption=flag]", 6, 60, "up")
      await Bun.sleep(100)
      assert.equal(await driver.eval('document.querySelector("[data-effect-caption]")?.getAttribute("data-god-caption")'), "flag", `${tag}: vertical swipe dismissed flag`)

      // Short horizontal swipe snaps back and suppresses post-swipe click.
      await dispatchSwipe(driver, "[data-god-caption=flag]", 24, 2, "up", true)
      await Bun.sleep(120)
      assert.equal(await driver.eval('document.querySelector("[data-effect-caption]")?.getAttribute("data-god-caption")'), "flag", `${tag}: short swipe or suppressed click changed flag`)

      // Cancelled swipe keeps flag intact.
      await dispatchSwipe(driver, "[data-god-caption=flag]", 72, 2, "cancel", true)
      await Bun.sleep(120)
      assert.equal(await driver.eval('document.querySelector("[data-effect-caption]")?.getAttribute("data-god-caption")'), "flag", `${tag}: cancelled swipe dismissed flag`)
    }

    // Swipe right past threshold dismisses immediately.
    await dispatchSwipe(driver, "[data-god-caption=flag]", 92, 4, "up")
    await driver.waitFor('!document.querySelector("[data-effect-caption]")', `${tag} dismissed by swipe right`)
    assert.deepEqual(await driver.eval(LAYOUT_EXPR), before, `${tag}: layout shifted after swipe dismiss`)

    // 3-digit quest #133 in flag mode + keyboard Enter/Escape + dismiss ×.
    live.change("quest", "q133", { state: "working", findings: [{ n: 1, open: true, weight: "must", text: "Repair" }] })
    await driver.waitFor('!!document.querySelector("[data-quest=\\"q133\\"][data-god-caption=flag]")', `${tag} #133 flag`)
    await driver.waitFor(captionSettled("flag"), `${tag} #133 flag settled`, 4000)
    await verifyHitTests(driver, `${tag} #133`)
    if (SHOTS_DIR && CAPTURE === "after") await driver.shot(shotPath(width, driver.engine, "flag-133"))
    if (extended) {
      await driver.eval('document.querySelector("[data-god-caption-toggle]").focus()')
      await driver.pressFocused("[data-god-caption-toggle]", "Enter")
      await driver.waitFor('!!document.querySelector("[data-quest=\\"q133\\"][data-god-caption=details]")', `${tag} #133 Enter expand`)
      await driver.pressFocused("[data-god-caption-toggle]", "Escape")
      await driver.waitFor('!!document.querySelector("[data-quest=\\"q133\\"][data-god-caption=flag]")', `${tag} #133 Escape collapse`)
      assert.ok(await driver.eval('document.activeElement.matches("[data-god-caption-toggle]")'), `${tag}: focus lost after Escape`)
    }
    await driver.tap("[data-god-caption-dismiss]")
    await driver.waitFor('!document.querySelector("[data-effect-caption]")', `${tag} #133 dismissed via ×`)
    assert.deepEqual(await driver.eval(LAYOUT_EXPR), before, `${tag}: layout shifted after flag × dismiss`)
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
    await page.cdp("Page.bringToFront")
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
      source: 'localStorage.setItem("effects", JSON.stringify({strength:"strong", offered:true, sound:false}))',
    })
    const driver = wrapChromium(page)
    const originals = []
    for (const width of WIDTHS) {
      await checkQuestCaption(driver, width, SHOTS_DIR ? shotPath(width, driver.engine, "quest") : undefined)
      await checkAnswerCaption(driver, width, SHOTS_DIR ? shotPath(width, driver.engine, "answer") : undefined)
      const frame = await runWidth(driver, width, FULL)
      if (frame) originals.push(frame)
    }
    for (const { action, tag } of originals) assertActionable(action, tag)
    if (CAPTURE !== "before") {
      if (FULL) {
        for (const width of WIDTHS) {
          await runFoldedVariants(driver, width)
          await runFlagWidth(driver, width, true)
        }
        await runExtendedMatrix(driver)
      } else {
        await runFoldedVariants(driver, 360)
        await runFlagWidth(driver, 390, false)
      }
    }
  })

  if (FULL || REQUIRE_WEBKIT) {
    const webkit = findWebKitBin()
    if (!webkit.bin) {
      if (REQUIRE_WEBKIT) throw new Error(`Runnable WebKit browser not found (required). ${webkit.why}`)
      console.log(`SKIP WebKit: ${webkit.why}`)
    } else {
      // Headless WPE has no physical display to supply refresh interrupts.
      // Drive its native CSS animations from WebKit's timer even during snapshots.
      process.env.WEBKIT_FORCE_VBLANK_TIMER = "1"
      const browser = await WebKitBrowser.launch(webkit.bin)
      try {
        const handle = await browser.newPage({ active: true })
        try {
          const driver = wrapWebKit(handle)
          for (const width of WIDTHS) {
            await checkQuestCaption(driver, width, SHOTS_DIR ? shotPath(width, driver.engine, "quest") : undefined)
            await checkAnswerCaption(driver, width, SHOTS_DIR ? shotPath(width, driver.engine, "answer") : undefined)
            await runWidth(driver, width, true)
            if (CAPTURE !== "before") {
              await runFoldedVariants(driver, width)
              await runFlagWidth(driver, width, true)
            }
          }
          await runExtendedMatrix(driver)
          // WebKit snapshots can stall the next CSS entrance even on a visible
          // page. Replay the same live fixture for card and details pictures
          // only after every width has exercised re-entry, fold and Escape.
          if (SHOTS_DIR && CAPTURE !== "before") {
            for (const width of WIDTHS) await runWidth(driver, width, true, "cards")
          }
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
