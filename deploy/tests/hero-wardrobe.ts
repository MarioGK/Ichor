/** Exercise the browser's real canvas sampling, including every mask and growth step.
 * Set ICHOR_WARDROBE_SHOT to a PNG path to save the contact sheet. */
import { strict as assert } from "node:assert"
import { findChromium, withPage } from "../page-kit.ts"

if (!findChromium()) {
  console.log("hero wardrobe: skipped browser checks (Chromium unavailable)")
  process.exit(0)
}

const bundle = await Bun.build({ entrypoints: ["src/web/game/sigil/being.ts"], target: "browser", minify: true })
assert(bundle.success, bundle.logs.join("\n"))
const url = "data:text/javascript;base64," + Buffer.from(await bundle.outputs[0]!.arrayBuffer()).toString("base64")

await withPage(async page => {
  await page.setViewport({ width: 1216, height: 1000 })
  const results = await page.eval<{ sameMask: number; masks: number; forms: number; states: number }>(`(async () => {
    const { loadAllBeings, beingSvg } = await import("${url}")
    const specs = await loadAllBeings()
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
    let states = 0
    for (const spec of specs) {
      for (const level of [1, 5, 10, 20]) {
        const svg = beingSvg(spec, level)
        if (!svg.includes("crispEdges")) throw Error("Missing art for " + spec.id)
        forms.add(paths(svg))
        if (level === 5) add(svg)
      }
      states += new Set(["resting", "working", "fighting", "won"].map(s => paths(beingSvg(spec, 1, s)))).size
    }
    await Promise.all([...document.images].map(img => img.decode()))
    return { sameMask: outfits.size, masks: specs.length, forms: forms.size, states }
  })()`)
  if (process.env.ICHOR_WARDROBE_SHOT) await page.shot(process.env.ICHOR_WARDROBE_SHOT, { fullPage: true })
  console.log("Hero wardrobe", results)
  assert.equal(results.sameMask, 15)
  assert(results.masks >= 146)
  assert.equal(results.forms, results.masks * 4)
  assert.equal(results.states, results.masks * 4)
})
