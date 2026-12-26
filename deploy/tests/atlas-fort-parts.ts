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

// Victorian vampire palette anchors, gold exclusivity, Gothic features, and non-Atlas isolation.
const decorativeGold = ["#ffd878", "#ffe491", "#ffe3ac", "#ffd27b", "#ffd78b", "#ffbd69", "#ffce70"]
for (const [slot, stage, delivered] of [[-1, 1, 0], [-1, 8, 200], [0, 1, 0], [0, 5, 100]] as const) {
  for (const { id: realm } of realmStyles) {
    const svg = pixelFort(slot, stage, "calm", false, false, delivered, fortParts("vampire-" + slot, realm))
    for (const anchor of ["#10090f", "#32101c", "#710f26", "#bb203b"]) {
      assert.ok(svg.includes(`fill="${anchor}"`), `Atlas ${realm} slot ${slot} stage ${stage} missing anchor ${anchor}`)
    }
    for (const gold of decorativeGold) {
      assert.ok(!svg.includes(`fill="${gold}"`), `Decorative gold ${gold} leaked into calm Atlas fort (${realm}, slot ${slot}, stage ${stage})`)
    }
    // Narrow Gothic lancet windows are 1x3 slits in crimson rather than amber blocks.
    assert.ok(/fill="#bb203b" d="[^"]*h1v3h-1Z/.test(svg), `Expected narrow crimson lancet slits in slot ${slot} stage ${stage}`)
    // Tall iron finial extends 1px wide above the crown or flagpole.
    assert.ok(/fill="#10090f" d="[^"]*h1v(4|10)h-1Z/.test(svg), `Expected wrought-iron finial or flagpole in slot ${slot} stage ${stage}`)
  }
  const owner = pixelFort(slot, stage, "you", false, false, delivered, fortParts("vampire-" + slot))
  assert.ok(owner.includes('fill="#ffce70"'), "Owner attention banner must remain gold")
  assert.ok(owner.includes('fill="#bb203b"'), "Owner fort keeps crimson Gothic details")
}
// Non-Atlas previews (gate & menu) retain the original base fort palette without Atlas kit anchors.
const base = pixelFort(-1, 5, "run")
assert.ok(base.includes('fill="#190f21"') && base.includes('fill="#ffbd69"'), "Non-Atlas fort keeps its original appearance")
assert.ok(!base.includes('fill="#10090f"'), "Atlas ink must stay scoped to kit rendering")
console.log("All 672 upgrades keep flags in frame. Four styles preserve outlines and illuminated gates. Gothic palette and gold exclusivity verified.")
