/** Regression check: written suggestion controls stay in view across stepped keyboard resizes in Chromium and WebKit. */
import assert from "node:assert/strict"
import type { PlanDraft, PlanReply } from "../../src/plan-draft.ts"
import { project } from "../made-up.ts"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"
import { findWebKit, WebKitBrowser, type PageHandle } from "../phone.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  if (process.argv.includes("--require-browser")) throw Error("Plan keyboard check needs Chrome.")
  console.log("Plan keyboard browser checks skipped because Chrome is unavailable.")
  process.exit(0)
}

const owner = { id: "owner", role: "owner", email: "owner@example.com", name: "Owner", at: 1 }
const question: PlanReply = {
  phase: "ideas", text: "A short list makes the first visit easier.",
  question: "What belongs at the top?",
  choices: [
    { label: "Recent reads", detail: "Pick up the last book.", recommended: true },
    { label: "New arrivals", detail: "Discover new books." },
  ],
}
const written: PlanReply = {
  phase: "ideas", text: "A short title makes the shelf easy to find.", question: "Which title fits the shelf?",
  suggestion: { text: "Reading now", why: "It names the current shelf." },
}
const long = Array.from({ length: 16 }, (_, i) => ({ text: "Keep section " + i, reply: question }))
const planId = (n: number) => String(n).padStart(24, "0")
const saved = (n: number, turns: PlanDraft["turns"]) => {
  const id = planId(n)
  const plan: PlanDraft = { id, by: owner.id, updated: Date.now() + n, version: 5, projects: ["library"], turns }
  const docId = "planning__k_" + id
  return { kind: "private_kv", id: docId, doc: { id: docId, ns: "planning", k: id, v: { ...plan, ownerContext: true } } }
}

const app = await startIchor({
  docs: [
    { kind: "user", id: owner.id, doc: owner },
    { kind: "project", id: "library", doc: { ...project, name: "Library", id: "library" } },
    saved(2, [{ text: "Earlier chapters", reply: question }, ...long, { text: "Recent reads", reply: written }]),
    ...[360, 390, 1440].map(w => saved(w + 10_000, [{ text: "Name the shelf " + w, reply: written }])),
  ],
})

const find = (selector: string, text = "") =>
  `[...document.querySelectorAll(${JSON.stringify(selector)})].find(el => el.getClientRects().length && !el.disabled && el.textContent.includes(${JSON.stringify(text)}))`

const controlsCheck = (selectors: string[], expectedHeight: number) => `(() => {
  const sheet = document.querySelector(".gk-sheet-backdrop")
  const stream = document.querySelector(".brain-stream")
  const visible = stream.getBoundingClientRect()
  const sheetBox = sheet.getBoundingClientRect()
  const results = ${JSON.stringify(selectors)}.map(selector => {
    const el = document.querySelector(".brainstorm " + selector), r = el.getBoundingClientRect()
    const ok = r.top >= visible.top - 1 && r.bottom <= visible.bottom + 1 &&
      el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
    return { selector, ok, top: +r.top.toFixed(1), bottom: +r.bottom.toFixed(1) }
  })
  return {
    ok: Math.abs(sheetBox.height - ${expectedHeight}) <= 1 && results.every(r => r.ok),
    sheetHeight: +sheetBox.height.toFixed(1),
    expectedHeight: ${expectedHeight},
    visTop: +visible.top.toFixed(1),
    visBot: +visible.bottom.toFixed(1),
    scrollTop: +stream.scrollTop.toFixed(1),
    results,
  }
})()`

async function runChromiumWidth(width: number) {
  const mobile = width < 700
  const height = width === 360 ? 740 : 844
  await withPage({ chromeBin, viewport: { width, height, mobile, touch: mobile, scale: 1 }, theme: "dark" }, async (page: Page) => {
    const wait = (expr: string, label: string) => page.waitFor(expr, { label, timeout: 12_000 })
    const click = async (selector: string, text = "") => {
      const expr = find(selector, text)
      await wait(`!!${expr}`, selector + " " + text)
      await page.eval(`${expr}.scrollIntoView({ block: "center", behavior: "instant" })`)
      await page.eval("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
      const box = await page.eval<{ x: number; y: number }>(`(() => {
        const r = ${expr}.getBoundingClientRect()
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
      })()`)
      if (mobile) await page.tap(box)
      else await page.mouseDrag([box])
    }
    const open = async () => {
      await click('[data-plan-open="library"]')
      await wait('!!document.querySelector(".brainstorm textarea")', "planner textarea")
    }
    const choose = async (name: string) => {
      await click(".brainstorm summary", "Saved plans")
      await click(".brainstorm button", name)
      await wait('!!document.querySelector(".brain-round")', "plan round")
    }

    await app.signIn(page, "w/library/chat")
    await open()
    await choose("Name the shelf " + width)
    await click(".brainstorm textarea")
    await page.keys("My title")
    await click(".brainstorm button", "Use suggestion")
    await wait('document.querySelector(".brainstorm textarea").value === "My title\\nReading now"', "inserted suggestion")
    await click(".brainstorm button", "Clear suggestion")
    await wait('document.querySelector(".brainstorm textarea").value === "My title"', "cleared suggestion")
    await click(".brainstorm textarea")
    await page.cdp("Input.dispatchKeyEvent", { type: "keyDown", key: ">", code: "Period", windowsVirtualKeyCode: 190, modifiers: 10 })
    await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: ">", code: "Period", windowsVirtualKeyCode: 190, modifiers: 10 })
    await wait('document.querySelector(".brainstorm textarea").value === "My title\\nReading now"', "shortcut reinserted")
    await click(".gk-sheet-close")
    await wait('!document.querySelector(".brainstorm")', "sheet closed")
    await open()
    await choose("Name the shelf " + width)
    await click(".brainstorm button", "Select suggestion")
    await wait('(() => { const t = document.querySelector(".brainstorm textarea"); return document.activeElement === t && t.selectionStart === 9 && t.selectionEnd === 20 })()', "selected suggestion")

    // 1. Stepped viewport resizes (same sequence as plan-chat-page.ts), checked across multiple passes.
    for (let pass = 0; pass < 2; pass++) {
      for (const h of [408, 344, 304]) {
        await page.setViewport({ width, height: h, mobile, touch: mobile, scale: 1 })
        await page.eval("document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))")
        const selectors = [".gask-suggestion button", ...(h === 408 ? [".brain-question"] : [])]
        const res = await page.eval<{ ok: boolean }>(controlsCheck(selectors, h))
        assert.equal(res.ok, true, `chromium ${width}px viewport pass=${pass} h=${h}: ${JSON.stringify(res)}`)
      }
      await page.setViewport({ width, height, mobile, touch: mobile, scale: 1 })
      await page.eval("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
    }

    // 2. Stepped visualViewport keyboard shrink while innerHeight stays full (real phone keyboard).
    for (const h of [408, 344, 304]) {
      await page.eval(`(() => {
        const vv = window.visualViewport
        Object.defineProperty(vv, "height", { configurable: true, get: () => ${h} })
        Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => 0 })
        vv.dispatchEvent(new Event("resize"))
      })()`)
      await page.eval("new Promise(r => requestAnimationFrame(r))")
      const selectors = [".gask-suggestion button", ...(h === 408 ? [".brain-question"] : [])]
      const res = await page.eval<{ ok: boolean }>(controlsCheck(selectors, h))
      assert.equal(res.ok, true, `chromium ${width}px visualViewport h=${h}: ${JSON.stringify(res)}`)
    }
    await page.eval(`(() => {
      const vv = window.visualViewport
      delete vv.height
      delete vv.offsetTop
      vv.dispatchEvent(new Event("resize"))
    })()`)
    await page.eval("new Promise(r => requestAnimationFrame(r))")

    // Selection and draft stayed intact through every resize; typing replaces only the suggestion.
    assert.deepEqual(
      await page.eval('(() => { const t = document.querySelector(".brainstorm textarea"); return [document.activeElement === t, t.selectionStart, t.selectionEnd, t.value] })()'),
      [true, 9, 20, "My title\nReading now"],
    )
    await page.keys("On my shelf")
    await wait('document.querySelector(".brainstorm textarea").value === "My title\\nOn my shelf"', "replaced suggestion")

    // 3. Reading earlier turns stays pinned on keyboard resize until Latest is tapped.
    await click(".gk-sheet-close")
    await wait('!document.querySelector(".brainstorm")', "sheet closed 2")
    await open()
    await choose("Earlier chapters")
    await page.eval('document.querySelector(".brain-stream").scrollTop = 0')
    await wait(`!!${find(".brainstorm button", "Latest")}`, "Latest button")
    await page.setViewport({ width, height: 344, mobile, touch: mobile, scale: 1 })
    await page.eval("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
    assert.ok(await page.eval<number>('document.querySelector(".brain-stream").scrollTop') < 50,
      `chromium ${width}px reading history must not jump to bottom on keyboard resize`)
    await click(".brainstorm button", "Latest")
    await wait('document.querySelector(".brain-question").getBoundingClientRect().top >= document.querySelector(".brain-stream").getBoundingClientRect().top - 1', "Latest jumped back")
    await page.setViewport({ width, height: 304, mobile, touch: mobile, scale: 1 })
    await page.eval("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
    const afterLatest = await page.eval<{ ok: boolean }>(`(() => {
      const s = document.querySelector(".brain-stream").getBoundingClientRect()
      const q = document.querySelector(".brain-question").getBoundingClientRect()
      return { ok: q.top >= s.top - 1 && q.bottom <= s.bottom + 1 }
    })()`)
    assert.equal(afterLatest.ok, true, `chromium ${width}px Latest must restore keyboard follow`)
    console.log(`chromium ${width}px · viewport + visualViewport keyboard sync, editable suggestion, draft safety and history pin passed`)
  })
}

async function runWebKit() {
  const wk = findWebKit()
  if (!wk.bin) {
    console.log("WebKit unavailable; skipping WebKit plan keyboard check.")
    return
  }
  const openRes = await fetch(`${app.url}/open/${app.key}`, { redirect: "manual" })
  const cookie = openRes.headers.get("set-cookie")?.match(/ichor=([^;]+)/)?.[1]
  assert.ok(cookie, "expected owner session cookie from /open/<key>")
  const browser = await WebKitBrowser.launch(wk.bin)
  try {
    for (const width of [360, 390, 1440]) {
      const mobile = width < 700
      const height = width === 360 ? 740 : 844
      const page: PageHandle = await browser.newPage()
      const click = async (selector: string, text = "") => {
        const expr = find(selector, text)
        await page.waitFor(`!!${expr}`, selector + " " + text)
        await page.eval(`${expr}.click()`)
      }
      try {
        await page.setViewport(width, height, "dark", false, mobile)
        await page.setCookie("ichor", cookie, app.url)
        await page.navigate(`${app.url}/#w/library/chat`)
        await click('[data-plan-open="library"]')
        await page.waitFor('!!document.querySelector(".brainstorm textarea")', "wk textarea")
        await click(".brainstorm summary", "Saved plans")
        await click(".brainstorm button", "Name the shelf " + width)
        await page.waitFor('!!document.querySelector(".brain-round")', "wk round")
        await page.eval(`(() => {
          const t = document.querySelector(".brainstorm textarea")
          t.focus()
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(t, "My title")
          t.dispatchEvent(new InputEvent("input", { bubbles: true }))
        })()`)
        await page.waitFor('document.querySelector(".brainstorm textarea").value === "My title"', "wk draft")
        await click(".brainstorm button", "Use suggestion")
        await page.waitFor('document.querySelector(".brainstorm textarea").value === "My title\\nReading now"', "wk inserted")
        await click(".gk-sheet-close")
        await page.waitFor('!document.querySelector(".brainstorm")', "wk closed")
        await click('[data-plan-open="library"]')
        await page.waitFor('!!document.querySelector(".brainstorm textarea")', "wk textarea 2")
        await click(".brainstorm summary", "Saved plans")
        await click(".brainstorm button", "Name the shelf " + width)
        await page.waitFor('!!document.querySelector(".brain-round")', "wk round 2")
        await click(".brainstorm button", "Select suggestion")
        await page.waitFor('(() => { const t = document.querySelector(".brainstorm textarea"); return document.activeElement === t && t.selectionStart === 9 && t.selectionEnd === 20 })()', "wk selected")

        for (const h of [408, 344, 304]) {
          await page.setFakeVisualViewport!(h)
          await page.eval("new Promise(r => requestAnimationFrame(r))")
          const selectors = [".gask-suggestion button", ...(h === 408 ? [".brain-question"] : [])]
          const res = await page.eval<{ ok: boolean }>(controlsCheck(selectors, h))
          assert.equal(res.ok, true, `webkit ${width}px visualViewport h=${h}: ${JSON.stringify(res)}`)
        }
        await page.setFakeVisualViewport!(null)
        await page.eval("new Promise(r => requestAnimationFrame(r))")
        console.log(`webkit ${width}px · visualViewport keyboard sync and suggestion controls passed`)
      } finally {
        await page.close()
      }
    }
  } finally {
    await browser.close()
  }
}

try {
  for (const width of [360, 390, 1440]) await runChromiumWidth(width)
  await runWebKit()
  assert.equal(app.ts.docs("quest").length + app.ts.docs("message").length, 0)
} finally {
  await app.close()
}
