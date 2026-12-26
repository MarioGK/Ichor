/** The worker lists never offer the dedicated God machine, even with a stale preference. */
import assert from "node:assert/strict"
import { fakeLive, god } from "../fake-live.ts"
import { findChromium, withPage } from "../page-kit.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Beta worker choices skipped (no Chromium).")
  process.exit(0)
}

const live = await fakeLive({
  project: [god("Forge", { rule: "only", servers: ["beta-gods", "delta"] })],
  server: [
    { id: "beta-gods", only: "gods", on: true, ssh: null, load: { at: Date.now(), online: true, cores: 6, load1: 0, freeGb: 6, totalGb: 8 } },
    { id: "beta", on: true, ssh: null },
    { id: "husk", on: true, ssh: "husk", load: { at: Date.now(), online: true, cores: 8, load1: 1, freeGb: 12, totalGb: 16 } },
    { id: "delta", on: true, ssh: "delta", load: { at: Date.now(), online: true, cores: 8, load1: 1, freeGb: 10, totalGb: 16 } },
  ],
})
try {
  await withPage({ chromeBin, viewport: "phone" }, async page => {
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: `localStorage.setItem("ichor.add.draft",JSON.stringify({rule:"only",servers:["beta-gods","delta"]}))` })
    for (const width of [360, 390, 1440]) {
      await page.setViewport({ width, height: width === 360 ? 640 : 844, mobile: width < 600, touch: width < 600 })
      await page.goto(live.url + "/#settings/add")
      await page.waitFor("!!document.querySelector('.add-servers input')")
      await page.eval("document.querySelector('.add-more').open=true; document.querySelector('.add-servers').scrollIntoView({block:'center'})")
      await page.eval("Promise.all(document.querySelector('.gk-sheet').getAnimations().map(a=>a.finished))")
      const choices = (selector: string) => page.eval<string[]>(`[...document.querySelectorAll('${selector} input[type=checkbox]')].map(el=>el.closest("label").textContent.trim())`)
      assert.deepEqual(await choices(".add-servers"), ["delta", "husk"])
      assert.ok(await page.eval("[...document.querySelectorAll('.add-servers label')].every(label => label.getBoundingClientRect().height >= 44)"))
      assert.ok(!await page.eval("document.querySelector('.add-more-summary').textContent.includes('beta')"))
      if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/workers-add-" + width + ".png")
      await page.goto(live.url + "/#w/Forge/setup/servers")
      const row = '.st-main [data-setting="servers"]'
      await page.waitFor(`!!document.querySelector('${row} input[type=checkbox]')`)
      assert.deepEqual(await choices(row), ["delta", "husk"])
      if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/workers-edit-" + width + ".png")
      await page.goto(live.url + "/#servers")
      await page.waitFor(`[...document.querySelectorAll(".sv-machine")].some(card => card.querySelector(".sv-mname")?.textContent === "beta-gods" && card.querySelector(".sv-mstate")?.textContent === "Reserved")`, { label: "Dedicated God machine shows Reserved" })
      assert.ok(await page.eval("document.querySelector('.sv-line').textContent.includes('22 GB free on workers')"))
      if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/workers-servers-" + width + ".png")
      console.log(width, "Add workspace and workspace settings offer only delta and husk.")
    }
  })
} finally { live.close() }
