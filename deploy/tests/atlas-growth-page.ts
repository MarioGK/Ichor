/** The map upgrade control stays usable on phone and desktop and saves the selected appearance. */
import { strict as assert } from "node:assert"
import { madeUpWorld } from "../made-up-worlds.ts"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Atlas growth page skipped (no Chromium found).")
  process.exit(0)
}

const { project, leaders, quests, tasks } = madeUpWorld({ cities: 7, quests: 42 })
const delivered = quests.filter(quest => quest.state === "delivered").length
const app = await startIchor({
  docs: [
    { kind: "project", id: project.id, doc: project },
    ...leaders.map(doc => ({ kind: "leader", id: doc.id, doc })),
    ...quests.map(doc => ({ kind: "quest", id: doc.id, doc })),
    ...tasks.map(doc => ({ kind: "task", id: doc.id, doc })),
  ],
})

const root = `w/${project.id}`
const query = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`
const ready = (page: Page) => page.waitFor(`!!(${query(".atlas-progress")} && ${query(".atlas-realm")})`, { label: "Atlas level control and map" })
async function activate(page: Page, selector: string, touch: boolean) {
  await page.waitFor(`${query(selector)}?.getClientRects().length`, { label: selector })
  const box = await page.eval<{ x: number; y: number; height: number; hit: boolean }>(`(() => {
    const control = ${query(selector)}
    control.scrollIntoView({ block: "nearest" })
    const rect = control.getBoundingClientRect()
    const x = rect.x + rect.width / 2
    const y = rect.y + rect.height / 2
    return { x, y, height: rect.height, hit: control.contains(document.elementFromPoint(x,y)) }
  })()`)
  assert.ok(box.hit && box.height >= 44, `${selector} must be tappable and at least 44px tall`)
  if (touch) await page.tap([box.x, box.y])
  else {
    await page.eval(`${query(selector)}.focus()`)
    await page.press("Enter")
  }
}

try {
  await withPage({ chromeBin, viewport: "phone" }, async page => {
    await app.signIn(page, root)
    await ready(page)
    for (const width of [360, 390, 1440]) {
      const touch = width < 900
      await page.setViewport({ width, height: width === 360 ? 640 : 844, scale: 1, mobile: touch, touch })
      await page.eval(`location.hash = ${JSON.stringify(root)}`)
      await ready(page)
      await activate(page, ".atlas-progress", touch)
      const summary = ".atlas-growth > summary"
      await page.waitFor(`!!${query(summary)}`, { label: "Map level in Citadel" })
      if (!await page.eval(`${query(".atlas-growth")}.open`)) await activate(page, summary, touch)
      assert.ok(await page.eval(`(() => {
        const pane = ${query(".atlas-growth")}
        const progress = pane.querySelector("progress")
        const cities = pane.querySelectorAll(".atlas-growth-cities li")
        const matchingCityLevels = [...cities].every(city => {
          const name = city.querySelector("strong").textContent
          const label = city.querySelector("span").textContent
          return [...document.querySelectorAll("button.atlas-city")].some(pin =>
            pin.ariaLabel.startsWith(name + ".") && pin.ariaLabel.endsWith(label + ".")
            && label === "Level " + pin.dataset.stage)
        })
        return progress.value === ${delivered} && progress.max === 15
          && pane.querySelector("summary").textContent.includes("Map level 2")
          && pane.querySelector("label").textContent.includes("${delivered}/15 deliveries")
          && cities.length === 7 && matchingCityLevels
          && document.documentElement.scrollWidth <= innerWidth && pane.scrollWidth <= pane.clientWidth
      })()`), `Growth must show eight of fifteen deliveries to level 3 and seven matching city levels at ${width}px with no overflow`)
      const next = '.atlas-growth-options button[aria-pressed="false"]'
      const forts = () => page.eval<string[]>("[...document.querySelectorAll('.atlas-city-art, .atlas-citadel-art')].map(img => img.src)")
      const first = await forts()
      assert.equal(first.length, 8)
      const selection = await page.eval<string>(`${query(next)}.innerText`)
      await activate(page, next, touch)
      await page.waitFor(`${query('.atlas-growth-options button[aria-pressed="true"]')}?.innerText === ${JSON.stringify(selection)}`, { label: "appearance selected" })
      const appearance = await page.eval<string>(`${query("main.atlas")}.dataset.realm`)
      assert.ok(appearance)
      const restyled = await forts()
      assert.ok(first.every((url, i) => restyled[i] !== url), "Apply the selected material to every city and the Citadel")
      await page.reload()
      await ready(page)
      await page.waitFor(`${query("main.atlas")}?.dataset.realm === ${JSON.stringify(appearance)}`, { label: "appearance restored" })
      assert.deepEqual(await forts(), restyled, "Every modular fort must keep its appearance across reloads")
      console.log(`${width}px Atlas next level, seven cities and the selected appearance survived reload.`)
    }
  })
} finally { await app.close() }
