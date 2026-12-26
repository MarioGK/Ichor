/** Exercise the seventh city and the compact zoom bar on the real page. */
import assert from "node:assert/strict"
import { resolve } from "node:path"
import { HORIZON, SUN_HEIGHT, SUN_RADIUS } from "../../src/web/atlas/sky.ts"
import { madeUpWorld } from "../made-up-worlds.ts"
import { findChromium, startIchor, withPage } from "../page-kit.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  if (process.env.ICHOR_PROOF) throw new Error("Atlas sky proof requires Chromium")
  console.log("Atlas sky skipped (Chromium unavailable).")
  process.exit(0)
}
// The proof runner only prepares locked projects. The page bundle needs local dependencies.
const root = resolve(import.meta.dir, "../..")
if (process.env.ICHOR_PROOF && !await Bun.file(resolve(root, "node_modules/react/package.json")).exists()) {
  const install = Bun.spawnSync([process.execPath, "install", "--ignore-scripts", "--no-save"], {
    cwd: root, stdout: "inherit", stderr: "inherit",
  })
  assert.equal(install.exitCode, 0, "Could not prepare Atlas page dependencies")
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
        covered: string[], bar: [number, number, number, number], targets: boolean, pins: number, sun: boolean,
        river: { y: number, peakX: number, peak: [number, number, number], bank: [number, number, number], contrast: number, redPixels: number, blueWater: number }[]
      }>(`(() => {
        const stage = document.querySelector(".atlas-stage").getBoundingClientRect()
        const bar = document.querySelector(".atlas-controls")
        const r = bar.getBoundingClientRect()
        const canvas = document.querySelector(".atlas-realm")
        const ctx = canvas.getContext("2d")
        const sky = canvas.getBoundingClientRect()
        const home = Number(canvas.dataset.homeHeight)
        const originalHeight = home * sky.height / canvas.height
        const x = sky.left + sky.width / 2, y = sky.top + originalHeight * ${HORIZON * SUN_HEIGHT}
        const radius = originalHeight * ${HORIZON * SUN_RADIUS}
        const [red, green] = ctx.getImageData(canvas.width / 2, home * ${HORIZON * SUN_HEIGHT}, 1, 1).data
        const homeW = Math.round(canvas.width * (home / canvas.height))
        const mid = canvas.width / 2
        const sampleRows = [
          Math.round(home * 0.45),
          Math.round(home * 0.58),
          Math.round(home * 0.72),
          Math.round(home + (canvas.height - home) * 0.45),
        ]
        const river = sampleRows.map(rawY => {
          const row = Math.max(0, Math.min(canvas.height - 1, rawY))
          const est = Math.round(mid + Math.sin((row - home * 0.42) / 23) * homeW * 0.08 + Math.sin(row / 14) * homeW * 0.045)
          const bankW = Math.round(4 + 10 * row / canvas.height + 4 * Math.sin(row / 11))
          const scan = Math.max(bankW + 14, 28)
          const left = Math.max(0, est - scan)
          const right = Math.min(canvas.width - 1, est + scan)
          const data = ctx.getImageData(left, row, right - left + 1, 1).data
          let peak = { r: 0, g: 0, b: 0, score: -999, i: 0 }
          let darkBank = { r: 255, g: 255, b: 255, lum: 999 }
          let blueWater = 0
          let redPixels = 0
          for (let i = 0; i < data.length; i += 4) {
            const pr = data[i], pg = data[i + 1], pb = data[i + 2]
            const score = pr - Math.max(pg, pb)
            if (score > peak.score) peak = { r: pr, g: pg, b: pb, score, i: i / 4 }
            if (pr >= 90 && pr > pg * 1.8 && pr > pb * 1.5) redPixels++
            if (pb > pr + 8 && pb > 45) blueWater++
            const lum = pr + pg + pb
            if (lum < darkBank.lum) darkBank = { r: pr, g: pg, b: pb, lum }
          }
          return {
            y: row,
            peakX: left + peak.i,
            peak: [peak.r, peak.g, peak.b],
            bank: [darkBank.r, darkBank.g, darkBank.b],
            contrast: peak.r - darkBank.r,
            redPixels,
            blueWater,
          }
        })
        const pins = [...document.querySelectorAll("button[data-pin]")]
        const covered = pins.filter(el => [el, el.querySelector("img")].some(part => {
          const b = part.getBoundingClientRect()
          return Math.hypot(Math.max(b.left-x, 0, x-b.right), Math.max(b.top-y, 0, y-b.bottom)) < radius + 3
        })).map(el => el.dataset.place)
        return { covered, pins: pins.length, sun: red > 225 && green > 115, river,
          bar: [r.width, r.height, stage.right-r.right, stage.bottom-r.bottom],
          targets: bar.children.length === 3 && [...bar.children].every(el => el.offsetWidth >= 44 && el.offsetHeight >= 44) }
      })()`)
      console.log(width, JSON.stringify(result))
      if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/sky-" + width + ".png")
      if (width >= 390) assert.equal(result.pins, 8, "Keep seven cities and the Citadel on the landscape")
      assert.deepEqual(result.covered, [], "Buildings and labels must clear the sun")
      assert.equal(result.sun, result.pins > 0, "Show the sunset on the landscape and only ground under the dense grid")
      for (const sample of result.river) {
        const [pr, pg, pb] = sample.peak
        assert.ok(pr >= 140 && pr > pg * 1.7 && pr > pb * 1.5, `River bend at y=${sample.y} must show crimson blood current (${sample.peak})`)
        assert.ok(sample.redPixels >= 4, `River bend at y=${sample.y} must have red-dominant blood width (${sample.redPixels}px)`)
        assert.equal(sample.blueWater, 0, `River bend at y=${sample.y} must not contain blue water pixels`)
        assert.ok(sample.bank[0] <= 42 && sample.contrast >= 100, `River bend at y=${sample.y} must show dark bank contrast (${sample.bank} vs ${sample.peak})`)
      }
      const riverXs = result.river.map(s => s.peakX)
      assert.ok(Math.max(...riverXs) - Math.min(...riverXs) >= 8, `Sampled river bends must follow distinct curves (${riverXs})`)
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
