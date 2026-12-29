/** Shared pixel motion, overlay runner, cue clock and drawing primitives for Ichor Impact effects. */
import { createImpactFrameCache, type ImpactFrameCache } from "./frame-cache.ts"
import { IMPACT_COLORS } from "./palette.ts"
import { prefs, reducedMotion } from "./prefs.ts"
import type { Strength } from "./types.ts"

export { IMPACT_COLORS }

/** Reference order 0–8 durations in ms: board (0–2), quest detail (3–5), God chat (6–8). */
export const IMPACT_DURATIONS: readonly number[] = [
  1750, 2050, 2400, 1900, 2300, 2150, 1580, 2410, 1900,
] as const

/** Wild hit-stop contact progress for each effect index 0–8. */
export const IMPACT_CONTACTS: readonly number[] = [
  0.54, 0.65, 0.74, 0.43, 0.147, 0.52, 0.65, 0.63, 0.6,
] as const

/** Zero-based cue crossing points for each effect index 0–8. */
export const IMPACT_CUES: readonly (readonly number[])[] = [
  [0.17, 0.52, 0.7],
  [0.21, 0.64],
  [0.32, 0.71],
  [0.32, 0.68],
  [0.09, 0.37, 0.61],
  [0.31, 0.49, 0.64],
  [0.18, 0.61],
  [0.44, 0.66, 0.88],
  [0.34, 0.61],
] as const

export const IMPACT_HIT_STOP_MS = 66
export const IMPACT_MAX_DELTA_MS = 70

export type ImpactFrame = {
  ctx: CanvasRenderingContext2D
  t: number
  big: boolean
  wild: boolean
  clip: DOMRect
  masks?: () => DOMRect[]
  cache?: ImpactFrameCache
}

export type ImpactScene = {
  index: number
  replay?: boolean
  readonly boardCard?: HTMLElement
  draw: (f: ImpactFrame) => void
  cleanup: () => void
  /** Optional tighter viewport bounds for local scenes to avoid full-pane canvas clears. */
  bounds?: (clip: RectLike) => RectLike | null
}

export type ImpactMode = {
  visual: boolean
  big: boolean
  wild: boolean
  calm: boolean
  hitStopMs: number
}

export type RectLike = {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

export type ImpactClockStep = {
  t: number
  prev: number
  cues: number[]
  frozen: boolean
  done: boolean
}

export type ImpactClock = {
  readonly index: number
  readonly duration: number
  readonly contact: number
  readonly cuePoints: readonly number[]
  readonly progress: number
  readonly freezeLeft: number
  readonly done: boolean
  step: (deltaMs: number) => ImpactClockStep
}

export type ImpactFx = {
  charge: (x: number, y: number, p: number, color: string, r: number) => void
  streak: (x: number, y: number, p: number, color: string, w: number) => void
  hit: (x: number, y: number, p: number, color: string, size: number) => void
  edge: (rect: DOMRect, p: number, color: string) => void
  ribbon: (x: number, y: number, text: string, color: string, p: number, width: number) => void
  feathers: (x: number, y: number, p: number, color: string, width: number) => void
  ping: (x: number, y: number, p: number, color: string) => void
  path: (points: [number, number][], p: number, color: string) => void
  kick: (el: HTMLElement, p: number, px: number, axis?: "x" | "y") => void
  stamp: (el: Element, x: number, y: number, p: number, size: number) => void
}

const { abs, min, max, round, sin, cos, PI } = Math
const sat = (x: number) => min(1, max(0, x))
const mix = (a: number, b: number, f: number) => a + (b - a) * f
const ease = (f: number) => 1 - (1 - f) ** 3
const smooth = (f: number) => f * f * (3 - 2 * f)
const bell = (x: number) => sin(PI * sat(x))
const span = (p: number, a = 0.12, b = 0.75) => min(sat(p / a), sat((1 - p) / (1 - b)))
const noise = (n: number) => {
  const f = sin(182.783 * n + 32) * 8142.933
  return f - Math.floor(f)
}

/** Normalized progress within [a, b], clamped to 0..1. */
export function phase(t: number, a: number, b: number): number {
  if (b <= a) return t >= b ? 1 : 0
  return sat((t - a) / (b - a))
}

/** Viewport CSS pixel box for a connected, visible element. */
export function box(el: Element | null): DOMRect | null {
  if (!el || !el.isConnected) return null
  const r = el.getBoundingClientRect()
  if (r.width <= 0 || r.height <= 0) return null
  return r
}

/** Intersect two rectangles, returning null when there is no overlap. */
export function intersectRects(a: RectLike, b: RectLike): RectLike | null {
  const left = max(a.left, b.left)
  const top = max(a.top, b.top)
  const right = min(a.right, b.right)
  const bottom = min(a.bottom, b.bottom)
  const width = right - left
  const height = bottom - top
  if (width <= 0 || height <= 0) return null
  return { left, top, right, bottom, width, height }
}

/** Clamp a label center so its box stays inside `clip` with padding. */
export function clampLabelCenter(
  x: number,
  y: number,
  width: number,
  height: number,
  clip: RectLike,
  pad = 4,
): [number, number] {
  const halfW = width / 2
  const halfH = height / 2
  const minX = clip.left + pad + halfW
  const maxX = clip.right - pad - halfW
  const minY = clip.top + pad + halfH
  const maxY = clip.bottom - pad - halfH
  const cx = minX <= maxX ? min(maxX, max(minX, x)) : clip.left + clip.width / 2
  const cy = minY <= maxY ? min(maxY, max(minY, y)) : clip.top + clip.height / 2
  return [cx, cy]
}

/**
 * Resolve visual flags and hit-stop for a strength setting and scene index.
 * - `none` or active `reduced`: no visual.
 * - `calm`: restrained (`big: false, wild: false`).
 * - `strong`: Arcade intensity for frequent task hits (0, 6); larger milestone wings/crests otherwise.
 * - `wild`: full treatment with 66 ms hit-stop.
 */
export function impactMode(strength: Strength, reduced: boolean, index: number): ImpactMode {
  if (strength === "none" || reduced) {
    return { visual: false, big: false, wild: false, calm: false, hitStopMs: 0 }
  }
  if (strength === "wild") {
    return { visual: true, big: true, wild: true, calm: false, hitStopMs: IMPACT_HIT_STOP_MS }
  }
  if (strength === "strong") {
    const milestone = index !== 0 && index !== 6
    return { visual: true, big: milestone, wild: false, calm: false, hitStopMs: 0 }
  }
  return { visual: true, big: false, wild: false, calm: true, hitStopMs: 0 }
}

function clampIndex(index: number): number {
  if (!Number.isFinite(index)) return 0
  return min(IMPACT_DURATIONS.length - 1, max(0, round(index)))
}

/**
 * Deterministic timing clock for one impact effect (0–8).
 * Caps frame deltas at 70 ms, emits each cue crossing at most once,
 * and pauses progress during the 66 ms Wild hit-stop without repeating cues.
 */
export function createImpactClock(index: number, opts?: { wild?: boolean; hitStopMs?: number }): ImpactClock {
  const safeIndex = clampIndex(index)
  const duration = IMPACT_DURATIONS[safeIndex]!
  const contact = IMPACT_CONTACTS[safeIndex]!
  const cuePoints = IMPACT_CUES[safeIndex]!
  const hitStopMs = opts?.hitStopMs ?? (opts?.wild ? IMPACT_HIT_STOP_MS : 0)

  const fired = cuePoints.map(() => false)
  let progress = 0
  let freezeLeft = 0
  let hitStopUsed = false
  let done = false

  return {
    index: safeIndex,
    duration,
    contact,
    cuePoints,
    get progress() {
      return progress
    },
    get freezeLeft() {
      return freezeLeft
    },
    get done() {
      return done
    },
    step(deltaMs: number): ImpactClockStep {
      if (done) return { t: 1, prev: 1, cues: [], frozen: false, done: true }
      const inc = Number.isFinite(deltaMs) ? max(0, min(IMPACT_MAX_DELTA_MS, deltaMs)) : 0
      if (freezeLeft > 0) {
        freezeLeft = max(0, freezeLeft - inc)
        return { t: progress, prev: progress, cues: [], frozen: true, done: false }
      }
      const prev = progress
      const next = min(1, progress + inc / duration)
      const cues: number[] = []
      for (let i = 0; i < cuePoints.length; i++) {
        const h = cuePoints[i]!
        if (!fired[i] && next >= h && (prev < h || (prev === 0 && h === 0))) {
          fired[i] = true
          cues.push(i)
        }
      }
      progress = next
      if (hitStopMs > 0 && !hitStopUsed && next >= contact && prev < contact) {
        hitStopUsed = true
        freezeLeft = hitStopMs
      }
      if (progress >= 1) done = true
      return { t: progress, prev, cues, frozen: false, done }
    },
  }
}

/** Clip rectangle for `root` intersected with the visual viewport and overflow-clipping ancestors. */
export function resolveImpactClip(root: HTMLElement): RectLike | null {
  if (!root.isConnected) return null
  const r = root.getBoundingClientRect()
  if (r.width <= 0 || r.height <= 0) return null
  const vv = typeof window !== "undefined" ? window.visualViewport : null
  const vp: RectLike = {
    left: vv?.offsetLeft ?? 0,
    top: vv?.offsetTop ?? 0,
    right: (vv?.offsetLeft ?? 0) + (vv?.width ?? (typeof innerWidth === "number" ? innerWidth : r.right)),
    bottom: (vv?.offsetTop ?? 0) + (vv?.height ?? (typeof innerHeight === "number" ? innerHeight : r.bottom)),
    width: vv?.width ?? (typeof innerWidth === "number" ? innerWidth : r.width),
    height: vv?.height ?? (typeof innerHeight === "number" ? innerHeight : r.height),
  }
  let clip = intersectRects(r, vp)
  if (!clip) return null
  if (typeof getComputedStyle === "function") {
    for (let p = root.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
      const cs = getComputedStyle(p)
      const clipX = cs.overflowX !== "visible"
      const clipY = cs.overflowY !== "visible"
      if (!clipX && !clipY) continue
      const f = p.getBoundingClientRect()
      const bound: RectLike = {
        left: clipX ? f.left : clip.left,
        right: clipX ? f.right : clip.right,
        top: clipY ? f.top : clip.top,
        bottom: clipY ? f.bottom : clip.bottom,
        width: 0,
        height: 0,
      }
      bound.width = bound.right - bound.left
      bound.height = bound.bottom - bound.top
      clip = intersectRects(clip, bound)
      if (!clip) return null
    }
  }
  return clip
}

// Track original inline `translate` values per active runner so `kick()` restores cleanly on cancellation.
let activeTranslates: Map<HTMLElement, string> | null = null

function setTempTranslate(el: HTMLElement, value: string) {
  if (activeTranslates) {
    if (!activeTranslates.has(el)) activeTranslates.set(el, el.style.translate)
    el.style.translate = value
    return
  }
  el.style.translate = value
}

function restoreTempTranslate(el: HTMLElement) {
  if (activeTranslates && activeTranslates.has(el)) {
    el.style.translate = activeTranslates.get(el)!
    return
  }
  el.style.translate = ""
}

// Bounded cache for stamped local artwork.
const artCache = new Map<string, HTMLImageElement>()
const MAX_ART_CACHE = 32

function localArtSrc(el: Element): string | null {
  const target = el.querySelector(".face") ?? el
  if (target instanceof HTMLImageElement && target.src) return target.src
  const img = target.querySelector("img")
  if (img?.src) return img.src
  const svg = target instanceof SVGSVGElement ? target : target.querySelector("svg")
  if (svg) {
    const svgImg = svg.querySelector("image")
    if (svgImg) {
      const href = svgImg.getAttribute("href") ?? svgImg.getAttribute("xlink:href")
      if (href && !/00-vacant/i.test(href)) return href
    }
    try {
      let xml = new XMLSerializer().serializeToString(svg)
      if (!xml.includes("http://www.w3.org/2000/svg")) {
        xml = xml.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"')
      }
      return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`
    } catch {
      return null
    }
  }
  return null
}

function cachedArt(src: string): HTMLImageElement | null {
  if (typeof Image === "undefined") return null
  const hit = artCache.get(src)
  if (hit) return hit
  if (artCache.size >= MAX_ART_CACHE) {
    const oldest = artCache.keys().next().value
    if (oldest !== undefined) artCache.delete(oldest)
  }
  const img = new Image()
  img.decoding = "async"
  img.src = src
  artCache.set(src, img)
  return img
}

/** Pixel drawing primitives in viewport CSS pixels bound to an `ImpactFrame`. */
export function fx(f: ImpactFrame): ImpactFx {
  const C = f.ctx
  const isWild = f.wild
  const black = IMPACT_COLORS.black
  const white = IMPACT_COLORS.ivory

  const drawRect = (x: number, y: number, w: number, h: number, color: string | CanvasGradient, opacity = 1) => {
    if (opacity <= 0) return
    C.fillStyle = color
    C.globalAlpha = sat(opacity)
    C.fillRect(round(x), round(y), round(w), round(h))
    C.globalAlpha = 1
  }

  const drawGlow = (x: number, y: number, r: number, color: string, p: number) => {
    if (p <= 0 || r <= 0) return
    const g = C.createRadialGradient(x, y, 0, x, y, r)
    g.addColorStop(0, color)
    g.addColorStop(0.35, color.length === 7 ? color + "85" : color)
    g.addColorStop(1, color.length === 7 ? color + "00" : "transparent")
    C.globalCompositeOperation = "lighter"
    drawRect(x - r, y - r, r * 2, r * 2, g, p)
    C.globalCompositeOperation = "source-over"
  }

  const drawPoly = (pts: number[], color: string, a = 1) => {
    if (a <= 0) return
    C.beginPath()
    for (let i = 0; i < pts.length; i += 2) C.lineTo(round(pts[i]!), round(pts[i + 1]!))
    C.closePath()
    C.fillStyle = color
    C.globalAlpha = sat(a)
    C.fill()
    C.globalAlpha = 1
  }

  const drawBeam = (x: number, y: number, X: number, Y: number, w: number, color: string, a = 1) => {
    const n = max(1, Math.ceil(Math.hypot(X - x, Y - y) / 1.45))
    for (let i = 0; i <= n; i++) drawRect(mix(x, X, i / n) - w / 2, mix(y, Y, i / n) - w / 2, w, w, color, a)
  }

  const drawGem = (x: number, y: number, w: number, h: number, color: string, a = 1) => {
    for (let i = 0; i <= h; i += 2) {
      const j = round(w * (1 - i / max(1, h)))
      drawRect(x - j, y + i, 2 * j + 1, 2, color, a)
      if (i) drawRect(x - j, y - i, 2 * j + 1, 2, color, a)
    }
  }

  const drawFlare = (x: number, y: number, r: number, color: string, a = 1) => {
    if (a <= 0 || r < 1) return
    drawGlow(x, y, r * 1.8, color, 0.43 * a)
    for (const s of [-1, 1]) {
      drawPoly([x, y - 3, x + s * r * 1.3, y, x, y + 3], color, a)
      drawPoly([x - 3, y, x, y + s * r, x + 3, y], color, a)
    }
    drawGem(x, y, r * 0.3, r * 0.42, white, a)
  }

  const drawSpark = (x: number, y: number, color: string, k = 1) => {
    if (k < 0.02) return
    drawGlow(x, y, 14, color, 0.72 * k)
    drawRect(x - 4 * k, y - 1, 9 * k, 3, color, k)
    drawRect(x - 1, y - 5 * k, 3, 10 * k, color, k)
    drawRect(x - 1, y - 1, 3, 3, white, k)
  }

  const drawWave = (x: number, y: number, p: number, color: string, size: number, sy = 1) => {
    if (p <= 0 || p >= 1) return
    const v = ease(p)
    const r = max(1, size * v)
    const s = 1 - p
    for (let i = 0; i < 110; i++) {
      const a = (i * PI) / 55
      const z = r * (1 + 0.03 * sin(a * 8))
      if (sin(a * 3 + p * 8) < p * 1.45 - 1) continue
      drawRect(x + cos(a) * z, y + sin(a) * z * sy, 2 + 2 * s, 2 + 2 * s, i % 4 === 0 ? white : color, s ** 0.65)
    }
  }

  const drawCorners = (b: DOMRect, color: string, p: number, spread = 4) => {
    if (p <= 0 || p >= 1) return
    const alpha = bell(p) ** 0.6
    const h = min(9, b.height / 3)
    const k = (1 - ease(sat(p * 2.4))) * 9 + spread
    for (const i of [-1, 1]) {
      for (const j of [-1, 1]) {
        const x = (i < 0 ? b.left : b.right) + k * i
        const y = (j < 0 ? b.top : b.bottom) + k * j
        drawRect(x - (i > 0 ? h : 0), y, h, 2, color, alpha)
        drawRect(x, y - (j > 0 ? h : 0), 2, h, color, alpha)
      }
    }
  }

  const drawTurbine = (x: number, y: number, p: number, color: string, r: number) => {
    if (p <= 0 || p >= 1) return
    const a = span(p, 0.1, 0.74)
    drawGlow(x, y, r * 1.6, color, 0.65 * a)
    for (let j = 0; j < 4; j++) {
      for (let i = 0; i <= 18; i++) {
        const angle = j * PI * 0.5 + 5 * p + 0.055 * i
        const R = r * (0.8 + 0.2 * bell(p))
        drawRect(x + R * cos(angle) - 1, y + R * sin(angle) - 1, 3, 3, i > 15 ? white : color, (0.2 + i / 24) * a)
      }
    }
  }

  return {
    charge(x, y, p, color, r) {
      if (p <= 0 || p >= 1) return
      const count = isWild ? 24 : 12
      for (let i = 0; i < count; i++) {
        const k = phase(p, noise(i) * 0.34, 0.78 + 0.22 * noise(i + 4))
        const a = i * 2.399 + 2 * k
        const l = (1 - k * k) * r
        const X = x + l * cos(a)
        const Y = y + l * sin(a)
        drawRect(X, Y, 3, 3, i % 4 ? color : white, bell(k))
        drawRect(X + cos(a) * 4, Y + sin(a) * 4, 2, 2, color, bell(k) * 0.55)
      }
      drawGlow(x, y, 22, color, p * 0.55)
    },

    streak(x, y, p, color, w) {
      if (p <= 0 || p >= 1) return
      const g = smooth(p)
      for (let i = 0; i < 16; i++) {
        const distance = 20 + noise(i) * 37
        const y1 = y + round((noise(i + 43) - 0.5) * 14)
        drawRect(x + g * w - distance * noise(i + 13), y1, distance, 1 + (i % 2), i % 3 ? color : white, bell(p) * 0.75)
      }
      drawFlare(x + g * w, y, 14, color, bell(p))
    },

    hit(x, y, p, color, size) {
      if (p <= 0 || p >= 1) return
      const v = ease(p)
      const fade = (1 - p) ** 0.67
      const s = size * (isWild ? 1 : 0.73)
      const ys = 0.65
      drawGlow(x, y, s * 0.93, color, 0.52 * fade)
      if (isWild) drawWave(x, y, phase(p, 0.04, 0.66), color, s * 0.85, ys)
      const count = isWild ? 38 : 17
      for (let i = 0; i < count; i++) {
        const angle = i * 2.399
        const dx = cos(angle)
        const dy = sin(angle)
        const k = 0.36 + 0.8 * noise(i)
        const l = k * s
        const dist = v * l
        const u = x + dx * dist
        const w = y + dy * dist * ys + s * 0.32 * p * p
        const a = sat((1 - p - 0.25 * noise(i + 100)) * 2.1)
        const h = sat(1 - p * 2.1) * l * 0.58
        const c = i % 4 ? color : white
        if (i % 3 === 0 && h > 1) {
          drawPoly([u, w, u - dx * h - dy * 3, w - dy * h * ys + dx * 3, u - dx * h + dy * 3, w - dy * h * ys - dx * 3], c, a)
        } else if (i % 8 === 1) {
          drawFlare(u, w, 3.7, c, a)
        } else {
          drawRect(u, w, i % 3 ? 2 : 4, i % 3 ? 4 : 2, c, a)
        }
      }
      drawFlare(x, y, 18 * (1 - v), white, fade)
    },

    edge(rect, p, color) {
      if (p <= 0 || p >= 1) return
      const a = span(p, 0.14, 0.43)
      const w = isWild ? 3 : 2
      const g = ease(sat(p * 3))
      const cx = rect.left + rect.width / 2
      const cy = rect.top + rect.height / 2
      drawRect(rect.left, rect.top, rect.width, rect.height, color, a * 0.08)
      for (const s of [-1, 1]) {
        const y = s < 0 ? rect.top : rect.bottom - w
        const x = s < 0 ? rect.left : rect.right - w
        drawRect(cx - (rect.width * g) / 2, y, rect.width * g, w, color, a)
        drawRect(x, cy - (rect.height * g) / 2, w, rect.height * g, color, a)
        drawRect(x + (s < 0 ? 4 : -4), rect.top + 5, 1, max(0, rect.height - 10), white, 0.6 * a)
        const l = rect.left + rect.width * (s < 0 ? p : 1 - p)
        drawRect(l - 13, y, 26, w, white, a)
        drawGlow(l, y, 14, color, a * 0.55)
      }
      drawCorners(rect, color, phase(p, 0, 0.75), 1)
    },

    ribbon(x, y, text, color, p, width) {
      if (p <= 0 || p >= 1) return
      const w = max(48, min(width, max(48, f.clip.width - 36)))
      const recoil = sin(p * 17) * Math.exp(-8 * p)
      const a = span(p, 0.09, 0.77)
      const rawY = y + round((1 - ease(sat(p * 5))) * 12 - 6 * phase(p, 0.72, 1))
      const [cx, cy] = clampLabelCenter(x, rawY, w + 38, 28, f.clip, 4)
      const s = 0.92 + 0.12 * ease(sat(p * 7)) + 0.19 * recoil
      C.save()
      C.translate(round(cx), round(cy))
      C.scale(s, s)
      const r = w / 2
      for (const j of [-1, 1]) {
        for (let i = 0; i < 3; i++) {
          const xx = j * (r + 5 + 6 * i)
          const h = 9 - 2 * i
          drawPoly([xx, -h, xx + j * 5, -h, xx, h, xx - j * 5, h], color, a * (1 - i * 0.27))
        }
      }
      drawPoly([-r - 4, 11, -r + 3, -13, r + 6, -13, r, 12, -r - 4, 12], black, a)
      drawPoly([-r - 2, 9, -r + 4, -12, r + 4, -12, r - 2, 9], color, a)
      drawPoly([-r + 1, 7, -r + 6, -10, r + 2, -10, r - 3, 7], black, a)
      drawRect(-r + 4, -12, w - 6, 1, white, a)
      C.globalAlpha = sat(a)
      C.fillStyle = color
      C.font = '600 17px "Pixelify Sans", monospace'
      C.textAlign = "center"
      C.textBaseline = "middle"
      C.fillText(text, 0, -1, w - 12)
      C.restore()
    },

    feathers(x, y, p, color, width) {
      if (p <= 0 || p >= 1) return
      const spread = 12
      const a = span(p, 0.12, 0.72)
      const g = ease(sat(p * 4)) * (1 - 0.5 * phase(p, 0.75, 1))
      const s = sin(PI * p)
      for (const side of [-1, 1]) {
        for (let i = 4; i >= 0; i--) {
          const tip = spread + (width - spread) * (1 - i * 0.135) * g
          const high = (18 - i * 6 + sin(p * 6) * 6) * g
          const start = spread - 4 + i
          const sy = 4 * i - 7
          const pts = [start, sy, tip * 0.74, -high + 4, tip, -high - 3, tip - 6, -high + 4, tip - 14, -high + 8, start, sy + 6]
          const T = pts.map((v, j) => (j % 2 ? y + v : x + v * side))
          drawPoly(T, black, a)
          drawPoly(T.map((v, j) => (j % 2 ? v - 2 : v)), i % 2 ? color : white, a * (0.95 - i * 0.095))
          drawBeam(x + side * (start + 1), y + sy + 1, x + side * (tip - 6), y - high, 2, color, a * 0.88)
        }
        drawFlare(x + width * side * g, y - 19 * g, 7, color, s)
      }
    },

    ping(x, y, p, color) {
      if (p <= 0 || p >= 1) return
      const a = span(p, 0.1, 0.77)
      const r = 10 + 2 * bell(phase(p, 0, 0.35))
      const py = y - 2 * abs(sin(p * PI * 2))
      drawWave(x, py, phase(p, 0, 0.66), color, 17)
      drawGlow(x, py, 29, color, a * 0.55)
      drawGem(x, py, r + 4, r + 4, black, a)
      drawGem(x, py, r + 2, r + 2, color, a)
      drawRect(x - 2, py - 8, 5, 10, black, a)
      drawRect(x - 2, py + 5, 5, 4, black, a)
    },

    path(points, p, color) {
      if (p <= 0 || p >= 1 || points.length < 2) return
      const d: number[] = []
      let total = 0
      for (let i = 1; i < points.length; i++) {
        const [x0, y0] = points[i - 1]!
        const [x1, y1] = points[i]!
        const n = Math.hypot(x1 - x0, y1 - y0)
        d.push(n)
        total += n
      }
      if (total <= 0) return
      const pointAt = (l: number): [number, number] => {
        let left = l
        for (let i = 0; i < d.length; i++) {
          const seg = d[i]!
          if (left <= seg) {
            const q = left / (seg || 1)
            const [x0, y0] = points[i]!
            const [x1, y1] = points[i + 1]!
            return [mix(x0, x1, q), mix(y0, y1, q)]
          }
          left -= seg
        }
        return points[points.length - 1]!
      }
      const len = isWild ? 45 : 32
      const head = total * (0.32 * p + 0.68 * smooth(p))
      const a = min(1, p * 12, (1 - p) * 12)
      for (let i = 0; i < len && i < head; i++) {
        const [x, y] = pointAt(head - i)
        drawRect(x - 1, y - 1, 3, 3, i < 5 ? white : color, (1 - i / len) * a)
        if (i % 7 === 0) {
          drawRect(x + sin(i * 9 + p * 12) * i * 0.12, y + cos(i * 2 + p * 9) * i * 0.15, 2, 2, color, (1 - i / len) * 0.8)
        }
      }
      const [hx, hy] = pointAt(head)
      drawSpark(hx, hy, color, a)
    },

    kick(el, p, px, axis = "y") {
      if (p <= 0 || p >= 1) {
        restoreTempTranslate(el)
        return
      }
      const d = px * (isWild ? 1 : 0.55) * Math.exp(-4 * p) * sin(p * 18)
      setTempTranslate(el, axis === "x" ? `${d}px 0` : `0 ${d}px`)
    },

    stamp(el, x, y, p, size) {
      if (p <= 0 || p >= 1) return
      const g = span(p, 0.08, 0.74)
      const n = 1 + 1.07 * (1 - ease(sat(p * 5))) + 0.13 * sin(p * 21) * Math.exp(-p * 4)
      const r = round((size * n) / 2)
      const col = IMPACT_COLORS.silver
      drawGlow(x, y, size * 0.97, col, 0.48 * g)
      if (isWild) drawTurbine(x, y, p, col, r + 6)
      const src = localArtSrc(el)
      if (!src) return
      const img = cachedArt(src)
      if (!img || !img.complete || !img.naturalWidth) return
      C.save()
      C.globalAlpha = sat(g)
      C.imageSmoothingEnabled = false
      C.drawImage(img, round(x - r), round(y - r), r * 2, r * 2)
      C.restore()
    },
  }
}

/**
 * Run one `ImpactScene` over a clipped, transparent, pointer-inert canvas overlay.
 * Returns an idempotent disposer that cancels RAF, restores temporary styles, removes
 * the overlay, and invokes `scene.cleanup()`.
 */
export function startImpact(
  scene: ImpactScene,
  root: HTMLElement,
  onCue: (index: number, hit: number) => void,
  onEnd: () => void,
  preview?: { current: () => boolean; abort: () => void },
): () => void {
  let disposed = false
  let ended = false
  let raf = 0
  let last = 0

  const finish = (complete = false) => {
    if (ended) return
    ended = true
    dispose()
    if (!complete && preview) preview.abort()
    else onEnd()
  }

  const savedTranslates = new Map<HTMLElement, string>()
  let overlay: HTMLCanvasElement | null = null
  let frameCache: ImpactFrameCache | null = null

  const dispose = () => {
    if (disposed) return
    disposed = true
    if (raf) {
      cancelAnimationFrame(raf)
      raf = 0
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibility)
    }
    frameCache?.dispose()
    frameCache = null
    for (const [el, prev] of savedTranslates) {
      el.style.translate = prev
    }
    savedTranslates.clear()
    if (overlay) {
      overlay.width = 0
      overlay.height = 0
      overlay.remove()
      overlay = null
    }
    scene.cleanup()
  }

  const onVisibility = () => {
    if (typeof document !== "undefined" && document.hidden) finish()
  }

  const mode = impactMode(prefs().strength, reducedMotion(), scene.index)
  if ((!mode.visual && !preview) || typeof document === "undefined" || document.hidden) {
    finish()
    return dispose
  }

  const clock = createImpactClock(scene.index, { wild: mode.wild, hitStopMs: mode.hitStopMs })
  const advance = (now: number) => {
    const step = clock.step(last ? now - last : 0)
    last = now
    for (const hit of step.cues) if (!disposed) onCue(clock.index, hit)
    return step
  }
  // Still previews retain the cue clock without allocating a drawing surface.
  if (!mode.visual && preview) {
    const tick = (now: number) => {
      if (disposed) return
      if (document.hidden || !preview.current()) return finish()
      if (advance(now).done) return finish(true)
      raf = requestAnimationFrame(tick)
    }
    document.addEventListener("visibilitychange", onVisibility)
    raf = requestAnimationFrame(tick)
    return dispose
  }

  const initialClip = resolveImpactClip(root)
  if (!initialClip) {
    finish()
    return dispose
  }

  const canvas = document.createElement("canvas")
  canvas.className = "impact-overlay"
  canvas.setAttribute("aria-hidden", "true")
  canvas.style.position = "fixed"
  canvas.style.pointerEvents = "none"
  canvas.style.zIndex = "45"
  canvas.style.background = "transparent"
  const ctx = canvas.getContext("2d")
  if (!ctx) {
    finish()
    return dispose
  }
  overlay = canvas
  document.documentElement.append(canvas)
  document.addEventListener("visibilitychange", onVisibility)
  frameCache = createImpactFrameCache(root, preview ? root : undefined)

  const loop = (now: number) => {
    if (disposed) return
    if (document.hidden || (preview && !preview.current())) {
      finish()
      return
    }
    const cache = frameCache!
    const clipRect = cache.clip(() => {
      const base = resolveImpactClip(root)
      if (!base) return null
      const tight = scene.bounds?.(base)
      return tight ? intersectRects(base, tight) : base
    })
    if (!clipRect) {
      finish()
      return
    }
    const step = advance(now)
    if (disposed) return
    const dpr = cache.syncCanvas(canvas, clipRect)
    const clip = new DOMRect(clipRect.left, clipRect.top, clipRect.width, clipRect.height)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, clip.width, clip.height)
    ctx.save()
    ctx.translate(-clip.left, -clip.top)
    // Measure protected text/control rects once per layout change (cached across frames).
    const measure = () => cache.masks(clip, scene.boardCard)
    const prevTranslates = activeTranslates
    activeTranslates = savedTranslates
    try {
      scene.draw({ ctx, t: step.t, big: mode.big, wild: mode.wild, clip, masks: measure, cache })
    } catch (error) {
      finish()
      throw error
    } finally {
      activeTranslates = prevTranslates
    }
    ctx.restore()
    // Mask protected text, controls and writing areas in viewport CSS pixel coordinates.
    const masks = measure()
    if (masks.length) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      for (const m of masks) {
        ctx.clearRect(m.left - clip.left - 2, m.top - clip.top - 2, m.width + 4, m.height + 4)
      }
    }
    cache.commit()
    if (disposed) return
    if (step.done) {
      finish(true)
      return
    }
    raf = requestAnimationFrame(loop)
  }

  // A tab returning to the foreground may defer its first animation frame.
  // Start replay with the same visible 60 Hz sample as a local card reaction.
  // The microtask lets the stage install its disposer before draw can cancel.
  if (scene.replay) queueMicrotask(() => {
    const now = performance.now()
    last = now - 1000 / 60
    loop(now)
  })
  else raf = requestAnimationFrame(loop)
  return dispose
}
