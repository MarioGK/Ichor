/** Opening the change editor must never approve a plan or send the first line by accident. */
import { strict as assert } from "node:assert"
import { byKey, project } from "../made-up.ts"
import { findChromium, startIchor, withPage } from "../page-kit.ts"

if (!findChromium()) {
  console.log("Inbox change editor skipped (Chromium unavailable).")
  process.exit(0)
}
const quest = { ...byKey.asking!, at: Date.now(), events: [] }
const reply = "Show the timer\nKeep sound optional"
const app = await startIchor({
  docs: [
    { kind: "project", id: project.id, doc: project },
    { kind: "quest", id: quest.id, doc: quest },
  ],
})
try {
  await withPage({ viewport: "phone" }, async page => {
    await app.signIn(page, "inbox")
    const edit = `[...document.querySelectorAll(".ib-decision button")].find(b => b.textContent === "Change something")`
    const field = 'document.querySelector(".ib-composer textarea")'
    await page.waitFor(`(${edit})?.disabled === false`)
    for (const width of [360, 390, 1440]) {
      const touch = width < 760
      await page.setViewport({ width, height: touch ? 700 : 900, mobile: touch, touch, scale: 1 })
      const center = await page.eval<[number, number]>(`(() => {
        const r = (${edit}).getBoundingClientRect()
        return [r.x + r.width / 2, r.y + r.height / 2]
      })()`)
      if (touch) await page.tap(center)
      else await page.eval(`(${edit}).click()`)
      await page.waitFor(`!!${field}`)
      assert.equal(await page.eval(`document.activeElement === ${field}`), true, "Ready to type on open")
      if (width === 360) {
        await page.keys("Show the timer")
        await page.press("Enter")
        await page.keys("Keep sound optional")
      }
      assert.equal(await page.eval(`${field}?.value`), reply, "Phone Return and reopen must keep both lines")
      if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/decision-" + width + ".png")
      assert.equal(await page.eval(`document.querySelector('.ib-decision .ib-dactions button[data-kind="you"]').disabled`), true, "Approval locked during changes")
      assert.equal(await page.eval(`[...document.querySelectorAll(".ib-composer button")].every(button => {
        const r = button.getBoundingClientRect()
        return r.height >= 44 && r.left >= 0 && r.right <= innerWidth
      })`), true)
      if (touch) {
        await page.press("Escape")
        await page.waitFor(`!${field} && document.activeElement === (${edit})`, { label: "Escape returns to the edit action" })
      } else {
        await page.press("Enter")
        await page.waitFor(`!${field}`)
        assert.equal(await page.eval(`sessionStorage.getItem("ichor:qdraft:act:${quest.id}")`), null)
        const latest = () => app.ts.get<typeof quest>("quest", quest.id)?.words?.at(-1)
        for (let i = 0; i < 50 && latest() !== reply; i++) await Bun.sleep(50)
        assert.equal(latest(), reply, "The quest received both lines")
      }
      console.log(width, touch ? "Return keeps both lines, Escape restores focus and draft." : "Desktop Enter sends the restored note.")
    }
  })
} finally {
  await app.close()
}
