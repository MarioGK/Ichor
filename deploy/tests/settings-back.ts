/** The Settings header gives a visible way out, including on direct links. */
import { findChromium, withPage, type Page } from "../page-kit.ts"
import { enter, start, stored } from "../settings-kit.ts"
import { size } from "../settings-shots.ts"

if (!findChromium()) {
  console.log("Settings Back: no Chromium available.")
  process.exit(0)
}
const ichor = await start()
const back = ".st-page header.bar-top .st-back"

async function tapBack(page: Page, width: number, path: string, label: string) {
  const spot = await page.waitFor<{ x: number; y: number }>(`(() => {
    const button = document.querySelector(${JSON.stringify(back)})
    if (button?.getAttribute("aria-label") !== ${JSON.stringify(label)}) return null
    const b = button.getBoundingClientRect()
    return b.width >= 44 && b.height >= 44 && /^Back/.test(button.textContent.trim())
      ? { x: b.x + b.width / 2, y: b.y + b.height / 2 } : null
  })()`, { label: `${width}px visible Back button with a 44px tap target` })
  if (width < 1000) await page.tap(spot)
  else {
    await page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", ...spot, button: "left", clickCount: 1 })
    await page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", ...spot, button: "left", clickCount: 1 })
  }
  await page.waitFor(`location.pathname === ${JSON.stringify(path)}`, { label: `${width}px Back reaches ${path}` })
}

try {
  for (const width of [1440, 360, 390]) await withPage({}, async page => {
    await size(page, width)
    await enter(page, ichor.url, "owner", "settings/look")
    await page.waitFor('!!document.querySelector(".st-main[data-tab=look]")', { label: "general settings" })
    if (process.env.ICHOR_SHOTS === "1") await page.shot(`/tmp/ichor-settings-back-${width}.png`)
    if (width < 1000) await tapBack(page, width, "/settings", "Back to settings list")
    await tapBack(page, width, "/menu", "Back to the menu")
    await page.eval('location.hash = "w/harbor/setup/general"')
    await page.waitFor('!!document.querySelector(".st-main[data-tab=general]")', { label: "workspace settings" })
    if (width < 1000) await tapBack(page, width, "/harbor/settings", "Back to settings list")
    await tapBack(page, width, "/harbor/chat", "Back to Harbor")
    await page.waitFor('document.querySelector(".gchat-head-title")?.textContent === "Harbor"', { label: "Harbor chat visible" })
    if (width === 390) {
      await page.eval('location.hash = "w/harbor/setup/general"')
      await page.waitFor(`!!document.querySelector('[data-setting="name"] input')`, { label: "workspace name" })
      await page.eval(`(() => {
        const field = document.querySelector('[data-setting="name"] input')
        field.focus()
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, "Harbor North")
        field.dispatchEvent(new Event("input", { bubbles: true }))
      })()`)
      await page.tap(await page.eval(`(() => { const r = document.querySelector(${JSON.stringify(back)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`))
      const deadline = Date.now() + 10_000
      while (stored(ichor.home, "project", "harbor").name !== "Harbor North" && Date.now() < deadline) await Bun.sleep(50)
      if (stored(ichor.home, "project", "harbor").name !== "Harbor North") throw new Error("Back lost an edit.")
    }
    console.log(`${width}px Settings Back passed for general and workspace settings.`)
  })
} finally {
  await ichor.close()
}
