/** Delivery milestones should visibly change a fort without losing a flag at the edge. */
import assert from "node:assert/strict"
import { pixelFort } from "../../src/web/atlas/pixel-fort.ts"
import { citadelStageFor } from "../../src/web/game/world.tsx"

function stages(slot: number, milestones: number[]) {
  const art = new Set<string>()
  for (const [i, delivered] of milestones.entries()) {
    const stage = slot < 0 ? citadelStageFor(delivered) : Math.min(5, i + 1)
    const svg = pixelFort(slot, stage, "calm", false, false, delivered)
    assert.ok(!art.has(svg), `Artwork did not change at ${delivered} deliveries for slot ${slot}`)
    art.add(svg)
    const top = Number(svg.match(/viewBox="0 (\d+) /)?.[1])
    const flags = [...svg.matchAll(/fill="#ed3550" d="([^"]+)"/g)]
    assert.ok(flags.length, "Missing flag")
    for (const [, path] of flags) {
      for (const [, x, y, width] of path!.matchAll(/M(-?\d+) (-?\d+)h(\d+)/g)) {
        assert.ok(Number(y) > top && Number(x) > 0 && Number(x) + Number(width) < 64,
          `Flag outside the frame at ${delivered} deliveries in slot ${slot}`)
      }
    }
  }
}
stages(-1, [0, 1, 2, 4, 6, 10, 16, 25, 50, 100, 150, 200])
for (let slot = 0; slot < 10; slot++) stages(slot, [0, 2, 5, 10, 20, 40, 60, 80, 100])
console.log("Twelve Citadel and nine city milestones have distinct artwork with flags inside the frame.")
