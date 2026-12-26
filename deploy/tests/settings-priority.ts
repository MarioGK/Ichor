/** Settings keeps frequent controls visible and puts other preferences behind a disclosure. */
import { findChromium, withPage } from "../page-kit.ts"
import { enter, start } from "../settings-kit.ts"
import { size } from "../settings-shots.ts"

if (!findChromium()) {
  console.log("Settings priority skipped (no Chromium found).")
  process.exit(0)
}

const ichor = await start()
const primary = ".st-group[data-open] > ul"
const teach = primary + ' a[href="#settings/teach"]'
const advanced = ".st-group[data-open] .st-more"
const effects = advanced + ' a[href="#settings/look"]'
const tag = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`

try {
  for (const width of [360, 390, 1440]) await withPage({}, async page => {
    await size(page, width)
    await enter(page, ichor.url, "owner", "settings")
    await page.waitFor(`!!${tag(teach)}?.getClientRects().length`, { label: "Teach models in primary settings" })
    await page.waitFor(`!${tag(advanced)}.open`, { label: "Effects folded" })
    const metrics = await page.eval<boolean>(`(() => {
      const links = [...document.querySelectorAll(${JSON.stringify(primary + " a")})]
      const disclosure = ${tag(advanced + " > summary")}
      return document.documentElement.scrollWidth === innerWidth &&
        [...links, disclosure].every(el => el.getBoundingClientRect().height >= 44) &&
        links.every(link => link.querySelector("small")?.textContent.trim())
    })()`)
    if (!metrics) throw new Error(`Settings summaries and tap targets must fit at ${width}px.`)
    if (process.env.ICHOR_SHOTS === "1") await page.shot(`/tmp/ichor-settings-priority-${width}.png`)
    const select = async (selector: string) => {
      if (width >= 1000) return page.eval(`${tag(selector)}.click()`)
      const point = await page.eval<{ x: number; y: number }>(`(() => {
        const el = ${tag(selector)}
        el.scrollIntoView({ block: "nearest" })
        const b = el.getBoundingClientRect()
        return { x: b.left + b.width / 2, y: b.top + b.height / 2 }
      })()`)
      await page.tap(point)
    }
    await select(advanced + " > summary")
    await page.waitFor(`!!${tag(effects)}.getClientRects().length`, { label: "Effects available in More settings" })
    await select(effects)
    await page.waitFor('!!document.querySelector("[data-tab=look] [data-setting=strength]")', { label: "Opened Look and sound" })

    await page.eval('location.hash = "settings"')
    const search = tag(".st-search input")
    await page.waitFor(`!!${search}`, { label: "Settings search" })
    await page.eval(`${search}.focus()`)
    await page.keys("strength of effects")
    await page.waitFor('!!document.querySelector(\'.st-hits a[href="#settings/look/strength"]\')', { label: "Search can find folded settings" })
    await page.press("Enter")
    await page.waitFor('!!document.querySelector("[data-tab=look] [data-setting=strength][data-marked]")', { label: "Search opens and marks the selected setting" })
    console.log(`${width}px Settings shows Teach models and current summaries, with Effects available through More settings and search.`)
  })
} finally {
  await ichor.close()
}
