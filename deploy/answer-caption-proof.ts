import assert from "node:assert/strict"
import { fakeLive, god, quest } from "./fake-live.ts"

type Browser = {
  engine: string
  goto(url: string): Promise<void>
  setViewport(width: number, height: number, mobile: boolean): Promise<void>
  setMotion(mode: "normal" | "reduced"): Promise<void>
  eval<T>(expression: string): Promise<T>
  waitFor(expression: string, label: string, timeout?: number): Promise<void>
  shot(file: string): Promise<void>
}

/** An update on a different quest must leave the whole reply usable, including during scroll. */
export async function checkAnswerCaption(page: Browser, width: number, screenshot?: string) {
  const live = await fakeLive({
    project: [god("Atlas")],
    quest: [
      quest(11, "Atlas", "stuck", {
        title: "Retry stalled build", why: "Checking the release timed out.",
        help: { n: 1, total: 1, state: "asked", reasons: [], question: "Retry?" },
      }),
      quest(12, "Atlas", "working", { title: "Keep answers steady" }),
    ],
  })
  const tag = page.engine + " " + width + "px"
  try {
    await page.setViewport(width, width === 360 ? 740 : 844, width < 500)
    await page.goto(live.url + "/#w/Atlas/quest/q11")
    await page.waitFor('!!document.querySelector(".help-answer-recommended button")', tag + " retry", 30_000)
    await page.setMotion("normal")
    await page.waitFor('document.hasFocus() && document.fonts.status === "loaded" && !document.querySelector(".gq-page")?.getAnimations().some(a => a.id === "ichor-view-content")', tag + " ready")
    await page.eval(`(() => {
      document.querySelector(".help-answer details summary").click()
      const field = document.querySelector(".help-answer textarea")
      field.focus({ preventScroll: true })
      field.setRangeText("Check the release again.")
      field.dispatchEvent(new Event("input", { bubbles: true }))
      document.querySelector(".gq-scroll").scrollTop = 0
    })()`)
    await page.waitFor('document.hasFocus() && document.activeElement.matches(".help-answer textarea")', tag + " editing")
    live.change("quest", "q12", { state: "asking", plan: { summary: "Review plan", tests: [], assumed: [], risks: [] } })
    await page.waitFor('!!document.querySelector(\'[data-effect-caption][data-quest="q12"]\')', tag + " update")
    for (const dy of [0, 130]) {
      // WebKit's Runtime.evaluate returns before pending promises resolve.
      await page.eval(`(() => {
        window.captionLayoutReady = false
        if (${dy}) document.querySelector(".gq-scroll").scrollTop = ${dy}
        requestAnimationFrame(() => requestAnimationFrame(() => { window.captionLayoutReady = true }))
      })()`)
      await page.waitFor("window.captionLayoutReady", tag + " caption layout")
      const state = await page.eval<{ clear: boolean; covered: string[]; editing: boolean; draft: string; scroll: number }>(`(() => {
        const caption = document.querySelector("[data-effect-caption]").getBoundingClientRect()
        const pane = document.querySelector(".gq-scroll").getBoundingClientRect()
        const field = document.activeElement.getBoundingClientRect()
        const covered = [...document.querySelectorAll(".help-answer :is(h3, p, button, summary, textarea)")].filter(el => {
          const r = el.getBoundingClientRect()
          return r.width && r.height && r.left < caption.right && r.right > caption.left &&
            Math.max(pane.top, r.top) < caption.bottom && Math.min(pane.bottom, r.bottom) > caption.top
        }).map(el => el.textContent || el.tagName)
        return { clear: caption.height > 0 && caption.top >= 0 && caption.bottom <= innerHeight,
          editing: document.activeElement.matches(".help-answer textarea") && field.top >= pane.top && field.bottom <= pane.bottom,
          covered, draft: document.activeElement.value, scroll: document.querySelector(".gq-scroll").scrollTop }
      })()`)
      if (screenshot && !dy) await page.shot(screenshot)
      console.log(tag, "answer caption", JSON.stringify(state))
      assert.ok(state.clear, tag + " caption outside viewport")
      assert.deepEqual(state.covered, [], tag + " caption covers an answer control")
      assert.ok(state.editing, tag + " focused answer no longer fully visible")
      assert.equal(state.draft, "Check the release again.", tag + " lost focus or draft")
      if (width < 500 && dy) assert.ok(state.scroll > 0, tag + " did not scroll the quest")
    }
    if (width < 500) await keyboardWithNotice(page, width, tag, screenshot)
  } finally {
    await live.close()
  }
}

/** Simulate a phone keyboard and Safari's pan without changing the layout viewport. */
async function keyboardWithNotice(page: Browser, width: number, tag: string, screenshot?: string) {
  await page.eval(`(() => {
    const field = document.activeElement
    field.setSelectionRange(6, 17)
    window.capturedAnswer = field
  })()`)
  const height = width === 360 ? 360 : 415
  for (const [step, size, offset] of [["keyboard", height, 0], ["pan", height - 20, 48], ["restore", 0, 0]] as const) {
    await page.eval(`(() => {
      const v = visualViewport
      if (${size}) {
        Object.defineProperty(v, "height", { configurable: true, value: ${size} })
        Object.defineProperty(v, "offsetTop", { configurable: true, value: ${offset} })
      } else {
        delete v.height
        delete v.offsetTop
      }
      v.dispatchEvent(new Event("resize"))
      v.dispatchEvent(new Event("scroll"))
      window.captionFrames = 4
      requestAnimationFrame(function settle() { if (--window.captionFrames) requestAnimationFrame(settle) })
    })()`)
    await page.waitFor("window.captionFrames === 0", tag + " " + step)
    const visible = await page.eval(`(() => {
      const field = window.capturedAnswer
      const rect = field.getBoundingClientRect()
      const pane = field.closest(".gq-scroll").getBoundingClientRect()
      const caption = document.querySelector("[data-effect-caption]")?.getBoundingClientRect()
      const v = visualViewport, end = v.offsetTop + v.height
      return {
        field: rect.top >= Math.max(pane.top, v.offsetTop) && rect.bottom <= Math.min(end, pane.bottom),
        notice: !!caption && caption.top >= pane.bottom && caption.bottom <= end,
        held: field === document.activeElement && field.value === "Check the release again.",
        selection: [field.selectionStart, field.selectionEnd],
      }
    })()`)
    if (screenshot && step === "keyboard") await page.shot(screenshot.replace(/\.png$/, "-keyboard.png"))
    console.log(tag, step, JSON.stringify(visible))
    assert.deepEqual(visible, { field: true, notice: true, held: true, selection: [6, 17] }, tag + " " + step)
  }
}

/** A different quest's warning must never sit over the quest being read. */
export async function checkQuestCaption(page: Browser, width: number, screenshot?: string) {
  const live = await fakeLive({
    project: [god("Atlas")],
    quest: [
      quest(111, "Atlas", "working", {
        title: "Keep selections visible while filtering invoices",
        goal: "Follow the open balance through every filter. " + "Retain the draft when the view changes. ".repeat(5),
        behind: ["q106"],
      }),
      quest(106, "Atlas", "working", { title: "Move the basket to a separate order" }),
    ],
  })
  const tag = page.engine + " " + width + "px"
  try {
    await page.setViewport(width, width === 360 ? 740 : 844, width < 500)
    await page.goto(live.url + "/#w/Atlas/quest/q111")
    await page.waitFor('document.hasFocus() && !!document.querySelector(".gq-summary")', tag + " quest", 30_000)
    await page.setMotion("reduced")
    const chrome = `[".qp-tabs-bar", ".mn-phonebar", ".rail"].map(selector => {
      const r = document.querySelector(selector)?.getBoundingClientRect()
      return r && [r.left, r.top, r.width, r.height].map(Math.round)
    })`
    const before = await page.eval(chrome)
    live.change("quest", "q106", { wants: { tier: "party", model: "a/b", models: [] } })
    await page.waitFor('!!document.querySelector(\'[data-effect-caption][data-quest="q106"]\')', tag + " waiting")
    for (const dy of [0, 160]) {
      await page.eval(`(() => {
        window.questCaptionReady = false
        document.querySelector(".gq-scroll").scrollTop = ${dy}
        requestAnimationFrame(() => requestAnimationFrame(() => { window.questCaptionReady = true }))
      })()`)
      await page.waitFor("window.questCaptionReady", tag + " quest caption layout")
      const state = await page.eval<{ text: string; shown: boolean; overlap: number; scroll: number }>(`(() => {
        const host = document.querySelector(".effect-captions[role=log]")
        const caption = host.querySelector("[data-effect-caption]")
        const r = caption.getBoundingClientRect()
        const reader = document.querySelector(".gq-scroll")
        const q = reader.getBoundingClientRect()
        return { text: caption.textContent, scroll: reader.scrollTop,
          shown: r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight
            && caption.scrollHeight === caption.clientHeight && caption.scrollWidth === caption.clientWidth,
          overlap: Math.max(0, Math.min(q.bottom, r.bottom) - Math.max(q.top, r.top)) }
      })()`)
      if (screenshot && !dy) await page.shot(screenshot)
      console.log(tag, "reading quest", JSON.stringify(state))
      assert.match(state.text, /Waiting.*#106.*basket/)
      assert.ok(state.shown, tag + " warning clipped")
      assert.equal(state.overlap, 0, tag + " covered the active quest")
      assert.deepEqual(await page.eval(chrome), before, tag + " navigation moved")
      if (width < 500 && dy) assert.ok(state.scroll > 0, tag + " cannot scroll under the warning")
    }
    live.drop("quest", "q106")
    await page.waitFor('!document.querySelector("[data-effect-caption]")', tag + " inaccessible update cleared")
    assert.deepEqual(await page.eval(chrome), before, tag + " navigation moved on removal")
  } finally {
    await live.close()
  }
}
