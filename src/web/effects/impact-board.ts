/**
 * Quests board impact scenes (indices 0–2) ported from the approved Ichor-Impact reference.
 * - Scene 0 (1750ms): Task finished on a Running row (badge charge, completed segment sweep, red sparks, count-up, tally ribbon).
 * - Scene 1 (2050ms): Angel approved release decision (gold hit on Needs you count, clear-gutter trace, bracket & ping on real release control).
 * - Scene 2 (2400ms): Confirmed delivery (mint charge on departed Running row, curved real sigil flight with fading echoes, measured sibling gap close, mint burst & winged LIVE).
 *
 * Uses viewport CSS coordinates measured live from real DOM elements. Heavy canvas
 * painter helpers and sigil images are created lazily on first draw().
 */
import { measureDeparture, readGlide, type RectBox } from "../game/glide.ts"
import { ribbonSpace } from "./impact-space.ts"
import { IMPACT_COLORS as COLORS } from "./palette.ts"
import type { ImpactScene } from "./impact.ts"
import type { MomentDetail } from "./types.ts"

export type BoardImpactData = {
  done?: number
  total?: number
  fromPct?: number
  toPct?: number
  confirmedLive?: boolean
}

type DetailWithImpact = MomentDetail & { impact?: BoardImpactData }

export type BoardSceneTiming = {
  readonly index: 0 | 1 | 2
  readonly duration: number
  readonly sounds: readonly number[]
  readonly contact: number
}

export const BOARD_IMPACT_TIMING: Record<0 | 1 | 2, BoardSceneTiming> = {
  0: { index: 0, duration: 1750, sounds: [0.17, 0.52, 0.7], contact: 0.54 },
  1: { index: 1, duration: 2050, sounds: [0.21, 0.64], contact: 0.65 },
  2: { index: 2, duration: 2400, sounds: [0.32, 0.71], contact: 0.74 },
}

const { abs, min, max, round, sin, cos, PI } = Math
const sat = (x: number) => min(1, max(0, x))
const mix = (a: number, b: number, f: number) => a + (b - a) * f
const ease = (f: number) => 1 - (1 - f) ** 3
const smooth = (f: number) => f * f * (3 - 2 * f)
const phase = (t: number, a: number, b: number) => (b <= a ? 0 : sat((t - a) / (b - a)))
const bell = (x: number) => sin(PI * sat(x))
const span = (p: number, a = 0.12, b = 0.75) => min(sat(p / a), sat((1 - p) / (1 - b)))
const noise = (n: number) => {
  const f = sin(182.783 * n + 32) * 8142.933
  return f - Math.floor(f)
}

function escapeAttr(value: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(value)
    : value.replace(/["\\]/g, "\\$&")
}

function toBox(rect: { left: number; top: number; width: number; height: number; right?: number; bottom?: number } | null | undefined): RectBox | null {
  if (!rect || !(rect.width > 0 && rect.height > 0)) return null
  const r = rect.right ?? rect.left + rect.width
  const b = rect.bottom ?? rect.top + rect.height
  return {
    x: rect.left,
    y: rect.top,
    w: rect.width,
    h: rect.height,
    r,
    b,
    cx: rect.left + rect.width / 2,
    cy: rect.top + rect.height / 2,
  }
}

function boxOf(el: Element | null | undefined): RectBox | null {
  if (!el || el.isConnected === false) return null
  return toBox(el.getBoundingClientRect())
}

function clipOf(clip: DOMRect | RectBox | null | undefined): RectBox {
  if (clip && "w" in clip) return clip
  if (clip) {
    const b = toBox(clip)
    if (b) return b
  }
  const w = typeof window !== "undefined" ? window.innerWidth : 1440
  const h = typeof window !== "undefined" ? window.innerHeight : 900
  return { x: 0, y: 0, w, h, r: w, b: h, cx: w / 2, cy: h / 2 }
}

/** True when `r` intersects `clip` with non-zero area. */
export function isBoxVisible(r: RectBox | null | undefined, clip: RectBox | null | undefined): boolean {
  if (!r || !(r.w > 0 && r.h > 0)) return false
  if (!clip) return true
  const left = max(r.x, clip.x)
  const right = min(r.r, clip.r)
  const top = max(r.y, clip.y)
  const bottom = min(r.b, clip.b)
  return right - left > 1 && bottom - top > 1
}

function visibleRect(el: Element | null | undefined, clip: RectBox | null): RectBox | null {
  const b = boxOf(el)
  if (!b || !isBoxVisible(b, clip)) return null
  return b
}

function viewportClip(root: HTMLElement): RectBox | null {
  const rb = boxOf(root)
  const vw = typeof window !== "undefined" ? window.innerWidth : 1440
  const vh = typeof window !== "undefined" ? window.innerHeight : 900
  const vp: RectBox = { x: 0, y: 0, w: vw, h: vh, r: vw, b: vh, cx: vw / 2, cy: vh / 2 }
  if (!rb) return vp
  const left = max(rb.x, vp.x)
  const right = min(rb.r, vp.r)
  const top = max(rb.y, vp.y)
  const bottom = min(rb.b, vp.b)
  if (right <= left || bottom <= top) return null
  return { x: left, y: top, w: right - left, h: bottom - top, r: right, b: bottom, cx: (left + right) / 2, cy: (top + bottom) / 2 }
}

function findQuestRow(root: HTMLElement, questId: string): HTMLElement | null {
  const el = root.querySelector<HTMLElement>(`.gb-row[data-quest="${escapeAttr(questId)}"]:not([data-motion-caption])`)
  if (el && el.dataset.quest === questId) return el
  const any = root.querySelector<HTMLElement>(`[data-quest="${escapeAttr(questId)}"]:not([data-motion-caption]):not(.gb-win-item)`)
  return any && any.dataset.quest === questId ? any : null
}

function findCompletedSegment(row: HTMLElement, done: number, preview = false): HTMLElement | null {
  const segs = Array.from(row.querySelectorAll<HTMLElement>(".gk-meter-seg"))
  if (segs.length > 0) {
    const idx = done - 1
    if (idx < 0 || idx >= segs.length) return null
    const target = segs[idx]!
    const state = target.getAttribute("data-s")
    if (state !== null && state !== "done" && !(preview && state === "active")) return null
    return target
  }
  return row.querySelector<HTMLElement>(".gk-meter-track")
}

function findReleaseControl(row: HTMLElement): HTMLElement | null {
  const main = row.querySelector<HTMLElement>("[data-main-button]")
  if (main) return main
  const card = row.querySelector<HTMLElement>('[data-golive-card="true"]')
  if (!card) return null
  return (
    card.querySelector<HTMLElement>('[data-move="push"]') ??
    card.querySelector<HTMLElement>('[data-kind="you"]') ??
    card.querySelector<HTMLElement>("button")
  )
}

function findNeedsYouCount(root: HTMLElement): HTMLElement | null {
  return (
    root.querySelector<HTMLElement>('.gb-ftab[data-group="you"] .gb-ftab-n') ??
    root.querySelector<HTMLElement>('.gb-ftab[data-group="you"]')
  )
}

function findLiveTile(root: HTMLElement, questId: string): HTMLElement | null {
  const tiles = root.querySelectorAll<HTMLElement>(`.gb-win-item[data-quest="${escapeAttr(questId)}"]`)
  for (const tile of tiles) {
    if (tile.dataset.quest === questId) return tile
  }
  return null
}

/** Determines which board scene (0–2) applies to `detail`, applying strict release & live gating. */
export function selectBoardScene(detail: MomentDetail): 0 | 1 | 2 | null {
  const impact = (detail as DetailWithImpact).impact
  if (detail.name === "vein" || detail.name === "task") {
    if (!detail.questId) return null
    const done = impact?.done
    const total = impact?.total
    const fromPct = impact?.fromPct
    const toPct = impact?.toPct
    if (
      typeof done !== "number" || !Number.isFinite(done) || done < 1 ||
      typeof total !== "number" || !Number.isFinite(total) || total < done ||
      typeof fromPct !== "number" || !Number.isFinite(fromPct) ||
      typeof toPct !== "number" || !Number.isFinite(toPct)
    ) {
      return null
    }
    return 0
  }
  if (detail.name === "asks") {
    if (!detail.questId || detail.decision !== "release") return null
    return 1
  }
  if (detail.name === "live" || detail.name === "delivered") {
    if (!detail.questId || detail.report === true) return null
    if (impact?.confirmedLive !== true) return null
    return 2
  }
  return null
}

// --- Lazy canvas painter (instantiated only on first draw()) ---

type Painter = {
  rect: (ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, col: string | CanvasGradient, a?: number) => void
  glow: (ctx: CanvasRenderingContext2D, x: number, y: number, r: number, col: string, a: number) => void
  poly: (ctx: CanvasRenderingContext2D, pts: number[], col: string, a?: number) => void
  beam: (ctx: CanvasRenderingContext2D, x: number, y: number, X: number, Y: number, w: number, col: string, a?: number) => void
  gem: (ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, col: string, a: number) => void
  flare: (ctx: CanvasRenderingContext2D, x: number, y: number, r: number, col: string, a?: number) => void
  wave: (ctx: CanvasRenderingContext2D, x: number, y: number, p: number, col: string, size: number, sy?: number) => void
  hit: (ctx: CanvasRenderingContext2D, x: number, y: number, p: number, col: string, size: number, wild: boolean, ys?: number, dir?: number) => void
  corners: (ctx: CanvasRenderingContext2D, b: RectBox, col: string, p: number, spread?: number) => void
  edge: (ctx: CanvasRenderingContext2D, b: RectBox, p: number, col: string, wild: boolean, fill?: number) => void
  charge: (ctx: CanvasRenderingContext2D, x: number, y: number, p: number, col: string, r: number, wild: boolean) => void
  turbine: (ctx: CanvasRenderingContext2D, x: number, y: number, p: number, col: string, r: number) => void
  ribbon: (ctx: CanvasRenderingContext2D, x: number, y: number, title: string, col: string, p: number, w: number, clip: RectBox, scale?: number) => void
  feathers: (ctx: CanvasRenderingContext2D, x: number, y: number, p: number, col: string, w: number, spread?: number) => void
  pixelRain: (ctx: CanvasRenderingContext2D, b: { x: number; b: number; w: number; h: number }, p: number, col: string, count?: number) => void
  homing: (ctx: CanvasRenderingContext2D, x: number, y: number, X: number, Y: number, p: number, col: string, r?: number) => void
  streak: (ctx: CanvasRenderingContext2D, x: number, y: number, p: number, col: string, w: number) => void
  ping: (ctx: CanvasRenderingContext2D, x: number, y: number, p: number, col?: string) => void
  path: (ctx: CanvasRenderingContext2D, points: Array<[number, number]>, p: number, col: string, len?: number, big?: boolean) => void
}

let cachedPainter: Painter | null = null

function getPainter(): Painter {
  if (cachedPainter) return cachedPainter

  const rect: Painter["rect"] = (ctx, x, y, w, h, col, a = 1) => {
    if (a <= 0 || w <= 0 || h <= 0) return
    ctx.fillStyle = col
    ctx.globalAlpha = sat(a)
    ctx.fillRect(round(x), round(y), round(w), round(h))
    ctx.globalAlpha = 1
  }

  const glowSprites = new Map<string, HTMLCanvasElement>()
  const getGlowSprite = (col: string): HTMLCanvasElement | null => {
    if (typeof document === "undefined") return null
    const hit = glowSprites.get(col)
    if (hit) return hit
    const c = document.createElement("canvas")
    c.width = c.height = 64
    const gctx = c.getContext("2d")
    if (!gctx || typeof gctx.createRadialGradient !== "function") return null
    const g = gctx.createRadialGradient(32, 32, 0, 32, 32, 32)
    g.addColorStop(0, col)
    g.addColorStop(0.35, `${col}85`)
    g.addColorStop(1, `${col}00`)
    gctx.fillStyle = g
    gctx.fillRect(0, 0, 64, 64)
    if (glowSprites.size >= 16) glowSprites.delete(glowSprites.keys().next().value!)
    glowSprites.set(col, c)
    return c
  }

  const glow: Painter["glow"] = (ctx, x, y, r, col, a) => {
    if (a <= 0 || r <= 0) return
    const sprite = getGlowSprite(col)
    const prev = ctx.globalCompositeOperation
    ctx.globalCompositeOperation = "lighter"
    if (sprite && typeof ctx.drawImage === "function") {
      ctx.globalAlpha = sat(a)
      ctx.drawImage(sprite, round(x - r), round(y - r), round(r * 2), round(r * 2))
      ctx.globalAlpha = 1
    } else if (typeof ctx.createRadialGradient === "function") {
      const g = ctx.createRadialGradient(x, y, 0, x, y, r)
      g.addColorStop(0, col)
      g.addColorStop(0.35, `${col}85`)
      g.addColorStop(1, `${col}00`)
      rect(ctx, x - r, y - r, r * 2, r * 2, g, a)
    }
    ctx.globalCompositeOperation = prev
  }

  const poly: Painter["poly"] = (ctx, pts, col, a = 1) => {
    if (a <= 0 || pts.length < 4) return
    ctx.beginPath()
    for (let i = 0; i < pts.length; i += 2) ctx.lineTo(round(pts[i]!), round(pts[i + 1]!))
    ctx.closePath()
    ctx.fillStyle = col
    ctx.globalAlpha = sat(a)
    ctx.fill()
    ctx.globalAlpha = 1
  }

  const beam: Painter["beam"] = (ctx, x, y, X, Y, w, col, a = 1) => {
    const n = max(1, Math.ceil(Math.hypot(X - x, Y - y) / 1.45))
    for (let i = 0; i <= n; i++) {
      rect(ctx, mix(x, X, i / n) - w / 2, mix(y, Y, i / n) - w / 2, w, w, col, a)
    }
  }

  const gem: Painter["gem"] = (ctx, x, y, w, h, col, a) => {
    for (let i = 0; i <= h; i += 2) {
      const j = round(w * (1 - i / h))
      rect(ctx, x - j, y + i, 2 * j + 1, 2, col, a)
      if (i) rect(ctx, x - j, y - i, 2 * j + 1, 2, col, a)
    }
  }

  const flare: Painter["flare"] = (ctx, x, y, r, col, a = 1) => {
    if (a <= 0 || r < 1) return
    glow(ctx, x, y, r * 1.8, col, 0.43 * a)
    for (const s of [-1, 1]) {
      poly(ctx, [x, y - 3, x + s * r * 1.3, y, x, y + 3], col, a)
      poly(ctx, [x - 3, y, x, y + s * r, x + 3, y], col, a)
    }
    gem(ctx, x, y, r * 0.3, r * 0.42, COLORS.ivory, a)
  }

  const wave: Painter["wave"] = (ctx, x, y, p, col, size, sy = 1) => {
    if (p <= 0 || p >= 1) return
    const v = ease(p)
    const r = max(1, size * v)
    const s = 1 - p
    const step = (PI * 2) / 56
    for (let i = 0; i < 56; i++) {
      const a = i * step
      const z = r * (1 + 0.03 * sin(a * 8))
      if (sin(a * 3 + p * 8) < p * 1.45 - 1) continue
      rect(ctx, x + cos(a) * z, y + sin(a) * z * sy, 2 + 2 * s, 2 + 2 * s, i % 4 === 0 ? COLORS.ivory : col, s ** 0.65)
    }
  }

  const hit: Painter["hit"] = (ctx, x, y, p, col, size, wild, ys = 0.65, dir = 0) => {
    if (p <= 0 || p >= 1) return
    const v = ease(p)
    const fade = (1 - p) ** 0.67
    const scaled = size * (wild ? 1 : 0.73)
    glow(ctx, x, y, scaled * 0.93, col, 0.52 * fade)
    if (wild) wave(ctx, x, y, phase(p, 0.04, 0.66), col, scaled * 0.85, ys)
    const count = wild ? 38 : 17
    for (let i = 0; i < count; i++) {
      const angle = i * 2.399
      const dx = cos(angle)
      const dy = dir ? dir * abs(sin(angle)) : sin(angle)
      const k = 0.36 + 0.8 * noise(i)
      const l = k * scaled
      const dist = v * l
      const u = x + dx * dist
      const w = y + dy * dist * ys + scaled * 0.32 * p * p
      const a = sat((1 - p - 0.25 * noise(i + 100)) * 2.1)
      const h = sat(1 - p * 2.1) * l * 0.58
      const c = i % 4 ? col : COLORS.ivory
      if (i % 3 === 0 && h > 1) {
        poly(ctx, [u, w, u - dx * h - dy * 3, w - dy * h * ys + dx * 3, u - dx * h + dy * 3, w - dy * h * ys - dx * 3], c, a)
      } else if (i % 8 === 1) {
        flare(ctx, u, w, 3.7, c, a)
      } else {
        rect(ctx, u, w, i % 3 ? 2 : 4, i % 3 ? 4 : 2, c, a)
      }
    }
    flare(ctx, x, y, 18 * (1 - v), COLORS.ivory, fade)
  }

  const corners: Painter["corners"] = (ctx, b, col, p, spread = 4) => {
    if (p <= 0 || p >= 1) return
    const alpha = bell(p) ** 0.6
    const h = min(9, b.h / 3)
    const k = (1 - ease(sat(p * 2.4))) * 9 + spread
    for (const i of [-1, 1]) {
      for (const j of [-1, 1]) {
        const x = (i < 0 ? b.x : b.r) + k * i
        const y = (j < 0 ? b.y : b.b) + k * j
        rect(ctx, x - (i > 0 ? h : 0), y, h, 2, col, alpha)
        rect(ctx, x, y - (j > 0 ? h : 0), 2, h, col, alpha)
      }
    }
  }

  const edge: Painter["edge"] = (ctx, b, p, col, wild, fill = 0.08) => {
    if (p <= 0 || p >= 1) return
    const a = span(p, 0.14, 0.43)
    const w = wild ? 3 : 2
    const f = ease(sat(p * 3))
    rect(ctx, b.x, b.y, b.w, b.h, col, a * fill)
    for (const s of [-1, 1]) {
      const y = s < 0 ? b.y : b.b - w
      const x = s < 0 ? b.x : b.r - w
      rect(ctx, b.cx - (b.w * f) / 2, y, b.w * f, w, col, a)
      rect(ctx, x, b.cy - (b.h * f) / 2, w, b.h * f, col, a)
      rect(ctx, x + (s < 0 ? 4 : -4), b.y + 5, 1, max(0, b.h - 10), COLORS.ivory, 0.6 * a)
      const l = b.x + b.w * (s < 0 ? p : 1 - p)
      rect(ctx, l - 13, y, 26, w, COLORS.ivory, a)
      glow(ctx, l, y, 14, col, a * 0.55)
    }
    corners(ctx, b, col, phase(p, 0, 0.75), 1)
  }

  const charge: Painter["charge"] = (ctx, x, y, p, col, r, wild) => {
    if (p <= 0 || p >= 1) return
    const count = wild ? 24 : 12
    for (let i = 0; i < count; i++) {
      const k = phase(p, noise(i) * 0.34, 0.78 + 0.22 * noise(i + 4))
      const a = i * 2.399 + 2 * k
      const l = (1 - k * k) * r
      const X = x + l * cos(a)
      const Y = y + l * sin(a)
      rect(ctx, X, Y, 3, 3, i % 4 ? col : COLORS.ivory, bell(k))
      rect(ctx, X + cos(a) * 4, Y + sin(a) * 4, 2, 2, col, bell(k) * 0.55)
    }
    glow(ctx, x, y, 22, col, p * 0.55)
  }

  const turbine: Painter["turbine"] = (ctx, x, y, p, col, r) => {
    if (p <= 0 || p >= 1) return
    const a = span(p, 0.1, 0.74)
    glow(ctx, x, y, r * 1.6, col, 0.65 * a)
    for (let j = 0; j < 4; j++) {
      for (let i = 0; i <= 18; i++) {
        const angle = j * PI * 0.5 + 5 * p + 0.055 * i
        const R = r * (0.8 + 0.2 * bell(p))
        rect(ctx, x + R * cos(angle) - 1, y + R * sin(angle) - 1, 3, 3, i > 15 ? COLORS.ivory : col, (0.2 + i / 24) * a)
      }
    }
  }

  const ribbon: Painter["ribbon"] = (ctx, rawX, rawY, title, col, p, w, clip, scale = 1) => {
    if (p <= 0 || p >= 1) return
    const kickAmt = sin(p * 17) * Math.exp(-8 * p)
    const f = span(p, 0.09, 0.77)
    const r = w / 2
    const pad = (r + 23) * scale * 1.15
    const x = max(clip.x + pad, min(clip.r - pad, rawX))
    let y = max(clip.y + 18, min(clip.b - 18, rawY))
    y += round(scale * ((1 - ease(sat(p * 5))) * 2 - 2 * phase(p, 0.72, 1)))
    const s = scale * (0.92 + 0.12 * ease(sat(p * 7)) + 0.19 * kickAmt)
    ctx.save()
    ctx.translate(round(x), round(y))
    ctx.scale(s, s)
    for (const j of [-1, 1]) {
      for (let i = 0; i < 3; i++) {
        const xx = j * (r + 5 + 6 * i)
        const h = 9 - 2 * i
        poly(ctx, [xx, -h, xx + j * 5, -h, xx, h, xx - j * 5, h], col, f * (1 - i * 0.27))
      }
    }
    poly(ctx, [-r - 4, 11, -r + 3, -13, r + 6, -13, r, 12, -r - 4, 12], COLORS.black, f)
    poly(ctx, [-r - 2, 9, -r + 4, -12, r + 4, -12, r - 2, 9], col, f)
    poly(ctx, [-r + 1, 7, -r + 6, -10, r + 2, -10, r - 3, 7], COLORS.black, f)
    rect(ctx, -r + 4, -12, w - 6, 1, COLORS.ivory, f)
    ctx.globalAlpha = f
    ctx.fillStyle = col
    ctx.font = '600 17px "Pixelify Sans", ui-sans-serif, system-ui, sans-serif'
    ctx.textAlign = "center"
    ctx.textBaseline = "middle"
    ctx.fillText(title, 0, -1, w - 12)
    ctx.restore()
  }

  const feathers: Painter["feathers"] = (ctx, x, y, p, col, w, spread = 12) => {
    if (p <= 0 || p >= 1) return
    const a = span(p, 0.12, 0.72)
    const f = ease(sat(p * 4)) * (1 - 0.5 * phase(p, 0.75, 1))
    const s = sin(PI * p)
    for (const side of [-1, 1]) {
      for (let i = 4; i >= 0; i--) {
        const tip = spread + (w - spread) * (1 - i * 0.135) * f
        const high = (18 - i * 6 + sin(p * 6) * 6) * f
        const start = spread - 4 + i
        const sy = 4 * i - 7
        const pts = [start, sy, tip * 0.74, -high + 4, tip, -high - 3, tip - 6, -high + 4, tip - 14, -high + 8, start, sy + 6]
        const T = pts.map((v, j) => (j % 2 ? y + v : x + v * side))
        poly(ctx, T, COLORS.black, a)
        poly(ctx, T.map((v, j) => (j % 2 ? v - 2 : v)), i % 2 ? col : COLORS.ivory, a * (0.95 - i * 0.095))
        beam(ctx, x + side * (start + 1), y + sy + 1, x + side * (tip - 6), y - high, 2, col, a * 0.88)
      }
      flare(ctx, x + w * side * f, y - 19 * f, 7, col, s)
    }
  }

  const pixelRain: Painter["pixelRain"] = (ctx, b, p, col, count = 40) => {
    if (p <= 0 || p >= 1) return
    for (let i = 0; i < count; i++) {
      const q = phase(p, noise(i + 7) * 0.3, 0.7 + noise(i) * 0.3)
      if (q <= 0 || q >= 1) continue
      const x = b.x + noise(i + 22) * b.w + sin(11 * q + i) * 8
      const y = b.b - (b.h + 18) * q
      const h = bell(q)
      const a = h * (i % 4 ? 0.48 : 0.9)
      if (i % 7 === 0) flare(ctx, x, y, h * 6, col, a)
      else rect(ctx, x, y, i % 3 ? 2 : 4, 2 + 4 * noise(i), i % 3 ? col : COLORS.ivory, a)
    }
  }

  const homing: Painter["homing"] = (ctx, x, y, X, Y, p, col, r = 13) => {
    if (p <= 0 || p >= 1) return
    const at = (q: number): [number, number] => [mix(x, X, smooth(q)), mix(y, Y, q) - r * bell(q)]
    for (let j = 14; j >= 0; j--) {
      const [u, v] = at(sat(p - j * 0.015))
      const a = (1 - j / 15) * span(p, 0.06, 0.93)
      rect(ctx, u - 2, v - 2, 5, 5, col, a)
      if (j % 4 === 0) rect(ctx, u + 3 * sin(j * 46 + p * 4), v + 5 * cos(j + p * 13), 3, 3, COLORS.ivory, a)
    }
    const [u, v] = at(p)
    flare(ctx, u, v, 10, col, span(p))
  }

  const streak: Painter["streak"] = (ctx, x, y, p, col, w) => {
    if (p <= 0 || p >= 1 || w <= 0) return
    const f = smooth(p)
    for (let i = 0; i < 16; i++) {
      const distance = 20 + noise(i) * 37
      const y1 = y + round((noise(i + 43) - 0.5) * 14)
      rect(ctx, x + f * w - distance * noise(i + 13), y1, distance, 1 + (i % 2), i % 3 ? col : COLORS.ivory, bell(p) * 0.75)
    }
    flare(ctx, x + f * w, y, 14, col, bell(p))
  }

  const ping: Painter["ping"] = (ctx, x, y, p, col = COLORS.gold) => {
    if (p <= 0 || p >= 1) return
    const a = span(p, 0.1, 0.77)
    const r = 10 + 2 * bell(phase(p, 0, 0.35))
    const yy = y - 2 * abs(sin(p * PI * 2))
    wave(ctx, x, yy, phase(p, 0, 0.66), col, 17)
    glow(ctx, x, yy, 29, col, a * 0.55)
    gem(ctx, x, yy, r + 4, r + 4, COLORS.black, a)
    gem(ctx, x, yy, r + 2, r + 2, col, a)
    rect(ctx, x - 2, yy - 8, 5, 10, COLORS.black, a)
    rect(ctx, x - 2, yy + 5, 5, 4, COLORS.black, a)
  }

  const path: Painter["path"] = (ctx, points, p, col, len = 45, big = true) => {
    if (p <= 0 || p >= 1 || points.length < 2) return
    const segs: number[] = []
    let total = 0
    for (let i = 1; i < points.length; i++) {
      const [x0, y0] = points[i - 1]!
      const [x1, y1] = points[i]!
      const n = Math.hypot(x1 - x0, y1 - y0)
      segs.push(n)
      total += n
    }
    if (total <= 0) return
    const pointAt = (l: number): [number, number] => {
      let left = l
      for (let i = 0; i < segs.length; i++) {
        const d = segs[i]!
        if (left <= d) {
          const q = left / (d || 1)
          return [mix(points[i]![0], points[i + 1]![0], q), mix(points[i]![1], points[i + 1]![1], q)]
        }
        left -= d
      }
      return points[points.length - 1]!
    }
    const head = total * (0.32 * p + 0.68 * smooth(p))
    const a = min(1, p * 12, (1 - p) * 12)
    for (let i = 0; i < len && i < head; i++) {
      const [x, y] = pointAt(head - i)
      rect(ctx, x - 1, y - 1, 3, 3, i < 5 ? COLORS.ivory : col, (1 - i / len) * a)
      if (big && i % 7 === 0) {
        rect(ctx, x + sin(i * 9 + p * 12) * i * 0.12, y + cos(i * 2 + p * 9) * i * 0.15, 2, 2, col, (1 - i / len) * 0.8)
      }
    }
    const [hx, hy] = pointAt(head)
    flare(ctx, hx, hy, 9, col, a)
  }

  cachedPainter = {
    rect, glow, poly, beam, gem, flare, wave, hit, corners, edge,
    charge, turbine, ribbon, feathers, pixelRain, homing, streak, ping, path,
  }
  return cachedPainter
}

// --- Frame-diffing DOM mutation & rollback (avoids reset+rewrite style/text thrashing every frame) ---

type TrackedProp = "translate" | "scale" | "filter" | "opacity"

function setTextFast(el: HTMLElement, val: string) {
  const first = el.firstChild
  if (first && first.nodeType === 3 && el.childNodes.length === 1) {
    if (first.nodeValue !== val) first.nodeValue = val
  } else if (el.textContent !== val) {
    el.textContent = val
  }
}

function createStyleTracker() {
  type StyleEntry = { el: HTMLElement; prop: TrackedProp; orig: string; current: string; gen: number }
  type TextEntry = { el: HTMLElement; orig: string | null; current: string; gen: number }
  const styleEntries = new Map<HTMLElement, Map<TrackedProp, StyleEntry>>()
  const textEntries = new Map<HTMLElement, TextEntry>()
  let gen = 0

  return {
    beginFrame() {
      gen++
    },
    put(el: HTMLElement | null | undefined, prop: TrackedProp, val: string) {
      if (!el?.style) return
      let byProp = styleEntries.get(el)
      if (!byProp) {
        byProp = new Map()
        styleEntries.set(el, byProp)
      }
      let entry = byProp.get(prop)
      if (!entry) {
        const orig = el.style[prop]
        entry = { el, prop, orig, current: orig, gen }
        byProp.set(prop, entry)
      }
      entry.gen = gen
      if (entry.current !== val) {
        el.style[prop] = val
        entry.current = val
      }
    },
    restoreProp(el: HTMLElement | null | undefined, prop: TrackedProp) {
      if (!el?.style) return
      const byProp = styleEntries.get(el)
      const entry = byProp?.get(prop)
      if (!entry) return
      el.style[prop] = entry.orig
      byProp!.delete(prop)
      if (byProp!.size === 0) styleEntries.delete(el)
    },
    text(el: HTMLElement | null | undefined, val: string) {
      if (!el) return
      let entry = textEntries.get(el)
      if (!entry) {
        const orig = el.textContent
        entry = { el, orig, current: orig ?? "", gen }
        textEntries.set(el, entry)
      }
      entry.gen = gen
      if (entry.current !== val) {
        setTextFast(el, val)
        entry.current = val
      }
    },
    kick(el: HTMLElement | null | undefined, p: number, n: number, wild: boolean, axis: "x" | "y" = "y") {
      if (!el?.style || p <= 0 || p >= 1) return
      const d = n * (wild ? 1 : 0.55) * Math.exp(-4 * p) * sin(p * 18)
      this.put(el, "translate", axis === "x" ? `${d}px 0` : `0 ${d}px`)
    },
    pulse(el: HTMLElement | null | undefined, p: number, col: string, amount: number) {
      if (!el?.style || p <= 0 || p >= 1) return
      const force = bell(p)
      const s = 1 + amount * sin(p * PI * 1.45) * force
      this.put(el, "scale", String(s))
      this.put(el, "filter", `brightness(${1 + force * 0.4}) drop-shadow(0 0 ${force * 4}px ${col}99)`)
    },
    endFrame() {
      for (const [el, byProp] of styleEntries) {
        for (const [prop, entry] of byProp) {
          if (entry.gen !== gen) {
            if (entry.current !== entry.orig) el.style[prop] = entry.orig
            byProp.delete(prop)
          }
        }
        if (byProp.size === 0) styleEntries.delete(el)
      }
      for (const [el, entry] of textEntries) {
        if (entry.gen !== gen) {
          if (entry.orig !== null) setTextFast(el, entry.orig)
          else el.textContent = null
          textEntries.delete(el)
        }
      }
    },
    restoreAll() {
      for (const [el, byProp] of styleEntries) {
        for (const [prop, entry] of byProp) {
          if (entry.current !== entry.orig) el.style[prop] = entry.orig
        }
      }
      styleEntries.clear()
      for (const [el, entry] of textEntries) {
        if (entry.orig !== null) setTextFast(el, entry.orig)
        else el.textContent = null
      }
      textEntries.clear()
    },
  }
}

function clearProtectedBox(ctx: CanvasRenderingContext2D, b: RectBox | null | undefined, inset = 0) {
  if (!b || typeof ctx.clearRect !== "function") return
  const w = b.w - inset * 2
  const h = b.h - inset * 2
  if (w > 0 && h > 0) ctx.clearRect(b.x + inset, b.y + inset, w, h)
}

function clipDraw(ctx: CanvasRenderingContext2D, clip: RectBox, fn: () => void) {
  const hasSave = typeof ctx.save === "function" && typeof ctx.restore === "function"
  if (hasSave) ctx.save()
  if (typeof ctx.beginPath === "function" && typeof ctx.rect === "function" && typeof ctx.clip === "function") {
    ctx.beginPath()
    ctx.rect(clip.x, clip.y, clip.w, clip.h)
    ctx.clip()
  }
  try {
    fn()
  } finally {
    if (hasSave) ctx.restore()
  }
}

// --- Scene builders ---

function buildScene0(detail: DetailWithImpact, root: HTMLElement): ImpactScene | null {
  const questId = detail.questId!
  const impact = detail.impact!
  const done = Math.round(impact.done!)
  const total = Math.round(impact.total!)
  const fromPct = impact.fromPct!
  const toPct = impact.toPct!

  const initialClip = viewportClip(root)
  const row = findQuestRow(root, questId)
  if (!row || !visibleRect(row, initialClip)) return null
  const seg = findCompletedSegment(row, done, !!detail.sample)
  if (!seg || !visibleRect(seg, initialClip)) return null

  const tracker = createStyleTracker()
  const timing = BOARD_IMPACT_TIMING[0]
  const badgeEl = row.querySelector<HTMLElement>(".gb-being-badge")
  const pctEl = row.querySelector<HTMLElement>(".gb-row-percent")
  const partyWhoEl = row.querySelector<HTMLElement>(".gb-row-party-who")
  let cached: { r: RectBox; m: RectBox; badge: RectBox | null; pct: RectBox | null; partyWho: RectBox | null } | null = null

  return {
    index: timing.index,
    bounds(clip) {
      const r = boxOf(row)
      if (!r) return null
      const padX = 48
      const padY = 64
      const left = max(clip.left, r.x - padX)
      const top = max(clip.top, r.y - padY)
      const right = min(clip.right, r.r + padX)
      const bottom = min(clip.bottom, r.b + padY)
      if (right <= left || bottom <= top) return null
      return { left, top, right, bottom, width: right - left, height: bottom - top }
    },
    draw({ ctx, t, big, wild, clip, masks, cache }) {
      if (t <= 0 || t >= 1) {
        tracker.restoreAll()
        return
      }
      const c = clipOf(clip)
      if (!cached || !cache || cache.isDirty()) {
        const r = visibleRect(row, c)
        const m = visibleRect(seg, c)
        if (!r || !m) {
          cached = null
          tracker.restoreAll()
          return
        }
        cached = {
          r,
          m,
          badge: visibleRect(badgeEl, c),
          pct: visibleRect(pctEl, c),
          partyWho: boxOf(partyWhoEl),
        }
      }
      const { r, m, badge, pct, partyWho } = cached

      tracker.beginFrame()
      const p = getPainter()
      const at = (a: number, b: number) => phase(t, a, b)

      clipDraw(ctx, c, () => {
        if (badge) {
          p.charge(ctx, badge.cx, badge.cy, at(0.01, 0.21), COLORS.red, 27, wild)
          tracker.kick(badgeEl, at(0.17, 0.45), 7, wild)
        }
        p.streak(ctx, m.x, m.cy, at(0.21, 0.54), COLORS.red, m.w)
        p.edge(ctx, r, at(0.46, 0.93), COLORS.red, wild, 0.1)
        p.hit(ctx, m.r, m.cy, at(0.51, 0.9), COLORS.red, 43, wild, 0.6, -1)
        tracker.kick(row, at(0.52, 0.76), 6, wild)

        if (pct) {
          const countP = at(0.21, 0.66)
          if (countP > 0 && countP < 1 && pctEl) {
            tracker.text(pctEl, `${round(mix(fromPct, toPct, smooth(countP)))}%`)
          }
          p.homing(ctx, m.r, m.cy, pct.cx, pct.cy, at(0.49, 0.7), COLORS.red, 13)
          p.corners(ctx, pct, COLORS.pale, at(0.64, 0.99), 2)
        }

        if (big && t > .46) {
          const tally = `${done}/${total} tasks done`
          const spot = ribbonSpace(clip, masks?.(), m.r + 6, r.y - 18, 226, 34, 26)
          if (spot) p.ribbon(ctx, spot.x, spot.y, tally, COLORS.pale, at(0.46, 1), 149, c, spot.scale)
        }

        clearProtectedBox(ctx, pct, 1)
        clearProtectedBox(ctx, partyWho, 1)
      })
      tracker.endFrame()
    },
    cleanup() {
      cached = null
      tracker.restoreAll()
    },
  }
}

function buildScene1(detail: DetailWithImpact, root: HTMLElement): ImpactScene | null {
  const questId = detail.questId!
  const initialClip = viewportClip(root)
  const row = findQuestRow(root, questId)
  if (!row || !visibleRect(row, initialClip)) return null
  const btn = findReleaseControl(row)
  if (!btn || !visibleRect(btn, initialClip)) return null
  const youBadge = findNeedsYouCount(root)
  if (!youBadge || !visibleRect(youBadge, initialClip)) return null

  const tracker = createStyleTracker()
  const timing = BOARD_IMPACT_TIMING[1]
  const tagEl = row.querySelector<HTMLElement>(".gk-tag")
  let cached: { r: RectBox; b: RectBox; a: RectBox } | null = null

  return {
    index: timing.index,
    bounds(clip) {
      const r = boxOf(row)
      const b = boxOf(btn)
      const a = boxOf(youBadge)
      if (!r || !b || !a) return null
      const pad = 56
      const left = max(clip.left, min(r.x, b.x, a.x) - pad)
      const top = max(clip.top, min(r.y, b.y, a.y) - pad)
      const right = min(clip.right, max(r.r, b.r, a.r) + pad)
      const bottom = min(clip.bottom, max(r.b, b.b, a.b) + pad)
      if (right <= left || bottom <= top) return null
      return { left, top, right, bottom, width: right - left, height: bottom - top }
    },
    draw({ ctx, t, big, wild, clip, cache }) {
      if (t <= 0 || t >= 1) {
        tracker.restoreAll()
        return
      }
      const c = clipOf(clip)
      if (!cached || !cache || cache.isDirty()) {
        const r = visibleRect(row, c)
        const b = visibleRect(btn, c)
        const a = visibleRect(youBadge, c)
        if (!r || !b || !a) {
          cached = null
          tracker.restoreAll()
          return
        }
        cached = { r, b, a }
      }
      const { r, b, a } = cached

      tracker.beginFrame()
      const p = getPainter()
      const at = (x: number, y: number) => phase(t, x, y)

      clipDraw(ctx, c, () => {
        if (t < 0.2) {
          tracker.pulse(tagEl, at(0, 0.2), COLORS.gold, 0.12)
          return
        }

        const gutterX = max(c.x + 4, r.x - 8)
        const route: Array<[number, number]> = [
          [a.cx, a.b],
          [a.cx, min(c.b - 4, a.b + 10)],
          [gutterX, min(c.b - 4, a.b + 10)],
          [gutterX, r.y + 2],
          [b.cx, r.y + 2],
          [b.cx, b.y],
        ]

        p.hit(ctx, a.cx, a.cy, at(0.21, 0.52), COLORS.gold, 31, wild)
        tracker.pulse(youBadge, at(0.2, 0.57), COLORS.gold, 0.36)
        p.path(ctx, route, at(0.21, 0.73), COLORS.gold, 45, big)
        p.edge(ctx, r, at(0.43, 0.99), COLORS.gold, wild, 0.12)
        p.corners(ctx, b, COLORS.gold, at(0.48, 1), 2)
        p.ping(ctx, b.cx, max(c.y + 18, r.y - 15), at(0.48, 1), COLORS.gold)
        tracker.kick(row, at(0.61, 0.86), 4, wild)
        p.hit(ctx, b.cx, b.y - 4, at(0.63, 1), COLORS.gold, 33, wild, 0.62, -1)

        if (big) {
          p.ribbon(ctx, b.x - 96, r.y - 18, "Release decision", COLORS.gold, at(0.42, 0.97), 150, c)
        }

        clearProtectedBox(ctx, b, 6)
      })
      tracker.endFrame()
    },
    cleanup() {
      cached = null
      tracker.restoreAll()
    },
  }
}

function previewDeparture(root: HTMLElement, questId: string) {
  const source = root.querySelector<HTMLElement>("[data-preview-source]")
  const departure = source && measureDeparture(source)
  return departure && { ...departure, questId, siblings: [] }
}

function buildScene2(detail: DetailWithImpact, root: HTMLElement): ImpactScene | null {
  const questId = detail.questId!
  const initialClip = viewportClip(root)
  const tile = findLiveTile(root, questId)
  if (!tile || tile.dataset.quest !== questId || !visibleRect(tile, initialClip)) return null

  const snap = detail.sample ? previewDeparture(root, questId) : readGlide(root, questId)
  if (!snap || snap.questId !== questId) return null

  const tracker = createStyleTracker()
  const timing = BOARD_IMPACT_TIMING[2]
  const CREST_RESERVE_PX = 56
  let disposed = false
  let sigilImg: HTMLImageElement | null = null
  let sigilRequested = false

  type SavedTileStyle = {
    el: HTMLElement
    marginBottom: string
    alignSelf: string
  }

  const savedRowStyles = new Map<HTMLElement, SavedTileStyle>()
  let reservedGrid: Element | null = null
  let reservedChildCount = 0
  let reservedLayoutKey = ""

  const saveTileStyle = (el: HTMLElement) => {
    if (savedRowStyles.has(el) || !el.style) return
    savedRowStyles.set(el, {
      el,
      marginBottom: el.style.marginBottom ?? "",
      alignSelf: el.style.alignSelf ?? "",
    })
  }

  const restoreRowReserve = () => {
    for (const s of savedRowStyles.values()) {
      if (!s.el.style) continue
      s.el.style.marginBottom = s.marginBottom
      s.el.style.alignSelf = s.alignSelf
    }
    savedRowStyles.clear()
    reservedGrid = null
    reservedChildCount = 0
    reservedLayoutKey = ""
  }

  const rowKeyFor = (grid: Element | null, tiles: Array<{ el: HTMLElement; box: RectBox }>): string => {
    const gridBox = boxOf(grid)
    const gridLeft = gridBox?.x ?? 0
    const gridW = gridBox ? round(gridBox.w) : 0
    const parts = tiles.map(m => `${round(m.box.x - gridLeft)}:${round(m.box.w)}:${round(m.box.h)}`)
    return `${gridW}|${parts.join(",")}`
  }

  const collectRowTiles = (grid: Element | null, destBox: RectBox): HTMLElement[] => {
    const kids = grid ? (Array.from(grid.children) as HTMLElement[]) : []
    const rowTiles: HTMLElement[] = []
    for (const el of kids) {
      if (!el?.style) continue
      const b = boxOf(el)
      if (!b) continue
      if (min(b.b, destBox.b) - max(b.y, destBox.y) > 1) {
        rowTiles.push(el)
      }
    }
    if (!rowTiles.includes(tile)) rowTiles.push(tile)
    return rowTiles
  }

  const ensureRowReserve = () => {
    const grid = tile.parentElement
    const childCount = grid ? grid.children.length : 0

    // Keep the active row reserve stable across frames until layout reflows.
    if (
      savedRowStyles.size > 0 &&
      reservedGrid === grid &&
      reservedChildCount === childCount
    ) {
      const current: Array<{ el: HTMLElement; box: RectBox }> = []
      let intact = true
      for (const s of savedRowStyles.values()) {
        if (s.el.isConnected === false) {
          intact = false
          break
        }
        const b = boxOf(s.el)
        if (!b) {
          intact = false
          break
        }
        current.push({ el: s.el, box: b })
      }
      if (intact && rowKeyFor(grid, current) === reservedLayoutKey) {
        return
      }
    }

    restoreRowReserve()

    const destBox = boxOf(tile)
    if (!destBox) return
    const rowTiles = collectRowTiles(grid, destBox)

    // Opt every tile in the destination row out of CSS grid stretching so each
    // keeps its natural visible height while the row reserves crest clearance.
    for (const el of rowTiles) {
      saveTileStyle(el)
      if (el.style) el.style.alignSelf = "start"
    }

    const measured: Array<{ el: HTMLElement; box: RectBox }> = []
    let rowBottom = -Infinity
    for (const el of rowTiles) {
      const b = boxOf(el)
      if (!b) continue
      measured.push({ el, box: b })
      if (b.b > rowBottom) rowBottom = b.b
    }
    if (!measured.length || !Number.isFinite(rowBottom)) {
      restoreRowReserve()
      return
    }

    const targetBottom = rowBottom + CREST_RESERVE_PX
    for (const { el, box } of measured) {
      const reserve = max(0, Math.ceil(targetBottom - box.b))
      if (el.style) el.style.marginBottom = `${reserve}px`
    }

    reservedGrid = grid
    reservedChildCount = childCount
    reservedLayoutKey = rowKeyFor(grid, measured)
  }

  const ensureSigilImage = () => {
    if (sigilRequested || !snap.sigilSrc || typeof Image === "undefined") return sigilImg
    sigilRequested = true
    const img = new Image()
    img.onload = () => {
      if (disposed) return
      sigilImg = img
    }
    img.src = snap.sigilSrc
    if (img.complete && img.naturalWidth > 0) sigilImg = img
    return sigilImg
  }

  // Measure actual sibling shifts lazily when drawing closes the gap.
  const siblingDeltas = new Map<string, { el: HTMLElement; dx: number; dy: number }>()
  let deltasMeasured = false
  let siblingsMoving = false

  const measureSiblingDeltas = () => {
    if (deltasMeasured) return
    deltasMeasured = true
    for (const s of snap.siblings) {
      if (s.questId === questId) continue
      const el = root.querySelector<HTMLElement>(`[data-quest="${escapeAttr(s.questId)}"]:not([data-motion-caption])`)
      if (!el || el.dataset.quest !== s.questId) continue
      const nowBox = boxOf(el)
      if (!nowBox) continue
      const dx = s.from.x - nowBox.x
      const dy = s.from.y - nowBox.y
      if (abs(dx) + abs(dy) < 2) continue
      siblingDeltas.set(s.questId, { el, dx, dy })
    }
  }

  const faceEl = tile.querySelector<HTMLElement>(".face, .gb-art-svg")
  const winBodyEl = tile.querySelector<HTMLElement>(".gb-win-body")
  const doneBadgeEl = root.querySelector<HTMLElement>('.gb-ftab[data-group="done"] .gb-ftab-n')

  return {
    index: timing.index,
    draw({ ctx, t, big, wild, clip, masks, cache }) {
      if (t <= 0 || t >= 1) {
        tracker.restoreAll()
        restoreRowReserve()
        return
      }
      const c = clipOf(clip)
      const preDest = visibleRect(tile, c)
      if (!preDest) {
        tracker.restoreAll()
        restoreRowReserve()
        return
      }

      // Reserve the crest's space on the destination grid row before sampling
      // landing geometry and masks so lone, side-by-side and stacked rows all
      // keep clear room below without stretching sibling tiles.
      const hadReserve = savedRowStyles.size > 0
      if (big && t > .34) {
        if (!hadReserve || !cache || cache.isDirty()) ensureRowReserve()
      } else if (hadReserve) {
        restoreRowReserve()
      }
      if (hadReserve !== (savedRowStyles.size > 0)) cache?.invalidate()

      const dest = visibleRect(tile, c)
      if (!dest) {
        tracker.restoreAll()
        restoreRowReserve()
        return
      }
      const destFace = visibleRect(faceEl, c) ?? dest
      const winBodyBox = boxOf(winBodyEl)
      const srcRow = snap.row
      const srcSigil = snap.sigil ?? {
        x: srcRow.x,
        y: srcRow.y,
        w: min(36, srcRow.w),
        h: min(36, srcRow.h),
        r: srcRow.x + min(36, srcRow.w),
        b: srcRow.y + min(36, srcRow.h),
        cx: srcRow.x + min(36, srcRow.w) / 2,
        cy: srcRow.y + min(36, srcRow.h) / 2,
      }

      tracker.beginFrame()
      const p = getPainter()
      const at = (x: number, y: number) => phase(t, x, y)

      clipDraw(ctx, c, () => {
        if (t < 0.34) {
          p.charge(ctx, srcSigil.cx, srcSigil.cy, at(0.02, 0.34), COLORS.mint, 44, wild)
          p.edge(ctx, srcRow, at(0.01, 0.34), COLORS.mint, wild)
          p.streak(ctx, srcRow.x + 12, srcRow.b - 8, 1 - at(0, 0.32), COLORS.mint, max(0, srcRow.w - 24))
          return
        }

        // Close the measured gap on siblings during .34–.65.
        const closeP = at(0.34, 0.65)
        if (closeP < 1) {
          measureSiblingDeltas()
          const left = 1 - ease(closeP)
          for (const { el, dx, dy } of siblingDeltas.values()) {
            tracker.put(el, "translate", `${dx * left}px ${dy * left}px`)
          }
          if (siblingDeltas.size > 0) {
            siblingsMoving = true
            cache?.invalidate()
          }
        } else if (siblingsMoving) {
          siblingsMoving = false
          for (const { el } of siblingDeltas.values()) {
            tracker.restoreProp(el, "translate")
          }
          cache?.invalidate()
        }

        // Curved flight of the real captured sigil with up to 5 fading echoes.
        const f = at(0.34, 0.74)
        const v = smooth(f)
        const arc = min(28, max(12, Math.hypot(destFace.cx - srcSigil.cx, destFace.cy - srcSigil.cy) * 0.14))
        const pointAt = (q: number): [number, number] => [
          mix(srcSigil.cx, destFace.cx, q) - arc * bell(q),
          mix(srcSigil.cy, destFace.cy, q),
        ]
        const [fx, fy] = pointAt(v)
        const img = ensureSigilImage()

        if (f < 1) {
          p.turbine(ctx, fx, fy, f, COLORS.mint, 17)
          if (big) {
            for (let j = 1; j <= 5; j++) {
              const q = sat(v - 0.05 * j)
              const [ex, ey] = pointAt(q)
              const ea = 0.45 * (1 - j / 6) * bell(f)
              if (img && img.complete && img.naturalWidth > 0 && typeof ctx.drawImage === "function") {
                const prevAlpha = ctx.globalAlpha
                ctx.globalAlpha = sat(ea)
                ctx.drawImage(img, round(ex - 11), round(ey - 11), 22, 22)
                ctx.globalAlpha = prevAlpha
              } else {
                p.rect(ctx, ex - 2, ey - 2, 4, 4, COLORS.mint, ea)
              }
            }
          }
          if (img && img.complete && img.naturalWidth > 0 && typeof ctx.drawImage === "function") {
            p.glow(ctx, fx, fy, 24, COLORS.mint, 0.5 * bell(f))
            ctx.drawImage(img, round(fx - 14), round(fy - 14), 28, 28)
          } else {
            p.flare(ctx, fx, fy, 11, COLORS.mint, bell(f))
          }
        }

        // Landing burst, tile edge, kick, winged LIVE and pixel rain below the tile.
        p.hit(ctx, destFace.cx, destFace.cy, at(0.7, 1), COLORS.mint, 40, wild)
        p.edge(ctx, dest, at(0.67, 0.99), COLORS.mint, wild, 0.18)
        tracker.kick(tile, at(0.7, 0.94), 7, wild)
        p.corners(ctx, dest, COLORS.mint, at(0.65, 1), 1)
        tracker.pulse(doneBadgeEl, at(0.69, 1), COLORS.mint, 0.22)

        if (big && t > .61) {
          const lp = at(0.61, 1)
          const rainBottom = min(c.b - 2, dest.b + 44)
          p.pixelRain(ctx, { x: dest.x, b: rainBottom, w: dest.w, h: 48 }, lp, COLORS.mint, 40)
          const width = min(92, max(68, dest.w * 0.48))
          const spot = ribbonSpace(clip, masks?.(), dest.cx, dest.b + 27, (width + 12) * 2, 50, 18)
          if (spot) {
            ctx.save()
            ctx.translate(spot.x, spot.y)
            ctx.scale(spot.scale, spot.scale)
            p.feathers(ctx, 0, 6, lp, COLORS.mint, width, 30)
            ctx.restore()
            p.ribbon(ctx, spot.x, spot.y + 6 * spot.scale, "LIVE", COLORS.mint, lp, 56, c, spot.scale)
          }
        }

        clearProtectedBox(ctx, winBodyBox, 1)
      })
      tracker.endFrame()
    },
    cleanup() {
      disposed = true
      sigilImg = null
      restoreRowReserve()
      siblingDeltas.clear()
      tracker.restoreAll()
    },
  }
}

/**
 * Builds the board impact scene (0–2) for a live MomentDetail inside `root`,
 * or returns null so the caller falls back to a named notice.
 */
export function boardImpact(detail: MomentDetail, root: HTMLElement): ImpactScene | null {
  if (!detail || !root) return null
  const index = selectBoardScene(detail)
  if (index === null) return null
  const d = detail as DetailWithImpact
  if (index === 0) return buildScene0(d, root)
  if (index === 1) return buildScene1(d, root)
  return buildScene2(d, root)
}
