/** A refused save leaves a routine draft editable. Only a confirmed save clears it. */
import { strict as assert } from "node:assert"
import { project } from "../made-up.ts"
import { findChromium, startIchor, withPage } from "../page-kit.ts"

if (!findChromium()) {
  console.log("Routine form browser check skipped (no Chromium).")
  process.exit(0)
}

const app = await startIchor({ docs: [{ kind: "project", id: project.id, doc: project }] })
const wish = "Summarize the reading list"
const form = 'document.querySelector(".habit-form:last-of-type")'
const wishInput = `${form}.querySelector('input[placeholder="Tell me what is open"]')`
try {
  await withPage({ viewport: "phone" }, async page => {
    await app.signIn(page, "schedules")
    await page.waitFor(`!!${form} || !!document.querySelector(".sched-page")`)
    if (!await page.eval(`!!${form}?.getClientRects().length`)) {
      await page.eval(`[...document.querySelectorAll(".sched-page button")].find(button => /add|new|create/i.test(button.innerText) && /routine|schedule/i.test(button.innerText))?.click()`)
    }
    await page.waitFor(`!!${form}?.getClientRects().length`)
    for (const width of [360, 390, 1440]) {
      await page.setViewport({ width, height: 844, mobile: width < 1000, touch: width < 1000 })
      assert.equal(await page.eval(`document.documentElement.scrollWidth <= innerWidth &&
        ${form}.scrollWidth <= ${form}.clientWidth &&
        [...${form}.querySelectorAll('input, button, select')].every(field => {
          const rect = field.getBoundingClientRect()
          return rect.height >= 44 &&
            (!field.matches('input, select') || parseFloat(getComputedStyle(field).fontSize) >= 16)
        })`), true, `Routine form must fit and be usable at ${width}px`)
    }
    await page.eval(`${wishInput}.focus()`)
    await page.keys(wish)
    // Cause one real server refusal without changing the user's draft.
    await page.eval(`(() => {
      const original = WebSocket.prototype.send
      WebSocket.prototype.send = function (data) {
        const packet = JSON.parse(data)
        if (packet.order === "habit" && packet.text === ${JSON.stringify(wish)}) {
          packet.project = "missing-workspace"
          data = JSON.stringify(packet)
          WebSocket.prototype.send = original
        }
        original.call(this, data)
      }
    })()`)
    await page.eval(`${form}.requestSubmit()`)
    await page.waitFor(`${form}.querySelector('[role=alert]')?.textContent?.includes("no such workspace")`)
    assert.equal(await page.eval(`${wishInput}.value`), wish)
    await page.eval(`${form}.requestSubmit()`)
    await page.waitFor(`[...document.querySelectorAll(".habit-text")].some(row => row.textContent === ${JSON.stringify(wish)})`)
    await page.waitFor(`!${form} || ${wishInput}.value === ""`)
    assert.ok(app.ts.docs("habit").some(doc => doc.text === wish))
  })
  console.log("Routine save kept its draft through a real server refusal. The next save persisted. Controls fit at 360, 390 and 1440 px.")
} finally {
  await app.close()
}
