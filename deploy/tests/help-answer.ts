/** A stuck quest can be answered from Inbox, with an explicit recommendation and a custom reply. */
import { strict as assert } from "node:assert"
import type { Quest } from "../../src/types.ts"
import { project } from "../made-up.ts"
import { findChromium, startIchor, withPage } from "../page-kit.ts"

if (!findChromium()) {
  console.log("Help answer skipped (no Chromium found).")
  process.exit(0)
}

const blocked: Quest = {
  id: "retry-question", project: project.id, n: 142, round: 8,
  title: "Keep private notes out of shared quests",
  goal: "Keep private notes in the owner's own view.",
  state: "stuck", at: Date.now(),
  why: "It did not pass in 8 rounds. Still wrong: Public titles are hidden from the shared view.",
  help: { state: "asked", n: 9, reasons: [], total: 2, mustAsk: true, question: "Retry?" },
}
const custom = { ...blocked, id: "custom-retry", n: 143, title: "Keep search usable" }
const app = await startIchor({
  docs: [
    { kind: "project", id: project.id, doc: project },
    { kind: "quest", id: blocked.id, doc: blocked },
    { kind: "quest", id: custom.id, doc: custom },
  ],
})
const panel = (n: number) => `[...document.querySelectorAll(".ib-item")].find(item => item.querySelector("h3")?.textContent.startsWith("#${n}"))?.querySelector(".help-answer")`
const helpGone = (q: Quest) => {
  const kept = app.ts.get<Quest>("quest", q.id)
  assert.ok(kept && !["stuck", "stopped", "delivered"].includes(kept.state))
  assert.equal(kept.help, undefined)
  assert.equal(kept.round, 1)
  return kept
}
try {
  await withPage({ viewport: "phone" }, async page => {
    await app.signIn(page, "inbox")
    await page.waitFor(`!!(${panel(142)}) && !!(${panel(143)})`, { label: "two retry questions in Inbox" })
    for (const width of [360, 390, 1440]) {
      await page.setViewport({ width, height: 844, scale: 1, mobile: width < 1000, touch: width < 1000 })
      assert.equal(await page.eval(`(() => {
        const panel = ${panel(142)}
        const button = panel.querySelector("button")
        const r = button.getBoundingClientRect()
        return panel.textContent.includes("Retry?") && panel.textContent.includes("Recommended")
          && !panel.innerText.includes("Public titles are hidden")
          && r.bottom <= innerHeight && r.top >= 0
          && button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
          && r.bottom <= panel.querySelector(".help-answer-reason").getBoundingClientRect().top
          && r.width >= 44 && r.height >= 44 && document.documentElement.scrollWidth === innerWidth
      })()`), true)
    }
    const reason = `(${panel(142)}).querySelector(".help-answer-reason")`
    await page.eval(`${reason}.querySelector("summary").click()`)
    assert.ok(await page.eval(`${reason}.open && (${panel(142)}).innerText.includes("Public titles are hidden")`))
    await page.eval(`${reason}.querySelector("summary").click()`)
    const replyFromSocket = (q: Quest, wake: number) => page.eval<{ wrong?: string }>(`new Promise((resolve, reject) => {
      const live = new WebSocket(location.origin.replace(/^http/, "ws") + "/live")
      const timeout = setTimeout(() => { live.close(); reject(new Error("No acknowledgement")) }, 4000)
      live.onopen = () => live.send(JSON.stringify({
        order: "quest", id: ${JSON.stringify(q.id)}, what: "say", text: "This must never become an extra task.",
        helpWake: ${wake}, helpQuestion: "Retry?", ack: "stale-help"
      }))
      live.onmessage = event => {
        const result = JSON.parse(event.data)
        if (result.ack === "stale-help") {
          clearTimeout(timeout)
          live.close()
          resolve(result)
        }
      }
    })`)
    assert.ok((await replyFromSocket(blocked, 8)).wrong, "An answer from a previous question must be refused.")
    await page.setViewport({ width: 360, height: 844, scale: 1, mobile: true, touch: true })
    const retryAt = await page.eval<[number, number]>(`(() => {
      const r = (${panel(142)}).querySelector(".help-answer-recommended button").getBoundingClientRect();
      return [r.x + r.width / 2, r.y + r.height / 2];
    })()`)
    await page.tap(retryAt)
    await page.waitFor(`!(${panel(142)})`, { label: "answered retry removed from Inbox" })
    assert.ok((await replyFromSocket(blocked, 9)).wrong, "A duplicate answer must be refused.")
    await page.eval(`(${panel(143)}).querySelector("details:has(form)").open = true`)
    await page.eval(`(${panel(143)}).querySelector("textarea").focus()`)
    await page.keys("Prioritize the shared search regression.")
    await page.waitFor(`!(${panel(143)}).querySelector('button[type="submit"]').disabled`)
    await page.eval(`(${panel(143)}).querySelector('button[type="submit"]').click()`)
    await page.waitFor(`!(${panel(143)})`, { label: "answered custom question removed from Inbox" })
    for (let i = 0; i < 70; i++) {
      if ([blocked, custom].every(q => app.ts.get<Quest>("quest", q.id)?.words?.length)) break
      await Bun.sleep(50)
    }
    assert.match(helpGone(blocked).words?.at(-1) ?? "", /Retry the quest.*remaining blocker/)
    assert.match(helpGone(custom).words?.at(-1) ?? "", /Prioritize the shared search regression/)
  })
  console.log("Inbox retry and custom reply became quest instructions and resumed work. Both questions cleared. Stale and duplicate submissions were refused. Layout passed at 360, 390 and 1440 px.")
} finally { await app.close() }
