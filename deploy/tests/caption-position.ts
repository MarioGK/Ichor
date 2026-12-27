/** A real Angel return with a finding must leave the Atlas and navigation in place. */
import assert from "node:assert/strict"
import { fakeLive, god, leader, quest } from "../fake-live.ts"
import { findChromium, withPage } from "../page-kit.ts"

if (!findChromium()) {
  console.log("SKIP caption placement, Chromium unavailable")
  process.exit(process.argv.includes("--require-browser") ? 1 : 0)
}
await withPage(async page => {
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source:
    'localStorage.setItem("effects", JSON.stringify({strength:"strong", offered:true, sound:false}))' })
  for (const width of [360, 390, 1440]) {
    const live = await fakeLive({
      project: [god("Lantern")], leader: [leader("Liv", "Lantern")],
      quest: [quest(63, "Lantern", "judging", { title: "Restore skill synchronization on Agent 37 workers", hero: "Liv" })],
    })
    try {
      await page.setViewport({ width, height: 844, mobile: width < 500, touch: width < 500, scale: 1 })
      await page.goto(live.url + "/#w/Lantern")
      await page.waitFor('document.hasFocus() && !!document.querySelector(".atlas-world")')
      await Bun.sleep(350)
      const layout = `[".atlas-head",".atlas-workspace",".atlas-world",".mn-phonebar"].map(s => {
        const box = document.querySelector(s)?.getBoundingClientRect()
        return box && [box.x,box.y,box.width,box.height].map(Math.round)
      })`
      const before = await page.eval(layout)
      live.change("quest", "q63", { state: "working", findings: [{ n: 1, open: true, weight: "must", text: "Repair" }] })
      await page.waitFor('document.querySelector("[data-effect-caption]")?.textContent.includes("#63")')
      await Bun.sleep(600)
      const during = await page.eval(layout)
      if (process.env.CAPTION_SHOTS) await page.shot(process.env.CAPTION_SHOTS + "/" + width + ".png")
      console.log(width, "before", JSON.stringify(before), "during", JSON.stringify(during))
      assert.deepEqual(during, before)
      assert(await page.eval(`(() => {
        const items = document.querySelectorAll("[data-effect-caption]")
        const r = items[0].getBoundingClientRect()
        return items.length === 1 && r.left >= 0 && r.right <= innerWidth && r.top > 48 &&
          r.bottom <= innerHeight && getComputedStyle(items[0]).pointerEvents === "none" &&
          items[0].textContent.includes("Liv") && document.documentElement.scrollWidth <= innerWidth
      })()`))
      await page.waitFor('!document.querySelector("[data-effect-caption]")', { timeout: 14000 })
      assert.deepEqual(await page.eval(layout), before)
    } finally { await live.close() }
  }
})
