// bun deploy/atlas-world-focus.ts
import { homedir } from "node:os"
import { join } from "node:path"
import { madeUpWorld } from "./made-up-worlds.ts"
import { startBrowser, startIchor, type BrowserPage } from "./page.ts"

const { project, leaders, quests, tasks } = madeUpWorld({ cities: 1, quests: 3 })

async function measure(page: BrowserPage, width: number) {
  await page.goto(`${app.url}/open/${encodeURIComponent(app.key)}`)
  await page.waitFor('document.querySelector(".app") && !document.querySelector(".gate")', "sign-in", 15_000)
  await page.eval(`location.hash = "#w/${project.id}"`)
  await page.waitFor('document.querySelector("button.atlas-city")', "city on map")
  await page.eval('document.querySelector("button.atlas-city").focus()')
  await page.key("Enter")
  await page.waitFor('document.activeElement.matches(".atlas-city-back:focus-visible")', `World keyboard focus at ${width}px`)

  const result = await page.eval<{ clearance: number; height: number; overflow: number; viewport: number }>(`(async () => {
    await document.fonts.ready
    const link = document.activeElement
    const text = link.lastChild
    if (!link.matches(".atlas-city-back:focus-visible") || text?.textContent !== "World") throw Error("Expected focused World link")
    const range = document.createRange()
    range.selectNodeContents(text)
    const label = range.getBoundingClientRect()
    const box = link.getBoundingClientRect()
    const style = getComputedStyle(link)
    if (style.outlineStyle !== "solid" || style.outlineWidth !== "2px" || style.outlineOffset !== "-3px")
      throw Error("Missing shared inset focus outline")
    // The offset locates the inner edge. The stroke extends outward from there.
    const innerRight = box.right + parseFloat(style.outlineOffset)
    const containers = [document.documentElement, link.parentElement, link.closest(".atlas-city-view"), document.querySelector(".atlas-city-scroll")]
    return {
      clearance: innerRight - label.right,
      height: box.height,
      overflow: Math.max(...containers.map(el => el.scrollWidth - el.clientWidth)),
      viewport: innerWidth,
    }
  })()`)
  console.log(`${width}px`, result)
  if (width === 360 || width === 1440) {
    await page.screenshot(join(homedir(), "ichor", "shots", `atlas-world-focus-${width}.png`))
  }
  return result.viewport === width && result.clearance > 0 && result.height >= 44 && result.overflow === 0
}

const app = await startIchor({ docs: [
  { kind: "project", doc: project },
  ...leaders.map(doc => ({ kind: "leader", doc })),
  ...quests.map(doc => ({ kind: "quest", doc })),
  ...tasks.map(doc => ({ kind: "task", doc })),
] })
try {
  const browser = await startBrowser()
  try {
    const failed: number[] = []
    for (const [width, height] of [[360, 640], [390, 844], [1440, 900], [1900, 1080]] as const) {
      const page = await browser.newPage({ width, height, mobile: width < 400, isolated: true })
      try {
        if (!await measure(page, width)) failed.push(width)
      } finally {
        await page.close()
      }
    }
    if (failed.length) throw Error(`World focus geometry failed at widths ${failed.join(", ")}`)
  } finally {
    await browser.close()
  }
} finally {
  await app.close()
}
