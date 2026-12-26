import { CONTROLS_H, type Box, type WorldLayout } from "./cities.ts"
import { skyline } from "./sky.ts"

/** Adjacent gates around the Citadel form a belt, leaving the radial roads for parties. */
export function tradeRoads(layout: WorldLayout): string[] {
  const { cities, citadel, width, height } = layout
  // The dense list already has its own shared roads in the gutters.
  if (cities.length < 2 || citadel.art.y >= 0) return []
  const cx = citadel.box.x + citadel.box.w / 2, cy = citadel.box.y - citadel.art.h / 4
  const { ground, sun } = skyline(width, height + CONTROLS_H)
  const blocked: Box[] = [sun]
  for (const { box, art } of [citadel, ...cities]) {
    blocked.push(box, { ...art, x: box.x + art.x, y: box.y + art.y })
  }
  const gates = cities.map(({ box, art }) => {
    const x = box.x + box.w / 2, y = Math.max(ground, box.y - (box.y < cy ? Math.round(art.h * .28) : 9))
    return { x, y, box, art, angle: Math.atan2(y - cy, x - cx) }
  }).sort((a, b) => a.angle - b.angle)

  const roads: string[] = []
  for (let i = 0; i < gates.length; i++) {
    let a = gates[i]!, b = gates[(i + 1) % gates.length]!
    // Never cut through the center of a sparsely settled map.
    if (b.angle - a.angle + (i === gates.length - 1 ? Math.PI * 2 : 0) > 2.65) continue
    const vertical = Math.abs(a.y - b.y) > Math.max(a.art.h, b.art.h)
    if (vertical ? a.y > b.y : a.x > b.x) [a, b] = [b, a]
    const side = a.x + b.x < 2 * cx ? -1 : 1
    const x = vertical ? a.x + side * a.box.w / 2 : a.x + a.art.w / 2
    const y = vertical ? a.box.y + 8 : a.y
    const u = vertical ? b.x + side * b.art.w / 2 : b.x - b.art.w / 2
    const v = b.y
    if ((vertical ? v - y : u - x) < 12) continue
    const bend = Math.min(46, Math.round(Math.hypot(u - x, v - y) / 4))
    const edge = side < 0 ? Math.min(x, u) : Math.max(x, u)
    const outer = Math.max(4, Math.min(width - 4, edge + side * bend))
    const mx = vertical ? outer : (x + u) / 2
    const my = Math.max(sun.h + 22, (y + v) / 2 - bend)
    const p = vertical ? y : my, q = vertical ? v : my
    // Use the same curve for the clearance check and SVG so a shifted label
    // cannot leave a road running across a third city or the sky.
    const steps = Math.ceil(Math.hypot(u - x, v - y) / 2)
    let clear = true
    for (let j = 1; j < steps && clear; j++) {
      const t = j / steps, s = 1 - t
      const px = x*s*s*s + 3*mx*t*s + u*t*t*t, py = y*s*s*s + 3*t*s*(p*s + q*t) + v*t*t*t
      const pad = j < 4 || j > steps - 4 ? 0 : .75
      clear = py >= ground && !blocked.some(r =>
        px > r.x - pad && px < r.x + r.w + pad && py > r.y - pad && py < r.y + r.h + pad)
    }
    if (clear) roads.push(`M ${x} ${y} C ${mx} ${p} ${mx} ${q} ${u} ${v}`)
  }
  return roads
}
