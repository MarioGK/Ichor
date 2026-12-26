/** Exercise the seventh city and the compact zoom bar on the real page. */
import assert from "node:assert/strict"
import { HORIZON, SUN_HEIGHT, SUN_RADIUS } from "../../src/web/atlas/sky.ts"
import { madeUpWorld } from "../made-up-worlds.ts"
import { findChromium, startIchor, withPage } from "../page-kit.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Atlas sky skipped (Chromium unavailable).")
  process.exit(0)
}
const { project, leaders, quests, tasks } = madeUpWorld({ cities: 7, quests: 42 })
const app = await startIchor({
  docs: [
    { kind: "project", id: project.id, doc: project },
    ...leaders.map(doc => ({ kind: "leader", id: doc.id, doc })),
    ...quests.map(doc => ({ kind: "quest", id: doc.id, doc })),
    ...tasks.map(doc => ({ kind: "task", id: doc.id, doc })),
  ],
})
try {
  await withPage({ chromeBin, viewport: "phone" }, async page => {
    await app.signIn(page, "w/" + project.id)
    await page.waitFor('document.querySelectorAll(".atlas-city").length === 7')
    for (const [width, height] of [[390, 844], [360, 640], [1280, 800], [1440, 900]] as const) {
      await page.setViewport({ width, height, mobile: width < 760, touch: width < 760, scale: 1 })
      await page.eval("document.fonts.ready.then(() => true)")
      await Bun.sleep(350)
      const result = await page.eval<{
        covered: string[], bar: [number, number, number, number], targets: boolean, pins: number, sun: boolean
      }>(`(() => {
        const stage = document.querySelector(".atlas-stage").getBoundingClientRect()
        const bar = document.querySelector(".atlas-controls")
        const r = bar.getBoundingClientRect()
        const canvas = document.querySelector(".atlas-realm")
        const sky = canvas.getBoundingClientRect()
        const home = Number(canvas.dataset.homeHeight)
        const originalHeight = home * sky.height / canvas.height
        const x = sky.left + sky.width / 2, y = sky.top + originalHeight * ${HORIZON * SUN_HEIGHT}
        const radius = originalHeight * ${HORIZON * SUN_RADIUS}
        const [red, green] = canvas.getContext("2d").getImageData(canvas.width / 2, home * ${HORIZON * SUN_HEIGHT}, 1, 1).data
        const pins = [...document.querySelectorAll("button[data-pin]")]
        const covered = pins.filter(el => [el, el.querySelector("img")].some(part => {
          const b = part.getBoundingClientRect()
          return Math.hypot(Math.max(b.left-x, 0, x-b.right), Math.max(b.top-y, 0, y-b.bottom)) < radius + 3
        })).map(el => el.dataset.place)
        return { covered, pins: pins.length, sun: red > 225 && green > 115,
          bar: [r.width, r.height, stage.right-r.right, stage.bottom-r.bottom],
          targets: bar.children.length === 3 && [...bar.children].every(el => el.offsetWidth >= 44 && el.offsetHeight >= 44) }
      })()`)
      console.log(width, JSON.stringify(result))
      if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/sky-" + width + ".png")
      if (width >= 390) assert.equal(result.pins, 8, "Keep seven cities and the Citadel on the landscape")
      assert.deepEqual(result.covered, [], "Buildings and labels must clear the sun")
      assert.equal(result.sun, result.pins > 0, "Show the sunset on the landscape and only ground under the dense grid")
      const [w, h, right, bottom] = result.bar
      assert.ok(result.targets && w <= 136 && h <= 44 && right >= 0 && right <= 10 && bottom >= 0 && bottom <= 10)
      const activate = async (label: string) => {
        const selector = JSON.stringify(`button[aria-label="${label}"]`)
        const center = await page.eval<[number, number]>(`(() => {
          const el = document.querySelector(${selector})
          const b = el.getBoundingClientRect()
          return [b.left + b.width / 2, b.top + b.height / 2]
        })()`)
        if (width < 760) await page.tap(center)
        else {
          await page.eval(`document.querySelector(${selector}).focus()`)
          await page.press("Enter")
        }
        await Bun.sleep(360)
      }
      await activate("Expand map")
      const expanded = await page.eval<{ratio: number, links: number, full: boolean}>(`(() => {
        const stage = document.querySelector("dialog[open] .atlas-stage").getBoundingClientRect()
        const land = document.querySelector(".atlas-realm").getBoundingClientRect()
        return { ratio: land.width * land.height / (stage.width * stage.height),
          links: document.querySelectorAll(".atlas-trade").length,
          full: stage.width >= innerWidth - 1 && stage.height >= innerHeight - 1 }
      })()`)
      console.log(width, JSON.stringify(expanded))
      assert.ok(expanded.full && expanded.ratio >= 4 && expanded.links > 0)
      if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/expanded-" + width + ".png")
      for (let i = 0; i < 3; i++) await activate("Zoom out")
      assert.ok(await page.eval(`(() => {
        const r = document.querySelector(".atlas-realm").getBoundingClientRect()
        return r.left >= -2 && r.right <= innerWidth + 2 && r.top >= -2 && r.bottom <= innerHeight + 2 &&
          document.querySelectorAll(".atlas-outposts use").length >= 8
      })()`), "All outlying villages and terrain must be reachable")
      if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/territory-" + width + ".png")
      await activate("Whole world")
      if (width < 760) await activate("Exit full map")
      else await page.press("Escape")
      await page.waitFor('!document.querySelector("dialog[open]") && !!document.querySelector(".atlas-size")')
    }
  })
} finally {
  await app.close()
}
