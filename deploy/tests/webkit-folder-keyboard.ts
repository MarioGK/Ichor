/** Keep the same WebKit document through both keyboard modes and the next route. */
import assert from "node:assert/strict"
import { seedPhoneDb } from "../phone-data.ts"
import { interactions } from "../phone-interactions.ts"
import { withPhoneLifecycle } from "../phone-lifecycle.ts"
import { auditPage, findWebKit, hashForRoute, pageRoute, startIchor, WebKitBrowser } from "../phone.ts"

const { bin, why } = findWebKit()
if (!bin) {
  if (process.argv.includes("--require-webkit")) throw new Error(why)
  console.log("WebKit folder editing not proven:", why)
} else await withPhoneLifecycle(async life => {
  const ichorHome = life.temp()
  const seeded = seedPhoneDb(ichorHome, "much")
  const server = await startIchor({ ichorHome, homeDir: life.temp(), seeded }, life)
  const browser = await WebKitBrowser.launch(bin, life)
  const page = await browser.newPage()
  try {
    await page.setCookie("ichor", seeded.ownerToken, server.url)
    // Reuse storage deliberately. A successful Cancel must leave no restored draft.
    for (const [width, height] of [[360, 640], [390, 664]] as const) {
      const view = { page, width, height, theme: "dark" as const, safeArea: false }
      await page.setViewport(width, height, view.theme)
      await page.navigate(server.url + "/" + hashForRoute(pageRoute("folder-file")!, seeded))
      await page.waitFor('document.querySelector(".folder-card")', "file in read mode")
      const layout = () => page.eval<number[]>(`[innerHeight, visualViewport.height,
        document.querySelector(".app").clientHeight]`)
      const sizes: number[][] = []
      const result = await interactions(view, "folder-file", async (p, opts) => {
        sizes.push(await layout())
        return auditPage(p, opts)
      })
      sizes.push(await layout())
      console.log("WebKit folder", width, JSON.stringify({ sizes, ...result }))
      assert.deepEqual(result, { checked: 3, faults: [] })
      const reduced = height - 300
      assert.deepEqual(sizes, [
        [height, height, height], [reduced, reduced, reduced],
        [height, reduced, height], [height, height, height],
      ])
      await page.eval('location.hash = "#schedules"')
      await page.waitFor('document.querySelector(".sched-page .sched-card")', "Schedules")
      const faults = await auditPage(page, { ...view, pageName: "schedules", context: "after Cancel", openDetails: true })
      console.log("WebKit Schedules after Cancel", width, faults)
      assert.deepEqual(faults, [])
    }
  } finally {
    await page.close()
  }
})
