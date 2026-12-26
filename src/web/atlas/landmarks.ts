/** Pins are in the original 1344 × 756 painting. Keep the cathedral visible above its label. */
import { CONTROLS_H, wrapName, worldLayout, type Box, type City, type CitadelPlace, type NumberPart, type WorldLayout, type WorldModel } from "./cities.ts"
import { textWidth } from "./text-width.ts"

const ruins = [
  [501, 106], [915, 349], [456, 536], [738, 91], [910, 506], [349, 183],
  [718, 617], [1095, 229], [1081, 587], [229, 598], [282, 349], [824, 148],
  [484, 271], [1156, 350], [781, 695], [267, 243], [1040, 443], [634, 207],
] as const

const portrait = [
  [505, 118], [913, 349], [457, 536], [744, 96], [905, 507], [484, 264],
  [725, 635], [829, 211], [563, 657], [633, 200],
] as const

function label(p: City | CitadelPlace, font: number, max: number) {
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
  const captionLines = center ? [p.stuck ? `${p.stuck} stuck` : `${p.delivered} delivered`] : []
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
  const gaps = (captionLines.length ? 1 : 0) + (numbers.length ? 1 : 0)
  const h = Math.max(44, (nameLines.length + captionLines.length + numbers.length) * lineH + gaps * rowGap + 12)
  return {
    w, h, captionLines,
    contents: {
      nameLines, numbers, font, lineH, iconSize, partGap, iconGap, rowGap,
      border: p.tone === "you" ? 2 : 1,
      body: { x: 4, y: 5, w: w - 8, h: h - 8 },
      art: { x: w / 2 - 5, y: -5, w: 10, h: 10 },
    },
  }
}

const overlaps = (a: Box, b: Box) =>
  a.x < b.x + b.w + 4 && b.x < a.x + a.w + 4 && a.y < b.y + b.h + 8 && b.y < a.y + a.h + 8

/** Use the nearest free label position. Large worlds retain the fully measured, pannable layout. */
export function landmarkLayout(world: WorldModel, stage: { width: number; height: number }): WorldLayout {
  const width = stage.width, height = stage.height - CONTROLS_H
  const fallback = () => worldLayout(world, stage)
  if (width < 300 || height < 190 || world.cities.length > ruins.length) return fallback()
  const compact = width < 580
  const scale = Math.max(width / 1344, (height + CONTROLS_H) / 756)
  const x = (n: number) => Math.round(width / 2 + (n - 672) * scale)
  const y = (n: number) => Math.round(height / 2 + (n - 378) * scale)
  const max = compact ? Math.floor((width - 68) / 3) : 168
  const font = compact ? 12 : 14
  const middle = label(world.citadel, font, Math.max(max, 106))
  const { w, h } = middle
  const box = { x: Math.floor((width - w) / 2), y: Math.min(height - h - 6, y(456)), w, h }
  if (box.y < 6) return fallback()
  const citadel = { ...middle.contents, box, captionLines: middle.captionLines }
  const cities: WorldLayout["cities"] = [], roads: WorldLayout["roads"] = []
  const used = [box]
  const clamp = (v: number, end: number) => Math.min(end, Math.max(6, v))
  for (const p of world.cities) {
    const [ax, ay] = (compact ? portrait[p.slot] : undefined) ?? ruins[p.slot % ruins.length]!
    const { w, h, contents } = label(p, font, max)
    const px = clamp(x(ax) - w / 2, width - w - 6), py = clamp(y(ay) + 10, height - h - 6)
    let best: Box | undefined
    let score = Infinity
    const xs = [px], ys = [py]
    for (const b of used) {
      xs.push(b.x - w - 5, b.x + b.w + 5)
      ys.push(b.y - h - 9, b.y + b.h + 9)
    }
    for (const left of xs) for (const top of ys) {
      const box = { x: left, y: top, w, h }
      if (left < 4 || top < 5 || left + w > width - 4 || top + h > height - 3 || used.some(b => overlaps(box, b))) continue
      const cost = (left - px) ** 2 + (top - py) ** 2
      if (cost < score) { best = box; score = cost }
    }
    if (!best) return fallback()
    used.push(best)
    cities.push({ ...contents, id: p.id, box: best })
    const cx = best.x + w / 2
    roads.push({ id: p.id, tone: p.tone, d: `M ${cx} ${best.y} L ${cx} ${best.y - 7}` })
  }
  return { width, height, fit: { x: 0, y: 0, z: 1 }, whole: true, size: compact ? "tight" : "normal", cities, citadel, roads }
}
