/** Exercise the browser's real canvas sampling, including every mask and growth step.
 * Set ICHOR_WARDROBE_SHOT to a PNG path to save the contact sheet. */
import { strict as assert } from "node:assert"
import { findChromium, withPage } from "../page-kit.ts"

if (!findChromium()) {
  console.log("hero wardrobe: skipped browser checks (Chromium unavailable)")
  process.exit(0)
}

const bundle = await Bun.build({ entrypoints: ["deploy/tests/hero-wardrobe-view.tsx"], target: "browser", minify: true, define: { "process.env.NODE_ENV": '"production"' } })
assert(bundle.success, bundle.logs.join("\n"))
// A blob keeps the entire artwork bundle out of the stack trace on failure.
const source = JSON.stringify(await bundle.outputs[0]!.text())

await withPage(async page => {
  await page.setViewport({ width: 1216, height: 1000 })
  const results = await page.eval<{ sameMask: number; masks: number; forms: number; states: number; angels: number; painted: number; nativeFaces: number }>(`(async () => {
    const url = URL.createObjectURL(new Blob([${source}], { type: "text/javascript" }))
    const { loadAllBeings, loadBeingPack, beingSvg, checkRoleFrames, checkNativeFace } = await import(url)
    URL.revokeObjectURL(url)
    const specs = await loadAllBeings()
    const angels = await checkRoleFrames()
    const nativeFaces = new Set()
    for (const theme of ["dark", "mono", "unlit"]) {
      const svg = beingSvg("sable", 5, "working", { theme, title: "A & B </title><script/>" })
      if (svg.includes("<script") || !svg.includes("A &amp; B &lt;/title>")) throw Error("Portrait title not escaped")
    }
    const paths = svg => svg.slice(svg.indexOf("<path"))
    document.body.style.cssText = "background:#171018; margin:8px; font:14px monospace; color:#f7dbc2"
    const label = title => {
      const h = document.createElement("div")
      h.textContent = title
      h.style.padding = "8px 12px"
      document.body.append(h)
    }
    const add = svg => {
      const img = new Image(72, 72)
      img.style.cssText = "margin:4px; vertical-align:top"
      img.src = "data:image/svg+xml," + encodeURIComponent(svg)
      document.body.append(img)
    }
    label("SABLE   /   Same face and level, different Leaders")
    const outfits = new Set()
    for (let i = 0; i < 15; ++i) {
      const wearer = "leader-" + i
      const svg = beingSvg(1, 5, "working", { wearer, size: 24 })
      if (svg.includes(wearer) || !svg.includes("crispEdges")) throw Error("Invalid portrait")
      if (paths(svg) !== paths(beingSvg("sable", 5, "working", { wearer, size: 72 }))) throw Error("Portrait drift")
      outfits.add(paths(svg))
      add(svg)
    }
    label("HEROES   /   All masks at level 5")
    const forms = new Set()
    const painted = new Set()
    let states = 0
    for (const spec of specs) {
      const face = (await loadBeingPack(spec.pack)).portraits?.[spec.id]
      if (face) {
        if (!face.startsWith("data:image/png;base64,") || !beingSvg(spec).includes(face)) throw Error("Wrong portrait for " + spec.id)
        painted.add(face)
      }
      for (const level of [1, 5, 10, 20]) {
        const svg = beingSvg(spec, level)
        if (!svg.includes("crispEdges") || !svg.includes('viewBox="0 0 128 128"')) throw Error("Missing 128px art for " + spec.id)
        forms.add(paths(svg))
        if (level === 5) {
          const pixels = await checkNativeFace(svg)
          if (nativeFaces.has(pixels)) throw Error("Duplicate face for " + spec.id)
          nativeFaces.add(pixels)
          add(svg)
        }
      }
      states += new Set(["resting", "working", "fighting", "won"].map(s => paths(beingSvg(spec, 1, s)))).size
    }
    await Promise.all([...document.images].map(img => img.decode()))
    return { sameMask: outfits.size, masks: specs.length, forms: forms.size, states, angels, painted: painted.size, nativeFaces: nativeFaces.size }
  })()`)
  if (process.env.ICHOR_WARDROBE_SHOT) await page.shot(process.env.ICHOR_WARDROBE_SHOT, { fullPage: true })
  console.log("Hero wardrobe", results)
  assert.equal(results.sameMask, 15)
  assert(results.masks >= 146)
  assert.equal(results.nativeFaces, results.masks)
  assert.equal(results.forms, results.masks * 4)
  assert.equal(results.states, results.masks * 4)
  assert.equal(results.angels, 3)
  assert(results.painted >= 59)
})
