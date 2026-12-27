/**
 * Permanent Victorian vampire Cathedral landmark where Angels live and verify quests.
 * Pure deterministic layout (zero host globals) plus original crisp-edge pixel-art SVG.
 */
import { memo, useMemo, type CSSProperties, type RefObject } from "react"
import type { Quest } from "../../types.ts"
import { svgUrl } from "../game/art.tsx"
import { Glyph } from "../game/kit.tsx"
import { CONTROLS_H, type Box, type WorldLayout } from "./cities.ts"
import { skyline } from "./sky.ts"
import { textWidth } from "./text-width.ts"

export type CathedralReview = {
  quest: Quest
  state: "reviewing" | "waiting" | "failed"
  active: boolean
  round: number
  proven: number
  total: number
  pending: number
  failed: number
  detail: string
}

export type CathedralTone = "calm" | "wait" | "run" | "failed"

export type CathedralSummary = {
  active: number
  waiting: number
  failed: number
  total: number
  tone: CathedralTone
  ariaLabel: string
}

export type CathedralLayout = {
  box: Box
  art: Box
  body: Box
  border: number
  font: number
  lineH: number
  fallback: boolean
  inControls?: boolean
}

/** The last step ends at row 69 of the 64 × 72 viewBox. The image uses object-fit: contain. */
export function cathedralGate({ box, art }: CathedralLayout): { x: number; y: number } {
  const scale = Math.min(art.w / 64, art.h / 72)
  return { x: box.x + art.x + art.w / 2, y: box.y + art.y + art.h / 2 + 33 * scale }
}

export function cathedralSummary(reviews: readonly CathedralReview[] = []): CathedralSummary {
  let active = 0
  let waiting = 0
  let failed = 0
  for (const review of reviews) {
    if (review.active) active++
    if (review.state === "waiting") waiting++
    if (review.state === "failed") failed++
  }
  const tone: CathedralTone = failed > 0 ? "failed" : active > 0 ? "run" : waiting > 0 ? "wait" : "calm"
  const parts: string[] = []
  if (active > 0) parts.push(active === 1 ? "1 active review" : `${active} active reviews`)
  if (waiting > 0) parts.push(`${waiting} waiting`)
  if (failed > 0) parts.push(`${failed} failed`)
  const ariaLabel = parts.length > 0
    ? `Cathedral. ${parts.join(", ")}.`
    : "Cathedral. Quiet."
  return { active, waiting, failed, total: reviews.length, tone, ariaLabel }
}

/**
 * Original 64×72 crisp-edge pixel-art Victorian vampire Cathedral:
 * dark Gothic stone, flying buttresses, pointed twin spires + tall central belfry,
 * crimson stained-glass rose and lancet windows, and a distinct winged Angel figure.
 */
export function pixelCathedral(tone: CathedralTone, active = 0, waiting = 0, failed = 0): string {
  const pieces: string[] = []
  const paint = (color: string, path: string) => pieces.push(`<path fill="${color}" d="${path}"/>`)
  const bar = (x: number, y: number, w: number, h: number) => `M${x} ${y}h${w}v${h}h-${w}Z`

  const ink = "#130b18"
  const stoneDark = "#26192c"
  const stoneMid = "#3b273e"
  const stoneLit = "#543852"
  const stoneEdge = "#7b637f"
  const slateDark = "#1e1629"
  const slateLit = "#332542"
  const moonEdge = "#a69bb2"

  const glassBright = failed > 0 ? "#ff425e" : active > 0 ? "#ff3b63" : waiting > 0 ? "#e69f44" : "#8e1c36"
  const glassCore = failed > 0 ? "#ff8b9c" : active > 0 ? "#ff92a8" : waiting > 0 ? "#ffd479" : "#b82c4a"
  const glassDeep = waiting > 0 && active === 0 && failed === 0 ? "#7a4a18" : "#4f0c1d"
  const lantern = failed > 0 ? "#ff5268" : active > 0 ? "#ff7a91" : waiting > 0 ? "#ffce70" : "#b06578"
  const halo = tone === "failed" ? "#ff687c" : tone === "run" ? "#ffd878" : tone === "wait" ? "#ffce70" : "#cbd5e1"

  // Ground plinth and base outline
  paint(ink, bar(5, 63, 54, 8) + bar(9, 59, 46, 13))
  paint(stoneDark, bar(7, 64, 50, 5) + bar(11, 60, 42, 9))
  paint(stoneEdge, bar(7, 64, 50, 1) + bar(11, 60, 42, 1))

  // Twin outer nave wings & flying buttresses
  paint(ink, bar(7, 41, 16, 23) + bar(41, 41, 16, 23))
  paint(stoneMid, bar(8, 42, 14, 21) + bar(42, 42, 14, 21))
  paint(stoneDark, bar(15, 42, 7, 21) + bar(49, 42, 7, 21))
  paint(stoneLit, bar(8, 42, 2, 21) + bar(42, 42, 2, 21))
  // Flying buttress arches
  paint(ink, bar(5, 48, 4, 3) + bar(4, 51, 3, 12) + bar(55, 48, 4, 3) + bar(57, 51, 3, 12))
  paint(stoneLit, bar(6, 49, 2, 1) + bar(5, 52, 2, 10) + bar(56, 49, 2, 1) + bar(57, 52, 2, 10))

  // Twin Gothic flanking towers with tall pointed spires
  for (const [cx, right] of [[15, false], [49, true]] as const) {
    paint(ink, bar(cx - 6, 24, 13, 20) + bar(cx - 7, 22, 15, 3))
    paint(stoneMid, bar(cx - 5, 25, 11, 18))
    paint(stoneDark, bar(cx, 25, 6, 18))
    paint(stoneLit, bar(cx - 5, 25, 2, 18) + bar(cx - 6, 23, 13, 1))
    // Pointed spire
    let spire = ""
    let spireEdge = ""
    for (let j = 0; j <= 15; j++) {
      const half = Math.max(0, Math.floor((15 - j) / 3))
      spire += bar(cx - half, 7 + j, half * 2 + 1, 1)
      spireEdge += bar(cx - half, 7 + j, 1, 1)
    }
    paint(ink, `M${cx} 4l6 19h-12Z`)
    paint(right ? slateDark : slateLit, spire)
    paint(moonEdge, spireEdge)
    // Iron finial cross
    paint(ink, bar(cx, 1, 1, 5) + bar(cx - 1, 3, 3, 1))
    paint(moonEdge, bar(cx, 2, 1, 2))
    // Tall lancet stained-glass window on each tower
    paint(ink, bar(cx - 2, 28, 5, 11))
    paint(glassDeep, bar(cx - 1, 29, 3, 9))
    paint(glassBright, bar(cx, 29, 1, 7) + bar(cx - 1, 32, 3, 4))
    paint(glassCore, bar(cx, 30, 1, 3))
    // Lower side lancet
    paint(ink, bar(cx - 2, 46, 5, 10))
    paint(glassDeep, bar(cx - 1, 47, 3, 8))
    paint(glassBright, bar(cx - 1, 49, 3, 4) + bar(cx, 48, 1, 6))
  }

  // Central Gothic nave
  paint(ink, bar(20, 29, 24, 34))
  paint(stoneMid, bar(21, 30, 22, 32))
  paint(stoneDark, bar(32, 30, 11, 32))
  paint(stoneLit, bar(21, 30, 3, 32) + bar(21, 30, 22, 2))
  // Corner pinnacles on central facade
  paint(ink, bar(20, 21, 4, 9) + bar(40, 21, 4, 9))
  paint(stoneEdge, bar(21, 22, 2, 7) + bar(41, 22, 2, 7))

  // Tall central belfry and soaring pointed vampire spire
  paint(ink, bar(25, 19, 14, 14) + bar(24, 17, 16, 3))
  paint(stoneMid, bar(26, 20, 12, 12))
  paint(stoneDark, bar(32, 20, 6, 12))
  paint(stoneLit, bar(26, 20, 2, 12) + bar(25, 18, 14, 1))
  let mainSpire = ""
  let mainEdge = ""
  for (let j = 0; j <= 14; j++) {
    const half = Math.max(0, Math.floor((14 - j) / 2.6))
    mainSpire += bar(32 - half, 3 + j, half * 2 + 1, 1)
    mainEdge += bar(32 - half, 3 + j, 1, 1)
  }
  paint(ink, "M32 0l7 18h-14Z")
  paint(slateDark, mainSpire)
  paint(moonEdge, mainEdge)
  paint(halo, bar(32, 0, 1, 3) + bar(31, 1, 3, 1))

  // Belfry lancet
  paint(ink, bar(30, 22, 5, 7))
  paint(glassDeep, bar(31, 23, 3, 5))
  paint(glassBright, bar(32, 23, 1, 4))

  // Crimson stained-glass Rose Window (centerpiece of the nave)
  paint(ink, bar(26, 35, 12, 12) + bar(25, 37, 14, 8) + bar(28, 34, 8, 14))
  paint(glassDeep, bar(27, 36, 10, 10) + bar(28, 35, 8, 12))
  paint(glassBright, bar(28, 37, 8, 8) + bar(30, 35, 4, 12))
  paint(glassCore, bar(31, 38, 2, 6) + bar(29, 40, 6, 2))
  // Rose tracery bars
  paint(ink, bar(31, 35, 2, 12) + bar(26, 40, 12, 2))

  // Pointed Gothic arched portal & flanking crimson lanterns
  paint(ink, bar(26, 51, 12, 15) + bar(28, 49, 8, 3))
  paint("#100712", bar(28, 52, 8, 13) + bar(29, 50, 6, 3))
  paint(stoneEdge, bar(27, 52, 1, 12) + bar(36, 52, 1, 12) + bar(28, 50, 8, 1))
  // Steps
  paint(stoneLit, bar(26, 65, 12, 2) + bar(24, 67, 16, 2))
  // Lantern sconces flanking the doorway
  paint(ink, bar(23, 54, 3, 4) + bar(38, 54, 3, 4))
  paint(lantern, bar(24, 55, 1, 2) + bar(39, 55, 1, 2))

  // Distinct Angel presence perched above the Gothic portal / rose balcony
  // Spread silver-ivory wings, robed silhouette, luminous halo
  paint(ink, bar(22, 47, 5, 5) + bar(37, 47, 5, 5) + bar(29, 46, 6, 11))
  // Halo
  paint(halo, bar(30, 44, 4, 1) + bar(29, 45, 1, 1) + bar(34, 45, 1, 1))
  // Wings
  paint("#cbd5e1", bar(23, 48, 4, 2) + bar(24, 50, 4, 2) + bar(37, 48, 4, 2) + bar(36, 50, 4, 2))
  paint("#f8fafc", bar(23, 48, 2, 1) + bar(39, 48, 2, 1) + bar(26, 49, 2, 2) + bar(36, 49, 2, 2))
  // Head & robe
  paint("#f8fafc", bar(30, 46, 4, 3) + bar(30, 49, 4, 6))
  paint("#94a3b8", bar(32, 49, 2, 6))
  // Crimson stole on active/failed, gold on waiting
  paint(tone === "wait" ? "#ffce70" : tone === "calm" ? "#64748b" : "#e11d48", bar(31, 49, 2, 5))

  // Subtle top-edge status crown pixels on failed or active
  if (active > 0 || failed > 0) {
    paint(failed > 0 ? "#ff425e" : "#ff6b8b", bar(15, 3, 1, 1) + bar(49, 3, 1, 1))
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 72" shape-rendering="crispEdges">${pieces.join("")}</svg>`
}

function cardBounds(card: { box: Box; art: Box }, pad = 4): Box {
  const x0 = Math.min(card.box.x, card.box.x + card.art.x) - pad
  const y0 = Math.min(card.box.y, card.box.y + card.art.y) - pad
  const x1 = Math.max(card.box.x + card.box.w, card.box.x + card.art.x + card.art.w) + pad
  const y1 = Math.max(card.box.y + card.box.h, card.box.y + card.art.y + card.art.h) + pad
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

function overlapArea(a: Box, b: Box): number {
  const x = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
  const y = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
  return x > 0 && y > 0 ? x * y : 0
}

/** Sample a few points along an SVG path (`M`, `L`, `C`) so the Cathedral avoids traveling parties. */
function roadPartyBoxes(d: string): Box[] {
  const out: Box[] = []
  const tokens = d.match(/[MLC]|-?\d+(?:\.\d+)?/g)
  if (!tokens) return out
  let i = 0
  let cmd = ""
  let cx = 0
  let cy = 0
  const pushBox = (x: number, y: number) => {
    out.push({ x: x - 16, y: y - 16, w: 32, h: 32 })
  }
  while (i < tokens.length) {
    const t = tokens[i]!
    if (t === "M" || t === "L" || t === "C") {
      cmd = t
      i++
      continue
    }
    if (cmd === "M" && i + 1 < tokens.length) {
      cx = Number(tokens[i]!)
      cy = Number(tokens[i + 1]!)
      i += 2
      cmd = "L"
    } else if (cmd === "L" && i + 1 < tokens.length) {
      const nx = Number(tokens[i]!)
      const ny = Number(tokens[i + 1]!)
      pushBox((cx + nx) / 2, (cy + ny) / 2)
      cx = nx
      cy = ny
      i += 2
    } else if (cmd === "C" && i + 5 < tokens.length) {
      const x1 = Number(tokens[i]!)
      const y1 = Number(tokens[i + 1]!)
      const x2 = Number(tokens[i + 2]!)
      const y2 = Number(tokens[i + 3]!)
      const x3 = Number(tokens[i + 4]!)
      const y3 = Number(tokens[i + 5]!)
      for (const s of [0.25, 0.5, 0.75]) {
        const u = 1 - s
        const px = u * u * u * cx + 3 * u * u * s * x1 + 3 * u * s * s * x2 + s * s * s * x3
        const py = u * u * u * cy + 3 * u * u * s * y1 + 3 * u * s * s * y2 + s * s * s * y3
        pushBox(px, py)
      }
      cx = x3
      cy = y3
      i += 6
    } else {
      i++
    }
  }
  return out
}

// Preferred secondary anchors relative to the world frame (upper flanks first).
const ANCHORS: readonly [number, number][] = [
  [0.78, 0.28],
  [0.22, 0.28],
  [0.84, 0.44],
  [0.16, 0.44],
  [0.76, 0.72],
  [0.24, 0.72],
  [0.50, 0.22],
  [0.50, 0.80],
  [0.88, 0.20],
  [0.12, 0.20],
  [0.88, 0.78],
  [0.12, 0.78],
]

/**
 * Deterministic free-space placement for the Cathedral using WorldLayout only.
 * Never mutates city slots, Citadel coordinates, or roads. Keeps the building
 * secondary to the Citadel and always reachable with a >= 44px button target.
 */
export function cathedralLayout(layout: WorldLayout): CathedralLayout {
  const upright = placeCathedral(layout, false)
  if (!upright.fallback) return upright
  // Short maps can leave a wide, shallow gap below the Citadel.
  const beside = placeCathedral(layout, true)
  return beside.fallback ? upright : beside
}

/** A full phone grid still has a slot between the party list and the zoom
 * controls. Use the same map coordinates for its gate, label and road. */
export function cathedralInControls(layout: WorldLayout): CathedralLayout | undefined {
  const { x, y, z } = layout.fit
  const width = layout.width * z + 2 * x
  if (!layout.whole || layout.citadel.art.y < 0 || width < 350) return
  const site = placeCathedral(layout, true)
  // Reserve 104px on the left for Expand and Parties, 142px on the right for zoom.
  const span = (site.box.w + site.art.w) * z
  if (width < 246 + span) return
  const left = 104 + (width - 246 - span) / 2
  const top = (CONTROLS_H - site.box.h * z) / 2
  const box = { ...site.box, x: (left - x) / z + site.art.w, y: layout.height + (y + top) / z }
  return { ...site, box, inControls: true }
}

function placeCathedral(layout: WorldLayout, beside: boolean): CathedralLayout {
  const compact = layout.size === "tight"
  // The grid can shrink the entire world. Keep its landmark readable and tappable at the fitted scale.
  const font = Math.max(compact ? 12 : 13, Math.ceil(12 / layout.fit.z))
  const lineH = font + 4
  const border = 1
  const w = Math.max(84, Math.ceil(textWidth("Cathedral", font)) + 18)
  const h = Math.max(Math.ceil(44 / layout.fit.z), lineH * 2 + 12)

  // Strictly secondary to the Citadel's art height.
  const maxArtH = compact ? 54 : 74
  const scaled = Math.round(layout.citadel.art.h * 0.74)
  const underCitadel = layout.citadel.art.h > 36 ? layout.citadel.art.h - 4 : layout.citadel.art.h
  // Leave room for the road to turn into the steps above the opaque label.
  const apron = 10
  const fitHeight = Math.max(32, layout.height - h - apron - 10)
  const artH = beside ? 32 : Math.max(32, Math.min(scaled, maxArtH, underCitadel, fitHeight))
  const artW = Math.round(artH * (64 / 72))
  const art: Box = beside
    ? { x: -artW, y: h - artH - apron, w: artW, h: artH }
    : { x: Math.round((w - artW) / 2), y: -artH - apron, w: artW, h: artH }
  const body: Box = { x: 4, y: 4, w: w - 8, h: h - 8 }

  const span = beside ? w + artW : Math.max(w, artW)
  const above = beside ? 0 : artH + apron
  const tall = h + above

  const hasSky = layout.citadel.art.y < 0
  const sky = hasSky ? skyline(layout.width, layout.height + CONTROLS_H) : undefined
  const grid = !hasSky && beside
  const hard: Box[] = [
    cardBounds(layout.citadel, grid ? 0 : 6),
    ...layout.cities.map(city => cardBounds(city, grid ? 0 : beside ? 2 : 4)),
  ]
  if (sky) hard.push(sky.sun)

  // On a fitted grid the party list opens at the top left. Keep that
  // corner clear when another slot is available, even at reduced scale.
  const soft: Box[] = []
  if (!hasSky && layout.whole) {
    const { x, y, z } = layout.fit
    soft.push({ x: -x / z, y: -y / z, w: 80 / z, h: 56 / z })
  }
  for (const road of layout.roads) {
    soft.push(...roadPartyBoxes(road.d))
  }

  const maxX = Math.max(4, layout.width - span - 4)
  const maxY = Math.max(4, layout.height - tall - 4)
  // A compact grid can leave exactly one 44px row beside the northern city.
  const minY = sky ? Math.max(4, Math.min(sky.ground + 5 - (art.y + above + art.h), maxY)) : grid ? 1 : 4

  const clampX = (x: number) => Math.round(Math.min(maxX, Math.max(4, x)))
  const clampY = (y: number) => Math.round(Math.min(maxY, Math.max(minY, y)))

  const xs = new Set<number>([4, maxX])
  const ys = new Set<number>([minY, maxY])
  const anchorPts = ANCHORS.map(([fx, fy]) => {
    const px = clampX(layout.width * fx - span / 2)
    const py = clampY(layout.height * fy - above)
    xs.add(px)
    ys.add(py)
    return { x: px, y: py }
  })
  for (const b of hard) {
    xs.add(clampX(b.x - span - 6))
    xs.add(clampX(b.x + b.w + 6))
    ys.add(clampY(b.y - tall - 6))
    ys.add(clampY(b.y + b.h + 6))
  }

  const anchorCost = (x: number, y: number) => {
    let best = Infinity
    for (let i = 0; i < anchorPts.length; i++) {
      const a = anchorPts[i]!
      const cost = (x - a.x) ** 2 + (y - a.y) ** 2 + i * 2500
      if (cost < best) best = cost
    }
    return best
  }

  let bestClean: { x: number; y: number; cost: number } | undefined
  let bestNoHard: { x: number; y: number; soft: number; cost: number } | undefined
  let bestFallback: { x: number; y: number; hard: number; soft: number; cost: number } | undefined

  for (const x of xs) {
    for (const y of ys) {
      const foot: Box = { x, y, w: span, h: tall }
      let hardOv = 0
      for (const b of hard) hardOv += overlapArea(foot, b)
      let softOv = 0
      for (const b of soft) softOv += overlapArea(foot, b)
      const cost = anchorCost(x, y)

      if (hardOv === 0 && softOv === 0) {
        if (!bestClean || cost < bestClean.cost) bestClean = { x, y, cost }
      } else if (hardOv === 0) {
        if (!bestNoHard || softOv < bestNoHard.soft || (softOv === bestNoHard.soft && cost < bestNoHard.cost)) {
          bestNoHard = { x, y, soft: softOv, cost }
        }
      }
      if (
        !bestFallback
        || hardOv < bestFallback.hard
        || (hardOv === bestFallback.hard && softOv < bestFallback.soft)
        || (hardOv === bestFallback.hard && softOv === bestFallback.soft && cost < bestFallback.cost)
      ) {
        bestFallback = { x, y, hard: hardOv, soft: softOv, cost }
      }
    }
  }

  const chosen = bestClean ?? bestNoHard ?? bestFallback ?? { x: clampX(layout.width - span - 8), y: minY }
  const fallback = !bestClean && !bestNoHard
  const boxX = chosen.x - Math.min(0, art.x)
  const boxY = chosen.y + above

  return {
    box: { x: boxX, y: boxY, w, h },
    art,
    body,
    border,
    font,
    lineH,
    fallback,
  }
}

function boxStyle(box: Box, border = 0): CSSProperties {
  return {
    left: `${box.x - border}px`,
    top: `${box.y - border}px`,
    width: `${box.w}px`,
    height: `${box.h}px`,
  }
}

export type CathedralProps = {
  layout: CathedralLayout
  reviews?: readonly CathedralReview[]
  open: boolean
  onSelect: () => void
  onFocus?: (box: Box) => void
  buttonRef?: RefObject<HTMLButtonElement | null>
}

export const Cathedral = memo(function Cathedral({
  layout,
  reviews,
  open,
  onSelect,
  onFocus,
  buttonRef,
}: CathedralProps) {
  const summary = useMemo(() => cathedralSummary(reviews), [reviews])
  const artSrc = useMemo(
    () => svgUrl(pixelCathedral(summary.tone, summary.active, summary.waiting, summary.failed)),
    [summary.tone, summary.active, summary.waiting, summary.failed],
  )
  const { box, art, body, border, font, lineH } = layout
  const hasCues = summary.active > 0 || summary.waiting > 0 || summary.failed > 0

  return (
    <button
      ref={buttonRef}
      type="button"
      className="atlas-cathedral"
      data-place="cathedral"
      data-tone={summary.tone}
      data-active={summary.active}
      data-waiting={summary.waiting}
      data-failed={summary.failed}
      data-fallback={layout.fallback || undefined}
      data-selected={open || undefined}
      aria-label={summary.ariaLabel}
      aria-expanded={open}
      style={{ ...boxStyle(box), borderWidth: `${border}px` }}
      onClick={e => {
        e.stopPropagation()
        onSelect()
      }}
      onFocus={e => {
        if (e.currentTarget.matches(":focus-visible")) onFocus?.(box)
      }}
    >
      <span
        className="atlas-cathedral-frame"
        style={boxStyle(art, border)}
        aria-hidden="true"
      >
        <img
          className="atlas-cathedral-art"
          src={artSrc}
          width={art.w}
          height={art.h}
          alt=""
          draggable={false}
        />
      </span>
      <span
        className="atlas-cathedral-body"
        style={{ ...boxStyle(body, border), fontSize: `${font}px`, lineHeight: `${lineH}px` }}
      >
        <span className="atlas-cathedral-name">Cathedral</span>
        <span className="atlas-cathedral-cues">
          {!hasCues && (
            <span className="atlas-cathedral-cue" data-kind="quiet">Quiet</span>
          )}
          {summary.active > 0 && (
            <span className="atlas-cathedral-cue" data-kind="active">
              <Glyph name="judge" size={12} />
              <span>{summary.active}</span>
            </span>
          )}
          {summary.waiting > 0 && (
            <span className="atlas-cathedral-cue" data-kind="waiting">
              <Glyph name="clock" size={12} />
              <span>{summary.waiting}</span>
            </span>
          )}
          {summary.failed > 0 && (
            <span className="atlas-cathedral-cue" data-kind="failed">
              <Glyph name="stuck" size={12} />
              <span>{summary.failed}</span>
            </span>
          )}
        </span>
      </span>
    </button>
  )
})
