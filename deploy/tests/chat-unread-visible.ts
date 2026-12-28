/**
 * Focused browser verification for unread controls in God chat:
 * - Reserving real space below `.chat` so `.fresh-controls` never overlaps message rows or the composer.
 * - Tapping/clicking `.fresh-count` when the unread destination is already visible or scrolled away.
 * - Preserving draft, selection, focus, reading anchor, unread mark, and zero horizontal overflow.
 * - Checking Chromium and WebKit at 360, 390, and 1440 px with both touch and click gestures,
 *   keyboard open and closed, own send, incoming reply, multiple arrivals, long text, and browsing earlier.
 */
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Message } from "../../src/types.ts"
import type { PageHandle } from "../phone.ts"

export type UnreadFeed = {
  append: (doc: Message) => void
  looks: number[]
  row: (n: number, text?: string) => Message
  at: (n: number) => number
  mark: number
  ownerId: string
}

type Rect = { top: number; bottom: number; left: number; right: number; width: number; height: number }

type Snapshot = {
  width: number
  innerHeight: number
  vv: { height: number; offsetTop: number }
  scroll: { x: number; y: number }
  overflow: number
  chat: Rect & { clientHeight: number; scrollHeight: number; scrollTop: number; gap: number }
  say: Rect
  controls: Rect | null
  countText: string | null
  countRect: Rect | null
  hasFreshEnd: boolean
  hasDivider: boolean
  lastRow: (Rect & { id: string }) | null
  targetRow: (Rect & { id: string }) | null
  anchorRow: (Rect & { id: string }) | null
  rowOverlapsControls: string[]
  draft: string
  selection: [number, number, string]
  focused: boolean
  activeTag: string
}

type Gesture = "touch" | "click"

const BOX = 'document.querySelector(".gchat .chat")'
const FIELD = 'document.querySelector(".gchat .say textarea")'
const COUNT_BTN = 'document.querySelector(".gchat .fresh-controls .fresh-count")'

function overlapsY(a: Rect, b: Rect, tolerance = 1): boolean {
  return a.height > 0 && b.height > 0 &&
    a.bottom > b.top + tolerance &&
    a.top < b.bottom - tolerance &&
    a.right > b.left + tolerance &&
    a.left < b.right - tolerance
}

async function settle(page: PageHandle): Promise<void> {
  await page.eval("window.__unreadFrames = 5; requestAnimationFrame(function tick(){ if (--window.__unreadFrames) requestAnimationFrame(tick) }); void 0")
  await page.waitFor("window.__unreadFrames === 0", "unread layout frames")
}

async function snapshot(page: PageHandle, targetId?: string, anchorId?: string): Promise<Snapshot> {
  await settle(page)
  return page.eval<Snapshot>(`(() => {
    const rOf = el => {
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }
    }
    const b = ${BOX}
    const t = ${FIELD}
    const say = document.querySelector(".gchat .say")
    const ctrl = document.querySelector(".gchat .fresh-controls")
    const countBtn = ctrl?.querySelector(".fresh-count") || null
    const vv = window.visualViewport
    const rows = [...b.querySelectorAll(".gchat-stream > .gchat-item")]
    const last = rows[rows.length - 1] || null
    const target = ${targetId ? `b.querySelector('[data-msg="${targetId}"]')` : "null"}
    const anchor = ${anchorId ? `b.querySelector('[data-msg="${anchorId}"]')` : "null"}
    const cRect = rOf(ctrl)
    const hitRows = []
    if (cRect && cRect.height > 0 && cRect.width > 0) {
      const bRect = b.getBoundingClientRect()
      for (const row of rows) {
        const rr = row.getBoundingClientRect()
        if (rr.height <= 0 || rr.width <= 0) continue
        // Check overlap between the visible portion of the row inside the viewport and the controls box.
        const visTop = Math.max(rr.top, bRect.top)
        const visBottom = Math.min(rr.bottom, bRect.bottom)
        const insideOverlap = visBottom > cRect.top + 1 && visTop < cRect.bottom - 1 &&
          rr.right > cRect.left + 1 && rr.left < cRect.right - 1
        // Also fail if a row's rendered box in the scroller sits directly under floating controls.
        const floatOverlap = getComputedStyle(ctrl).position === "absolute" &&
          rr.bottom > cRect.top + 1 && rr.top < cRect.bottom - 1 &&
          rr.right > cRect.left + 1 && rr.left < cRect.right - 1
        if (insideOverlap || floatOverlap) hitRows.push(row.dataset.msg || row.dataset.item || "row")
      }
    }
    const bRect = rOf(b)
    return {
      width: window.innerWidth,
      innerHeight: window.innerHeight,
      vv: { height: vv ? vv.height : window.innerHeight, offsetTop: vv ? vv.offsetTop : 0 },
      scroll: { x: window.scrollX, y: window.scrollY },
      overflow: Math.max(document.documentElement.scrollWidth - window.innerWidth, b.scrollWidth - b.clientWidth),
      chat: { ...bRect, clientHeight: b.clientHeight, scrollHeight: b.scrollHeight, scrollTop: b.scrollTop, gap: b.scrollHeight - b.clientHeight - b.scrollTop },
      say: rOf(say),
      controls: cRect,
      countText: countBtn ? countBtn.textContent : null,
      countRect: rOf(countBtn),
      hasFreshEnd: Boolean(ctrl?.querySelector(".fresh")),
      hasDivider: Boolean(document.querySelector(".new-line")),
      lastRow: last ? { ...rOf(last), id: last.dataset.msg || last.dataset.item || "" } : null,
      targetRow: target ? { ...rOf(target), id: target.dataset.msg || "" } : null,
      anchorRow: anchor ? { ...rOf(anchor), id: anchor.dataset.msg || "" } : null,
      rowOverlapsControls: hitRows,
      draft: t ? t.value : "",
      selection: t ? [t.selectionStart, t.selectionEnd, t.selectionDirection || "none"] : [0, 0, "none"],
      focused: Boolean(t && document.activeElement === t),
      activeTag: document.activeElement ? document.activeElement.tagName.toLowerCase() : "",
    }
  })()`)
}

function logMeasure(engine: string, gesture: Gesture, stage: string, s: Snapshot, extra?: Record<string, unknown>): void {
  console.log(JSON.stringify({
    test: "chat-unread-visible",
    engine,
    width: s.width,
    gesture,
    stage,
    count: s.countText,
    hasFreshEnd: s.hasFreshEnd,
    controls: s.controls,
    lastRow: s.lastRow,
    targetRow: s.targetRow,
    anchorRow: s.anchorRow,
    chat: { top: s.chat.top, bottom: s.chat.bottom, clientHeight: s.chat.clientHeight, gap: s.chat.gap },
    say: { top: s.say.top, bottom: s.say.bottom },
    vv: s.vv,
    overflow: s.overflow,
    scroll: s.scroll,
    focused: s.focused,
    selection: s.selection,
    rowOverlapsControls: s.rowOverlapsControls,
    ...extra,
  }))
}

async function activateButton(page: PageHandle, selector: string, gesture: Gesture): Promise<void> {
  const pt = await page.eval<{ x: number; y: number; height: number; hit: boolean; label: string }>(`(() => {
    const btn = document.querySelector(${JSON.stringify(selector)})
    if (!btn) throw new Error("Missing button: " + ${JSON.stringify(selector)})
    const r = btn.getBoundingClientRect()
    const x = r.left + r.width / 2
    const y = r.top + r.height / 2
    const hitEl = document.elementFromPoint(x, y)
    return {
      x, y, height: r.height,
      hit: Boolean(hitEl && (btn === hitEl || btn.contains(hitEl))),
      label: btn.getAttribute("aria-label") || btn.textContent || "",
    }
  })()`)
  assert.ok(pt.height >= 44, `button target below 44px: ${JSON.stringify(pt)}`)
  assert.ok(pt.hit, `button not reachable at center: ${JSON.stringify(pt)}`)
  if (gesture === "touch") {
    assert.ok(page.touchTap, `${page.engine} driver is missing touchTap`)
    await page.touchTap!(pt.x, pt.y)
  } else {
    await page.eval(`(() => {
      const btn = document.querySelector(${JSON.stringify(selector)})
      if (!btn) throw new Error("Missing button before click")
      btn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, clientX: ${pt.x}, clientY: ${pt.y} }))
    })()`)
  }
}

async function setKeyboard(page: PageHandle, open: boolean): Promise<void> {
  await page.eval(`(() => {
    const vv = window.visualViewport
    if (!vv) throw new Error("Missing visualViewport")
    if (!window.__unreadVvOrig) {
      window.__unreadVvOrig = {
        height: Object.getOwnPropertyDescriptor(vv, "height"),
        offsetTop: Object.getOwnPropertyDescriptor(vv, "offsetTop"),
      }
    }
    if (${open}) {
      const h = Math.round(window.innerHeight * 0.58)
      Object.defineProperty(vv, "height", { configurable: true, value: h })
      Object.defineProperty(vv, "offsetTop", { configurable: true, value: 0 })
    } else {
      const orig = window.__unreadVvOrig
      if (orig.height) Object.defineProperty(vv, "height", orig.height); else delete vv.height
      if (orig.offsetTop) Object.defineProperty(vv, "offsetTop", orig.offsetTop); else delete vv.offsetTop
    }
    vv.dispatchEvent(new Event("resize"))
    vv.dispatchEvent(new Event("scroll"))
  })()`)
  await settle(page)
}

async function restoreKeyboard(page: PageHandle): Promise<void> {
  await page.eval(`(() => {
    const vv = window.visualViewport
    const orig = window.__unreadVvOrig
    if (vv && orig) {
      if (orig.height) Object.defineProperty(vv, "height", orig.height); else delete vv.height
      if (orig.offsetTop) Object.defineProperty(vv, "offsetTop", orig.offsetTop); else delete vv.offsetTop
      vv.dispatchEvent(new Event("resize"))
      vv.dispatchEvent(new Event("scroll"))
    }
    delete window.__unreadVvOrig
    delete window.__unreadFrames
  })()`).catch(() => {})
}

function assertLayoutClean(s: Snapshot, stage: string, engine: string): void {
  const ctx = `${engine} ${s.width}px ${stage}`
  assert.deepEqual(s.scroll, { x: 0, y: 0 }, `${ctx}: page scrolled ${JSON.stringify(s.scroll)}`)
  assert.ok(s.chat.clientHeight > 0, `${ctx}: collapsed message viewport`)
  assert.ok(s.overflow <= 1, `${ctx}: horizontal overflow ${s.overflow}px`)
  assert.deepEqual(s.rowOverlapsControls, [], `${ctx}: .fresh-controls overlaps message rows ${JSON.stringify({ rows: s.rowOverlapsControls, controls: s.controls, lastRow: s.lastRow })}`)
  if (s.controls && s.controls.height > 0) {
    assert.equal(overlapsY(s.controls, s.say, 1), false, `${ctx}: .fresh-controls overlaps composer ${JSON.stringify({ controls: s.controls, say: s.say })}`)
    assert.ok(s.chat.bottom <= s.controls.top + 1, `${ctx}: .chat extends behind .fresh-controls ${JSON.stringify({ chatBottom: s.chat.bottom, controlsTop: s.controls.top })}`)
    assert.ok(s.controls.left >= -1 && s.controls.right <= s.width + 1, `${ctx}: .fresh-controls clipped horizontally ${JSON.stringify(s.controls)}`)
    assert.ok(s.controls.bottom <= Math.min(s.say.top, s.vv.offsetTop + s.vv.height) + 2, `${ctx}: .fresh-controls below composer/viewport`)
  }
  assert.ok(s.say.bottom <= Math.min(s.innerHeight, s.vv.offsetTop + s.vv.height) + 2, `${ctx}: composer clipped by keyboard/viewport ${JSON.stringify({ say: s.say, vv: s.vv })}`)
}

async function saveShot(page: PageHandle, capture: string | undefined, name: string): Promise<void> {
  if (!capture) return
  const buf = page.screenshot ? await page.screenshot() : page.picture ? await page.picture() : undefined
  if (!buf) return
  const dir = join(homedir(), "ichor/shots/chat-follow", capture)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, name + ".png"), buf)
}

export async function checkUnreadVisible(
  page: PageHandle,
  feed: UnreadFeed,
  opts?: { capture?: string },
): Promise<void> {
  const width = await page.eval<number>("innerWidth")
  const gesture: Gesture = width < 600 ? "touch" : "click"
  const draft = "Draft kept during unread dismissal"
  const selStart = draft.indexOf("kept")
  const selEnd = draft.indexOf("unread")
  const expectedSel: [number, number, string] = [selStart, selEnd, "backward"]

  const setDraft = async () => {
    await page.eval(`(() => {
      const t = ${FIELD}
      t.focus({ preventScroll: true })
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(t, ${JSON.stringify(draft)})
      t.dispatchEvent(new Event("input", { bubbles: true }))
      t.setSelectionRange(${selStart}, ${selEnd}, "backward")
    })()`)
    await settle(page)
  }

  const assertDraft = (s: Snapshot, stage: string) => {
    const ctx = `${page.engine} ${width}px ${stage}`
    assert.equal(s.draft, draft, `${ctx}: draft changed`)
    assert.deepEqual(s.selection, expectedSel, `${ctx}: selection changed`)
    assert.equal(s.focused, true, `${ctx}: composer lost focus`)
  }

  const failures: string[] = []
  const runCheck = (stage: string, fn: () => void) => {
    try { fn() } catch (e) { failures.push(`${stage}: ${e instanceof Error ? e.message : String(e)}`) }
  }

  try {
    // 1. Two unread messages already visible at the bottom (matches the reported screenshot defect).
    await setDraft()
    if (width < 600) await setKeyboard(page, true)
    await page.waitFor(`Boolean(${COUNT_BTN})`, "2 new unread count visible")

    const beforeKb = await snapshot(page, "m318")
    logMeasure(page.engine, gesture, width < 600 ? "two-new-keyboard-before" : "two-new-before", beforeKb)
    await saveShot(page, opts?.capture, `${page.engine}-${width}-unread-before`)

    runCheck("initial layout", () => assertLayoutClean(beforeKb, "initial-2-new", page.engine))
    runCheck("initial count", () => assert.equal(beforeKb.countText, "2 new", `${page.engine} ${width}px: expected 2 new`))
    runCheck("initial target visible", () => {
      assert.ok(beforeKb.targetRow && beforeKb.targetRow.top >= beforeKb.chat.top - 1 &&
        beforeKb.targetRow.bottom <= beforeKb.chat.bottom + 2, "m318 must already be visible before activation")
    })
    runCheck("initial last row readable", () => {
      assert.ok(beforeKb.lastRow, "missing last row")
      const limit = beforeKb.controls ? beforeKb.controls.top : Math.min(beforeKb.chat.bottom, beforeKb.say.top)
      assert.ok(beforeKb.lastRow!.bottom <= limit + 2, `last row covered before tap: lastBottom=${beforeKb.lastRow!.bottom}, limit=${limit}`)
    })
    runCheck("initial draft", () => assertDraft(beforeKb, "initial-2-new"))

    // 2. Activate `.fresh-count` when the destination ("m318") is already visible.
    await activateButton(page, ".gchat .fresh-controls .fresh-count", gesture)
    await page.waitFor(`!${COUNT_BTN}`, "visible unread shortcut dismissed")

    const afterDismiss = await snapshot(page, "m318")
    logMeasure(page.engine, gesture, width < 600 ? "two-new-keyboard-after" : "two-new-after", afterDismiss)
    await saveShot(page, opts?.capture, `${page.engine}-${width}-unread-after`)

    runCheck("after dismissal layout", () => assertLayoutClean(afterDismiss, "after-dismiss", page.engine))
    runCheck("after dismissal cleared", () => {
      assert.equal(afterDismiss.countText, null, `${page.engine} ${width}px: .fresh-count persisted after ${gesture} when unread destination was already visible`)
    })
    runCheck("after dismissal target visible", () => {
      assert.ok(afterDismiss.targetRow, "missing target m318 after dismiss")
      assert.ok(afterDismiss.targetRow!.top >= afterDismiss.chat.top - 1, `m318 scrolled above view: ${JSON.stringify(afterDismiss.targetRow)}`)
      assert.ok(afterDismiss.targetRow!.bottom <= afterDismiss.chat.bottom + 2, `m318 clipped below view: ${JSON.stringify(afterDismiss.targetRow)}`)
    })
    runCheck("after dismissal last row readable", () => {
      assert.ok(afterDismiss.lastRow, "missing last row after dismiss")
      assert.ok(afterDismiss.lastRow!.bottom <= Math.min(afterDismiss.chat.bottom, afterDismiss.say.top) + 2, "last row not fully visible after dismiss")
    })
    runCheck("after dismissal draft", () => assertDraft(afterDismiss, "after-dismiss"))

    // Also test the opposite gesture at the same width (click on phone, touch on desktop).
    if (width < 600) await setKeyboard(page, false)
    const closed = await snapshot(page, "m318")
    logMeasure(page.engine, gesture, "keyboard-closed", closed)
    runCheck("keyboard closed layout", () => assertLayoutClean(closed, "keyboard-closed", page.engine))
    runCheck("keyboard closed draft", () => assertDraft(closed, "keyboard-closed"))

    // 3. Own send does not create a false unread badge; received long reply shows the badge again.
    feed.append({ ...feed.row(320, "My own reply from this chat."), from: "you", by: feed.ownerId })
    await page.waitFor(`${BOX}.querySelector('[data-msg="m320"]')`, "own send rendered")
    await settle(page)
    const afterOwn = await snapshot(page, "m320")
    logMeasure(page.engine, gesture, "after-own-send", afterOwn)
    runCheck("own send layout", () => assertLayoutClean(afterOwn, "after-own-send", page.engine))
    runCheck("own send count", () => assert.equal(afterOwn.countText, null, "own send should not trigger unread count"))

    // 4. Multiple incoming arrivals including a long multi-line reply.
    const longText = "This long incoming reply wraps across several lines so any floating badge would sit right across the middle of the sentence before approval. ".repeat(3).trim()
    feed.append(feed.row(321, longText))
    feed.append(feed.row(322, "Second fresh arrival right after the long reply."))
    await page.waitFor(`${BOX}.querySelector('[data-msg="m322"]')`, "multiple incoming arrivals rendered")
    await page.waitFor(`Boolean(${COUNT_BTN})`, "unread badge returned for new arrivals")

    const afterArrivals = await snapshot(page, "m318")
    logMeasure(page.engine, gesture, "multiple-long-arrivals-before", afterArrivals)
    runCheck("arrivals layout", () => assertLayoutClean(afterArrivals, "multiple-long-arrivals", page.engine))
    // The first jump held the reading position. Neither dismissal nor an
    // echo from our account acknowledges the original two entries.
    runCheck("arrivals count", () => assert.equal(afterArrivals.countText, "4 new"))

    const altGesture: Gesture = gesture === "touch" ? "click" : "touch"
    if (altGesture === "touch") await page.setViewport(width, afterArrivals.innerHeight, "dark", false, true)
    await activateButton(page, ".gchat .fresh-controls .fresh-count", altGesture)
    await page.waitFor(`!${COUNT_BTN}`, "updated unread shortcut dismissed")
    if (altGesture === "touch") await page.setViewport(width, afterArrivals.innerHeight, "dark", false, false)
    const afterAlt = await snapshot(page, "m318")
    logMeasure(page.engine, altGesture, "multiple-long-arrivals-after", afterAlt)
    runCheck("alt gesture layout", () => assertLayoutClean(afterAlt, "alt-gesture-after", page.engine))
    runCheck("alt gesture dismissed", () => assert.equal(afterAlt.countText, null, `.fresh-count persisted after ${altGesture}`))
    runCheck("alt gesture draft", () => assertDraft(afterAlt, "alt-gesture-after"))

    runCheck("first unread reached", () => {
      assert.ok(afterAlt.targetRow && afterAlt.targetRow.top >= afterAlt.chat.top - 1 &&
        afterAlt.targetRow.bottom <= afterAlt.chat.bottom + 2, "first unread m318 was not reached")
    })

    const browseEarlier = async () => {
      await page.eval(`(() => {
        const b = ${BOX}
        const row = b.querySelector('[data-msg="m100"]')
        b.dispatchEvent(innerWidth < 600
          ? Object.assign(new Event("touchmove", { bubbles: true }), { touches: [{ clientX: 100, clientY: 240 }] })
          : new WheelEvent("wheel", { bubbles: true, deltaY: -500 }))
        b.scrollTop = b.scrollTop + row.getBoundingClientRect().top - b.getBoundingClientRect().top + 8
      })()`)
      await page.waitFor('Boolean(document.querySelector(".gchat .fresh-controls .fresh"))', "To the end button while reading earlier")
      await settle(page)
    }

    // Deliberately acknowledge through m322 before expecting m323 to be first.
    await browseEarlier()
    await activateButton(page, ".gchat .fresh-controls .fresh", gesture)
    await page.waitFor(`!${COUNT_BTN} && !document.querySelector(".gchat .fresh-controls .fresh")`, "backlog acknowledged")
    const atEnd = await snapshot(page, "m321")
    logMeasure(page.engine, gesture, "long-arrivals-at-end", atEnd)
    assertLayoutClean(atEnd, "long-arrivals-at-end", page.engine)
    assert.ok(atEnd.lastRow?.id === "m322" && Math.abs(atEnd.chat.gap) <= 2 &&
      atEnd.lastRow.bottom <= atEnd.chat.bottom + 2, "last arrival covered at the end")

    // 5. Reading earlier messages: receive a new message, verify anchor stability & badge.
    await browseEarlier()
    const browsingBefore = await snapshot(page, "m321", "m100")
    logMeasure(page.engine, gesture, "browsing-before-arrival", browsingBefore)
    runCheck("browsing layout", () => assertLayoutClean(browsingBefore, "browsing-before-arrival", page.engine))
    const anchorTopBefore = browsingBefore.anchorRow!.top

    const looksBefore = [...feed.looks]
    feed.append(feed.row(323, "Vou abrir a leitura do texto e do plano completos antes da aprovação, sem deixar o aviso cobrir o fim da linha."))
    await page.waitFor(`${BOX}.querySelector('[data-msg="m323"]') && Boolean(${COUNT_BTN})`, "arrival while reading earlier")
    const browsingAfter = await snapshot(page, "m323", "m100")
    logMeasure(page.engine, gesture, "browsing-after-arrival", browsingAfter)
    runCheck("browsing arrival layout", () => assertLayoutClean(browsingAfter, "browsing-after-arrival", page.engine))
    runCheck("browsing anchor stable", () => {
      assert.ok(browsingAfter.anchorRow, "missing anchor m100")
      assert.ok(Math.abs(browsingAfter.anchorRow!.top - anchorTopBefore) <= 2, `anchor shifted from ${anchorTopBefore} to ${browsingAfter.anchorRow!.top}`)
    })
    runCheck("browsing count", () => assert.equal(browsingAfter.countText, "1 new"))
    runCheck("browsing unread mark preserved", () => {
      assert.ok(feed.looks.every(n => n < feed.at(323)), `arrival acknowledged while reading earlier: before=${looksBefore} after=${feed.looks}`)
    })
    runCheck("browsing draft", () => assertDraft(browsingAfter, "browsing-after-arrival"))

    // 6. Tapping `.fresh-count` while reading earlier jumps to m323 without leaving it covered.
    await activateButton(page, ".gchat .fresh-controls .fresh-count", gesture)
    await page.waitFor(`(() => {
      const b = ${BOX}, r = b.querySelector('[data-msg="m323"]')
      if (!r) return false
      const rr = r.getBoundingClientRect(), br = b.getBoundingClientRect()
      return rr.top >= br.top - 1 && rr.bottom <= br.bottom + 2
    })()`, "jumped to m323 from earlier history")
    const afterJump = await snapshot(page, "m323")
    logMeasure(page.engine, gesture, "browsing-after-jump", afterJump)
    runCheck("jump layout", () => assertLayoutClean(afterJump, "browsing-after-jump", page.engine))
    runCheck("jump destination readable", () => {
      assert.ok(afterJump.targetRow && afterJump.targetRow.top >= afterJump.chat.top - 1 &&
        afterJump.targetRow.bottom <= afterJump.chat.bottom + 2, "m323 clipped after layout settled")
    })
    runCheck("jump dismissed", () => assert.equal(afterJump.countText, null, ".fresh-count persisted after jumping to m323"))
    runCheck("jump draft", () => assertDraft(afterJump, "browsing-after-jump"))

    assert.deepEqual(failures, [], `${page.engine} ${width}px unread visibility failures:\n${failures.join("\n")}`)
  } finally {
    await restoreKeyboard(page)
  }
}
