/** Upgrade architecture stays fixed while palette and quest signals remain independent. */
import assert from "node:assert/strict"
import { fortParts } from "../../src/web/atlas/fort-parts.ts"
import { pixelFort } from "../../src/web/atlas/pixel-fort.ts"
import { realmStyles } from "../../src/web/atlas/growth.ts"

// Fall back cleanly when running against an older checkout before city-parts.ts existed.
const cityParts = await import("../../src/web/atlas/city-parts.ts")
  .then(m => m.cityParts)
  .catch(() => fortParts)
const partsFor = (slot: number, id: string, realm: (typeof realmStyles)[number]["id"] = "original") =>
  slot < 0 ? fortParts(id, realm) : cityParts(id, realm)

const render = (id: string, slot: number, stage: number) =>
  pixelFort(slot, stage, "calm", false, false, 0, partsFor(slot, id))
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
    const kit = partsFor(slot, id)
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
    const styles = realmStyles.map(({ id: realm }) => pixelFort(slot, 5, "run", false, false, 20, partsFor(slot, id, realm)))
    assert.equal(new Set(styles).size, 4, "Each style has its own material")
    assert.equal(new Set(styles.map(svg => svg.replace(/fill="[^"]+"/g, ""))).size, 1, "Style changes preserve architecture")
    const ask = pixelFort(slot, 5, "you", false, false, 20, kit)
    assert.equal(ask.replaceAll("#ffce70", "#70c5fa"), styles[0], "The status can only change the banner")
    assert.equal(pixelFort(slot, 5, "run", true, false, 20, kit), pixelFort(slot, 5, "run", true), "Door lights align with every gate")
  }
}

const pathBounds = (svg: string) => {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  const mark = (x: number, y: number) => {
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y
  }
  for (const [, d] of svg.matchAll(/ d="([^"]+)"/g)) {
    let cx = 0, cy = 0
    for (const [, cmd, raw] of d!.matchAll(/([MLHVmlhvzZ])([^MLHVmlhvzZ]*)/g)) {
      const nums = [...raw!.matchAll(/-?\d+(?:\.\d+)?/g)].map(m => Number(m[0]))
      if (cmd === "M") { cx = nums[0]!; cy = nums[1]!; mark(cx, cy) }
      else if (cmd === "m") { cx += nums[0]!; cy += nums[1]!; mark(cx, cy) }
      else if (cmd === "L") { cx = nums[0]!; cy = nums[1]!; mark(cx, cy) }
      else if (cmd === "l") { cx += nums[0]!; cy += nums[1]!; mark(cx, cy) }
      else if (cmd === "H") { cx = nums[0]!; mark(cx, cy) }
      else if (cmd === "h") { cx += nums[0]!; mark(cx, cy) }
      else if (cmd === "V") { cy = nums[0]!; mark(cx, cy) }
      else if (cmd === "v") { cy += nums[0]!; mark(cx, cy) }
    }
  }
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY }
}

const pathCount = (svg: string) => [...svg.matchAll(/<path /g)].length
const trimSegments = (svg: string, color: string) => {
  let count = 0
  for (const [, d] of svg.matchAll(new RegExp(`fill="${color}" d="([^"]+)"`, "g"))) {
    count += [...d!.matchAll(/M/g)].length
  }
  return count
}

// Original city palette, tiny founding settlement, progressive growth and distinct late upgrades.
const originalCityRoofs = ["#b7395b", "#795b99", "#49749a", "#ae603c", "#427981", "#a55281"]
for (const slot of [0, 1]) {
  const id = "founder-" + slot
  const kit = cityParts(id)
  assert.ok(originalCityRoofs.includes(kit.roof), "City roof uses original material palette")
  assert.ok(originalCityRoofs.includes(kit.wing), "City wing uses original material palette")

  const early = [
    [1, 0],
    [2, 2],
    [3, 5],
    [4, 10],
    [5, 20],
  ] as const
  const earlySvgs = early.map(([stage, delivered]) => pixelFort(slot, stage, "calm", false, false, delivered, kit))
  assert.equal(
    earlySvgs[0],
    pixelFort(slot, 1, "calm", false, false, 0, cityParts(id)),
    "City growth rendering is deterministic",
  )

  for (const svg of earlySvgs) {
    assert.ok(svg.includes('fill="#190f21"'), "City retains original ink outline")
    assert.ok(svg.includes('fill="#ffbd69"'), "City retains original warm windows")
    assert.ok(!svg.includes('fill="#10090f"'), "City must not use Gothic Citadel ink")
    assert.ok(!svg.includes('fill="#710f26"'), "City must not use Gothic Citadel stone")
  }

  const birth = pathBounds(earlySvgs[0]!)
  const yard = pathBounds(earlySvgs[1]!)
  const mature = pathBounds(earlySvgs[4]!)
  assert.ok(!earlySvgs[0]!.includes("M5 64h54v7H5z"), "New city must not start with the full foundation")
  assert.ok(birth.width <= 30 && birth.height <= 40, `New city must start small (got ${birth.width}x${birth.height})`)
  assert.ok(birth.width < yard.width && yard.width < mature.width, "City footprint widens across early milestones")

  for (let i = 1; i < earlySvgs.length; i++) {
    const prev = pathBounds(earlySvgs[i - 1]!)
    const next = pathBounds(earlySvgs[i]!)
    assert.ok(next.minY < prev.minY, `Milestone ${early[i]![1]} must grow taller than ${early[i - 1]![1]}`)
    assert.ok(pathCount(earlySvgs[i]!) > pathCount(earlySvgs[i - 1]!), `Milestone ${early[i]![1]} must add structure over ${early[i - 1]![1]}`)
  }

  const at20 = earlySvgs[4]!
  const at40 = pixelFort(slot, 5, "calm", false, false, 40, kit)
  const at60 = pixelFort(slot, 5, "calm", false, false, 60, kit)
  const at80 = pixelFort(slot, 5, "calm", false, false, 80, kit)
  const at100 = pixelFort(slot, 5, "calm", false, false, 100, kit)
  assert.equal(new Set([at20, at40, at60, at80, at100]).size, 5, "Mature and late milestones stay visually distinct")
  assert.ok(!at20.includes('fill="#ffd878"') && at40.includes('fill="#ffd878"'), "40 deliveries earns gold trim")
  assert.ok(trimSegments(at60, "#ffd878") > trimSegments(at40, "#ffd878"), "60 deliveries adds cornice trim bands")
  assert.ok(!at60.includes('fill="#ffe491"') && at80.includes('fill="#ffe491"'), "80 deliveries earns gilded roof edges")
  assert.ok(!at80.includes('fill="#975032"') && at100.includes('fill="#975032"'), "100 deliveries adds curtain-wall bastions")
}

// Victorian vampire palette anchors, gold exclusivity, Gothic features on the Citadel, and non-Atlas isolation.
const decorativeGold = ["#ffd878", "#ffe491", "#ffe3ac", "#ffd27b", "#ffd78b", "#ffbd69", "#ffce70"]
for (const [slot, stage, delivered] of [[-1, 1, 0], [-1, 8, 200]] as const) {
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
console.log("All 672 upgrades keep flags in frame. Cities use original parts and grow from tiny settlements. Gothic Citadel palette and gold exclusivity verified.")
