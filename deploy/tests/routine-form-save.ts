/** A refused save leaves a routine draft (wish and model) editable. Only a confirmed save clears it. */
import { strict as assert } from "node:assert"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { project } from "../made-up.ts"
import { findChromium, startIchor, withPage } from "../page-kit.ts"

if (!findChromium()) {
  console.log("Routine form browser check skipped (no Chromium).")
  process.exit(0)
}

const wish = "Summarize the reading list"
const flashRoute = "opencode/cliproxy/opencode-go/deepseek-v4.1-flash"
const directFlashRoute = "opencode/opencode-go/deepseek-v4.1-flash"
const now = Date.now()
const app = await startIchor({
  docs: [
    { kind: "project", id: project.id, doc: project },
    {
      kind: "server",
      id: "beta-gods",
      doc: {
        id: "beta-gods",
        only: "gods",
        on: true,
        ssh: null,
        load: { online: true, at: now, cores: 8, freeGb: 24, totalGb: 32, diskGb: 100, load1: 0 },
      },
    },
  ],
  beforeStart(ichorHome) {
    writeFileSync(join(ichorHome, "models.json"), JSON.stringify({
      v: 1,
      servers: [{
        id: "beta-gods",
        at: now,
        ok: true,
        more: 0,
        providers: [{
          id: "opencode",
          driver: "opencode",
          canRun: true,
          more: 0,
          models: [
            { id: flashRoute.slice("opencode/".length), key: flashRoute, name: "DeepSeek V4.1 Flash", maker: "DeepSeek", levels: ["low", "high"], favorite: false },
            { id: directFlashRoute.slice("opencode/".length), key: directFlashRoute, name: "DeepSeek V4.1 Flash", maker: "DeepSeek", levels: [], favorite: false },
          ],
        }],
      }],
    }))
  },
})
const dialog = 'document.querySelector(".routine-create[open]")'
const form = 'document.querySelector(".routine-create[open] .habit-form")'
const wishInput = `${form}.querySelector('input[placeholder="Tell me what is open"]')`
const modelTrigger = `${form}.querySelector('.rm-picker-trigger')`
const modelCode = `${form}.querySelector('.rm-route-code')`
const picker = `${dialog}.querySelector('.mp-panel')`
const manualInput = `${picker}.querySelector('.mp-manual-input')`
const manualUse = `${picker}.querySelector('.mp-manual button')`
const anotherToggle = `${picker}.querySelector('.mp-another-toggle')`
try {
  await withPage({ viewport: "phone" }, async page => {
    await app.signIn(page, "schedules")
    const trigger = 'document.querySelector(".sched-create")'
    await page.waitFor(`!!${trigger}`)
    assert.equal(await page.eval(`!!${form}`), false, "Schedules must not show a creation form until New routine is pressed")
    await page.eval(`${trigger}.click()`)
    await page.waitFor(`!!${form}`)
    assert.equal(await page.eval(`!!${modelTrigger}`), true, "New routine must offer a model picker")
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
    // Open the model picker inside the native New routine dialog and choose the exact Flash route.
    await page.eval(`${modelTrigger}.click()`)
    await page.waitFor(`!!${picker}`, { label: "Model picker inside the open New routine dialog" })
    await page.waitFor(`["CLI Proxy", "direct"].every(account =>
      [...${picker}.querySelectorAll('.mp-row .mp-provider')]
        .some(provider => provider.textContent.trim() === "via OpenCode Go (" + account + ")"))`,
      { label: "Separate CLI Proxy and direct Flash rows in the routine picker" })
    const hasManual = await page.eval(`!!${manualInput}`)
    if (!hasManual) {
      await page.eval(`${anotherToggle}.click()`)
      await page.waitFor(`!!${manualInput}`)
    }
    await page.eval(`${manualInput}.focus()`)
    // page.keys sends "." with the virtual key code for Delete.
    await page.cdp("Input.insertText", { text: flashRoute })
    assert.equal(await page.eval(`${manualInput}.value`), flashRoute, "Manual entry must contain the exact Flash route")
    await page.eval(`${manualUse}.click()`)
    await page.waitFor(`!${picker} && ${modelCode}?.textContent?.trim() === ${JSON.stringify(flashRoute)}`)
    // Re-check width fit with a long route string displayed.
    for (const width of [360, 390, 1440]) {
      await page.setViewport({ width, height: 844, mobile: width < 1000, touch: width < 1000 })
      assert.equal(await page.eval(`document.documentElement.scrollWidth <= innerWidth &&
        ${form}.scrollWidth <= ${form}.clientWidth`), true, `Selected route must wrap without overflow at ${width}px`)
    }
    await page.eval(`${dialog}.querySelector(".gk-sheet-close").click()`)
    await page.waitFor(`!${dialog} && document.activeElement === ${trigger}`)
    await page.eval(`${trigger}.click()`)
    await page.waitFor(`!!${form}`)
    assert.equal(await page.eval(`${wishInput}.value`), wish, "Closing and reopening preserves the wish draft")
    assert.equal(await page.eval(`${modelCode}?.textContent?.trim()`), flashRoute, "Closing and reopening preserves the selected model route")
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
    assert.equal(await page.eval(`${wishInput}.value`), wish, "Refused save must preserve the wish draft")
    assert.equal(await page.eval(`${modelCode}?.textContent?.trim()`), flashRoute, "Refused save must preserve the selected model route")
    await page.eval(`${form}.requestSubmit()`)
    await page.waitFor(`[...document.querySelectorAll(".habit-text")].some(row => row.textContent === ${JSON.stringify(wish)})`)
    await page.waitFor(`!${dialog} && document.activeElement === ${trigger}`)
    await page.eval(`${trigger}.click()`)
    await page.waitFor(`!!${form} && ${wishInput}.value === "" && !${modelCode}`)
    const saved = app.ts.docs("habit").find(doc => doc.text === wish)
    assert.ok(saved, "Routine must be saved")
    assert.equal(saved.model, flashRoute, "Saved routine must store the exact selected model route")
  })
  console.log("Routine dialog kept wish and Flash model route through dismissal and a real server refusal. Confirmed save stored the exact route, closed the dialog, restored focus and reset the draft. Controls fit at 360, 390 and 1440 px.")
} finally {
  await app.close()
}
