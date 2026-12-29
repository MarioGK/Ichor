/**
 * Keep both God chat notification controls ([data-god-caption-toggle] and
 * [data-god-caption-dismiss]) at least 44x44 CSS pixels across card entry
 * (0% scale 0.94, 62% overshoot scale 1.01, settled), details entry/settled,
 * folded header, Side flag, and active (:active) pressed states, with real
 * hit testing and clearance checks from header, decisions, composer and nav.
 *
 * Usage:
 *   bun deploy/tests/god-caption-targets.ts --require-browser
 */
import assert from "node:assert/strict"
import type { Quest, Question } from "../../src/types.ts"
import { fakeLive, god, leader, quest, type Docs } from "../fake-live.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"

const REQUIRE_BROWSER = process.argv.includes("--require-browser")
const MIN_TAP = 44
const EPS = 0.01

const VIEWPORTS = [
  { width: 360, height: 844, mobile: true },
  { width: 390, height: 844, mobile: true },
  { width: 1440, height: 844, mobile: false },
] as const

type Rect = { x: number; y: number; width: number; height: number; left: number; top: number; right: number; bottom: number }
type TargetReport = {
  exists: boolean
  mode: string | null
  toggle: Rect | null
  dismiss: Rect | null
  toggleHit: boolean
  dismissHit: boolean
  toggleHitTag: string
  dismissHitTag: string
  dismissActive: boolean
  cardHeight: number
  portraitSize: { w: number; h: number } | null
  overlaps: string[]
}

const SAMPLE_EXPR = (checkHit: boolean) => `(() => {
  const rect = el => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: r.x, y: r.y, width: r.width, height: r.height, left: r.left, top: r.top, right: r.right, bottom: r.bottom }
  }
  const hitOk = el => {
    if (!el) return { ok: false, tag: "missing" }
    const r = el.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) return { ok: false, tag: "empty" }
    if (r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight) return { ok: false, tag: "outside viewport" }
    const points = [
      [r.left + r.width / 2, r.top + r.height / 2],
      [r.left + 2, r.top + 2],
      [r.right - 2, r.top + 2],
      [r.left + 2, r.bottom - 2],
      [r.right - 2, r.bottom - 2],
    ]
    for (const [x, y] of points) {
      const hit = document.elementFromPoint(x, y)
      if (!hit || (!el.contains(hit) && hit !== el)) {
        return { ok: false, tag: hit ? hit.tagName.toLowerCase() + "." + (hit.className || "").toString().trim().replace(/\\s+/g, ".") : "null" }
      }
    }
    return { ok: true, tag: "ok" }
  }
  const overlapsRect = (a, b) => a && b && a.width > 0 && a.height > 0 && b.width > 0 && b.height > 0 &&
    a.right > b.left + 0.5 && a.left < b.right - 0.5 && a.bottom > b.top + 0.5 && a.top < b.bottom - 0.5

  const cap = document.querySelector("[data-god-caption]")
  if (!cap) {
    return {
      exists: false, mode: null, toggle: null, dismiss: null,
      toggleHit: false, dismissHit: false, toggleHitTag: "missing", dismissHitTag: "missing",
      dismissActive: false, cardHeight: 0, portraitSize: null, overlaps: [],
    }
  }
  const mode = cap.getAttribute("data-god-caption")
  const toggle = cap.querySelector("[data-god-caption-toggle]")
  const dismiss = cap.querySelector("[data-god-caption-dismiss]")
  const portrait = cap.querySelector(".god-cap-portrait")
  const cr = rect(cap)
  const pr = rect(portrait)
  const th = ${checkHit} ? hitOk(toggle) : { ok: true, tag: "skipped" }
  const dh = ${checkHit} ? hitOk(dismiss) : { ok: true, tag: "skipped" }
  const overlaps = []
  if (mode === "folded") {
    for (const sel of [".gchat-back", ".gchat-head-id", ".mp-head-models"]) {
      const other = document.querySelector(sel)
      if (other && overlapsRect(cr, rect(other))) overlaps.push(sel)
    }
  } else {
    for (const sel of [".gchat .write", ".mn-phonebar", ".gchat-needs-bar"]) {
      const other = document.querySelector(sel)
      if (other && overlapsRect(cr, rect(other))) overlaps.push(sel)
    }
  }
  return {
    exists: true,
    mode,
    toggle: rect(toggle),
    dismiss: rect(dismiss),
    toggleHit: th.ok,
    dismissHit: dh.ok,
    toggleHitTag: th.tag,
    dismissHitTag: dh.tag,
    dismissActive: !!dismiss?.matches(":active"),
    cardHeight: cr?.height ?? 0,
    portraitSize: pr ? { w: Math.round(pr.width), h: Math.round(pr.height) } : null,
    overlaps,
  }
})()`

function assertTargets(report: TargetReport, ctx: string, opts: { checkHit?: boolean; checkClearance?: boolean } = {}) {
  assert.ok(report.exists, `${ctx}: missing [data-god-caption]`)
  assert.ok(report.toggle, `${ctx}: missing [data-god-caption-toggle]`)
  assert.ok(report.dismiss, `${ctx}: missing [data-god-caption-dismiss]`)
  assert.ok(
    report.toggle.width + EPS >= MIN_TAP && report.toggle.height + EPS >= MIN_TAP,
    `${ctx}: toggle below ${MIN_TAP}px (${report.toggle.width.toFixed(2)}x${report.toggle.height.toFixed(2)})`,
  )
  assert.ok(
    report.dismiss.width + EPS >= MIN_TAP && report.dismiss.height + EPS >= MIN_TAP,
    `${ctx}: dismiss below ${MIN_TAP}px (${report.dismiss.width.toFixed(2)}x${report.dismiss.height.toFixed(2)})`,
  )
  if (opts.checkHit) {
    assert.ok(report.toggleHit, `${ctx}: toggle hit test failed (${report.toggleHitTag})`)
    assert.ok(report.dismissHit, `${ctx}: dismiss hit test failed (${report.dismissHitTag})`)
  }
  if (opts.checkClearance) {
    assert.deepEqual(report.overlaps, [], `${ctx}: overlaps ${report.overlaps.join(", ")}`)
  }
}

async function setMotion(page: Page) {
  await page.cdp("Emulation.setEmulatedMedia", {
    features: [
      { name: "prefers-color-scheme", value: "dark" },
      { name: "prefers-reduced-motion", value: "no-preference" },
    ],
  })
  await page.eval(`(() => {
    const val = JSON.stringify({ strength: "strong", sound: false, offered: true, anyway: true })
    localStorage.setItem("effects", val)
    dispatchEvent(new StorageEvent("storage", { key: "effects", newValue: val }))
  })()`)
}

async function armLandCapture(page: Page, targetMode: "card" | "details") {
  await page.eval(`(() => {
    if (window.__godCapObs) window.__godCapObs.disconnect()
    if (window.__godCapRaf) cancelAnimationFrame(window.__godCapRaf)
    window.__godCapAnim = null
    window.__godCapAnimRef = null
    const capture = () => {
      const el = document.querySelector("[data-god-caption=${targetMode}]")
      if (!el) return false
      // Capture the actual entrance even when it lacks the required scale.
      const animations = el.getAnimations()
      const anim = animations.find(a => a.animationName === "god-cap-land") ?? animations.find(a => a instanceof CSSAnimation)
      if (!anim) {
        window.__godCapRaf = requestAnimationFrame(capture)
        return false
      }
      anim.pause()
      anim.currentTime = 0
      void el.offsetWidth
      const transform = getComputedStyle(el).transform
      const matrix = transform === "none" ? new DOMMatrix() : new DOMMatrix(transform)
      window.__godCapAnim = {
        name: anim.animationName, scaleX: matrix.a, scaleY: matrix.d,
        duration: Number(anim.effect?.getComputedTiming().duration ?? 0),
      }
      window.__godCapAnimRef = anim
      window.__godCapObs?.disconnect()
      window.__godCapRaf = 0
      return true
    }
    if (capture()) return
    const obs = new MutationObserver(() => { capture() })
    obs.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-god-caption"] })
    window.__godCapObs = obs
  })()`)
}

async function waitForCapturedLand(page: Page, ctx: string, expectedMode: "card" | "details"): Promise<number> {
  await page.waitFor(
    `!!window.__godCapAnimRef && !!document.querySelector("[data-god-caption=${expectedMode}]")`,
    { label: `${ctx}: captured entrance`, timeout: 8000, interval: 20 },
  )
  const { name, scaleX, scaleY, duration } = await page.eval<{
    name: string; scaleX: number; scaleY: number; duration: number
  }>("window.__godCapAnim")
  assert.ok(Math.abs(scaleX - 0.94) < 0.0001 && Math.abs(scaleY - 0.94) < 0.0001,
    `${ctx}: ${name} starts at scale ${scaleX}x${scaleY}, expected 0.94 on both axes`)
  assert.equal(name, "god-cap-land", `${ctx}: wrong entrance animation`)
  assert.ok(duration > 0, `${ctx}: expected positive god-cap-land duration, got ${duration}`)
  return duration
}

async function seekLand(page: Page, timeMs: number) {
  await page.eval(`(() => {
    const anim = window.__godCapAnimRef
    if (anim) {
      anim.pause()
      anim.currentTime = ${timeMs}
    }
    const el = document.querySelector("[data-god-caption]")
    if (el) void el.offsetWidth
  })()`)
}

async function releaseLand(page: Page) {
  await page.eval(`(() => {
    window.__godCapObs?.disconnect()
    window.__godCapObs = null
    if (window.__godCapRaf) cancelAnimationFrame(window.__godCapRaf)
    window.__godCapRaf = 0
    const anim = window.__godCapAnimRef
    if (anim) {
      const d = Number(anim.effect?.getComputedTiming().duration ?? 0)
      if (d > 0) anim.currentTime = d
      anim.play()
    }
    window.__godCapAnimRef = null
    window.__godCapAnim = null
  })()`)
}

async function checkPressedDismiss(page: Page, ctx: string, opts: { checkClearance?: boolean } = {}) {
  const pt = await page.eval<{ x: number; y: number } | null>(`(() => {
    const el = document.querySelector("[data-god-caption-dismiss]")
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
  })()`)
  assert.ok(pt, `${ctx}: dismiss button missing for press test`)
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y, button: "none", buttons: 0 })
  await page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", buttons: 1, clickCount: 1 })
  await Bun.sleep(110)
  const report = await page.eval<TargetReport>(SAMPLE_EXPR(false))
  // Release outside the button so we clear :active without dismissing the caption.
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1, button: "left", buttons: 1 })
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: 1, y: 1, button: "left", buttons: 0, clickCount: 1 })
  assert.ok(report.dismissActive, `${ctx}: dismiss did not enter :active pressed state`)
  assertTargets(report, `${ctx} pressed`, { checkClearance: opts.checkClearance })
}

async function seedChat(page: Page, width: number, height: number, mobile: boolean, extraDocs: Docs = {}) {
  const live = await fakeLive({
    ...extraDocs,
    project: [god("Lantern"), ...(extraDocs.project ?? [])],
    leader: [leader("Liv", "Lantern", { avatar: 3 }), ...(extraDocs.leader ?? [])],
    quest: [
      quest(63, "Lantern", "judging", {
        title: "Restore skill synchronization on Agent 37 workers",
        hero: "Liv",
      }),
      quest(64, "Lantern", "posted", {
        title: "Keep targets tappable",
      }),
      quest(65, "Lantern", "working", {
        title: "Approve release window",
        questions: [{
          id: "ask1", n: 1, who: "leader", thread: "t65", server: "local", at: Date.now() - 5_000,
          about: "live", kind: "asked", state: "open",
          parts: [{ text: "Ship today?", choices: ["Yes", "Wait"] }],
        } satisfies Question],
      }),
      ...(extraDocs.quest ?? []),
    ],
    message: [
      { id: "m1", project: "Lantern", from: "god", text: "Lantern is ready for work.", at: Date.now() - 10_000 },
      { id: "m2", project: "Lantern", from: "god", text: "Approve release window", quest: "q65", question: "ask1", asks: true, at: Date.now() - 5_000 },
      ...(extraDocs.message ?? []),
    ],
  })
  await page.setViewport({ width, height, mobile, touch: mobile, scale: 1 })
  await page.cdp("Page.bringToFront")
  await page.goto(`${live.url}/#w/Lantern`)
  await page.waitFor('!!document.querySelector(".gchat .write textarea")', { label: `${width}px chat mounted`, timeout: 25_000 })
  await page.waitFor('!!document.querySelector(".gchat .gask[data-question=ask1][data-state=open]")', { label: `${width}px pending decision` })
  await page.waitFor('document.hasFocus() && !document.hidden && !!document.querySelector(".gchat")', { label: `${width}px chat foreground`, timeout: 10_000 })
  await setMotion(page)
  await Bun.sleep(300)
  return live
}

async function runViewport(page: Page, vp: { width: number; height: number; mobile: boolean }) {
  const tag = `${vp.width}x${vp.height}`
  const live = await seedChat(page, vp.width, vp.height, vp.mobile)
  try {
    // 1. Card entrance: minimum scale (0%), overshoot (62%), settled (100%), and :active pressed.
    await armLandCapture(page, "card")
    live.change("quest", "q63", { state: "working", findings: [{ n: 2, open: true, weight: "must", text: "Restore skill sync" }] })
    const cardDuration = await waitForCapturedLand(page, `${tag} card`, "card")

    await seekLand(page, 0)
    assertTargets(await page.eval<TargetReport>(SAMPLE_EXPR(false)), `${tag} card min-scale (0%)`)
    await checkPressedDismiss(page, `${tag} card min-scale (0%)`)

    await seekLand(page, cardDuration * 0.62)
    assertTargets(await page.eval<TargetReport>(SAMPLE_EXPR(true)), `${tag} card overshoot (62%)`, { checkHit: true, checkClearance: true })

    await seekLand(page, cardDuration)
    const cardSettled = await page.eval<TargetReport>(SAMPLE_EXPR(true))
    assertTargets(cardSettled, `${tag} card settled`, { checkHit: true, checkClearance: true })
    assert.ok(cardSettled.cardHeight >= 71 && cardSettled.cardHeight <= 96, `${tag} card settled height out of range: ${cardSettled.cardHeight}`)
    if (cardSettled.portraitSize) {
      assert.equal(cardSettled.portraitSize.w, 46, `${tag} portrait width`)
      assert.equal(cardSettled.portraitSize.h, 46, `${tag} portrait height`)
    }
    await checkPressedDismiss(page, `${tag} card settled`, { checkClearance: true })
    await releaseLand(page)

    // 2. Details entrance: minimum scale (0%), overshoot (62%), settled (100%), and :active pressed.
    await armLandCapture(page, "details")
    await page.eval('document.querySelector("[data-god-caption-toggle]")?.click()')
    const detailsDuration = await waitForCapturedLand(page, `${tag} details`, "details")

    await seekLand(page, 0)
    assertTargets(await page.eval<TargetReport>(SAMPLE_EXPR(false)), `${tag} details min-scale (0%)`)
    await checkPressedDismiss(page, `${tag} details min-scale (0%)`)

    await seekLand(page, detailsDuration * 0.62)
    assertTargets(await page.eval<TargetReport>(SAMPLE_EXPR(true)), `${tag} details overshoot (62%)`, { checkHit: true, checkClearance: true })

    await seekLand(page, detailsDuration)
    assertTargets(await page.eval<TargetReport>(SAMPLE_EXPR(true)), `${tag} details settled`, { checkHit: true, checkClearance: true })
    await checkPressedDismiss(page, `${tag} details settled`, { checkClearance: true })
    await releaseLand(page)

    // Collapse details so the 4s fold timer resumes.
    await page.eval('document.querySelector("[data-god-caption-toggle]")?.click()')
    await page.waitFor('!!document.querySelector("[data-god-caption=card]")', { label: `${tag} collapsed to card`, timeout: 5000 })

    // 3. Folded header state: settled and :active pressed.
    await page.waitFor('!!document.querySelector("[data-god-caption=folded]")', { label: `${tag} folded into header`, timeout: 9000 })
    await page.eval(`(() => {
      const el = document.querySelector("[data-god-caption=folded]")
      if (el) for (const a of el.getAnimations()) a.finish()
    })()`)
    await page.waitFor('(() => { const el = document.querySelector("[data-god-caption=folded]"); if (!el) return false; const { opacity, transform } = getComputedStyle(el); return opacity === "1" && (transform === "none" || new DOMMatrix(transform).isIdentity) })()', { label: `${tag} folded settled`, timeout: 3000 })
    assertTargets(await page.eval<TargetReport>(SAMPLE_EXPR(true)), `${tag} folded settled`, { checkHit: true, checkClearance: true })
    await checkPressedDismiss(page, `${tag} folded settled`, { checkClearance: true })
    await page.eval('document.querySelector("[data-god-caption-dismiss]")?.click()')
    await page.waitFor('!document.querySelector("[data-god-caption]")', { label: `${tag} folded dismissed`, timeout: 4000 })

    // 4. Side flag state: settled and :active pressed.
    live.change("user", "me", { godCaptionStyle: "flag" })
    await Bun.sleep(150)
    live.change("quest", "q64", { state: "working", round: 2 } satisfies Partial<Quest>)
    await page.waitFor('!!document.querySelector("[data-god-caption=flag]")', { label: `${tag} flag shown`, timeout: 6000 })
    await page.eval(`(() => {
      const el = document.querySelector("[data-god-caption=flag]")
      if (el) for (const a of el.getAnimations({ subtree: true })) a.finish()
    })()`)
    await page.waitFor('(() => { const el = document.querySelector("[data-god-caption=flag] .god-cap-body"); if (!el) return false; const { opacity, transform } = getComputedStyle(el); return opacity === "1" && (transform === "none" || new DOMMatrix(transform).isIdentity) })()', { label: `${tag} flag settled`, timeout: 3000 })
    assertTargets(await page.eval<TargetReport>(SAMPLE_EXPR(true)), `${tag} flag settled`, { checkHit: true, checkClearance: true })
    await checkPressedDismiss(page, `${tag} flag settled`, { checkClearance: true })
    await page.eval('document.querySelector("[data-god-caption-dismiss]")?.click()')
    await page.waitFor('!document.querySelector("[data-god-caption]")', { label: `${tag} flag dismissed`, timeout: 4000 })
  } finally {
    await live.close()
  }
}

const chrome = findChromium()
if (!chrome) {
  if (REQUIRE_BROWSER) throw new Error("Headless Chromium is required for god-caption-targets.ts")
  console.log("Skipped god-caption-targets.ts (no Chromium installed)")
  process.exit(0)
}

await withPage({ chromeBin: chrome }, async page => {
  for (const vp of VIEWPORTS) await runViewport(page, vp)
})

console.log("God caption controls stay >= 44x44 CSS px across entry scale, overshoot, settled, details, folded, flag and pressed states at 360, 390 and 1440 px.")
