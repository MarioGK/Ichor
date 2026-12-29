/**
 * Inbox offscreen moment presenter for wound, back and stuck events.
 * Owns its local FIFO queue, responsive non-overlapping geometry, lazy canvas
 * drawing, paired high-contrast caption, reading-time clock and full cleanup.
 */
import { onLive } from "../live.ts"
import { inboxAccess } from "./inbox-routing.ts"
import { IMPACT_COLORS } from "./palette.ts"
import { POWER, prefs, reducedMotion, subscribePrefs, watchDevice } from "./prefs.ts"
import { clamp, halo, inOut, lerp, out3, span } from "./scenes.ts"
import { MOMENT_INFO, type MomentDetail, type Strength } from "./types.ts"

export type InboxRect = {
  x: number
  y: number
  width: number
  height: number
}

export type InboxSafeInsets = {
  top: number
  right: number
  bottom: number
  left: number
}

export type InboxLayoutInput = {
  /** Visual viewport rectangle in CSS pixels (including offsetLeft / offsetTop). */
  viewport: InboxRect
  /** Safe-area insets (notch, home indicator, rounded corners) in CSS pixels. */
  safe: InboxSafeInsets
  /** Occupied regions to keep clear (tabbar, nav, editor, headers, caption bar, dialogs). */
  occupied: readonly InboxRect[]
  /** Optional Inbox content column rect so desktop can prefer free side space. */
  content?: InboxRect
  /** Returns wrapped caption box dimensions for a given maximum width. */
  measureText: (maxWidth: number) => { width: number; height: number }
  /** Current visual strength setting. */
  strength: Strength
}

export type InboxPlacementMode = "beside" | "band-bottom" | "band-top" | "text-only" | "deferred"

export type InboxPlacement = {
  mode: InboxPlacementMode
  axis: "row" | "column"
  /** Safe viewport bounds after applying safe-area insets and outer padding. */
  container: InboxRect
  /** Canvas rect for artwork, or null when deferred due to constrained space or strength="none". */
  art: InboxRect | null
  /** Wrapped text rect for state + quest + title + explanation, or null for strength="none". */
  caption: InboxRect | null
  /** Combined non-overlapping region around art and caption. */
  region: InboxRect | null
  /** Responsive scale derived from both available axes. */
  scale: number
  /** Pixel gap between artwork and caption (0 when either is absent). */
  gap: number
}

type InboxMomentKind = "wound" | "back" | "stuck"

type QueuedMoment = {
  detail: MomentDetail
  kind: InboxMomentKind
  state: string
  caption: string
  durationMs: number
}

const PAD = 8
const GAP = 12
const MIN_ART_W = 148
const MIN_ART_H = 74
const MIN_TEXT_W = 160
const GUTTER_MIN_W = 200
const MIN_CONTENT_H = 140
const STRENGTH_SCALE: Record<Strength, number> = {
  none: 0,
  calm: 0.82,
  strong: 1,
  wild: 1.18,
}

const MOTIF_LENGTH_S: Record<InboxMomentKind, number> = {
  wound: 0.95,
  back: 1.35,
  stuck: 1.45,
}

const MOTIF_STILL_S: Record<InboxMomentKind, number> = {
  wound: 0.42,
  back: 0.62,
  stuck: 0.72,
}

const TAU = Math.PI * 2

export function rectsOverlap(a: InboxRect, b: InboxRect, tol = 1): boolean {
  return (
    a.x < b.x + b.width - tol &&
    b.x < a.x + a.width - tol &&
    a.y < b.y + b.height - tol &&
    b.y < a.y + a.height - tol
  )
}

export function rectInside(inner: InboxRect, outer: InboxRect, tol = 1): boolean {
  return (
    inner.x >= outer.x - tol &&
    inner.y >= outer.y - tol &&
    inner.x + inner.width <= outer.x + outer.width + tol &&
    inner.y + inner.height <= outer.y + outer.height + tol
  )
}

export function rectGap(a: InboxRect, b: InboxRect): number {
  return Math.max(
    0,
    a.x - (b.x + b.width),
    b.x - (a.x + a.width),
    a.y - (b.y + b.height),
    b.y - (a.y + a.height),
  )
}

function unionRect(a: InboxRect, b: InboxRect): InboxRect {
  const x = Math.min(a.x, b.x)
  const y = Math.min(a.y, b.y)
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  }
}

function intersectRect(a: InboxRect, b: InboxRect): InboxRect | null {
  const x = Math.max(a.x, b.x)
  const y = Math.max(a.y, b.y)
  const right = Math.min(a.x + a.width, b.x + b.width)
  const bottom = Math.min(a.y + a.height, b.y + b.height)
  if (right <= x || bottom <= y) return null
  return { x, y, width: right - x, height: bottom - y }
}

function isClear(rect: InboxRect, occupied: readonly InboxRect[]): boolean {
  return occupied.every(o => !rectsOverlap(rect, o))
}

function clampRect(r: InboxRect, bounds: InboxRect): InboxRect {
  const x = clamp(r.x, bounds.x, Math.max(bounds.x, bounds.x + bounds.width - r.width))
  const y = clamp(r.y, bounds.y, Math.max(bounds.y, bounds.y + bounds.height - r.height))
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(Math.min(r.width, bounds.width)),
    height: Math.round(Math.min(r.height, bounds.height)),
  }
}

/**
 * Pure vertical free-interval splitter for a given horizontal span [left, right].
 * Excludes occupied rects that horizontally overlap [left, right].
 */
function freeVerticalBands(
  left: number,
  right: number,
  top: number,
  bottom: number,
  occupied: readonly InboxRect[],
): [number, number][] {
  const blocked: [number, number][] = []
  for (const o of occupied) {
    if (o.width <= 0 || o.height <= 0) continue
    if (o.x + o.width <= left + 1 || o.x >= right - 1) continue
    const bt = Math.max(top, o.y)
    const bb = Math.min(bottom, o.y + o.height)
    if (bb > bt) blocked.push([bt, bb])
  }
  blocked.sort((a, b) => a[0] - b[0])
  const merged: [number, number][] = []
  for (const seg of blocked) {
    const last = merged.at(-1)
    if (last && seg[0] <= last[1]) last[1] = Math.max(last[1], seg[1])
    else merged.push([seg[0], seg[1]])
  }
  const free: [number, number][] = []
  let cursor = top
  for (const [bt, bb] of merged) {
    if (bt - cursor > 1) free.push([cursor, bt])
    cursor = Math.max(cursor, bb)
  }
  if (bottom - cursor > 1) free.push([cursor, bottom])
  return free
}

function artSizeForBand(
  availW: number,
  availH: number,
  factor: number,
  preferredMaxW: number,
  preferredMaxH: number,
): { width: number; height: number; scale: number } | null {
  if (availW < MIN_ART_W || availH < MIN_ART_H) return null
  const width = Math.floor(clamp(Math.min(availW, preferredMaxW * factor), MIN_ART_W, availW))
  const height = Math.floor(
    clamp(Math.min(availH, Math.min(width * 0.56, preferredMaxH * factor)), MIN_ART_H, availH),
  )
  if (width < MIN_ART_W || height < MIN_ART_H) return null
  const scale = Math.min(width / 220, height / 110)
  return { width, height, scale }
}

function bestTextOnly(
  container: InboxRect,
  occupied: readonly InboxRect[],
  measureText: InboxLayoutInput["measureText"],
): InboxRect | null {
  const maxW = Math.max(120, container.width)
  const measured = measureText(maxW)
  const w = Math.min(maxW, Math.max(120, Math.ceil(measured.width)))
  const h = Math.max(36, Math.ceil(measured.height))
  if (h > container.height) return null
  const bands = freeVerticalBands(
    container.x,
    container.x + container.width,
    container.y,
    container.y + container.height,
    occupied,
  )
  const fitting = bands
    .filter(([t, b]) => b - t >= h)
    .sort((a, b) => {
      const aBottom = a[1] >= container.y + container.height / 2 ? 1 : 0
      const bBottom = b[1] >= container.y + container.height / 2 ? 1 : 0
      if (aBottom !== bBottom) return bBottom - aBottom
      return (b[1] - b[0]) - (a[1] - a[0])
    })
  for (const [bt, bb] of fitting) {
    const y = bb >= container.y + container.height / 2 ? bb - h : bt
    const candidate = clampRect({ x: container.x + (container.width - w) / 2, y, width: w, height: h }, container)
    if (rectInside(candidate, container) && isClear(candidate, occupied)) return candidate
  }
  return null
}

function horizontalFreeSpan(container: InboxRect, occupied: readonly InboxRect[]): { left: number; right: number } {
  let left = container.x
  let right = container.x + container.width
  const tall = container.height * 0.65
  for (const o of occupied) {
    if (o.height < tall) continue
    if (o.y + o.height <= container.y + 1 || o.y >= container.y + container.height - 1) continue
    const mid = o.x + o.width / 2
    if (mid < container.x + container.width * 0.35 && o.x + o.width > left) {
      left = Math.max(left, o.x + o.width + PAD)
    } else if (mid > container.x + container.width * 0.65 && o.x < right) {
      right = Math.min(right, o.x - PAD)
    }
  }
  return { left: Math.round(left), right: Math.round(right) }
}

/**
 * Deterministic placement planner for Inbox offscreen moments.
 * Prefers free side gutter space on wide desktops, otherwise a clear bottom or
 * top band sized from both available axes. When space is constrained, keeps
 * readable wrapping text and defers artwork (`art: null`).
 */
export function planInboxPlacement(input: InboxLayoutInput): InboxPlacement {
  const { viewport, safe, occupied, content, measureText, strength } = input
  const rawLeft = viewport.x + safe.left + PAD
  const top = viewport.y + safe.top + PAD
  const rawRight = viewport.x + viewport.width - safe.right - PAD
  const bottom = viewport.y + viewport.height - safe.bottom - PAD
  const rawContainer: InboxRect = {
    x: Math.round(rawLeft),
    y: Math.round(top),
    width: Math.max(0, Math.round(rawRight - rawLeft)),
    height: Math.max(0, Math.round(bottom - top)),
  }
  const { left, right } = horizontalFreeSpan(rawContainer, occupied)
  const container: InboxRect = {
    x: left,
    y: Math.round(top),
    width: Math.max(0, right - left),
    height: Math.max(0, Math.round(bottom - top)),
  }

  if (strength === "none") {
    return {
      mode: "text-only",
      axis: "column",
      container,
      art: null,
      caption: null,
      region: null,
      scale: 0,
      gap: 0,
    }
  }

  if (container.width < 120 || container.height < 40) {
    return {
      mode: "deferred",
      axis: "column",
      container,
      art: null,
      caption: null,
      region: null,
      scale: 0,
      gap: 0,
    }
  }

  const factor = STRENGTH_SCALE[strength]

  // 1. Try free side gutter beside the Inbox content column (desktop).
  if (content) {
    const gutters: { left: number; right: number; side: "right" | "left" }[] = [
      { left: content.x + content.width + GAP, right, side: "right" },
      { left, right: content.x - GAP, side: "left" },
    ]
    for (const g of gutters) {
      const gw = g.right - g.left
      if (gw < GUTTER_MIN_W) continue
      const bands = freeVerticalBands(g.left, g.right, top, bottom, occupied)
      for (const [bt, bb] of bands) {
        const bh = bb - bt
        if (bh < MIN_ART_H + GAP + 44) continue
        const capW = Math.min(gw, Math.floor(320 * Math.max(1, factor * 0.95)))
        const measured = measureText(capW)
        const textH = Math.ceil(measured.height)
        const textW = Math.min(capW, Math.max(MIN_TEXT_W, Math.ceil(measured.width)))
        const availArtH = bh - textH - GAP
        const artBox = artSizeForBand(gw, availArtH, factor, 300, 190)
        if (!artBox) continue
        const totalH = artBox.height + GAP + textH
        const startY = Math.round(clamp(bt + (bh - totalH) * 0.35, bt, bb - totalH))
        const colW = Math.max(artBox.width, textW)
        const colX = Math.round(g.left + (gw - colW) / 2)
        const art: InboxRect = {
          x: Math.round(colX + (colW - artBox.width) / 2),
          y: startY,
          width: artBox.width,
          height: artBox.height,
        }
        const caption: InboxRect = {
          x: Math.round(colX + (colW - textW) / 2),
          y: startY + artBox.height + GAP,
          width: textW,
          height: textH,
        }
        if (isClear(art, occupied) && isClear(caption, occupied)) {
          return {
            mode: "beside",
            axis: "column",
            container,
            art,
            caption,
            region: unionRect(art, caption),
            scale: artBox.scale,
            gap: GAP,
          }
        }
      }
    }
  }

  // 2. Try horizontal safe bands inside the container (bottom preferred so top stays calm).
  const bands = freeVerticalBands(left, right, top, bottom, occupied)
  const orderedBands = bands
    .map(([bt, bb]) => ({ bt, bb, h: bb - bt, anchor: bb >= (top + bottom) / 2 ? "band-bottom" as const : "band-top" as const }))
    .sort((a, b) => {
      if (a.anchor !== b.anchor) return a.anchor === "band-bottom" ? -1 : 1
      return b.h - a.h
    })

  for (const band of orderedBands) {
    const availW = container.width
    const availH = band.h
    // Wide viewport: row layout pairs large artwork beside readable wrapping caption.
    if (availW >= 560) {
      const targetArtW = Math.floor(clamp(availW * 0.28 * factor, 180, Math.min(360 * factor, availW * 0.44)))
      const capMaxW = Math.min(520, availW - targetArtW - GAP)
      if (capMaxW >= MIN_TEXT_W) {
        const measured = measureText(capMaxW)
        const textH = Math.ceil(measured.height)
        const textW = Math.min(capMaxW, Math.max(MIN_TEXT_W, Math.ceil(measured.width)))
        const artAvailW = Math.min(targetArtW, availW - textW - GAP)
        const artAvailH = Math.min(availH, Math.max(MIN_ART_H, textH + 24, 156 * factor))
        const artBox = artSizeForBand(artAvailW, artAvailH, factor, 360, 176)
        if (artBox) {
          const totalW = artBox.width + GAP + textW
          const totalH = Math.max(artBox.height, textH)
          if (totalH <= availH) {
            const x = Math.round(left + (availW - totalW) / 2)
            const y = band.anchor === "band-bottom"
              ? Math.round(band.bb - totalH)
              : Math.round(band.bt)
            const art: InboxRect = {
              x,
              y: Math.round(y + (totalH - artBox.height) / 2),
              width: artBox.width,
              height: artBox.height,
            }
            const caption: InboxRect = {
              x: x + artBox.width + GAP,
              y: Math.round(y + (totalH - textH) / 2),
              width: textW,
              height: textH,
            }
            if (isClear(art, occupied) && isClear(caption, occupied)) {
              return {
                mode: band.anchor,
                axis: "row",
                container,
                art,
                caption,
                region: unionRect(art, caption),
                scale: artBox.scale,
                gap: GAP,
              }
            }
          }
        }
      }
    }

    // Phone / narrow width: column layout gives full width to BOTH distinctive art and wrapping text.
    const capMaxW = availW
    const measured = measureText(capMaxW)
    const textH = Math.ceil(measured.height)
    const textW = Math.min(capMaxW, Math.max(Math.min(MIN_TEXT_W, capMaxW), Math.ceil(measured.width)))
    const maxArtH = availH - textH - GAP
    const artBox = artSizeForBand(availW, maxArtH, factor, Math.min(340, availW), 144)
    if (artBox) {
      const totalH = artBox.height + GAP + textH
      if (totalH <= availH) {
        const y = band.anchor === "band-bottom"
          ? Math.round(band.bb - totalH)
          : Math.round(band.bt)
        const art: InboxRect = {
          x: Math.round(left + (availW - artBox.width) / 2),
          y,
          width: artBox.width,
          height: artBox.height,
        }
        const caption: InboxRect = {
          x: Math.round(left + (availW - textW) / 2),
          y: y + artBox.height + GAP,
          width: textW,
          height: textH,
        }
        if (isClear(art, occupied) && isClear(caption, occupied)) {
          return {
            mode: band.anchor,
            axis: "column",
            container,
            art,
            caption,
            region: unionRect(art, caption),
            scale: artBox.scale,
            gap: GAP,
          }
        }
      }
    }
  }

  // 3. Constrained space: keep readable wrapping text only when a clear band fits;
  // otherwise defer until safe rather than painting over Inbox content.
  const caption = bestTextOnly(container, occupied, measureText)
  if (!caption) {
    return {
      mode: "deferred",
      axis: "column",
      container,
      art: null,
      caption: null,
      region: null,
      scale: 0,
      gap: 0,
    }
  }
  return {
    mode: "text-only",
    axis: "column",
    container,
    art: null,
    caption,
    region: caption,
    scale: 0,
    gap: 0,
  }
}

/**
 * Deterministic text size estimator used by tests when no DOM measurement is available.
 * Approximates wrapping at ~7.6px per character and 18.5px per line plus padding.
 */
export function estimateCaptionSize(state: string, caption: string, maxWidth: number): { width: number; height: number } {
  const usable = Math.max(88, maxWidth - 24)
  const charsPerLine = Math.max(10, Math.floor(usable / 7.4))
  const wrapLines = (text: string): number => {
    const words = text.trim().split(/\s+/).filter(Boolean)
    if (!words.length) return 0
    let lines = 1
    let col = 0
    for (const word of words) {
      if (word.length > charsPerLine) {
        if (col > 0) {
          lines++
          col = 0
        }
        const extra = Math.ceil(word.length / charsPerLine) - 1
        lines += extra
        col = word.length - extra * charsPerLine
        continue
      }
      if (col === 0) col = word.length
      else if (col + 1 + word.length <= charsPerLine) col += 1 + word.length
      else {
        lines++
        col = word.length
      }
    }
    return lines
  }
  const stateLines = wrapLines(state)
  const bodyLines = wrapLines(caption)
  const lineCount = Math.max(1, stateLines + bodyLines)
  const longest = Math.max(state.length, caption.length)
  const width = Math.min(maxWidth, Math.max(160, Math.ceil(longest * 7.4 + 28)))
  const height = Math.ceil(16 + lineCount * 19 + (stateLines && bodyLines ? 4 : 0))
  return { width, height }
}

// --- Lazy dark-language Canvas rendering (no cardVeil, no app-wide dimming) ---

function drawWoundMotif(
  c: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  power: number,
) {
  const len = MOTIF_LENGTH_S.wound
  const cut = out3(span(t, 0, len * 0.38))
  const pulse = 1 + 0.08 * Math.sin(clamp(t / len) * Math.PI * 2)
  const cx = w / 2
  const cy = h / 2
  const rx = w * 0.45
  const ry = h * 0.45

  // Local arterial origin glow (no dark veil).
  halo(c, cx, cy, Math.min(w, h) * 0.56 * pulse, `rgba(237, 28, 43, ${clamp(0.36 * power, 0.22, 0.55)})`)

  // Primary jagged fault + 3 branching secondary fissures sized from both axes.
  const branches: readonly [number, number][][] = [
    [
      [cx - rx, cy - ry * 0.86],
      [cx - rx * 0.42, cy - ry * 0.14],
      [cx - rx * 0.08, cy + ry * 0.3],
      [cx + rx * 0.34, cy - ry * 0.2],
      [cx + rx, cy + ry * 0.82],
    ],
    [
      [cx - rx * 0.42, cy - ry * 0.14],
      [cx - rx * 0.68, cy + ry * 0.48],
      [cx - rx * 0.88, cy + ry * 0.88],
    ],
    [
      [cx - rx * 0.08, cy + ry * 0.3],
      [cx + rx * 0.06, cy + ry * 0.92],
    ],
    [
      [cx + rx * 0.34, cy - ry * 0.2],
      [cx + rx * 0.62, cy - ry * 0.88],
    ],
  ]

  const strokeScale = clamp(Math.min(w / 220, h / 100), 0.75, 1.5)
  c.save()
  c.lineCap = "square"
  c.lineJoin = "miter"
  for (let b = 0; b < branches.length; b++) {
    const pts = branches[b]!
    const isMain = b === 0
    const segs = pts.length - 1
    const delay = isMain ? 0 : 0.14
    const prog = clamp((cut - delay) / (1 - delay)) * segs
    if (prog <= 0) continue
    const trace = () => {
      c.beginPath()
      c.moveTo(pts[0]![0], pts[0]![1])
      for (let i = 0; i < segs; i++) {
        const f = clamp(prog - i)
        if (f <= 0) break
        c.lineTo(lerp(pts[i]![0], pts[i + 1]![0], f), lerp(pts[i]![1], pts[i + 1]![1], f))
      }
    }
    trace()
    c.lineWidth = (isMain ? 12 : 7.5) * strokeScale
    c.strokeStyle = "rgba(212, 19, 40, 0.82)"
    c.stroke()
    trace()
    c.lineWidth = (isMain ? 6.5 : 4) * strokeScale
    c.strokeStyle = IMPACT_COLORS.crimson
    c.stroke()
    trace()
    c.lineWidth = (isMain ? 2.6 : 1.6) * strokeScale
    c.strokeStyle = IMPACT_COLORS.ivory
    c.stroke()
  }

  // Sharp shard diamond ticks radiating from fault center.
  const tickProg = out3(span(t, 0.08, len * 0.55))
  const spread = (14 + 26 * tickProg) * strokeScale
  const shards: readonly [number, number, number][] = [
    [-0.9, -0.7, 6],
    [0.95, -0.65, 5.5],
    [0.75, 0.72, 5],
    [-0.78, 0.65, 5],
  ]
  for (const [dx, dy, size] of shards) {
    const sx = cx + dx * spread
    const sy = cy + dy * spread * 0.75
    const r = size * strokeScale * (0.5 + 0.5 * tickProg)
    c.beginPath()
    c.moveTo(sx, sy - r)
    c.lineTo(sx + r * 0.75, sy)
    c.lineTo(sx, sy + r)
    c.lineTo(sx - r * 0.75, sy)
    c.closePath()
    c.fillStyle = IMPACT_COLORS.pale
    c.fill()
    c.lineWidth = 1.4
    c.strokeStyle = IMPACT_COLORS.ivory
    c.stroke()
  }
  c.restore()
}

function drawBackMotif(
  c: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  power: number,
) {
  const len = MOTIF_LENGTH_S.back
  const grow = out3(span(t, 0.02, len * 0.35))
  const slide = out3(span(t, 0.08, len * 0.62))
  const cx = w / 2
  const cy = h / 2
  const s = clamp(Math.min(w / 220, h / 100), 0.72, 1.55)

  // Local crimson flash on right origin.
  halo(c, cx + w * 0.16, cy, Math.min(w, h) * 0.5, `rgba(237, 28, 43, ${clamp(0.38 * power, 0.22, 0.55)})`)

  // Fracture rays behind the return arrow.
  const rays: readonly [number, number][][] = [
    [[cx + w * 0.14, cy], [cx + w * 0.32, cy - h * 0.38], [cx + w * 0.44, cy - h * 0.26]],
    [[cx + w * 0.14, cy], [cx + w * 0.3, cy + h * 0.36], [cx + w * 0.42, cy + h * 0.42]],
    [[cx - w * 0.08, cy - h * 0.06], [cx - w * 0.38, cy - h * 0.38]],
  ]
  c.save()
  c.lineCap = "square"
  c.lineJoin = "miter"
  for (const pts of rays) {
    const prog = grow * (pts.length - 1)
    const trace = () => {
      c.beginPath()
      c.moveTo(pts[0]![0], pts[0]![1])
      for (let i = 0; i < pts.length - 1; i++) {
        const f = clamp(prog - i)
        if (f <= 0) break
        c.lineTo(lerp(pts[i]![0], pts[i + 1]![0], f), lerp(pts[i]![1], pts[i + 1]![1], f))
      }
    }
    trace()
    c.lineWidth = 7 * s
    c.strokeStyle = "rgba(212, 19, 40, 0.78)"
    c.stroke()
    trace()
    c.lineWidth = 2.6 * s
    c.strokeStyle = IMPACT_COLORS.ivory
    c.stroke()
  }

  // Large, unmistakable leftward return arrow sliding cleanly left.
  const shift = lerp(w * 0.06, -w * 0.04, slide)
  const tipX = cx - w * 0.36 + shift
  const tailX = cx + w * 0.34 + shift
  const headW = Math.min(w * 0.22, h * 0.38)
  const headH = Math.min(h * 0.41, 46 * s)

  const traceArrow = () => {
    c.beginPath()
    c.moveTo(tipX + headW, cy - headH)
    c.lineTo(tipX, cy)
    c.lineTo(tipX + headW, cy + headH)
    c.moveTo(tipX, cy)
    c.lineTo(tailX, cy)
  }
  traceArrow()
  c.lineWidth = 14 * s
  c.strokeStyle = "rgba(212, 19, 40, 0.85)"
  c.stroke()
  traceArrow()
  c.lineWidth = 7.5 * s
  c.strokeStyle = IMPACT_COLORS.crimson
  c.stroke()
  traceArrow()
  c.lineWidth = 3.2 * s
  c.strokeStyle = IMPACT_COLORS.ivory
  c.stroke()

  // Trailing echo chevron on the right.
  const echoX = tailX - 20 * s
  c.beginPath()
  c.moveTo(echoX + headW * 0.45, cy - headH * 0.55)
  c.lineTo(echoX, cy)
  c.lineTo(echoX + headW * 0.45, cy + headH * 0.55)
  c.lineWidth = 3.4 * s
  c.strokeStyle = "rgba(255, 244, 238, 0.72)"
  c.stroke()
  c.restore()
}

function drawStuckMotif(
  c: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  power: number,
) {
  const len = MOTIF_LENGTH_S.stuck
  const k = clamp(t / len)
  const thump = Math.exp(-(((k - 0.14) / 0.14) ** 2)) + Math.exp(-(((k - 0.45) / 0.18) ** 2)) * 0.65
  const cx = w / 2
  const cy = h / 2
  const baseR = Math.min(w * 0.38, h * 0.42)
  const r = Math.max(24, baseR * (0.94 + 0.1 * Math.sin(Math.min(1, k * 1.4) * Math.PI * 0.65)))
  const s = clamp(Math.min(w / 220, h / 100), 0.72, 1.55)

  // Local crimson warning halo (no dark veil, no roundRect perimeter).
  halo(c, cx, cy, r * 1.65, `rgba(212, 19, 40, ${clamp(0.36 * power + 0.16 * thump, 0.24, 0.58)})`)

  c.save()
  // Flanking stall barrier bars so the ring reads wide and unmistakably halted.
  const armOuterX = w * 0.43
  const armInnerX = Math.min(armOuterX - 10, r + 14 * s)
  if (armOuterX > armInnerX) {
    const traceArms = () => {
      c.beginPath()
      c.moveTo(cx - armOuterX, cy)
      c.lineTo(cx - armInnerX, cy)
      c.moveTo(cx + armInnerX, cy)
      c.lineTo(cx + armOuterX, cy)
      c.moveTo(cx - armOuterX, cy - r * 0.36)
      c.lineTo(cx - armOuterX, cy + r * 0.36)
      c.moveTo(cx + armOuterX, cy - r * 0.36)
      c.lineTo(cx + armOuterX, cy + r * 0.36)
    }
    c.lineCap = "square"
    traceArms()
    c.lineWidth = 8.5 * s
    c.strokeStyle = "rgba(212, 19, 40, 0.85)"
    c.stroke()
    traceArms()
    c.lineWidth = 4.2 * s
    c.strokeStyle = IMPACT_COLORS.crimson
    c.stroke()
    traceArms()
    c.lineWidth = 1.8 * s
    c.strokeStyle = IMPACT_COLORS.ivory
    c.stroke()
  }

  // Heavy stalled dashed outer ring.
  c.setLineDash([14 * s, 9 * s])
  c.lineDashOffset = -t * 14 * (1 - inOut(span(t, 0.1, len * 0.75)))
  c.beginPath()
  c.arc(cx, cy, r, 0, TAU)
  c.lineWidth = 9 * s
  c.strokeStyle = "rgba(212, 19, 40, 0.85)"
  c.stroke()
  c.lineWidth = 4.4 * s
  c.strokeStyle = IMPACT_COLORS.crimson
  c.stroke()
  c.setLineDash([])

  // Crisp inner ring ticks.
  c.beginPath()
  c.arc(cx, cy, r * 0.76, 0, TAU)
  c.lineWidth = 2.2 * s
  c.strokeStyle = "rgba(255, 244, 238, 0.7)"
  c.stroke()

  // Heavy crossed halt mark (X) centered inside the stalled ring.
  const arm = r * 0.48 * out3(span(t, 0.02, 0.32))
  const traceX = () => {
    c.beginPath()
    c.moveTo(cx - arm, cy - arm)
    c.lineTo(cx + arm, cy + arm)
    c.moveTo(cx + arm, cy - arm)
    c.lineTo(cx - arm, cy + arm)
  }
  c.lineCap = "square"
  traceX()
  c.lineWidth = 11 * s
  c.strokeStyle = "#d41328"
  c.stroke()
  traceX()
  c.lineWidth = 6 * s
  c.strokeStyle = IMPACT_COLORS.red
  c.stroke()
  traceX()
  c.lineWidth = 2.8 * s
  c.strokeStyle = IMPACT_COLORS.ivory
  c.stroke()
  c.restore()
}

function drawMotif(
  c: CanvasRenderingContext2D,
  kind: InboxMomentKind,
  w: number,
  h: number,
  t: number,
  power: number,
) {
  c.setTransform(1, 0, 0, 1, 0, 0)
  c.clearRect(0, 0, c.canvas.width, c.canvas.height)
  const sx = c.canvas.width / w
  const sy = c.canvas.height / h
  c.save()
  c.scale(sx, sy)
  if (kind === "wound") drawWoundMotif(c, w, h, t, power)
  else if (kind === "back") drawBackMotif(c, w, h, t, power)
  else drawStuckMotif(c, w, h, t, power)
  c.restore()
}

// --- Local queue, active presenter and strict cleanup ---

const queue: QueuedMoment[] = []
let active: ActiveInboxScene | null = null
let stopWatching: (() => void) | null = null

function parsePx(value: string): number {
  const n = parseFloat(value)
  return Number.isFinite(n) ? n : 0
}

function readSafeInsets(): InboxSafeInsets {
  const probe = document.createElement("div")
  probe.style.cssText =
    "position:fixed;inset:0;visibility:hidden;pointer-events:none;" +
    "padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);"
  document.documentElement.append(probe)
  const cs = getComputedStyle(probe)
  const insets = {
    top: parsePx(cs.paddingTop),
    right: parsePx(cs.paddingRight),
    bottom: parsePx(cs.paddingBottom),
    left: parsePx(cs.paddingLeft),
  }
  probe.remove()
  return insets
}

function toRect(r: DOMRect | DOMRectReadOnly): InboxRect {
  return { x: r.left, y: r.top, width: r.width, height: r.height }
}

function collectOccupied(viewport: InboxRect): { occupied: InboxRect[]; content?: InboxRect } {
  const occupied: InboxRect[] = []
  const add = (el: Element | null | undefined, pad = 0, clip?: InboxRect | null) => {
    if (!el || !el.isConnected) return
    const r = el.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) return
    const expanded: InboxRect = {
      x: r.left - pad,
      y: r.top - pad,
      width: r.width + pad * 2,
      height: r.height + pad * 2,
    }
    const final = clip ? intersectRect(expanded, clip) : intersectRect(expanded, viewport)
    if (final && final.width > 0 && final.height > 0) occupied.push(final)
  }

  for (const el of document.querySelectorAll(".tabbar, .effect-captions, dialog[open], [aria-modal='true'], nav, .rail, .menu")) {
    if (el.closest(".ib-page") && el.matches("nav")) continue
    add(el, 2)
  }

  const pageEl = document.querySelector(".ib-page")
  const pageClip = pageEl ? intersectRect(toRect(pageEl.getBoundingClientRect()), viewport) : null
  if (pageEl && pageClip) {
    add(pageEl.querySelector(".ib-head"), 2, pageClip)
    for (const el of pageEl.querySelectorAll(".ib-item, .ib-body > p[role='status'], .ib-body > button, .ib-empty")) {
      add(el, 2, pageClip)
    }
  } else {
    add(document.querySelector(".ib-head"), 2)
  }

  const focused = document.activeElement
  if (focused && focused.matches("input, textarea, select, [contenteditable]")) {
    add(focused, 8)
  }

  const contentEl = document.querySelector(".ib-body")
  let content: InboxRect | undefined
  if (contentEl) {
    const cr = contentEl.getBoundingClientRect()
    if (cr.width > 0 && cr.height > 0 && cr.right > viewport.x && cr.left < viewport.x + viewport.width) {
      content = {
        x: cr.left,
        y: pageClip ? pageClip.y : Math.max(viewport.y, cr.top),
        width: cr.width,
        height: pageClip ? pageClip.height : Math.max(0, Math.min(viewport.y + viewport.height, cr.bottom) - Math.max(viewport.y, cr.top)),
      }
    }
  }
  return { occupied, content }
}

let windowFocused = typeof document === "undefined" || typeof document.hasFocus !== "function" ? true : document.hasFocus()

class ActiveInboxScene {
  readonly item: QueuedMoment
  readonly box: HTMLDivElement
  readonly canvas: HTMLCanvasElement
  readonly ctx: CanvasRenderingContext2D | null
  readonly words: HTMLParagraphElement
  readonly stateEl: HTMLSpanElement
  readonly captionEl: HTMLSpanElement

  private rafId = 0
  private holdTimer: ReturnType<typeof setTimeout> | undefined
  private elapsedVisibleMs = 0
  private visibleSince = 0
  private animElapsedS = 0
  private lastFrameAt = 0
  private still = false
  private started = false
  private ended = false
  private placement: InboxPlacement | null = null
  private reservedPage: HTMLElement | null = null
  private reservedSide: "top" | "bottom" | null = null
  private reservedPx = 0
  private prevMarginTop = ""
  private prevMarginBottom = ""

  constructor(item: QueuedMoment) {
    this.item = item
    this.still = reducedMotion()

    this.box = document.createElement("div")
    this.box.className = "effect-scene"
    this.box.id = "effect"
    this.box.dataset.inboxMoment = "true"
    this.box.dataset.name = item.kind
    if (item.detail.questId) this.box.dataset.questId = item.detail.questId
    if (this.still) this.box.dataset.still = "true"
    Object.assign(this.box.style, {
      position: "fixed",
      inset: "0",
      zIndex: "40",
      pointerEvents: "none",
      overflow: "hidden",
      backgroundColor: "transparent",
      backdropFilter: "none",
      opacity: "1",
    })

    this.canvas = document.createElement("canvas")
    this.canvas.width = 0
    this.canvas.height = 0
    this.canvas.setAttribute("aria-hidden", "true")
    Object.assign(this.canvas.style, {
      position: "absolute",
      left: "0",
      top: "0",
      pointerEvents: "none",
    })
    this.ctx = this.canvas.getContext("2d")

    this.words = document.createElement("p")
    this.words.className = "effect-words"
    this.words.setAttribute("role", "status")
    Object.assign(this.words.style, {
      position: "absolute",
      left: "0",
      top: "0",
      margin: "0",
      boxSizing: "border-box",
      display: "grid",
      gap: "var(--space-half)",
      padding: "var(--space-2) var(--space-3)",
      background: "var(--plate)",
      color: "var(--text)",
      border: item.kind === "stuck" ? "1px solid var(--gold-border)" : "1px solid var(--bad-border)",
      borderLeft: item.kind === "stuck" ? "3px solid var(--gold)" : "3px solid var(--blood-bright)",
      boxShadow: "0 2px 0 var(--shadow)",
      fontFamily: "var(--font-body)",
      fontSize: "var(--size-2)",
      lineHeight: "1.35",
      textAlign: "left",
      whiteSpace: "normal",
      overflowWrap: "anywhere",
      wordBreak: "break-word",
      pointerEvents: "none",
      opacity: "1",
      maxWidth: "calc(100vw - 16px)",
    })

    this.stateEl = document.createElement("strong")
    this.stateEl.className = "ib-moment-state"
    this.stateEl.textContent = item.state
    Object.assign(this.stateEl.style, {
      display: "block",
      fontFamily: "var(--font-head)",
      fontSize: "var(--size-3)",
      fontWeight: "700",
      lineHeight: "1.2",
      color: item.kind === "stuck" ? "var(--gold)" : "var(--bad-bright)",
    })

    this.captionEl = document.createElement("span")
    this.captionEl.className = "ib-moment-caption"
    this.captionEl.textContent = item.caption
    Object.assign(this.captionEl.style, {
      display: "block",
      fontSize: "var(--size-2)",
      lineHeight: "1.35",
      color: "var(--text)",
    })

    this.words.append(this.stateEl, this.captionEl)
    this.box.append(this.canvas, this.words)
    document.documentElement.append(this.box)
  }

  private clearReservation() {
    if (!this.reservedPage) return
    this.reservedPage.style.marginTop = this.prevMarginTop
    this.reservedPage.style.marginBottom = this.prevMarginBottom
    this.reservedPage = null
    this.reservedSide = null
    this.reservedPx = 0
    this.prevMarginTop = ""
    this.prevMarginBottom = ""
  }

  private applyReservation(page: HTMLElement, side: "top" | "bottom", px: number) {
    if (this.reservedPage && this.reservedPage !== page) this.clearReservation()
    if (!this.reservedPage) {
      this.reservedPage = page
      this.prevMarginTop = page.style.marginTop
      this.prevMarginBottom = page.style.marginBottom
    }
    this.reservedSide = side
    this.reservedPx = px
    if (side === "top") {
      page.style.marginTop = `${px}px`
      page.style.marginBottom = this.prevMarginBottom
    } else {
      page.style.marginTop = this.prevMarginTop
      page.style.marginBottom = `${px}px`
    }
  }

  private tryReserveBand(viewport: InboxRect, safe: InboxSafeInsets, strength: Strength): boolean {
    const page = document.querySelector<HTMLElement>(".ib-page")
    if (!page || !page.isConnected) return false
    const factor = STRENGTH_SCALE[strength]
    if (factor <= 0) return false

    const rawTop = viewport.y + safe.top + PAD
    const rawBottom = viewport.y + viewport.height - safe.bottom - PAD
    const rawLeft = viewport.x + safe.left + PAD
    const rawRight = viewport.x + viewport.width - safe.right - PAD
    const chrome: InboxRect[] = []
    for (const el of document.querySelectorAll(".tabbar, .effect-captions, dialog[open], [aria-modal='true'], nav, .rail, .menu")) {
      if (el.closest(".ib-page") && el.matches("nav")) continue
      const r = el.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) continue
      const clipped = intersectRect(toRect(r), viewport)
      if (clipped) chrome.push(clipped)
    }

    const rawContainer: InboxRect = {
      x: Math.round(rawLeft),
      y: Math.round(rawTop),
      width: Math.max(0, Math.round(rawRight - rawLeft)),
      height: Math.max(0, Math.round(rawBottom - rawTop)),
    }
    const { left, right } = horizontalFreeSpan(rawContainer, chrome)
    const availW = Math.max(0, right - left)
    if (availW < 120) return false

    let needed = 0
    if (availW >= 560) {
      const targetArtW = Math.floor(clamp(availW * 0.28 * factor, 180, Math.min(360 * factor, availW * 0.44)))
      const capMaxW = Math.min(520, availW - targetArtW - GAP)
      if (capMaxW >= MIN_TEXT_W) {
        const measured = this.measureCaption(capMaxW)
        const textH = Math.ceil(measured.height)
        const artH = Math.floor(clamp(Math.max(MIN_ART_H, textH + 16, 136 * factor), MIN_ART_H, 176 * factor))
        needed = Math.max(artH, textH) + PAD * 2
      }
    }
    if (needed === 0) {
      const measured = this.measureCaption(availW)
      const textH = Math.ceil(measured.height)
      const artH = Math.floor(clamp(Math.min(availW * 0.38, 108 * factor), MIN_ART_H, 128 * factor))
      needed = artH + GAP + textH + PAD * 2
    }

    const pageRect = page.getBoundingClientRect()
    const currentReserve = this.reservedPage === page ? this.reservedPx : 0
    const visibleTop = Math.max(pageRect.top - (this.reservedSide === "top" ? currentReserve : 0), rawTop)
    const visibleBottom = Math.min(pageRect.bottom + (this.reservedSide === "bottom" ? currentReserve : 0), rawBottom)
    const visiblePageH = Math.max(0, visibleBottom - visibleTop)
    const focused = document.activeElement?.matches("input, textarea, select, [contenteditable]")
      ? document.activeElement.getBoundingClientRect()
      : null
    const minKeep = focused ? Math.max(MIN_CONTENT_H, Math.ceil(focused.height) + 48) : MIN_CONTENT_H
    if (needed > visiblePageH - minKeep) return false

    let side: "top" | "bottom" = "top"
    if (focused) {
      const unshiftedBottom = focused.bottom - (this.reservedSide === "top" ? currentReserve : 0)
      if (unshiftedBottom + needed > rawBottom - 16) {
        if (unshiftedBottom <= rawBottom - needed - 16) side = "bottom"
        else return false
      }
    }
    if (this.reservedPage === page && this.reservedSide === side && Math.abs(this.reservedPx - needed) <= 4) {
      return false
    }
    this.applyReservation(page, side, needed)
    return true
  }

  private measureCaption = (maxWidth: number): { width: number; height: number } => {
    const prevMax = this.words.style.maxWidth
    const prevWidth = this.words.style.width
    const prevVis = this.words.style.visibility
    this.words.style.visibility = "hidden"
    this.words.style.width = "max-content"
    this.words.style.maxWidth = `${Math.max(120, Math.floor(maxWidth))}px`
    const rect = this.words.getBoundingClientRect()
    this.words.style.maxWidth = prevMax
    this.words.style.width = prevWidth
    this.words.style.visibility = prevVis
    if (rect.width > 0 && rect.height > 0) {
      return { width: Math.ceil(rect.width), height: Math.ceil(rect.height) }
    }
    return estimateCaptionSize(this.item.state, this.item.caption, maxWidth)
  }

  layoutAndDraw(drawTimeS?: number) {
    if (this.ended) return
    const p = prefs()
    const strength = p.strength
    const power = POWER[strength]
    if (power <= 0) {
      clearInboxMoments()
      return
    }
    const nextStill = reducedMotion()
    if (nextStill !== this.still) {
      this.still = nextStill
      if (this.still) this.box.dataset.still = "true"
      else delete this.box.dataset.still
    }

    const vv = window.visualViewport
    const viewport: InboxRect = {
      x: vv?.offsetLeft ?? 0,
      y: vv?.offsetTop ?? 0,
      width: vv?.width ?? innerWidth,
      height: vv?.height ?? innerHeight,
    }
    const safe = readSafeInsets()

    const currentPage = document.querySelector(".ib-page")
    if (this.reservedPage && this.reservedPage !== currentPage) this.clearReservation()

    let { occupied, content } = collectOccupied(viewport)
    let placement = planInboxPlacement({
      viewport,
      safe,
      occupied,
      content,
      measureText: this.measureCaption,
      strength,
    })

    if (placement.mode === "beside" && this.reservedPage) {
      this.clearReservation()
      ;({ occupied, content } = collectOccupied(viewport))
      placement = planInboxPlacement({
        viewport,
        safe,
        occupied,
        content,
        measureText: this.measureCaption,
        strength,
      })
    } else if (placement.mode === "deferred" || placement.mode === "text-only") {
      if (this.tryReserveBand(viewport, safe, strength)) {
        ;({ occupied, content } = collectOccupied(viewport))
        placement = planInboxPlacement({
          viewport,
          safe,
          occupied,
          content,
          measureText: this.measureCaption,
          strength,
        })
      }
      if (placement.mode === "deferred" && this.reservedPage) {
        this.clearReservation()
      }
    }

    this.placement = placement
    this.box.dataset.mode = placement.mode
    this.box.dataset.axis = placement.axis

    if (placement.caption) {
      this.words.style.display = "grid"
      this.words.style.width = `${placement.caption.width}px`
      this.words.style.maxWidth = `${placement.caption.width}px`
      this.words.style.transform = `translate(${placement.caption.x}px, ${placement.caption.y}px)`
      this.words.style.opacity = "1"
    } else {
      this.words.style.display = "none"
    }

    if (placement.art && this.ctx) {
      const { x, y, width, height } = placement.art
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5)
      const bw = Math.max(1, Math.round(width * dpr))
      const bh = Math.max(1, Math.round(height * dpr))
      if (this.canvas.width !== bw || this.canvas.height !== bh) {
        this.canvas.width = bw
        this.canvas.height = bh
      }
      this.canvas.style.display = "block"
      this.canvas.style.width = `${width}px`
      this.canvas.style.height = `${height}px`
      this.canvas.style.transform = `translate(${x}px, ${y}px)`
      const t = drawTimeS ?? (this.still ? MOTIF_STILL_S[this.item.kind] : this.animElapsedS)
      drawMotif(this.ctx, this.item.kind, width, height, t, power)
    } else {
      this.canvas.width = 0
      this.canvas.height = 0
      this.canvas.style.display = "none"
    }

    if (this.started) {
      if (!placement.caption || !this.isReadable()) {
        this.pauseHold()
      } else {
        this.scheduleHold()
        if (!this.still && this.animElapsedS < MOTIF_LENGTH_S[this.item.kind]) {
          this.startAnimationLoop()
        }
      }
    }
  }

  private isReadable(): boolean {
    return !document.hidden && windowFocused
  }

  private spendVisibleTime() {
    if (this.visibleSince > 0) {
      this.elapsedVisibleMs += Math.max(0, performance.now() - this.visibleSince)
      this.visibleSince = 0
    }
  }

  private pauseHold() {
    this.spendVisibleTime()
    if (this.holdTimer !== undefined) {
      clearTimeout(this.holdTimer)
      this.holdTimer = undefined
    }
    if (this.rafId) {
      cancelAnimationFrame(this.rafId)
      this.rafId = 0
    }
  }

  private scheduleHold() {
    if (this.ended || !this.isReadable() || !this.placement?.caption) return
    if (this.holdTimer !== undefined) return
    const left = this.item.durationMs - this.elapsedVisibleMs
    if (left <= 0) {
      this.finish()
      return
    }
    this.visibleSince = performance.now()
    this.holdTimer = setTimeout(() => {
      this.holdTimer = undefined
      this.spendVisibleTime()
      if (this.elapsedVisibleMs >= this.item.durationMs - 10) this.finish()
      else this.scheduleHold()
    }, Math.ceil(left))
  }

  start() {
    this.started = true
    this.still = reducedMotion()
    windowFocused = typeof document.hasFocus === "function" ? document.hasFocus() : true
    this.animElapsedS = this.still ? MOTIF_STILL_S[this.item.kind] : 0
    this.layoutAndDraw(this.animElapsedS)
  }

  private startAnimationLoop() {
    if (this.rafId || this.ended || this.still || !this.isReadable() || !this.placement?.art || !this.ctx) return
    const ctx = this.ctx
    this.lastFrameAt = performance.now()
    const totalLen = MOTIF_LENGTH_S[this.item.kind]
    const tick = (now: number) => {
      this.rafId = 0
      if (this.ended || this.still || !this.isReadable() || !this.placement?.art) return
      const dt = clamp((now - this.lastFrameAt) / 1000, 0, 0.1)
      this.lastFrameAt = now
      this.animElapsedS = Math.min(totalLen, this.animElapsedS + dt)
      drawMotif(ctx, this.item.kind, this.placement.art.width, this.placement.art.height, this.animElapsedS, POWER[prefs().strength])
      if (this.animElapsedS < totalLen) {
        this.rafId = requestAnimationFrame(tick)
      }
    }
    this.rafId = requestAnimationFrame(tick)
  }

  onVisibilityChange() {
    if (this.ended) return
    if (this.isReadable()) {
      this.layoutAndDraw()
    } else {
      this.pauseHold()
    }
  }

  onPreferenceChange() {
    if (this.ended) return
    if (POWER[prefs().strength] <= 0) {
      clearInboxMoments()
      return
    }
    const wasStill = this.still
    this.still = reducedMotion()
    if (this.still) {
      if (this.rafId) {
        cancelAnimationFrame(this.rafId)
        this.rafId = 0
      }
      this.animElapsedS = MOTIF_STILL_S[this.item.kind]
      this.layoutAndDraw(this.animElapsedS)
    } else {
      this.layoutAndDraw()
      if (wasStill && this.isReadable() && this.placement?.art) {
        this.animElapsedS = Math.min(this.animElapsedS, MOTIF_STILL_S[this.item.kind] * 0.5)
        this.startAnimationLoop()
      }
    }
  }

  onEnvironmentChange() {
    if (this.ended) return
    this.layoutAndDraw()
  }

  end() {
    if (this.ended) return
    this.ended = true
    this.pauseHold()
    this.clearReservation()
    this.canvas.width = 0
    this.canvas.height = 0
    this.box.remove()
  }

  private finish() {
    this.end()
    if (active === this) active = null
    pumpNext()
  }
}

function ensureWatching() {
  if (stopWatching || typeof window === "undefined" || typeof document === "undefined") return
  const onLayout = () => active?.onEnvironmentChange()
  const onVis = () => active?.onVisibilityChange()
  const onBlur = () => {
    windowFocused = false
    active?.onVisibilityChange()
  }
  const onFocus = () => {
    windowFocused = true
    active?.onVisibilityChange()
  }
  const onClear = () => clearInboxMoments()
  const onPref = () => {
    if (POWER[prefs().strength] <= 0) return clearInboxMoments()
    active?.onPreferenceChange()
  }
  const onAccess = () => {
    if (active && !inboxAccess(active.item.detail)) {
      active.end()
      active = null
    }
    for (let i = queue.length - 1; i >= 0; i--) {
      if (!inboxAccess(queue[i]!.detail)) queue.splice(i, 1)
    }
    if (!active) pumpNext()
  }

  const offPrefs = subscribePrefs(onPref)
  const offDevice = watchDevice(onPref)
  const offLive = onLive(onAccess)
  let ro: ResizeObserver | undefined
  if (typeof ResizeObserver === "function") {
    ro = new ResizeObserver(onLayout)
    for (const sel of [".ib-page", ".ib-body", ".effect-captions"]) {
      const el = document.querySelector(sel)
      if (el) ro.observe(el)
    }
  }
  let mo: MutationObserver | undefined
  const captionsEl = document.querySelector(".effect-captions")
  if (captionsEl && typeof MutationObserver === "function") {
    mo = new MutationObserver(onLayout)
    mo.observe(captionsEl, { childList: true, subtree: true, characterData: true })
  }
  const pageEl = document.querySelector(".ib-page")
  pageEl?.addEventListener("scroll", onLayout, { passive: true })
  const vv = window.visualViewport
  vv?.addEventListener("resize", onLayout)
  vv?.addEventListener("scroll", onLayout)
  window.addEventListener("resize", onLayout)
  window.addEventListener("scroll", onLayout, { passive: true })
  window.addEventListener("blur", onBlur)
  window.addEventListener("focus", onFocus)
  window.addEventListener("hashchange", onClear)
  window.addEventListener("pagehide", onClear)
  document.addEventListener("visibilitychange", onVis)
  document.addEventListener("focusin", onLayout, true)
  document.addEventListener("focusout", onLayout, true)

  stopWatching = () => {
    offPrefs()
    offDevice()
    offLive()
    ro?.disconnect()
    mo?.disconnect()
    pageEl?.removeEventListener("scroll", onLayout)
    vv?.removeEventListener("resize", onLayout)
    vv?.removeEventListener("scroll", onLayout)
    window.removeEventListener("resize", onLayout)
    window.removeEventListener("scroll", onLayout)
    window.removeEventListener("blur", onBlur)
    window.removeEventListener("focus", onFocus)
    window.removeEventListener("hashchange", onClear)
    window.removeEventListener("pagehide", onClear)
    document.removeEventListener("visibilitychange", onVis)
    document.removeEventListener("focusin", onLayout, true)
    document.removeEventListener("focusout", onLayout, true)
    stopWatching = null
  }
}

function teardownWatchingIfIdle() {
  if (!active && !queue.length) stopWatching?.()
}

function pumpNext() {
  if (active) return
  while (queue.length) {
    const next = queue.shift()!
    if (POWER[prefs().strength] <= 0) {
      queue.length = 0
      break
    }
    if (!inboxAccess(next.detail)) continue
    ensureWatching()
    active = new ActiveInboxScene(next)
    active.start()
    return
  }
  teardownWatchingIfIdle()
}

/**
 * Shows an offscreen Inbox moment (wound, back or stuck) paired with its
 * state and explanation caption. Overlapping occurrences queue in order and
 * each stays readable alongside its recognizable artwork for durationMs.
 */
export function showInboxMoment(
  detail: MomentDetail,
  state: string,
  caption: string,
  durationMs: number,
): void {
  if (typeof document === "undefined") return
  if (detail.name !== "wound" && detail.name !== "back" && detail.name !== "stuck") return
  if (POWER[prefs().strength] <= 0) return
  if (detail.silent && detail.questId) {
    for (let i = queue.length - 1; i >= 0; i--) {
      const q = queue[i]!
      if (q.detail.silent && q.detail.questId === detail.questId) queue.splice(i, 1)
    }
  }
  const safeDuration = Math.max(1000, Math.round(durationMs))
  queue.push({
    detail: { ...detail },
    kind: detail.name,
    state,
    caption,
    durationMs: safeDuration,
  })
  ensureWatching()
  pumpNext()
}

/** Immediately ends the active Inbox moment, empties the queue and removes all listeners. */
export function clearInboxMoments(): void {
  queue.length = 0
  if (active) {
    const current = active
    active = null
    current.end()
  }
  teardownWatchingIfIdle()
}

// Pixel art belongs to the same foreground row as its words. Queued pictures
// start when mounted and disappear with their caption, with no frame timers.
export function illustrateInbox(node: HTMLElement, d: MomentDetail) {
  const canvas = document.createElement("canvas")
  canvas.width = 80
  canvas.height = 32
  canvas.setAttribute("aria-hidden", "true")
  // Keep the destination and body from the shared caption. A finding
  // without a state change gets its event name in the same heading slot.
  if (!node.querySelector("[data-effect-state]")) {
    const title = document.createElement("strong")
    title.textContent = MOMENT_INFO[d.name].label
    const text = document.createElement("span")
    text.dataset.effectText = ""
    text.textContent = node.textContent
    node.replaceChildren(title, text)
  }
  node.className = "inbox-moment"
  node.prepend(canvas)
  const c = canvas.getContext("2d")
  if (!c) return
  const palette = getComputedStyle(document.documentElement)
  const color = (name: string) => palette.getPropertyValue("--" + name).trim()
  const light = color("bad-bright"), blood = color("blood-bright"), shadow = color("bad-border"), silver = color("text")
  const rect = (ink: string, x: number, y: number, w: number, h: number) => {
    c.fillStyle = ink
    c.fillRect(x, y, w, h)
  }
  for (let side = 0; side < 2; side++) {
    c.save()
    if (side) { c.translate(80,0); c.scale(-1,1) }
    // Stepped pinions flank the return, broken stone flanks the fracture.
    for (let i = 0; i < 6; i++) {
      const y = d.name === "back" ? 3 + 3*i : 15 - (i%3)
      const x = d.name === "back" ? 3 + 3*i : 2 + 4*i
      rect(shadow,x,y,d.name === "back" ? 18 - i*2 : 3,d.name === "back" ? 4 : 2 + i%3*2)
      rect(i > 3 ? light : blood,x,y,d.name === "back" ? 18 - i*2 : 2,1)
    }
    for (let i = 0; i < 5; i++) rect(i%2 ? blood : light,6+i*5,24+(i*7)%5,1,1)
    c.restore()
  }
  if (d.name === "stuck") {
    for (let x = 26; x <= 52; x += 5) {
      rect(shadow,x,4,3,22)
      rect(light,x,4,1,20)
      rect(blood,x+1,26,1,2)
    }
    for (const y of [7,19]) {
      rect(blood,22,y,36,4)
      rect(light,22,y,36,1)
      for (let x=24; x<=54; x+=10) rect(silver,x,y+1,2,2)
    }
  } else if (d.name === "back") {
    for (let i = 0; i < 6; i++) {
      rect(silver,25+i*2,12-i*2,5,3)
      rect(light,25+i*2,13+i*2,5,3)
    }
    rect(light,29,11,22,5)
    rect(silver,29,11,22,2)
    for (let i = 0; i < 5; i++) rect(i<2 ? light : blood,47+2*i,12+i*3,6,5)
  } else {
    for (let i = 0; i < 14; i++) {
      const x = 46-i+(i%5===0 ? 3 : 0)
      const w = Math.min(13,5+i*2, 30-i*2)
      rect(shadow,x-w-3,2+i*2,w,2)
      rect(blood,x+1,2+i*2,w,2)
      rect(light,x-5,2+i*2,2,2)
      rect(silver,x+1,2+i*2,1,2)
    }
  }
  node.dataset.strength = prefs().strength
  if (reducedMotion() || !POWER[prefs().strength]) node.dataset.still = ""
}
