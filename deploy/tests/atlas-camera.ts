/**
 * Pure unit tests (no browser) for src/web/atlas/camera.ts:
 * - limits() always holds 0 < min <= fit.z <= max, with min < fit.z when world exceeds view at fit.z
 * - zoomAt() keeps the world point under (px, py) fixed across zoom-in, zoom-out and round trips
 * - clampCamera() keeps zoom within limits, allows panning half a screen beyond the world, and never loses the world
 * - showBox() moves only when needed, applies the smallest shift into sight, and is idempotent
 */
import { readFileSync } from "node:fs"
import {
  clampCamera,
  limits,
  showBox,
  ZOOM_STEP,
  zoomAt,
  type Camera,
  type Size,
} from "../../src/web/atlas/camera.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function near(a: number, b: number, eps = 1e-6): boolean {
  return Math.abs(a - b) <= eps
}

// 1. ZOOM_STEP
need(ZOOM_STEP === 1.5, `Expected ZOOM_STEP === 1.5, got ${ZOOM_STEP}`)

// 2. limits(): min <= fit.z <= max, with optional world/view lowering min when whole world exceeds screen
const limitFits: Camera[] = [
  { x: 0, y: 0, z: 0.25 },
  { x: 100, y: 50, z: 0.5 },
  { x: 0, y: 0, z: 1 },
  { x: -40, y: 20, z: 1.75 },
]
for (const fit of limitFits) {
  const b = limits(fit)
  need(b.min > 0 && b.min <= fit.z && fit.z <= b.max, `limits(${fit.z}) failed ordering: ${JSON.stringify(b)}`)
  need(near(b.min, fit.z), `limits(${fit.z}) without world/view should have min === fit.z, got ${b.min}`)
  need(near(b.max, fit.z * 3), `limits(${fit.z}) max should be 3x fit.z, got ${b.max}`)
}

// When whole world fits inside view at fit.z, min stays fit.z
{
  const fit: Camera = { x: 20, y: 20, z: 0.4 }
  const world: Size = { width: 800, height: 800 }
  const view: Size = { width: 400, height: 400 }
  const b = limits(fit, world, view)
  need(b.min <= fit.z && fit.z <= b.max, `limits(fit, smallWorld, view) ordering failed: ${JSON.stringify(b)}`)
  need(near(b.min, fit.z), `min should remain fit.z when world fits at fit.z, got ${b.min}`)
  need(near(b.max, fit.z * 3), `max should remain 3*fit.z, got ${b.max}`)
}

// When whole world is larger than view at fit.z, min drops so whole world can fit
{
  const fit: Camera = { x: -100, y: -100, z: 0.8 }
  const world: Size = { width: 2000, height: 1500 }
  const view: Size = { width: 400, height: 440 }
  const b = limits(fit, world, view)
  need(b.min > 0 && b.min < fit.z && fit.z <= b.max, `min should be < fit.z when world exceeds view: ${JSON.stringify(b)}`)
  need(world.width * b.min <= view.width + 1e-6 && world.height * b.min <= view.height + 1e-6,
    `world at min zoom must fit view: ${world.width * b.min}x${world.height * b.min} vs ${view.width}x${view.height}`)
  need(near(b.max, fit.z * 3), `max should still be 3*fit.z, got ${b.max}`)
}

// 3. zoomAt(): world point under (px, py) stays fixed
const zoomCases: { c: Camera; z2: number; px: number; py: number }[] = [
  { c: { x: 0, y: 0, z: 1 }, z2: 1.5, px: 200, py: 250 },
  { c: { x: -120, y: 80, z: 0.6 }, z2: 1.8, px: 35, py: 410 },
  { c: { x: 45, y: -230, z: 2.2 }, z2: 0.5, px: 390, py: 0 },
  { c: { x: 140, y: 95, z: 0.35 }, z2: 0.35 * ZOOM_STEP, px: 195, py: 220 },
  { c: { x: -500, y: -300, z: 1.2 }, z2: 0.4, px: 0, py: 0 },
]
for (const tc of zoomCases) {
  const wx = (tc.px - tc.c.x) / tc.c.z
  const wy = (tc.py - tc.c.y) / tc.c.z
  const after = zoomAt(tc.c, tc.z2, tc.px, tc.py)
  need(near(after.z, tc.z2), `zoomAt did not set z=${tc.z2}, got ${after.z}`)
  const sx = wx * after.z + after.x
  const sy = wy * after.z + after.y
  need(near(sx, tc.px) && near(sy, tc.py),
    `zoomAt drifted focal point (${tc.px},${tc.py}) -> (${sx},${sy}) for ${JSON.stringify(tc)}`)
  // Round-trip back to original z
  const back = zoomAt(after, tc.c.z, tc.px, tc.py)
  need(near(back.x, tc.c.x) && near(back.y, tc.c.y) && near(back.z, tc.c.z),
    `zoomAt round-trip failed: ${JSON.stringify(tc.c)} -> ${JSON.stringify(back)}`)
}
// Identity when z unchanged
{
  const c: Camera = { x: 12, y: -34, z: 0.75 }
  const same = zoomAt(c, c.z, 180, 210)
  need(same.x === c.x && same.y === c.y && same.z === c.z, "zoomAt with identical z must leave camera unchanged")
}

// 4. clampCamera(): never loses the world, clamps zoom, allows panning a little at fit, idempotent
const clampScenarios: { world: Size; view: Size; fit: Camera }[] = [
  { world: { width: 1200, height: 1000 }, view: { width: 360, height: 414 }, fit: { x: 0, y: 57, z: 0.3 } },
  { world: { width: 2400, height: 2200 }, view: { width: 390, height: 440 }, fit: { x: 0, y: 41.25, z: 0.1625 } },
  { world: { width: 600, height: 500 }, view: { width: 788, height: 720 }, fit: { x: 94, y: 110, z: 1 } },
  { world: { width: 1600, height: 1200 }, view: { width: 1440, height: 900 }, fit: { x: 120, y: 0, z: 0.75 } },
]
const wildCams: Camera[] = [
  { x: -100_000, y: -100_000, z: 0.001 },
  { x: 100_000, y: 100_000, z: 100 },
  { x: -50_000, y: 50_000, z: 0.5 },
  { x: 50_000, y: -50_000, z: 2.5 },
  { x: 0, y: 0, z: 1 },
]

for (const sc of clampScenarios) {
  const { min, max } = limits(sc.fit, sc.world, sc.view)

  // Fit itself stays intact
  const fitClamped = clampCamera(sc.fit, sc.fit, sc.world, sc.view)
  need(near(fitClamped.x, sc.fit.x) && near(fitClamped.y, sc.fit.y) && near(fitClamped.z, sc.fit.z),
    `clampCamera altered fit: ${JSON.stringify(sc.fit)} -> ${JSON.stringify(fitClamped)}`)

  // One can always move a little at fit zoom (half-screen land margin)
  const nudged = clampCamera({ x: sc.fit.x + 40, y: sc.fit.y - 40, z: sc.fit.z }, sc.fit, sc.world, sc.view)
  need(near(nudged.x, sc.fit.x + 40) && near(nudged.y, sc.fit.y - 40),
    `Expected free ±40px pan at fit zoom, got ${JSON.stringify(nudged)} from ${JSON.stringify(sc.fit)}`)

  for (const wild of wildCams) {
    const out = clampCamera(wild, sc.fit, sc.world, sc.view)
    need(out.z >= min - 1e-9 && out.z <= max + 1e-9, `clamped z=${out.z} outside [${min}, ${max}]`)

    // Projected world rectangle [left, right] x [top, bottom] MUST still overlap screen (and contain screen midpoint)
    const left = out.x
    const right = out.x + sc.world.width * out.z
    const top = out.y
    const bottom = out.y + sc.world.height * out.z
    need(left <= sc.view.width * 0.5 + 1e-6 && right >= sc.view.width * 0.5 - 1e-6,
      `world lost horizontally: [${left}, ${right}] in view width ${sc.view.width}`)
    need(top <= sc.view.height * 0.5 + 1e-6 && bottom >= sc.view.height * 0.5 - 1e-6,
      `world lost vertically: [${top}, ${bottom}] in view height ${sc.view.height}`)

    // Idempotent
    const again = clampCamera(out, sc.fit, sc.world, sc.view)
    need(near(again.x, out.x) && near(again.y, out.y) && near(again.z, out.z),
      `clampCamera not idempotent: ${JSON.stringify(out)} -> ${JSON.stringify(again)}`)
  }
}

// 5. showBox(): unchanged when visible, minimal shift when off-screen, idempotent
{
  const view: Size = { width: 400, height: 300 }
  const pad = 20

  // Already in sight -> exact same camera
  const c0: Camera = { x: 10, y: -15, z: 1 }
  const visible = { x: 60, y: 60, w: 100, h: 50 }
  const r0 = showBox(c0, visible, view, pad)
  need(r0.x === c0.x && r0.y === c0.y && r0.z === c0.z, `showBox moved an already visible box: ${JSON.stringify(r0)}`)

  // Off the right edge only -> shifts left by exact minimum, y & z untouched
  const offRight = { x: 340, y: 80, w: 100, h: 50 } // screen x: [350, 450], needs right=380 => dx=-70
  const rRight = showBox(c0, offRight, view, pad)
  need(near(rRight.x, c0.x - 70) && rRight.y === c0.y && rRight.z === c0.z,
    `showBox off-right expected dx=-70, got ${JSON.stringify(rRight)}`)
  need(showBox(rRight, offRight, view, pad) === rRight, "showBox must be unchanged after bringing box into sight")

  // Off the left edge only -> shifts right by exact minimum
  const offLeft = { x: -40, y: 80, w: 80, h: 50 } // screen x: [-30, 50], needs left=20 => dx=+50
  const rLeft = showBox(c0, offLeft, view, pad)
  need(near(rLeft.x, c0.x + 50) && rLeft.y === c0.y && rLeft.z === c0.z,
    `showBox off-left expected dx=+50, got ${JSON.stringify(rLeft)}`)

  // Off top and right with z = 1.5
  const cz: Camera = { x: 0, y: 0, z: 1.5 }
  const offDiag = { x: 250, y: -10, w: 60, h: 40 }
  // screen x: [375, 465] -> needs right=380 => dx=-85
  // screen y: [-15, 45]  -> needs top=20   => dy=+35
  const rDiag = showBox(cz, offDiag, view, pad)
  need(near(rDiag.x, -85) && near(rDiag.y, 35) && rDiag.z === cz.z,
    `showBox diagonal scaled expected (-85, 35, 1.5), got ${JSON.stringify(rDiag)}`)
  const rDiag2 = showBox(rDiag, offDiag, view, pad)
  need(rDiag2.x === rDiag.x && rDiag2.y === rDiag.y && rDiag2.z === rDiag.z,
    "showBox diagonal must be idempotent")

  // Box larger than padded viewport centers without NaN
  const huge = { x: 500, y: 500, w: 600, h: 400 }
  const rHuge = showBox(c0, huge, view, pad)
  need(Number.isFinite(rHuge.x) && Number.isFinite(rHuge.y), "showBox on huge box must stay finite")
}

// 6. Hygiene: no data-quest, no judge copy, no external library in src/web/atlas/camera.ts
const camSrc = readFileSync(new URL("../../src/web/atlas/camera.ts", import.meta.url), "utf8")
need(!camSrc.includes("data-quest"), "src/web/atlas/camera.ts must never mention data-quest")
need(!/\bjudge\b/i.test(camSrc), "src/web/atlas/camera.ts must never use the word judge")

console.log(
  `All atlas-camera tests passed (ZOOM_STEP=${ZOOM_STEP}, limits=${limitFits.length + 2}, zoomAt=${zoomCases.length + 1}, clamp=${clampScenarios.length * wildCams.length}, showBox=6).`,
)
