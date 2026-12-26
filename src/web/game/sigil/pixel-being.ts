import { sculptPlanes } from "./render.ts"
import type { BeingOptions, BeingSpec, BeingState, Sculpt } from "./types.ts"

// The same eight heraldic colours as the travelling parties, indexed by saved avatar.
const colours = [
  "ff5965 ab1e3e 561935 fff0a6", "72d5ff 427fcc 383566 d8ffff",
  "ffc669 c56c38 643543 fffdbc", "83e5bc 298686 273d54 f6ffcf",
  "de9dff 9961cf 443073 ffcacc", "fb846c b34551 572045 fffaab",
  "a8d9ff 647bc1 3e365f d9faff", "ffe293 c68934 6b3641 fffbe3",
]
const cache = new WeakMap<Sculpt, Map<string, string>>()
let ctx: CanvasRenderingContext2D | null | undefined

/** Sample the seven original sculpt layers side by side, with one read per new form.
 * Small eye slits need less coverage to stay visible on a 16 by 16 mask. */
function portrait(spec: BeingSpec, sc: Sculpt, level: number, state: BeingState, c: CanvasRenderingContext2D) {
  const planes = sculptPlanes(sc, level, state)
  c.resetTransform()
  c.clearRect(0, 0, 112, 16)
  planes.forEach((d, i) => {
    c.setTransform(.25, 0, 0, .25, i * 16, 0)
    if (d) c.fill(new Path2D(d))
  })
  const mask = c.getImageData(0, 0, 112, 16).data
  const cells = new Uint8Array(24 * 24)
  function rect(x: number, y: number, w: number, h: number, ink: number) {
    for (let row = y; row < y + h; row++) cells.fill(ink, row * 24 + x, row * 24 + x + w)
  }

  // Mantle, pauldrons, gloves, clasp and boots.
  rect(6, 14, 12, 7, 1)
  rect(8, 14, 8, 6, 5)
  for (const x of [5, 15]) {
    rect(x, 14, 4, 5, 2)
    rect(x, 14, 4, 2, 3)
    rect(x, 15, 1, 1, 6)
    rect(x, 17, 4, 1, 1)
    rect(x + 1, 18, 2, 2, 4)
    rect(x === 5 ? 8 : 13, 21, 3, 2, 2)
  }
  rect(9, 16, 6, 3, 2)
  rect(9, 16, 6, 1, 3)
  rect(11, 17, 2, 2, 6)
  if (state === "won") {
    rect(3, 5, 3, 1, 6)
    rect(4, 4, 1, 3, 7)
    rect(18, 3, 3, 1, 6)
    rect(19, 2, 1, 3, 7)
  }
  if (level >= 5) rect(9, 20, 6, 1, 3)
  if (level >= 10) for (const x of [5, 18]) rect(x, 13, 1, 3, 6)
  if (level >= 20) for (const x of [4, 19]) rect(x, 12, 1, 7, 3)

  if (spec.role === "healer" || spec.role === "seer") {
    rect(17, 10, 1, 12, 4)
    rect(16, 9, 3, 3, 3)
    rect(17, 8, 1, 3, 6)
  } else if (spec.role === "mason" || spec.role === "smith") {
    rect(18, 13, 1, 8, 4)
    rect(16, 11, 5, 3, 2)
    rect(16, 11, 5, 1, 3)
  } else {
    rect(18, 12, 2, 6, 3)
    rect(19, 11, 1, 6, 6)
    rect(17, 17, 4, 1, 4)
  }
  const thresholds = [105, 105, 105, 105, 70, 65, 70]
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      for (let i = 6; i >= 0; i--) {
        if (mask[(y * 112 + i * 16 + x) * 4 + 3]! < thresholds[i]!) continue
        cells[(y + 1) * 24 + x + 4] = i + 1
        break
      }
    }
  }

  // A one-pixel ink outline, then run-length encode each row into paths by colour.
  for (let i = 0; i < cells.length; i++) {
    if (!cells[i] || cells[i] === 5) continue
    for (const j of [i - 1, i + 1, i - 24, i + 24]) if (cells[j] === 0) cells[j] = 5
  }
  const paths = Array<string>(8).fill("")
  for (let i = 0; i < cells.length;) {
    const ink = cells[i]!
    let end = i + 1
    while (end % 24 && cells[end] === ink) end++
    if (ink) paths[ink] += `M${i % 24} ${Math.floor(i / 24)}h${end - i}v1h-${end - i}z`
    i = end
  }
  return paths
}

/** Preserve the vector fallback for print, server rendering and browsers without Canvas. */
export function pixelBeing(spec: BeingSpec, sc: Sculpt, index: number, level: number, state: BeingState, options: BeingOptions) {
  if (index < 0 || options.theme?.startsWith("mono") || typeof document === "undefined" || typeof Path2D === "undefined") return
  if (ctx === undefined) {
    const canvas = document.createElement("canvas")
    canvas.width = 112
    canvas.height = 16
    ctx = canvas.getContext("2d", { willReadFrequently: true })
  }
  if (!ctx) return
  const form = level >= 20 ? 20 : level >= 10 ? 10 : level >= 5 ? 5 : 1
  const unlit = options.theme === "unlit"
  const key = `${form}-${unlit ? "shadow" : state}`
  const forms = cache.get(sc) ?? new Map<string, string>()
  let paths = forms.get(key)
  if (!paths) {
    const [hi, mid, lo, eye] = colours[index % colours.length]!.split(" ")
    const accent = spec.finish === "silver" ? "c2b7cd" : spec.finish === "crimson" ? "fd3655" : "ffc472"
    const palette = unlit ? ["", "373044", "564d6a", "90839d", "635673", "140e21", "90839d", "90839d"]
      : ["", lo, mid, hi, state === "fighting" ? "ff243e" : accent, "140e21", state === "resting" ? mid : eye, "fffce8"]
    paths = portrait(spec, sc, form, unlit ? "resting" : state, ctx).map((d, i) => d ? `<path fill="#${palette[i]}" d="${d}"/>` : "").join("")
    cache.set(sc, forms)
    forms.set(key, paths)
  }
  const size = options.size ? ` width="${options.size}" height="${options.size}"` : ""
  const title = options.title ? `<title>${options.title.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</title>` : ""
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" shape-rendering="crispEdges"${size} data-being="${spec.id}" data-lv="${level}" data-state="${state}">${title}${paths}</svg>`
}
