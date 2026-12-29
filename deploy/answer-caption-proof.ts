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
        document.querySelector(".gq-scroll").scrollTop = ${dy}
        requestAnimationFrame(() => requestAnimationFrame(() => { window.captionLayoutReady = true }))
      })()`)
      await page.waitFor("window.captionLayoutReady", tag + " caption layout")
      const state = await page.eval<{ clear: boolean; covered: string[]; draft: string; scroll: number }>(`(() => {
        const caption = document.querySelector("[data-effect-caption]").getBoundingClientRect()
        const covered = [...document.querySelectorAll(".help-answer :is(h3, p, button, summary, textarea)")].filter(el => {
          const r = el.getBoundingClientRect()
          return r.width && r.height && r.left < caption.right && r.right > caption.left &&
            r.top < caption.bottom && r.bottom > caption.top
        }).map(el => el.textContent || el.tagName)
        return { clear: caption.height > 0 && caption.top >= 0 && caption.bottom <= innerHeight,
          covered, draft: document.activeElement.value, scroll: document.querySelector(".gq-scroll").scrollTop }
      })()`)
      if (screenshot && !dy) await page.shot(screenshot)
      console.log(tag, "answer caption", JSON.stringify(state))
      assert.ok(state.clear, tag + " caption outside viewport")
      assert.deepEqual(state.covered, [], tag + " caption covers an answer control")
      assert.equal(state.draft, "Check the release again.", tag + " lost focus or draft")
      if (width < 500 && dy) assert.ok(state.scroll > 0, tag + " did not scroll the quest")
    }
  } finally {
    await live.close()
  }
}
