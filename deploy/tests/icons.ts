/**
 * Verifies the pixel icon set and React icon components.
 * Checks all UI icons (core + extended) and all emblems used by StateIcon and RoleIcon:
 *  1. Required added icons (`folder`, `more`, `gauge`) exist in the set.
 *  2. Every path uses whole pixel steps (`M`, `H`, `V`, `Z`).
 *  3. Every path point lies inside its coordinate grid (`0..36`).
 *  4. No body is thinner than the model voice icon (`mic` in b54bbaed: 1.8-unit stroke on a 24-unit grid):
 *     we rasterise each icon in plain TypeScript on a 240x240 grid (10 px per 24-unit), run exact Euclidean
 *     morphological opening (erode then dilate), and demand:
 *       - >= 81% ink survives a 1.8-unit brush (the model voice icon itself keeps 99.3%; 19% headroom allows
 *         sharp pointed tips such as the 4-point `live` beacon star at 82.0%, while catching thin bodies).
 *       - >= 75% ink survives a 2.2-unit brush (catches narrow bars/slashes that sit just above 1.8u and
 *         thin out at 14-16 px, such as the pre-repair `mic-off`, `offline`, `tests`, `forget`, `clip`,
 *         `waiting`, and `plan`).
 *  5. Every Quest state and every Role has an icon in `src/web/icons.tsx`.
 *  6. No two icons in the same group (states, roles, tabs, writing box) are almost identical at 14x14 greyscale
 *     (cosine similarity < 0.90; pre-fix `posted=planned` vs `asking=you` was 0.922).
 *  7. Rendered `<Icon>`, `<StateIcon>`, `<RoleIcon>`, `renderIcon`, and `src/web/icons.css` draw every icon in
 *     one solid colour with zero opacity/shading/red parts, cut `k` shapes out as real `<mask>` holes, keep
 *     `aria-hidden="true"`, and have no stroke.
 *  8. No leftover hand-drawn line icons (`viewBox <= 24`), tick/cross/emoji icon characters, round line caps,
 *     or CSS `content` values that are only one of the icon characters (▸ ▾ ▴ ◂ ► ◄ ▼ ▲ + − × ✕ ✖; plain
 *     separators such as `·` stay allowed) anywhere in `src/web/` (including `src/web/game/`, excluding only
 *     `icons.tsx`, `game/sigil/`, `sigils/`, `brand/`).
 *  9. Any CSS `@media (prefers-reduced-motion: reduce)` block that names `.icon`, `.state-icon`, or `.role-icon`
 *     begins with `:root:not([data-motion="anyway"])`.
 * 10. No anti-aliasing seams in `chat`, `file`, `stop`, and `repair` at 14, 16, 18, 20, 22, and 24 px:
 *     per-pixel coverage is averaged over 16x16 sub-pixels (`rasterize` at `n*16`), comparing union coverage of
 *     all shapes together against `drawn = 1 - prod(1 - cov_i)`; max `union - drawn` must be <= 0.10.
 * 11. `repair` and `stop` at 14x14 greyscale have cosine similarity < 0.85 so they cannot be confused.
 */
import { Glob } from "bun"
import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { QuestState, Role } from "../../src/types.ts"
import { pixelIcon } from "../../src/web/game/sigil/pixel-icon.ts"
import * as coreIcons from "../../src/web/game/sigil/icons.ts"
import * as moreIcons from "../../src/web/game/sigil/icons-more.ts"
import { commandIcon, commandMarks, commandSubjects } from "../../src/web/game/sigil/icon-parts.ts"
import type { Shape } from "../../src/web/game/sigil/icons.ts"

const REPO = resolve(import.meta.dir, "..", "..")

const ALL_QUEST_STATES: readonly QuestState[] = [
  "posted", "planning", "asking", "working", "judging", "push?",
  "pushing", "going", "delivered", "stuck", "paused", "stopped",
]
const ALL_ROLES: readonly Role[] = ["scout", "builder", "tester", "repair"]

const SCALE = 10 // 10 px per 24-unit => 240x240 raster
const SIDE = 24 * SCALE

// Thresholds (documented above):
// - 1.8u brush = exact stroke width of the model voice icon (`mic` in b54bbaed, 99.3% survival).
//   81% allows sharp pointed tips (e.g. `live` 4-point beacon star at 82.0%) while catching thin limbs.
// - 2.2u brush = catches bodies barely wider than 1.8u that lose crispness at 14-16 px.
//   75% keeps every untouched approved icon (`live` = 75.1%) while failing thin bars (<75%).
const MIN_SURVIVAL_18 = 0.81
const MIN_SURVIVAL_22 = 0.75
// At 14x14 greyscale, two icons in the same group must have cosine similarity < 0.90
// (two distinct silhouettes; pre-fix `posted=planned` vs `asking=you` reached 0.922).
const MAX_PAIR_COSINE = 0.90
// Seam check: max pixel alpha gap (union - over-composited shapes) across 14..24 px must be <= 0.10
// (old touching paths gave 0.20..0.25; single-path / separated shapes give <= 0.05).
const SEAM_ICONS = ["chat", "file", "stop", "repair"] as const
const SEAM_SIZES = [14, 16, 18, 20, 22, 24] as const
const MAX_SEAM_GAP = 0.10
// At 14x14 greyscale, `repair` (wrench) and `stop` (halt square) must stay clearly distinct (< 0.85).
const MAX_REPAIR_STOP_COSINE = 0.85

/** Extracts shapes from an SVG string (fallback when a shape table is not exported, e.g. old commit b1be702e). */
function shapesFromSvg(svg: string): Shape[] {
  const out: Shape[] = []
  for (const m of svg.matchAll(/<path\b([^>]*)\/>/g)) {
    const attrs = m[1]!
    const d = attrs.match(/\bd="([^"]+)"/)?.[1]
    if (!d) continue
    const cls = (attrs.match(/\bclass="([^"]+)"/)?.[1] ?? "s1") as Shape[0]
    const eo = /fill-rule="evenodd"/.test(attrs) ? 1 : undefined
    out.push(eo ? [cls, d, 1] : [cls, d])
  }
  return out
}

function getCoreShapes(): {
  ui: Record<string, readonly Shape[]>
  ext: Record<string, readonly Shape[]>
  questState: Record<string, readonly Shape[]>
  step: Record<string, readonly Shape[]>
  crest: Record<string, readonly Shape[]>
} {
  const c = coreIcons as Record<string, unknown>
  const m = moreIcons as Record<string, unknown>

  const ui: Record<string, readonly Shape[]> =
    (c.UI_SHAPES as Record<string, readonly Shape[]> | undefined) ??
    Object.fromEntries(coreIcons.UI_ICON_NAMES.map(n => [n, shapesFromSvg(coreIcons.uiIcon(n))]))

  const ext: Record<string, readonly Shape[]> =
    (m.EXTENDED_UI_SHAPES as Record<string, readonly Shape[]> | undefined) ??
    Object.fromEntries(moreIcons.EXTENDED_UI_ICON_NAMES.map(n => [n, shapesFromSvg(moreIcons.extendedUiIcon(n))]))

  const questState: Record<string, readonly Shape[]> =
    (c.QUEST_STATE_SHAPES as Record<string, readonly Shape[]> | undefined) ??
    Object.fromEntries(coreIcons.QUEST_STATE_NAMES.map(n => [n, shapesFromSvg(coreIcons.questState(n))]))

  const step: Record<string, readonly Shape[]> =
    (c.STEP_SHAPES as Record<string, readonly Shape[]> | undefined) ??
    Object.fromEntries(coreIcons.STEP_NAMES.map(n => [n, shapesFromSvg(coreIcons.stepEmblem(n))]))

  const crest: Record<string, readonly Shape[]> =
    (c.CLASS_CREST_SHAPES as Record<string, readonly Shape[]> | undefined) ??
    Object.fromEntries(coreIcons.CLASS_CREST_NAMES.map(n => [n, shapesFromSvg(coreIcons.classCrest(n))]))

  return { ui, ext, questState, step, crest }
}

/** Parses an SVG path into closed polygons (samples C/A too so pre-fix icons can still be measured). */
function parsePolys(d: string): { polys: [number, number][][]; badCmds: string[] } {
  const tokens = d.match(/[A-Za-z]|[-+]?(?:\d+\.?\d*|\.\d+)/g) ?? []
  const polys: [number, number][][] = []
  const badCmds: string[] = []
  let cur: [number, number][] = []
  let x = 0, y = 0, sx = 0, sy = 0, i = 0, cmd = ""
  const num = () => Number(tokens[i++])

  while (i < tokens.length) {
    if (/^[A-Za-z]$/.test(tokens[i]!)) {
      cmd = tokens[i++]!
      if (!"MLHVZ".includes(cmd)) badCmds.push(cmd)
    }
    if (cmd === "M") {
      if (cur.length > 2) polys.push(cur)
      x = num(); y = num(); sx = x; sy = y
      cur = [[x, y]]
      cmd = "L"
    } else if (cmd === "L") {
      x = num(); y = num(); cur.push([x, y])
    } else if (cmd === "H") {
      x = num(); cur.push([x, y])
    } else if (cmd === "V") {
      y = num(); cur.push([x, y])
    } else if (cmd === "Z" || cmd === "z") {
      if (cur.length > 2) polys.push(cur)
      cur = []; x = sx; y = sy
    } else if (cmd === "C") {
      const x1 = num(), y1 = num(), x2 = num(), y2 = num(), x3 = num(), y3 = num()
      for (let k = 1; k <= 8; k++) {
        const t = k / 8, mt = 1 - t
        cur.push([
          mt * mt * mt * x + 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t * x3,
          mt * mt * mt * y + 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t * y3,
        ])
      }
      x = x3; y = y3
    } else if (cmd === "A") {
      const rx = num(), _ry = num(), _rot = num(), la = num(), sw = num(), ex = num(), ey = num()
      const mx = (x + ex) / 2, my = (y + ey) / 2
      const dx = ex - x, dy = ey - y, dl = Math.hypot(dx, dy)
      const r = Math.max(rx, dl / 2)
      const h = Math.sqrt(Math.max(0, r * r - (dl / 2) ** 2))
      const sg = la !== sw ? 1 : -1
      const cx = mx + sg * (-dy / (dl || 1)) * h
      const cy = my + sg * (dx / (dl || 1)) * h
      const a0 = Math.atan2(y - cy, x - cx), a1 = Math.atan2(ey - cy, ex - cx)
      let da = a1 - a0
      if (sw && da < 0) da += Math.PI * 2
      if (!sw && da > 0) da -= Math.PI * 2
      for (let k = 1; k <= 12; k++) {
        const a = a0 + (da * k) / 12
        cur.push([cx + r * Math.cos(a), cy + r * Math.sin(a)])
      }
      x = ex; y = ey
    } else {
      throw new Error(`Unsupported SVG path command "${cmd}" in "${d}"`)
    }
  }
  if (cur.length > 2) polys.push(cur)
  return { polys, badCmds }
}

/** Rasterises a shape list into an NxN binary mask using exact scanline fill (`k` cuts a real hole). */
function rasterize(shapes: readonly Shape[], grid: number, n: number): Uint8Array {
  const img = new Uint8Array(n * n)
  const scale = n / grid
  for (const [k, d, eo] of shapes) {
    const val = k === "k" ? 0 : 1
    const { polys } = parsePolys(d)
    const scaled = polys.map(p => p.map(([px, py]) => [px * scale, py * scale] as [number, number]))
    for (let py = 0; py < n; py++) {
      const y = py + 0.5
      const hits: [number, number][] = []
      for (const poly of scaled) {
        const len = poly.length
        for (let i = 0; i < len; i++) {
          const [x1, y1] = poly[i]!
          const [x2, y2] = poly[(i + 1) % len]!
          if ((y1 <= y && y2 > y) || (y2 <= y && y1 > y)) {
            hits.push([x1 + ((y - y1) * (x2 - x1)) / (y2 - y1), y2 > y1 ? 1 : -1])
          }
        }
      }
      hits.sort((a, b) => a[0] - b[0])
      if (eo) {
        for (let i = 0; i + 1 < hits.length; i += 2) {
          const x0 = Math.max(0, Math.ceil(hits[i]![0] - 0.5))
          const x1 = Math.min(n, Math.ceil(hits[i + 1]![0] - 0.5))
          for (let px = x0; px < x1; px++) img[py * n + px] = val
        }
      } else {
        let w = 0
        for (let i = 0; i < hits.length; i++) {
          const prev = w
          w += hits[i]![1]
          if (prev !== 0 && i > 0) {
            const x0 = Math.max(0, Math.ceil(hits[i - 1]![0] - 0.5))
            const x1 = Math.min(n, Math.ceil(hits[i]![0] - 0.5))
            for (let px = x0; px < x1; px++) img[py * n + px] = val
          }
        }
      }
    }
  }
  return img
}

// Felzenszwalb-Huttenlocher exact O(N^2) 2D squared Euclidean distance transform.
const INF = 1e9
function edt1d(f: Float32Array, n: number, d: Float32Array, v: Int32Array, z: Float32Array) {
  let k = 0
  v[0] = 0
  z[0] = -INF
  z[1] = INF
  for (let q = 1; q < n; q++) {
    let s = ((f[q]! + q * q) - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!)
    while (s <= z[k]!) {
      k--
      s = ((f[q]! + q * q) - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!)
    }
    k++
    v[k] = q
    z[k] = s
    z[k + 1] = INF
  }
  k = 0
  for (let q = 0; q < n; q++) {
    while (z[k + 1]! < q) k++
    const dx = q - v[k]!
    d[q] = dx * dx + f[v[k]!]!
  }
}

function edt2d(mask: Uint8Array, n: number, targetVal: number): Float32Array {
  const g = new Float32Array(n * n)
  const f = new Float32Array(n)
  const d = new Float32Array(n)
  const v = new Int32Array(n)
  const z = new Float32Array(n + 1)
  for (let x = 0; x < n; x++) {
    for (let y = 0; y < n; y++) f[y] = mask[y * n + x] === targetVal ? 0 : INF
    edt1d(f, n, d, v, z)
    for (let y = 0; y < n; y++) g[y * n + x] = d[y]!
  }
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) f[x] = g[y * n + x]!
    edt1d(f, n, d, v, z)
    for (let x = 0; x < n; x++) g[y * n + x] = d[x]!
  }
  return g
}

/** Share of foreground ink surviving morphological opening (erode + dilate) with a disk of `brushUnits` diameter. */
function openingSurvival(img: Uint8Array, n: number, brushUnits: number): number {
  const r = (brushUnits / 2) * SCALE
  const r2 = r * r
  let orig = 0
  for (let i = 0; i < img.length; i++) if (img[i]) orig++
  if (!orig) return 0
  const dBg = edt2d(img, n, 0)
  const eroded = new Uint8Array(n * n)
  for (let i = 0; i < img.length; i++) if (dBg[i]! >= r2) eroded[i] = 1
  const dFg = edt2d(eroded, n, 1)
  let kept = 0
  for (let i = 0; i < img.length; i++) if (img[i] && dFg[i]! <= r2) kept++
  return kept / orig
}

/** Area-averaged 14x14 greyscale bitmap (values in [0, 1]) for small-size distinctness checks. */
function raster14Grey(shapes: readonly Shape[], grid: number): Float32Array {
  const sub = 8
  const m = 14 * sub
  const hi = rasterize(shapes, grid, m)
  const out = new Float32Array(14 * 14)
  for (let y = 0; y < 14; y++) {
    for (let x = 0; x < 14; x++) {
      let sum = 0
      for (let dy = 0; dy < sub; dy++) {
        for (let dx = 0; dx < sub; dx++) sum += hi[(y * sub + dy) * m + (x * sub + dx)]!
      }
      out[y * 14 + x] = sum / (sub * sub)
    }
  }
  return out
}

function cosineSim(a: Float32Array, b: Float32Array): number {
  let dot = 0, na = 0, nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!
    na += a[i]! * a[i]!
    nb += b[i]! * b[i]!
  }
  return dot / (Math.sqrt(na * nb) || 1)
}

/** Largest per-pixel seam gap (`union - drawn`) at `n` px using 16x16 sub-pixel coverage. */
function maxSeamGap(shapes: readonly Shape[], grid: number, n: number): number {
  const solid = shapes.filter(s => s[0] !== "k")
  if (solid.length <= 1) return 0
  const sub = 16
  const m = n * sub
  const denom = sub * sub
  const unionHi = rasterize(shapes, grid, m)
  const partsHi = solid.map(s => rasterize([s], grid, m))
  let worst = 0
  for (let py = 0; py < n; py++) {
    for (let px = 0; px < n; px++) {
      let uSum = 0
      for (let dy = 0; dy < sub; dy++) {
        const row = (py * sub + dy) * m + px * sub
        for (let dx = 0; dx < sub; dx++) uSum += unionHi[row + dx]!
      }
      const union = uSum / denom
      let trans = 1
      for (let p = 0; p < partsHi.length; p++) {
        const part = partsHi[p]!
        let pSum = 0
        for (let dy = 0; dy < sub; dy++) {
          const row = (py * sub + dy) * m + px * sub
          for (let dx = 0; dx < sub; dx++) pSum += part[row + dx]!
        }
        trans *= 1 - pSum / denom
      }
      const gap = union - (1 - trans)
      if (gap > worst) worst = gap
    }
  }
  return worst
}

// --- Run checks ---

const failures: string[] = []
const tables = getCoreShapes()

// Exercise every 2×4 dot pattern at every cell in the 36×36 frame.
// This includes touching corners, holes, and isolated pixels along the edges.
for (let offset = 0; offset < 256; offset++) {
  const art = Array.from({ length: 162 }, (_, i) => String.fromCharCode(0x2800 + ((i + offset) % 256))).join("")
  const pixels = rasterize(pixelIcon(art), 36, 36)
  for (let i = 0; i < art.length; i++) {
    const x = (i % 18) * 2, y = Math.floor(i / 18) * 4
    const bits = [0, 36, 72, 1, 37, 73, 108, 109].reduce(
      (mask, delta, bit) => mask | (pixels[y * 36 + x + delta]! << bit), 0,
    )
    if (bits !== (i + offset) % 256) throw new Error(`Pixel contour changed cell ${i} at offset ${offset}`)
  }
}

for (const name of ["map", "open-map", "find-map"]) {
  if (name in tables.ui || name in tables.ext || name in commandSubjects) {
    failures.push(`Retired map icon or command subject "${name}" is still registered`)
  }
}

// 1. Required new icons in icons-more.ts
const copyCommands = ["copy-link", "copy-text", "copy-name", "copy-number", "copy-path", "copy-code"]
const openCommands = ["open-tab", "open-chat", "open-quest", "open-board", "open-settings", "open-files", "open-inbox"]
for (const req of ["folder", "more", "gauge", ...copyCommands, ...openCommands, "search-here"]) {
  if (!(req in tables.ext)) failures.push(`Missing required icon "${req}" in src/web/game/sigil/icons-more.ts`)
}

// Independent parts must compose into distinct silhouettes without erasing one another.
const silhouettes = new Set<string>()
for (const subject of Object.keys(commandSubjects) as (keyof typeof commandSubjects)[]) {
  for (const mark of Object.keys(commandMarks) as (keyof typeof commandMarks)[]) {
    const shapes = commandIcon(subject, mark)
    const mask = rasterize(shapes, 36, SIDE)
    const layers = rasterize([["s1", commandSubjects[subject], 1], ["s1", commandMarks[mark], 1]], 36, SIDE)
    if (!mask.every((pixel, i) => pixel === layers[i])) failures.push(`Command ${subject}/${mark} cuts through a part`)
    const stamp = raster14Grey(shapes, 36).join(",")
    if (silhouettes.has(stamp)) failures.push(`Duplicate 14px command silhouette for ${subject}/${mark}`)
    silhouettes.add(stamp)
  }
}

// 2. Collect every UI icon and every emblem used by StateIcon / RoleIcon
type Entry = { id: string; shapes: readonly Shape[]; grid: number }
const entries: Entry[] = [
  ...Object.entries(tables.ui).map(([k, s]) => ({ id: `ui:${k}`, shapes: s, grid: 36 })),
  ...Object.entries(tables.ext).map(([k, s]) => ({ id: `ext:${k}`, shapes: s, grid: 36 })),
  ...(["planned", "building", "waiting", "judging", "live", "stuck"] as const).map(k => ({
    id: `state:${k}`, shapes: tables.questState[k]!, grid: 36,
  })),
  ...(["plan", "build", "check"] as const).map(k => ({
    id: `step:${k}`, shapes: tables.step[k]!, grid: 36,
  })),
  ...Object.entries(tables.crest).map(([name, shapes]) => ({ id: `crest:${name}`, shapes, grid: 36 })),
  ...coreIcons.ANGEL_STATES.map(name => ({
    id: `angel:${name}`, shapes: shapesFromSvg(coreIcons.angelSign(name)), grid: 36,
  })),
]

// 3. Path commands, grid bounds, and morphological opening thickness checks
let worst18 = { id: "", val: 1 }
let worst22 = { id: "", val: 1 }

for (const e of entries) {
  if (!e.shapes?.length) {
    failures.push(`${e.id}: empty shapes`)
    continue
  }
  const badCmds = new Set<string>()
  const oob: string[] = []
  for (const [key, d] of e.shapes) {
    if (key === "k") continue
    if (/[^MHVZ0-9 ]/.test(d)) failures.push(`${e.id}: expected integer, axis-aligned pixel runs`)
    const { polys, badCmds: b } = parsePolys(d)
    for (const c of b) badCmds.add(c)
    for (const poly of polys) {
      for (const [px, py] of poly) {
        if (px < 0 || px > e.grid || py < 0 || py > e.grid) oob.push(`(${px},${py})`)
      }
    }
  }
  if (badCmds.size) failures.push(`${e.id}: disallowed path commands [${[...badCmds].join(", ")}] (only M L H V Z allowed)`)
  if (oob.length) failures.push(`${e.id}: coordinates outside 0..${e.grid}: ${oob.slice(0, 4).join(" ")}`)

  const pixels = rasterize(e.shapes, e.grid, 36)
  // Tripling the old cells would leave every 3×3 block completely uniform.
  if (!pixels.some((pixel, i) => pixel !== pixels[i - i % 3 - (Math.floor(i / 36) % 3) * 36])) {
    failures.push(`${e.id}: no native 36px detail`)
  }
  const mask = rasterize(e.shapes, e.grid, SIDE)
  const s18 = openingSurvival(mask, SIDE, 1.8)
  const s22 = openingSurvival(mask, SIDE, 2.2)
  if (s18 < worst18.val) worst18 = { id: e.id, val: s18 }
  if (s22 < worst22.val) worst22 = { id: e.id, val: s22 }

  if (s18 < MIN_SURVIVAL_18) {
    failures.push(`${e.id}: too thin under 1.8u opening (${(s18 * 100).toFixed(1)}% < ${(MIN_SURVIVAL_18 * 100).toFixed(0)}%)`)
  }
  if (s22 < MIN_SURVIVAL_22) {
    failures.push(`${e.id}: too thin under 2.2u opening (${(s22 * 100).toFixed(1)}% < ${(MIN_SURVIVAL_22 * 100).toFixed(0)}%)`)
  }
}

// 3b. Seams check for chat, file, stop, and repair at 14..24 px, plus repair vs stop distinctness
for (const name of SEAM_ICONS) {
  const shapes = tables.ui[name]
  if (!shapes) {
    failures.push(`ui:${name}: missing from UI_SHAPES`)
    continue
  }
  let worst = { size: 0, gap: 0 }
  for (const size of SEAM_SIZES) {
    const gap = maxSeamGap(shapes, 36, size)
    if (gap > worst.gap) worst = { size, gap }
  }
  if (worst.gap > MAX_SEAM_GAP) {
    failures.push(
      `ui:${name}: seam gap ${worst.gap.toFixed(3)} > ${MAX_SEAM_GAP.toFixed(2)} at ${worst.size}px (touching shapes show a hairline)`,
    )
  }
}

if (tables.ui.repair && tables.ui.stop) {
  const sim = cosineSim(raster14Grey(tables.ui.repair, 36), raster14Grey(tables.ui.stop, 36))
  if (sim >= MAX_REPAIR_STOP_COSINE) {
    failures.push(
      `ui:repair and ui:stop are too similar at 14x14 greyscale (cos=${sim.toFixed(3)} >= ${MAX_REPAIR_STOP_COSINE})`,
    )
  }
}

// 4. One-colour CSS & SVG check, component checks, k-hole mask check, and 14x14 greyscale distinctness
const iconsCssPath = join(REPO, "src/web/icons.css")
if (!existsSync(iconsCssPath)) {
  failures.push("src/web/icons.css does not exist")
} else {
  const cssNoComments = readFileSync(iconsCssPath, "utf8").replace(/\/\*[\s\S]*?\*\//g, "")
  if (/color-mix\s*\(/i.test(cssNoComments)) {
    failures.push("src/web/icons.css: must not use color-mix() (icons must be one solid colour, no grey or faded parts)")
  }
  if (/(?:^|[\s;{])(?:fill-|stroke-)?opacity\s*:/i.test(cssNoComments)) {
    failures.push("src/web/icons.css: must not set opacity on icons (icons must be one solid colour)")
  }
  if (/var\(\s*--blood\b/i.test(cssNoComments)) {
    failures.push("src/web/icons.css: must not colour icon parts with var(--blood) (no red parts inside icons)")
  }
  for (const m of cssNoComments.matchAll(/\bfill\s*:\s*([^;}\n]+)/gi)) {
    const val = m[1]!.trim()
    if (val !== "currentColor") {
      failures.push(`src/web/icons.css: disallowed fill "${val}" (every icon part must be currentColor)`)
    }
  }
  for (const m of cssNoComments.matchAll(/\bstroke\s*:\s*([^;}\n]+)/gi)) {
    const val = m[1]!.trim()
    if (val !== "none") {
      failures.push(`src/web/icons.css: disallowed stroke "${val}" (icons must have stroke: none)`)
    }
  }
}

{
  const checkRenderedSingleColor = (label: string, svg: string) => {
    const visible = svg.replace(/<mask\b[\s\S]*?<\/mask>/g, "")
    if (/\b(?:fill-opacity|stroke-opacity|opacity)=|color-mix\s*\(/i.test(visible)) {
      failures.push(`${label}: rendered SVG must not use opacity or color-mix`)
    }
    const fills = new Set([...visible.matchAll(/\bfill="([^"]+)"/g)].map(m => m[1]!).filter(f => f !== "none"))
    if (fills.size !== 1) {
      failures.push(`${label}: expected exactly 1 solid fill colour, got [${[...fills].join(", ")}]`)
    }
  }
  for (const n of coreIcons.UI_ICON_NAMES) checkRenderedSingleColor(`uiIcon(${n})`, coreIcons.uiIcon(n))
  for (const n of moreIcons.EXTENDED_UI_ICON_NAMES) checkRenderedSingleColor(`extendedUiIcon(${n})`, moreIcons.extendedUiIcon(n))
  for (const n of coreIcons.QUEST_STATE_NAMES) checkRenderedSingleColor(`questState(${n})`, coreIcons.questState(n))
  for (const n of coreIcons.STEP_NAMES) checkRenderedSingleColor(`stepEmblem(${n})`, coreIcons.stepEmblem(n))
  for (const n of coreIcons.ANGEL_STATES) checkRenderedSingleColor(`angelSign(${n})`, coreIcons.angelSign(n))
  for (const n of coreIcons.CLASS_CREST_NAMES) checkRenderedSingleColor(`classCrest(${n})`, coreIcons.classCrest(n))
}

const iconsTsxPath = join(REPO, "src/web/icons.tsx")
if (!existsSync(iconsTsxPath)) {
  failures.push("src/web/icons.tsx does not exist yet")
} else {
  let iconsMod: typeof import("../../src/web/icons.tsx") | undefined
  try {
    iconsMod = await import("../../src/web/icons.tsx")
  } catch (e) {
    failures.push(`src/web/icons.tsx failed to import: ${e instanceof Error ? e.message : String(e)}`)
  }
  if (iconsMod) {
    const { Icon, StateIcon, RoleIcon, STATE_ICONS, ROLE_ICONS } = iconsMod

  // Check src/web/icons.tsx does not import ui.tsx and does not copy any path
  const iconsSrc = readFileSync(iconsTsxPath, "utf8")
  if (/from\s+["']\.\/ui\.tsx["']/.test(iconsSrc)) failures.push("src/web/icons.tsx must not import ui.tsx")
  if (/\bd="M/.test(iconsSrc)) failures.push("src/web/icons.tsx must not copy path data")

  const checkMarkup = (label: string, html: string, expectedClass: string) => {
    if (!label.includes("k-hole") && !html.includes('viewBox="0 0 36 36"')) failures.push(`${label}: expected 36px artwork`)
    if (!html.startsWith("<svg ")) failures.push(`${label}: did not render <svg>`)
    if (!html.includes(`class="${expectedClass}"`) && !html.includes(`class="${expectedClass} `)) {
      failures.push(`${label}: missing class "${expectedClass}"`)
    }
    if (!html.includes('aria-hidden="true"')) failures.push(`${label}: missing aria-hidden="true"`)
    const visible = html.replace(/<mask\b[\s\S]*?<\/mask>/g, "")
    if (/\bstroke=/.test(visible)) failures.push(`${label}: must not set stroke attribute`)
    if (/\b(?:fill-opacity|stroke-opacity|opacity)=/.test(visible)) failures.push(`${label}: must not set opacity`)
    if (/\bstyle=/.test(visible)) failures.push(`${label}: must not set inline style`)
    if (/<path\b[^>]*\bfill="/.test(visible)) failures.push(`${label}: path must not set fixed fill colour`)
    if (/<path\b[^>]*\bclass="k"/.test(visible)) failures.push(`${label}: k shape must be cut via <mask>, not rendered as a path`)
    if (!/<(?:path|rect)\b/.test(visible)) failures.push(`${label}: rendered zero visible shapes`)
  }

  // Verify `k` shapes are cut out as real `<mask>` holes (not dropped)
  const { IconShapes } = iconsMod as { IconShapes?: typeof import("../../src/web/icons.tsx").IconShapes }
  if (typeof IconShapes !== "function") {
    failures.push("src/web/icons.tsx must export IconShapes to verify k-hole cutout rendering")
  } else {
    const holeShapes: readonly Shape[] = [
      ["s1", "M2 2H22V22H2Z"],
      ["k", "M8 8H16V16H8Z"],
    ]
    const holeHtml = renderToStaticMarkup(createElement(IconShapes, { shapes: holeShapes, grid: 24, size: 18, className: "icon" }))
    checkMarkup("IconShapes(k-hole)", holeHtml, "icon")
    const maskMatch = holeHtml.match(/<mask\b[^>]*id="([^"]+)"/)
    if (!maskMatch) {
      failures.push("IconShapes(k-hole): k shape must be cut out with a <mask>, not dropped")
    } else {
      const maskId = maskMatch[1]!
      const maskBody = holeHtml.match(/<mask\b[\s\S]*?<\/mask>/)?.[0] ?? ""
      if (!maskBody.includes('d="M2 2H22V22H2Z"') || !maskBody.includes('fill="#fff"')) {
        failures.push("IconShapes(k-hole): solid shape missing white mask fill")
      }
      if (!maskBody.includes('d="M8 8H16V16H8Z"') || !maskBody.includes('fill="#000"')) {
        failures.push("IconShapes(k-hole): k shape missing black mask hole fill")
      }
      if (!holeHtml.includes(`mask="url(#${maskId})"`)) {
        failures.push(`IconShapes(k-hole): visible rect missing mask="url(#${maskId})"`)
      }
    }
  }

  for (const name of [...Object.keys(tables.ui), ...Object.keys(tables.ext), "live", "fresh"]) {
    const html = renderToStaticMarkup(createElement(Icon, { name: name as never, size: 18 }))
    checkMarkup(`Icon(${name})`, html, "icon")
  }
  for (const st of ALL_QUEST_STATES) {
    if (!STATE_ICONS?.[st]) failures.push(`StateIcon missing Quest state "${st}"`)
    const html = renderToStaticMarkup(createElement(StateIcon, { state: st, size: 16 }))
    checkMarkup(`StateIcon(${st})`, html, "state-icon")
  }
  for (const role of ALL_ROLES) {
    if (!ROLE_ICONS?.[role]) failures.push(`RoleIcon missing Role "${role}"`)
    const html = renderToStaticMarkup(createElement(RoleIcon, { role, size: 13 }))
    checkMarkup(`RoleIcon(${role})`, html, "role-icon")
    if (!html.includes('width="14"') || !html.includes('height="14"')) {
      failures.push(`RoleIcon(${role}): size < 14 must clamp to 14 px`)
    }
  }
  {
    const smallIcon = renderToStaticMarkup(createElement(Icon, { name: "check", size: 11 }))
    if (!smallIcon.includes('width="14"') || !smallIcon.includes('height="14"')) {
      failures.push("Icon(check, 11): size < 14 must clamp to 14 px")
    }
    const smallState = renderToStaticMarkup(createElement(StateIcon, { state: "working", size: 12 }))
    if (!smallState.includes('width="14"') || !smallState.includes('height="14"')) {
      failures.push("StateIcon(working, 12): size < 14 must clamp to 14 px")
    }
  }

  // 14x14 greyscale distinctness within each UI group
  const resolveUi = (name: string): { shapes: readonly Shape[]; grid: number } => {
    if (name === "live") return { shapes: tables.questState.live!, grid: 36 }
    if (name === "fresh") return { shapes: tables.ext.refresh!, grid: 36 }
    if (name in tables.ui) return { shapes: tables.ui[name]!, grid: 36 }
    return { shapes: tables.ext[name]!, grid: 36 }
  }

  const groups: Record<string, { label: string; shapes: readonly Shape[]; grid: number }[]> = {
    "copy commands": copyCommands.filter(name => name in tables.ext).map(label => ({ label, ...resolveUi(label) })),
    "open commands": openCommands.filter(name => name in tables.ext).map(label => ({ label, ...resolveUi(label) })),
    states: ALL_QUEST_STATES.map(st => ({ label: st, shapes: STATE_ICONS[st].shapes, grid: STATE_ICONS[st].grid })),
    roles: ALL_ROLES.map(r => ({ label: r, shapes: ROLE_ICONS[r].shapes, grid: ROLE_ICONS[r].grid })),
    tabs: ["list", "chat", "quests", "heroes", "trophy", "inbox", "server", "gear", "folder", "gauge"]
      .filter(n => n in tables.ui || n in tables.ext)
      .map(n => ({ label: n, ...resolveUi(n) })),
    "writing-box": ["clip", "folder", "mic", "stop", "close", "send"]
      .filter(n => n in tables.ui || n in tables.ext)
      .map(n => ({ label: n, ...resolveUi(n) })),
  }

  for (const [groupName, items] of Object.entries(groups)) {
    const rasters = items.map(it => ({ label: it.label, g: raster14Grey(it.shapes, it.grid) }))
    for (let i = 0; i < rasters.length; i++) {
      for (let j = i + 1; j < rasters.length; j++) {
        const sim = cosineSim(rasters[i]!.g, rasters[j]!.g)
        if (sim >= MAX_PAIR_COSINE) {
          failures.push(
            `group "${groupName}": "${rasters[i]!.label}" and "${rasters[j]!.label}" are too similar at 14x14 greyscale (cos=${sim.toFixed(3)} >= ${MAX_PAIR_COSINE})`,
          )
        }
      }
    }
  }
  }
}

// 5. Source scan over src/web/**/*.{ts,tsx,css} outside icons.tsx, game/sigil/, sigils/, brand/:
//    Fail on:
//    - an <svg> with a square viewBox <= 24 (charts, patterns and 64-grid sigils pass)
//    - a cross, tick or emoji character used as an icon
//    - a round line cap on an icon class
//    - a CSS `content` value (outside comments) that is only one of ▸ ▾ ▴ ◂ ► ◄ ▼ ▲ + − × ✕ ✖
//    - a CSS `prefers-reduced-motion: reduce` block naming .icon, .state-icon or .role-icon that does not begin with :root:not([data-motion="anyway"])
{
  const GUIDANCE = "use Icon from src/web/icons.tsx; names and meanings are in docs/sigils/icons.md"
  const ICON_CHAR_RE = /[\u2713-\u2718\u274C\u274E\u2705\u2611]|\p{Extended_Pictographic}/u
  const VIEWBOX_RE = /viewBox\s*=\s*(?:\{\s*)?["'`]\s*0\s+0\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s*["'`]/g
  const ICON_SELECTOR_RE = /(?:^|[\s,+>~:(])\.[a-z0-9_-]*(?:icon|mark|glyph|chev|spin|chip-svg|fc-svg|way-start|way-goal)(?:$|[\s,+>~:.[)])/i
  const NON_ICON_SELECTOR_RE = /\.(?:md-chart|atlas-|way-line)/i
  const CSS_ICON_CONTENT_RE = /(?:^|[\s;{])(content\s*:\s*(["'])\s*([▸▾▴◂►◄▼▲+−×✕✖])\s*\2)(?=\s*(?:;|}|!important\b|\/|$))/gi
  const REDUCED_MOTION_RE = /@media[^{;]*\bprefers-reduced-motion\s*:\s*reduce\b[^{;]*\{/gi
  const ICON_CLASS_RE = /\.(?:icon|state-icon|role-icon)(?![a-z0-9_-])/i

  const files = [...new Glob("src/web/**/*.{ts,tsx,css}").scanSync(REPO)]
    .map(f => f.replaceAll("\\", "/"))
    .filter(f =>
      f !== "src/web/icons.tsx"
      && !f.startsWith("src/web/game/sigil/")
      && !f.startsWith("src/web/sigils/")
      && !f.startsWith("src/web/brand/"),
    )
    .sort()

  const lineAt = (src: string, idx: number) => src.slice(0, idx).split("\n").length

  for (const rel of files) {
    const src = readFileSync(join(REPO, rel), "utf8")
    const lines = src.split("\n")

    // (a) Cross, tick or emoji characters used as an icon
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i]!.match(ICON_CHAR_RE)
      if (m) {
        failures.push(`${rel}:${i + 1}: icon character "${m[0]}" found; ${GUIDANCE}`)
      }
    }

    if (rel.endsWith(".ts") || rel.endsWith(".tsx")) {
      // (b) <svg> with square viewBox <= 24
      for (const m of src.matchAll(VIEWBOX_RE)) {
        const w = Number(m[1]), h = Number(m[2])
        if (w === h && w > 0 && w <= 24) {
          const before = src.slice(Math.max(0, m.index! - 240), m.index!)
          const lastTag = before.lastIndexOf("<")
          const tagHead = lastTag >= 0 ? before.slice(lastTag) : ""
          if (/^<(?:pattern|marker)\b/i.test(tagHead)) continue
          const line = lineAt(src, m.index!)
          failures.push(`${rel}:${line}: hand-drawn svg with viewBox="0 0 ${w} ${h}"; ${GUIDANCE}`)
        }
      }

      // (c) Round line cap on an icon element in TS/TSX
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!
        if (/(?:strokeLinecap|stroke-linecap)\s*=\s*["']round["']/i.test(line)) {
          const ctx = lines.slice(Math.max(0, i - 6), i + 1).join(" ")
          if (ICON_SELECTOR_RE.test(ctx) || /className\s*=\s*["'][^"']*(?:icon|mark|glyph)/i.test(ctx)) {
            failures.push(`${rel}:${i + 1}: round line cap on icon; ${GUIDANCE}`)
          }
        }
      }
    }

    if (rel.endsWith(".css")) {
      const noComments = src.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, " "))

      // (c) Round line cap on an icon class in CSS
      for (const m of noComments.matchAll(/stroke-linecap\s*:\s*round\b/gi)) {
        const idx = m.index!
        const openBrace = noComments.lastIndexOf("{", idx)
        if (openBrace < 0) continue
        const prevClose = Math.max(noComments.lastIndexOf("}", openBrace), noComments.lastIndexOf(";", openBrace))
        const selector = noComments.slice(prevClose + 1, openBrace).trim()
        if (ICON_SELECTOR_RE.test(selector) && !NON_ICON_SELECTOR_RE.test(selector)) {
          const line = lineAt(src, idx)
          failures.push(`${rel}:${line}: round line cap on icon selector "${selector}"; ${GUIDANCE}`)
        }
      }

      // (d) Single-character icon glyphs in CSS `content` (plain separators such as · stay allowed)
      for (const m of noComments.matchAll(CSS_ICON_CONTENT_RE)) {
        const propIdx = m.index! + m[0].length - m[1]!.length
        const line = lineAt(src, propIdx)
        failures.push(`${rel}:${line}: CSS content "${m[3]}" used as icon; ${GUIDANCE}`)
      }

      // (e) `prefers-reduced-motion: reduce` blocks naming .icon, .state-icon, or .role-icon must honour data-motion="anyway"
      for (const m of noComments.matchAll(REDUCED_MOTION_RE)) {
        const openIdx = m.index! + m[0].length - 1
        let depth = 1
        let pos = openIdx + 1
        let quote = ""
        while (pos < noComments.length && depth > 0) {
          const ch = noComments[pos]!
          if (quote) {
            if (ch === "\\" && pos + 1 < noComments.length) { pos += 2; continue }
            if (ch === quote) quote = ""
          } else if (ch === '"' || ch === "'") {
            quote = ch
          } else if (ch === "{") {
            depth++
          } else if (ch === "}") {
            depth--
          }
          pos++
        }
        const body = noComments.slice(openIdx + 1, depth === 0 ? pos - 1 : pos)
        if (ICON_CLASS_RE.test(body) && !body.trimStart().startsWith(':root:not([data-motion="anyway"])')) {
          const line = lineAt(src, m.index!)
          failures.push(
            `${rel}:${line}: prefers-reduced-motion: reduce block for icons must begin with :root:not([data-motion="anyway"])`,
          )
        }
      }
    }
  }
}

if (failures.length) {
  console.error(`Checked ${entries.length} icons: ${failures.length} failure(s):`)
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}

console.log(
  `Checked ${entries.length} icons (${Object.keys(tables.ui).length} core + ${Object.keys(tables.ext).length} extended + 18 emblems), ` +
  `${ALL_QUEST_STATES.length} states, ${ALL_ROLES.length} roles, ${silhouettes.size} combinations: all passed ` +
  `(min 1.8u=${(worst18.val * 100).toFixed(1)}% [${worst18.id}], min 2.2u=${(worst22.val * 100).toFixed(1)}% [${worst22.id}]).`,
)
