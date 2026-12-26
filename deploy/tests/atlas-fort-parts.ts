/** Upgrade architecture stays fixed while palette and quest signals remain independent. */
import assert from "node:assert/strict"
import { fortParts } from "../../src/web/atlas/fort-parts.ts"
import { pixelFort } from "../../src/web/atlas/pixel-fort.ts"
import { realmStyles } from "../../src/web/atlas/growth.ts"

const render = (id: string, slot: number, stage: number) =>
  pixelFort(slot, stage, "calm", false, false, 0, fortParts(id))
for (const [slot, stage] of [[-1,1], [-1,8], [0,1], [0,5]] as const) {
  const variants = new Set<string>()
  for (let i = 0; i < 128; i++) {
    const id = "realm-" + i
    const svg = render(id, slot, stage)
    assert.equal(svg, render(id, slot, stage))
    variants.add(svg)
  }
  console.log(`slot ${slot} stage ${stage}: ${variants.size}/128 distinct forts`)
  assert.ok(variants.size >= 106, "Fort appearance must vary between workspaces in the same slot")
}

for (const [slot, stages] of [[-1, [0, 1, 2, 4, 6, 10, 16, 25, 50, 100, 150, 200]], [0, [0, 2, 5, 10, 20, 40, 60, 80, 100]]] as const) {
  const top = slot < 0 ? 0 : 10
  for (let i = 0; i < 32; i++) {
    const id = "site-" + i
    const kit = fortParts(id)
    const seen = new Set<string>()
    for (const [n, delivered] of stages.entries()) {
      const stage = Math.min(n+1, slot < 0 ? 8 : 5)
      const svg = pixelFort(slot, stage, "calm", false, false, delivered, kit)
      assert.match(svg, new RegExp(`viewBox="0 ${top} 64 ${76 - top}"`))
      assert.ok(svg.includes(kit.roof), "Retain the same material through every upgrade")
      assert.ok(!seen.has(svg), "A piece obscured a delivery upgrade")
      seen.add(svg)
      const flags = [...svg.matchAll(/fill="#ed3550" d="([^"]+)"/g)]
      assert.ok(flags.length)
      for (const [, path] of flags) {
        for (const [, x, y, w, h] of path!.matchAll(/M(-?\d+) (-?\d+)h(\d+)v(\d+)/g)) {
          assert.ok(Number(x) > 0 && Number(y) > top && Number(x) + Number(w) < 64 && Number(y) + Number(h) < 76)
        }
      }
    }
    const styles = realmStyles.map(({ id: realm }) => pixelFort(slot, 5, "run", false, false, 20, fortParts(id, realm)))
    assert.equal(new Set(styles).size, 4, "Each style has its own material")
    assert.equal(new Set(styles.map(svg => svg.replace(/fill="[^"]+"/g, ""))).size, 1, "Style changes preserve architecture")
    const ask = pixelFort(slot, 5, "you", false, false, 20, kit)
    assert.equal(ask.replaceAll("#ffce70", "#70c5fa"), styles[0], "The status can only change the banner")
    assert.equal(pixelFort(slot, 5, "run", true, false, 20, kit), pixelFort(slot, 5, "run", true), "Door lights align with every gate")
  }
}
console.log("All 672 upgrades keep flags in frame. Four styles preserve outlines and illuminated gates.")
