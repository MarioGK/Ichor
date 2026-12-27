/** Exercise the seventh city and the compact zoom bar on the real page. */
import assert from "node:assert/strict"
import { resolve } from "node:path"
import { HORIZON, SUN_HEIGHT, SUN_RADIUS } from "../../src/web/atlas/sky.ts"
import { riverShape } from "../../src/web/atlas/river-field.ts"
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
      const meta = await page.eval<{
        covered: string[], bar: [number, number, number, number], targets: boolean, pins: number, sun: boolean,
        canvas: { w: number, h: number, homeW: number, homeH: number }
      }>(`(() => {
        const stage = document.querySelector(".atlas-stage").getBoundingClientRect()
        const bar = document.querySelector(".atlas-controls")
        const r = bar.getBoundingClientRect()
        const canvas = document.querySelector(".atlas-realm")
        const ctx = canvas.getContext("2d")
        const sky = canvas.getBoundingClientRect()
        const home = Number(canvas.dataset.homeHeight)
        const homeW = Number(canvas.dataset.homeWidth) || Math.round(canvas.width * (home / canvas.height))
        const originalHeight = home * sky.height / canvas.height
        const x = sky.left + sky.width / 2, y = sky.top + originalHeight * ${HORIZON * SUN_HEIGHT}
        const radius = originalHeight * ${HORIZON * SUN_RADIUS}
        const [red, green] = ctx.getImageData(canvas.width / 2, home * ${HORIZON * SUN_HEIGHT}, 1, 1).data
        const pins = [...document.querySelectorAll("button[data-pin]")]
        const covered = pins.filter(el => [el, el.querySelector("img")].some(part => {
          const b = part.getBoundingClientRect()
          return Math.hypot(Math.max(b.left-x, 0, x-b.right), Math.max(b.top-y, 0, y-b.bottom)) < radius + 3
        })).map(el => el.dataset.place)
        return { covered, pins: pins.length, sun: red > 225 && green > 115,
          canvas: { w: canvas.width, h: canvas.height, homeW, homeH: home },
          bar: [r.width, r.height, stage.right-r.right, stage.bottom-r.bottom],
          targets: bar.children.length === 3 && [...bar.children].every(el => el.offsetWidth >= 44 && el.offsetHeight >= 44) }
      })()`)
      const shape = riverShape(meta.canvas, meta.pins > 0)
      const sampleRows = [
        Math.round(meta.canvas.homeH * 0.45),
        Math.round(meta.canvas.homeH * 0.58),
        Math.round(meta.canvas.homeH * 0.72),
        Math.round(meta.canvas.homeH + (meta.canvas.h - meta.canvas.homeH) * 0.45),
      ].map(rawY => {
        const y = Math.max(shape.base, Math.min(meta.canvas.h - 1, rawY))
        const span = shape.rows[y]
        assert.ok(span && span.length > 0, `Shared riverSpan missing at y=${y} for ${width}x${height}`)
        return { y, span }
      })
      const bandStart = Math.max(shape.base, Math.min(meta.canvas.h - 16, Math.round(meta.canvas.homeH * 0.56)))
      const bandRows = Array.from({ length: 16 }, (_, i) => {
        const y = bandStart + i
        const span = shape.rows[y]
        assert.ok(span && span.length > 0, `Shared riverSpan missing in continuity band at y=${y} for ${width}x${height}`)
        return { y, span }
      })
      const riverSamples = await page.eval<{
        river: {
          y: number, spanLength: number, spanCenter: number, peakX: number,
          peak: [number, number, number], bank: [number, number, number],
          contrast: number, redPixels: number, blueWater: number
        }[],
        band: { y: number, currentXs: number[] }[],
      }>(`(() => {
        const canvas = document.querySelector(".atlas-realm")
        const ctx = canvas.getContext("2d")
        const isCurrent = (r, g, b) => r >= 140 && r > g * 1.7 && r > b * 1.5
        const river = ${JSON.stringify(sampleRows)}.map(({ y, span }) => {
          const end = span.start + span.length
          const left = Math.max(0, span.start - 5)
          const right = Math.min(canvas.width, end + 5)
          const data = ctx.getImageData(left, y, right - left, 1).data
          let peak = { r: 0, g: 0, b: 0, score: -999, x: span.start }
          let darkBank = { r: 255, g: 255, b: 255, lum: 999 }
          let blueWater = 0
          let redPixels = 0
          for (let x = left; x < right; x++) {
            const idx = (x - left) * 4
            const pr = data[idx], pg = data[idx + 1], pb = data[idx + 2]
            if (x >= span.start && x < end) {
              const score = pr - Math.max(pg, pb)
              if (score > peak.score) peak = { r: pr, g: pg, b: pb, score, x }
              if (pr >= 90 && pr > pg * 1.8 && pr > pb * 1.5) redPixels++
              if (pb > pr + 8 && pb > 45) blueWater++
            } else {
              const lum = pr + pg + pb
              if (lum < darkBank.lum) darkBank = { r: pr, g: pg, b: pb, lum }
            }
          }
          return {
            y,
            spanLength: span.length,
            spanCenter: span.start + span.length / 2,
            peakX: peak.x,
            peak: [peak.r, peak.g, peak.b],
            bank: [darkBank.r, darkBank.g, darkBank.b],
            contrast: peak.r - darkBank.r,
            redPixels,
            blueWater,
          }
        })
        const band = ${JSON.stringify(bandRows)}.map(({ y, span }) => {
          const left = Math.max(0, span.start)
          const right = Math.min(canvas.width, span.start + span.length)
          const data = ctx.getImageData(left, y, right - left, 1).data
          const currentXs = []
          for (let x = left; x < right; x++) {
            const idx = (x - left) * 4
            if (isCurrent(data[idx], data[idx + 1], data[idx + 2])) currentXs.push(x)
          }
          return { y, currentXs }
        })
        return { river, band }
      })()`)
      const result = { ...meta, ...riverSamples }
      console.log(width, JSON.stringify(result))
      if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/sky-" + width + ".png")
      if (width >= 390) assert.equal(result.pins, 8, "Keep seven cities and the Citadel on the landscape")
      assert.deepEqual(result.covered, [], "Buildings and labels must clear the sun")
      assert.equal(result.sun, result.pins > 0, "Show the sunset on the landscape and only ground under the dense grid")
      for (const sample of result.river) {
        const [pr, pg, pb] = sample.peak
        assert.ok(pr >= 140 && pr > pg * 1.7 && pr > pb * 1.5, `River bend at y=${sample.y} must show crimson blood current (${sample.peak})`)
        const minRed = Math.max(4, Math.floor(sample.spanLength * 0.45))
        assert.ok(sample.redPixels >= minRed, `River bend at y=${sample.y} must have substantial crimson body width (${sample.redPixels}/${sample.spanLength}px, need >= ${minRed})`)
        assert.equal(sample.blueWater, 0, `River bend at y=${sample.y} must not contain blue water pixels`)
        // A tinted lip can cover the ink. Use the same RGB sum as the bank search (frost 103, ember 103).
        const [br, bg, bb] = sample.bank
        assert.ok(br + bg + bb <= 108 && sample.contrast >= 100, `River bend at y=${sample.y} must show dark bank contrast (${sample.bank} vs ${sample.peak})`)
      }
      const riverXs = result.river.map(s => s.peakX)
      const spanCenters = result.river.map(s => s.spanCenter)
      assert.ok(Math.max(...riverXs) - Math.min(...riverXs) >= 8, `Sampled river bends must follow distinct curves (${riverXs})`)
      assert.ok(Math.max(...spanCenters) - Math.min(...spanCenters) >= 8, `Shared river span centers must follow distinct bends (${spanCenters})`)
      for (let i = 0; i < result.band.length; i++) {
        const row = result.band[i]!
        assert.ok(row.currentXs.length > 0, `River current missing at y=${row.y}`)
        if (i > 0) {
          const prev = result.band[i - 1]!
          let minGap = Infinity
          for (const cx of row.currentXs) {
            for (const px of prev.currentXs) {
              const gap = Math.abs(cx - px)
              if (gap < minGap) minGap = gap
            }
          }
          assert.ok(minGap <= 2, `River current must stay continuous between y=${prev.y} and y=${row.y} (gap=${minGap}px)`)
        }
      }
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
      const expanded = await page.waitFor<{ratio: number, links: number, full: boolean}>(`(() => {
        const stage = document.querySelector("dialog[open] .atlas-stage").getBoundingClientRect()
        const land = document.querySelector(".atlas-realm").getBoundingClientRect()
        const ratio = land.width * land.height / (stage.width * stage.height)
        return ratio >= 4 && { ratio,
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
      if (width === 1440) {
        // On a wide, short map the tributaries reach the crags along the skyline.
        await page.setViewport({ width, height: 410 })
        const size = await page.waitFor<typeof meta.canvas & { sky: boolean }>(`(() => {
          const c = document.querySelector("dialog .atlas-realm")
          return c.width > 3 * c.height && { w: c.width, h: c.height, homeW: +c.dataset.homeWidth,
            homeH: +c.dataset.homeHeight, sky: !!document.querySelector("dialog [data-pin]") }
        })()`)
        const columns = riverShape(size, size.sky)
          .branches.flatMap(branch => branch.flatMap(({ start, length }, x) => [[x, start, length]]))
        assert.ok(columns.length > 0)
        const blocked = await page.eval<number[]>(`(() => {
          const c = document.querySelector("dialog .atlas-realm")
          const pixels = c.getContext("2d").getImageData(0, 0, c.width, c.height).data
          return ${JSON.stringify(columns)}.flatMap(([x, start, length]) => {
            for (let y = start; y < start + length; y++) if (pixels[(y * c.width + x) * 4] >= 90) return []
            return [x]
          })
        })()`)
        if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/territory-wide.png")
        console.log("Wide map tributaries", columns.length, "columns,", blocked.length, "blocked")
        assert.deepEqual(blocked, [], "Crags must not hide a tributary")
      }
      if (width === 1280) {
        // Closing before the next animation frame must preserve the requested reset.
        await page.eval(`document.querySelector('button[aria-label="Whole world"]').click()
          document.querySelector('button[aria-label="Exit full map"]').click()`)
      } else {
        await activate("Whole world")
        if (width < 760) await activate("Exit full map")
        else await page.press("Escape")
      }
      await page.waitFor('!document.querySelector("dialog[open]") && !!document.querySelector(".atlas-size")')
    }
  })
} finally {
  await app.close()
}
