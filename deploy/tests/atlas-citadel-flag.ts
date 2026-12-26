/** The Citadel flies the same logo or generated fort as the Gods list. */
import assert from "node:assert/strict"
import { madeUpWorld } from "../made-up-worlds.ts"
import { findChromium, startIchor, withPage } from "../page-kit.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Citadel flag skipped (no Chromium found).")
  process.exit(0)
}

const { project, leaders, quests, tasks } = madeUpWorld({ cities: 7, quests: 42 })
const icon = await Bun.file("src/web/brand/icon.svg").bytes()
const logo = { type: "image/svg+xml", size: icon.length, id: Bun.SHA256.hash(icon, "hex") }
const levels = [0, 1, 2, 4, 6, 10, 16, 25]
const stages = levels.flatMap((count, i) => {
  const id = "castle-" + (i+1)
  const show = i === 0 ? { ...logo, id: "b".repeat(64) } : logo
  return [
    { kind: "project", id, doc: { ...project, id, name: id, logo: i === 1 ? undefined : { pick: "auto", show } } },
    ...Array.from({ length: count }, (_, q) => {
      const n = (i+1)*100 + q
      return { kind: "quest", id: "stage-" + n, doc: { n, project: id, title: "Delivery " + n, state: "delivered", round: 1, at: 1000 } }
    }),
  ]
})
const app = await startIchor({
  beforeStart: async home => { await Bun.write(home + "/logos/" + logo.id, icon) },
  docs: [
    { kind: "project", id: project.id, doc: { ...project, logo: { pick: "auto", show: logo } } },
    ...leaders.map(doc => ({ kind: "leader", id: doc.id, doc })),
    ...quests.map(doc => ({ kind: "quest", id: doc.id, doc })),
    ...stages,
    ...tasks.map(doc => ({ kind: "task", id: doc.id, doc })),
  ],
})

try {
  await withPage({ chromeBin, viewport: "phone" }, async page => {
    await app.signIn(page, "w/" + project.id)
    await page.waitFor('document.querySelectorAll(".atlas-city").length === 7')
    for (const [width, height] of [[360,640], [390,844], [1440,900]] as const) {
      const touch = width < 760
      await page.setViewport({ width, height, scale: 1, mobile: touch, touch })
      await page.eval("document.fonts.ready.then(() => true)")
      await Bun.sleep(400)
      await page.waitFor('document.querySelectorAll(".atlas-city").length === 7 && document.querySelector(".atlas-crest img")?.naturalWidth')
      const stats = await page.eval<{ x: number; y: number; size: number; valid: boolean }>(`(() => {
        const crest = document.querySelector(".atlas-crest")
        const icon = crest.querySelector("img")
        const frame = crest.parentElement.getBoundingClientRect()
        const b = crest.getBoundingClientRect()
        const rail = document.querySelector(".mn-row[aria-current=page] img")
        const x = b.x + b.width / 2, y = b.y + b.height / 2
        return { x, y, size: icon.offsetWidth, valid: icon.src === document.querySelector(".atlas-head .logo-tile img").src
          && (!rail || rail.src === icon.src) && b.left >= frame.left && b.right <= frame.right
          && b.top >= frame.top && b.bottom <= frame.bottom && document.documentElement.scrollWidth <= innerWidth
          && document.elementFromPoint(x, y).closest(".atlas-citadel") !== null }
      })()`)
      assert.ok(stats.valid && stats.size >= 14, "The capital flag must display the workspace logo inside the frame at " + width)
      if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/flag-" + width + ".png")
      if (touch) await page.tap(stats)
      else await page.mouseDrag([stats, stats])
      await page.waitFor('!!document.querySelector(".atlas-growth")')
      await page.press("Escape")
      await page.waitFor('!document.querySelector(".atlas-growth")')
      console.log(width + "px: " + stats.size + "px workspace logo on the flag opens the Citadel.")
    }

    let previous = Infinity
    for (let i = 1; i <= levels.length; i++) {
      await page.eval(`location.hash = "w/castle-${i}"`)
      await page.waitFor(`document.querySelector(".atlas-head h1")?.textContent === "castle-${i}" &&
        document.querySelector(".atlas-citadel")?.dataset.citadelStage === "${i}"`)
      const img = i === 1 ? ".sigil image" : "img"
      await page.waitFor(`(() => {
        const rail = document.querySelector('.mn-row[data-god="castle-${i}"] ${img}')
        const crest = document.querySelector(".atlas-crest ${img}")
        return crest && rail && (crest.getAttribute("href") || (crest.naturalWidth && crest.src)) === (rail.getAttribute("href") || rail.src)
      })()`, { label: "Match the Gods list at stage " + i })
      const offset = await page.eval<number>('document.querySelector(".atlas-crest").offsetTop')
      assert.ok(offset >= 0 && offset < previous, "Every upgrade raises the flag while keeping it in frame")
      previous = offset
      if (process.env.SHOTS && (i <= 2 || i === 8)) await page.shot(process.env.SHOTS + "/stage-" + i + ".png")
    }
    console.log("All eight stages match the Gods list including a missing file and a workspace without a logo.")
  })
} finally { await app.close() }
