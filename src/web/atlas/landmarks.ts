/** Fit a castle and a readable label together, with a road from each gate. */
import { cathedralLayout } from "./cathedral.tsx"

import { CONTROLS_H, wrapName, renderedGrid, type Box, type City, type CitadelPlace, type NumberPart, type WorldLayout, type WorldModel } from "./cities.ts"
import { spreadSites } from "./city-spacing.ts"
import { skyline } from "./sky.ts"
import { textWidth } from "./text-width.ts"

// Favourite locations as a fraction of the visible map. Slots survive quest updates.
const sites = [
  [19, 32], [81, 30], [18, 85], [82, 84], [50, 86],
  [85, 56], [15, 58], [50, 33], [35, 68], [65, 68],
  [34, 31], [66, 30], [9, 21], [91, 20], [9, 89], [91, 89],
] as const

function label(p: City | CitadelPlace, font: number, max: number, artHeight: number, showParties: boolean) {
  const center = "stuck" in p
  const nameLines = wrapName(p.name, max, font).lines
  const iconSize = 11, iconGap = 2, partGap = 5, rowGap = 1
  const lineH = font + 4
  const measure = (line: string) => Math.ceil(textWidth(line, font))
  const parts: { part: NumberPart; width: number }[] = []
  for (const kind of ["needs", "running", "waiting"] as const) {
    if (p[kind] > 0) {
      const text = String(p[kind])
      parts.push({ part: { kind, text }, width: iconSize + iconGap + measure(text) })
    }
  }
  if (p.eta) {
    const text = p.eta.replace(/\s+min$/, "m")
    parts.push({ part: { kind: "eta", text }, width: iconSize + iconGap + measure(text) })
  }
  // A party never displaces a city name or count on a short screen.
  const party = !center && showParties ? p.party : undefined
  const credit = party && `${party.hero} · #${party.n}`
  const partyLabel = party && credit && measure(credit) <= max ? credit
    : party && measure(party.hero) <= max ? party.hero : undefined
  const captionLines = center ? [p.stuck ? `${p.stuck} stuck` : `${p.delivered} delivered`] : partyLabel ? [partyLabel] : []
  const maxPart = parts.reduce((m, x) => Math.max(m, x.width), 0)
  const contentMax = Math.max(max, maxPart)
  const numbers: NumberPart[][] = []
  let row: NumberPart[] = []
  let used = 0
  for (const { part, width } of parts) {
    if (row.length && used + partGap + width > contentMax) {
      numbers.push(row)
      row = []
      used = 0
    }
    used += (row.length ? partGap : 0) + width
    row.push(part)
  }
  if (row.length) numbers.push(row)
  const rowWidth = (items: NumberPart[]) =>
    items.reduce((sum, n, i) => sum + (i ? partGap : 0) + iconSize + iconGap + measure(n.text), 0)
  const w = Math.max(66, ...numbers.map(rowWidth), ...nameLines.map(measure), ...captionLines.map(measure)) + 16
  const artWidth = Math.round(artHeight * (center ? 64/76 : 64/66))
  const gaps = (captionLines.length ? 1 : 0) + (numbers.length ? 1 : 0)
  // Reserve one row for live counts so an idle city stays put when work starts.
  const h = Math.max(2 * lineH + rowGap + 12, (nameLines.length + captionLines.length + numbers.length) * lineH + gaps * rowGap + 12)
  return {
    w, h, captionLines,
    contents: {
      partyLabel, nameLines, numbers, font, lineH, iconSize, partGap, iconGap, rowGap,
      border: p.tone === "you" ? 2 : 1,
      body: { x: 4, y: 5, w: w - 8, h: h - 8 },
      art: { x: (w - artWidth) / 2, y: -artHeight, w: artWidth, h: artHeight },
    },
  }
}

const overlaps = (a: Box, b: Box) =>
  a.x < b.x + b.w + 4 && b.x < a.x + a.w + 4 && a.y < b.y + b.h + 8 && b.y < a.y + a.h + 8

/** Start outside the citadel and stop at a gate. On narrow north/south
 * approaches, curve around the tall fort instead of going under its label. */
function roadTo(home: { box: Box; art: Box }, city: { box: Box; art: Box }, width: number, height: number, used: Box[]) {
  const a = home.box, b = city.box
  const x = a.x + a.w / 2, cx = b.x + b.w / 2
  const south = b.y > a.y, side = cx < x ? -1 : 1
  // On phones the space between a northern label and the Citadel can be
  // narrower than a party. Round the outside of the label via clear ground
  // below it. The shared router refines both legs and their bridge crossings.
  if (width < 580 && !south && Math.abs(cx - x) - (a.w + b.w) / 2 < 84 && Math.abs(cx - x) > a.w / 2) {
    const turnX = side < 0 ? 60 : width - 60
    const turnY = b.y + b.h + 82
    const room = { x: turnX - 42, y: turnY - 58, w: 84, h: 82 }
    if (turnY + 24 <= height && !used.some(r => overlaps(room, r))) {
      const start = x + side * home.art.w * .46
      const end = cx + side * city.art.w * .42
      return `M ${start} ${a.y - 10} L ${turnX} ${turnY} L ${end} ${b.y - 8}`
    }
  }
  if (Math.abs(cx - x) < (a.w + b.w) / 2) {
    const start = x + side * (south ? a.w : home.art.w) * .42
    const end = cx + side * (south ? city.art.w : b.w) * .42
    const y = south ? a.y + a.h : a.y - home.art.h * .36
    const cy = south ? b.y - city.art.h * .36 : b.y + b.h
    const bend = side * Math.min(60, Math.max(28, Math.abs(y - cy) * .38))
    return `M ${start} ${y} C ${start+bend} ${y} ${end+bend} ${cy} ${end} ${cy}`
  }
  // Short screens can put the southern gate level with the citadel label.
  // Leave from the side facing that gate and keep the whole approach above the city name.
  const beside = south && b.y < a.y + a.h + 16
  const start = x + side * (beside ? a.w / 2 : (south ? a.w : home.art.w) * .46)
  const end = cx - side * city.art.w * .42
  const y = beside ? b.y - 18 : south ? a.y + a.h * .8 : a.y - 10
  const cy = b.y - 8
  // A full party spans three travelers. Leave that clearance as the road rounds a northern label.
  const mid = (start + end) / 2
  const mx = south || y - cy < 48 ? mid : cx - side * Math.max(Math.abs(mid - cx), b.w / 2 + 48)
  const bend = Math.min(beside ? 8 : 48, Math.round(Math.hypot(start-end, y-cy) * .24))
  return `M ${start} ${y} C ${mid} ${y+bend} ${mx} ${cy-bend} ${end} ${cy}`
}

/** Use the nearest free label position. Large worlds retain the fully measured, pannable layout. */
export function landmarkLayout(world: WorldModel, stage: { width: number; height: number }): WorldLayout {
  const width = stage.width, height = stage.height - CONTROLS_H
  const fallback = () => renderedGrid(world, stage)
  if (width < 300 || height < 190 || world.cities.length > sites.length) return fallback()
  const { ground, sun } = skyline(width, stage.height)
  const compact = width < 580
  const max = compact ? Math.floor((width - 68) / 3) : 168
  const font = compact ? 12 : 14
  const clamp = (v: number, end: number) => Math.round(Math.min(end, Math.max(6, v)))
  // Try progressively smaller buildings before switching to the scrollable grid.
  const short = height < 410
  const showParties = !short && world.cities.length <= 6
  const full = Math.min(compact ? 78 : 106, Math.round(height * .18))
  for (const size of [full, Math.round(full * .82), Math.round(full * .7), Math.round(full * .55), 32]) {
    const cities: WorldLayout["cities"] = [], roads: WorldLayout["roads"] = []
    const used: Box[] = [sun]
    function place(p: City | CitadelPlace, ax: number, ay: number) {
      const center = "stuck" in p
      const artHeight = center ? Math.round(size*1.36) : size
      const { w, h, contents, captionLines } = label(p, font, center ? Math.max(max, 106) : max, artHeight, showParties)
      const span = Math.max(w, contents.art.w), tall = h+artHeight
      const px = clamp(width * ax/100 - span/2, width - span - 6)
      const py = clamp(height * ay/100 - artHeight, height - tall - 6)
      const minY = Math.max(5, ground - artHeight)
      const xs = [px, 5, width - span - 5], ys = [Math.max(py, minY), minY, height - tall - 4]
      for (const b of used) {
        xs.push(b.x - span - 5, b.x + b.w + 5)
        ys.push(b.y - tall - 9, b.y + b.h + 9)
      }
      let best: Box | undefined
      let score = Infinity
      for (const left of xs) for (const top of ys) {
        const box = { x: left, y: top, w: span, h: tall }
        if (left < 4 || top < minY || left + span > width - 4 || top + tall > height - 3 || used.some(b => overlaps(box, b))) continue
        const cost = (left - px) ** 2 + (top - py) ** 2
        if (cost < score) { best = box; score = cost }
      }
      if (!best) return
      used.push(best)
      return { ...contents, captionLines, box: { x: best.x+(span-w)/2, y: best.y+artHeight, w, h } }
    }
    const citadel = place(world.citadel, 50, 55)
    if (!citadel) continue
    for (const p of world.cities) {
      const [ax, ay] = sites[p.slot % sites.length]!
      const city = place(p, ax, ay)
      if (!city) break
      const { captionLines, ...item } = city
      cities.push({ ...item, id: p.id })
    }
    if (cities.length === world.cities.length) {
      spreadSites(cities, used, width, height, ground)
      for (const [i, city] of cities.entries()) {
        roads.push({ id: city.id, tone: world.cities[i]!.tone, d: roadTo(citadel, city, width, height, used) })
      }
      const layout: WorldLayout = { width, height, fit: { x: 0, y: 0, z: 1 }, whole: true, size: compact ? "tight" : "normal", cities, citadel, roads }
      // On short maps, try fitting every landmark in the grid before sending
      // the Cathedral south. Roomy maps keep their trade roads and party labels.
      if (short && cathedralLayout(layout).fallback) {
        const grid = fallback()
        if (grid.whole && !cathedralLayout(grid).fallback) return grid
      }
      return layout
    }
  }
  return fallback()
}
