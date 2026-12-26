import assert from "node:assert/strict"
import { seedPhoneDb } from "../phone-data.ts"
import { withPhoneLifecycle } from "../phone-lifecycle.ts"
import { auditServers, type ServerCheck } from "../phone-servers.ts"
import { auditPage, ChromiumBrowser, findChromium, findWebKit, startIchor, WebKitBrowser } from "../phone.ts"

await withPhoneLifecycle(async life => {
  const ichorHome = life.temp()
  const server = await startIchor({ ichorHome, homeDir: life.temp(), seeded: seedPhoneDb(ichorHome, "much") }, life)
  const wk = findWebKit()
  // With no WPE, exercise the same page isolation contract in Chromium.
  const browser = wk.bin ? await WebKitBrowser.launch(wk.bin, life)
    : await ChromiumBrowser.launch(findChromium() ?? assert.fail("No browser for Servers layout"), life.temp(), life)
  const page = await browser.newPage()
  const view = { page, server, width: 360, height: 640, theme: "dark" as const, safeArea: false }
  const layout = () => page.eval<number[]>(`[innerWidth, innerHeight, document.querySelector(".sv-page").clientHeight,
    document.querySelector(".tabbar").getBoundingClientRect().top]`)
  const audit = () => auditPage(page, { ...view, pageName: "servers", context: "360px after desktop", openDetails: true })
  try {
    await page.setCookie("ichor", server.seeded.ownerToken, server.url)
    await page.setViewport(360, 640, "dark")
    await page.navigate(server.url + "/#servers")
    await page.waitFor(`document.querySelector(".sv-m-agent") && document.querySelector(".sv-own [aria-label^=CPU][aria-valuenow]")
      && document.fonts.status === "loaded"`, "live Servers page")
    const before = await layout()
    assert.ok(before.every(n => n > 0), JSON.stringify(before))
    const checks: ServerCheck[] = []
    let opened = 0
    const nativeDesktop = page.desktopPage
    const open = nativeDesktop ?? (() => browser.newPage())
    page.desktopPage = () => {
      opened++
      return open()
    }
    const faults = await auditServers(view, checks)
    const after = await layout()
    const following = await audit()
    console.log(page.engine, JSON.stringify({ before, after, checks, following }))
    assert.deepEqual(after, before)
    assert.deepEqual(following, [])
    assert.deepEqual(faults, [])
    if (page.engine === "webkit") assert.ok(nativeDesktop, "WebKit must isolate desktop measurements")
    assert.equal(opened, 1, "desktop requires a separate page")
    assert.deepEqual(checks.map(c => c.width), [360, 1440])
  } finally {
    await page.close()
  }
})
