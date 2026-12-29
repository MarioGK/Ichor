import { svgUrl } from "../game/art.tsx"
import { judge } from "../game/sigil/world.ts"
import { drawGlowSprite } from "./glow-sprite.ts"
import { IMPACT_COLORS } from "./palette.ts"
import type { MomentDetail } from "./types.ts"

export type DetailImpactFrame = {
  ctx: CanvasRenderingContext2D
  t: number
  big: boolean
  wild: boolean
  clip: DOMRect
  cache?: { isDirty: () => boolean }
}

export type ImpactScene = {
  index: 3 | 4 | 5
  duration: number
  sounds: number[]
  contact: number
  offscreenNotice?: string
  draw: (frame: DetailImpactFrame) => void
  cleanup: () => void
}

export const DETAIL_IMPACT_SELECTORS = {
  page: ".gq-page",
  scroll: ".gq-scroll",
  hud: ".gq-hud",
  hudFace: ".gq-hud .face",
  hudStatus: ".gq-head-status",
  summary: ".gq-summary",
  blocker: '.gq-summary-item[data-field="blocker"]',
  journey: ".gq-journey",
  stages: ".gq-stages li",
  progress: '.gq-journey strong[role="progressbar"], .gq-journey strong',
  report: ".gq-report",
  victoryHero: ".jf-victory-hero",
  victoryBeacon: ".jf-v-beacon .face",
  victoryTitle: ".jf-v-title",
  victoryNew: ".jf-v-new",
  victoryBeatenCap: ".jf-v-beaten-cap",
  tryLink: ".jf-try-link",
  questSigilImg: ".jf-v-beacon .jf-qsigil img, .jf-qsigil img, .gq-hud .face img",
} as const

export const DETAIL_IMPACT_TIMING = {
  3: { duration: 1900, sounds: [0.32, 0.68], contact: 0.43 },
  4: { duration: 2300, sounds: [0.09, 0.37, 0.61], contact: 0.147 },
  5: { duration: 2150, sounds: [0.31, 0.49, 0.64], contact: 0.52 },
} as const

const { silver: ICE, crimson: RED, pale: RED_RIBBON, mint: MINT, ivory: WHITE, black: BLACK } = IMPACT_COLORS

const { abs, min, max, round, sin, cos, PI } = Math
const sat = (x: number) => min(1, max(0, x))
const mix = (a: number, b: number, f: number) => a + (b - a) * f
const ease = (f: number) => 1 - (1 - f) ** 3
const smooth = (f: number) => f * f * (3 - 2 * f)
const phase = (t: number, a: number, b: number) => sat((t - a) / (b - a))
const bell = (x: number) => sin(PI * sat(x))
const span = (p: number, a = 0.12, b = 0.75) => min(sat(p / a), sat((1 - p) / (1 - b)))
const noise = (n: number) => {
  const f = sin(182.783 * n + 32) * 8142.933
  return f - Math.floor(f)
}

type Box = {
  x: number
  y: number
  r: number
  b: number
  w: number
  h: number
  cx: number
  cy: number
}

function toBox(r: DOMRect): Box {
  return {
    x: r.left,
    y: r.top,
    r: r.right,
    b: r.bottom,
    w: r.width,
    h: r.height,
    cx: r.left + r.width / 2,
    cy: r.top + r.height / 2,
  }
}

function boxOf(el: Element | null | undefined): Box | null {
  if (!el || !el.isConnected) return null
  const r = el.getBoundingClientRect()
  if (r.width <= 0 || r.height <= 0) return null
  return toBox(r)
}

function intersects(b: Box, clip: DOMRect, minOverlap = 6): boolean {
  const ox = min(b.r, clip.right) - max(b.x, clip.left)
  const oy = min(b.b, clip.bottom) - max(b.y, clip.top)
  return ox >= minOverlap && oy >= minOverlap
}

function escapeAttr(v: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(v)
    : v.replace(/["\\]/g, "\\$&")
}

function liveRoot(initial: HTMLElement, questId?: string): HTMLElement | null {
  if (initial.isConnected) return initial
  if (!questId) return null
  const next = document.querySelector<HTMLElement>(`[data-quest="${escapeAttr(questId)}"]`)
  return next && next.isConnected ? next : null
}

function qel(root: HTMLElement, sel: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(sel)
}

function findStage(root: HTMLElement, pattern: RegExp): HTMLElement | null {
  const items = root.querySelectorAll<HTMLElement>(DETAIL_IMPACT_SELECTORS.stages)
  for (const li of items) {
    const text = (li.textContent ?? "").trim()
    const aria = li.getAttribute("aria-label") ?? ""
    if (pattern.test(text) || pattern.test(aria)) return li
  }
  return null
}

function findCurrentStage(root: HTMLElement): HTMLElement | null {
  return root.querySelector<HTMLElement>(
    `${DETAIL_IMPACT_SELECTORS.stages}[aria-current="step"], ${DETAIL_IMPACT_SELECTORS.stages}[data-state="now"], ${DETAIL_IMPACT_SELECTORS.stages}[data-state="stuck"]`,
  )
}

function findLastStage(root: HTMLElement): HTMLElement | null {
  const items = root.querySelectorAll<HTMLElement>(DETAIL_IMPACT_SELECTORS.stages)
  return items.length ? items[items.length - 1]! : null
}

function readProgressPercent(root: HTMLElement): number | null {
  const el = qel(root, DETAIL_IMPACT_SELECTORS.progress)
  if (!el) return null
  const aria = el.getAttribute("aria-valuenow")
  if (aria !== null && aria.trim() !== "") {
    const n = Number(aria)
    if (Number.isFinite(n)) return sat(n / 100) * 100
  }
  const m = /(\d{1,3})\s*%/.exec(el.textContent ?? "")
  if (!m) return null
  const n = Number(m[1])
  return Number.isFinite(n) ? sat(n / 100) * 100 : null
}

export function isConfirmedLiveDetail(detail: MomentDetail): boolean {
  return detail.name === "live" && !detail.report
}

export function resolveDetailSceneIndex(detail: MomentDetail): 3 | 4 | 5 | null {
  if (detail.name === "judge") return 3
  if (detail.name === "back") return 4
  if (isConfirmedLiveDetail(detail)) return 5
  return null
}

export function repairRibbonLabel(detail: MomentDetail): string {
  const n = detail.repairCount
  if (typeof n === "number" && Number.isInteger(n) && n >= 1) {
    return n === 1 ? "1 fix needed" : `${n} fixes needed`
  }
  return "Sent back"
}

let cachedAngelImg: HTMLImageElement | null = null
function getAngelImage(): HTMLImageElement | null {
  if (typeof Image === "undefined") return null
  if (!cachedAngelImg) {
    const img = new Image()
    img.src = svgUrl(judge("fighting", { size: 54, tone: "dark", label: "The Angel" }))
    cachedAngelImg = img
  }
  return cachedAngelImg
}

function getQuestSigilImage(root: HTMLElement): HTMLImageElement | null {
  const img = root.querySelector<HTMLImageElement>(DETAIL_IMPACT_SELECTORS.questSigilImg)
  return img && img.complete && img.naturalWidth > 0 ? img : null
}

function createFx(ctx: CanvasRenderingContext2D, wild: boolean) {
  function rect(x: number, y: number, w: number, h: number, color: string | CanvasGradient, opacity = 1) {
    if (opacity <= 0 || w <= 0 || h <= 0) return
    ctx.fillStyle = color
    ctx.globalAlpha = sat(opacity)
    ctx.fillRect(round(x), round(y), round(w), round(h))
    ctx.globalAlpha = 1
  }

  function glow(x: number, y: number, r: number, col: string, p: number) {
    drawGlowSprite(ctx, x, y, r, col, p, true)
  }

  function poly(pts: number[], col: string, a = 1) {
    if (a <= 0 || pts.length < 4) return
    ctx.beginPath()
    for (let i = 0; i < pts.length; i += 2) ctx.lineTo(round(pts[i]!), round(pts[i + 1]!))
    ctx.closePath()
    ctx.fillStyle = col
    ctx.globalAlpha = sat(a)
    ctx.fill()
    ctx.globalAlpha = 1
  }

  function beam(x: number, y: number, X: number, Y: number, w: number, col: string, a = 1) {
    const n = max(1, Math.ceil(Math.hypot(X - x, Y - y) / 1.45))
    for (let i = 0; i <= n; i++) {
      rect(mix(x, X, i / n) - w / 2, mix(y, Y, i / n) - w / 2, w, w, col, a)
    }
  }

  function gem(x: number, y: number, w: number, h: number, col: string, a: number) {
    for (let i = 0; i <= h; i += 2) {
      const j = round(w * (1 - i / max(1, h)))
      rect(x - j, y + i, 2 * j + 1, 2, col, a)
      if (i) rect(x - j, y - i, 2 * j + 1, 2, col, a)
    }
  }

  function flare(x: number, y: number, r: number, col: string, a = 1) {
    if (a <= 0 || r < 1) return
    glow(x, y, r * 1.8, col, 0.43 * a)
    for (const s of [-1, 1]) {
      poly([x, y - 3, x + s * r * 1.3, y, x, y + 3], col, a)
      poly([x - 3, y, x, y + s * r, x + 3, y], col, a)
    }
    gem(x, y, r * 0.3, r * 0.42, WHITE, a)
  }

  function wave(x: number, y: number, p: number, color: string, size: number, sy = 1) {
    if (!p || p >= 1) return
    const v = ease(p)
    const r = max(1, size * v)
    const s = 1 - p
    for (let i = 0; i < 110; i++) {
      const a = (i * PI) / 55
      const z = r * (1 + 0.03 * sin(a * 8))
      if (sin(a * 3 + p * 8) < p * 1.45 - 1) continue
      rect(x + cos(a) * z, y + sin(a) * z * sy, 2 + 2 * s, 2 + 2 * s, i % 4 === 0 ? WHITE : color, s ** 0.65)
    }
  }

  function corners(b: Box, col: string, p: number, spread = 4) {
    if (p <= 0 || p >= 1) return
    const alpha = bell(p) ** 0.6
    const h = min(9, b.h / 3)
    const k = (1 - ease(sat(p * 2.4))) * 9 + spread
    for (const i of [-1, 1]) {
      for (const j of [-1, 1]) {
        const x = (i < 0 ? b.x : b.r) + k * i
        const y = (j < 0 ? b.y : b.b) + k * j
        rect(x - (i > 0 ? h : 0), y, h, 2, col, alpha)
        rect(x, y - (j > 0 ? h : 0), 2, h, col, alpha)
      }
    }
  }

  function hit(x: number, y: number, p: number, col: string, size = 42, ys = 0.65, dir = 0) {
    if (!p || p >= 1) return
    const v = ease(p)
    const fade = (1 - p) ** 0.67
    const sz = size * (wild ? 1 : 0.73)
    glow(x, y, sz * 0.93, col, 0.52 * fade)
    if (wild) wave(x, y, phase(p, 0.04, 0.66), col, sz * 0.85, ys)
    const count = wild ? 38 : 17
    for (let i = 0; i < count; i++) {
      const angle = i * 2.399
      const dx = cos(angle)
      const dy = dir ? dir * abs(sin(angle)) : sin(angle)
      const k = 0.36 + 0.8 * noise(i)
      const l = k * sz
      const dist = v * l
      const u = x + dx * dist
      const w = y + dy * dist * ys + sz * 0.32 * p * p
      const a = sat((1 - p - 0.25 * noise(i + 100)) * 2.1)
      const h = sat(1 - p * 2.1) * l * 0.58
      const c = i % 4 ? col : WHITE
      if (i % 3 === 0 && h > 1) {
        poly([u, w, u - dx * h - dy * 3, w - dy * h * ys + dx * 3, u - dx * h + dy * 3, w - dy * h * ys - dx * 3], c, a)
      } else if (i % 8 === 1) {
        flare(u, w, 3.7, c, a)
      } else {
        rect(u, w, i % 3 ? 2 : 4, i % 3 ? 4 : 2, c, a)
      }
    }
    flare(x, y, 18 * (1 - v), WHITE, fade)
  }

  function edge(b: Box, p: number, col: string, fill = 0.08) {
    if (!p || p >= 1) return
    const a = span(p, 0.14, 0.43)
    const w = wild ? 3 : 2
    const f = ease(sat(p * 3))
    rect(b.x, b.y, b.w, b.h, col, a * fill)
    for (const s of [-1, 1]) {
      const y = s < 0 ? b.y : b.b - w
      const x = s < 0 ? b.x : b.r - w
      rect(b.cx - (b.w * f) / 2, y, b.w * f, w, col, a)
      rect(x, b.cy - (b.h * f) / 2, w, b.h * f, col, a)
      rect(x + (s < 0 ? 4 : -4), b.y + 5, 1, max(0, b.h - 10), WHITE, 0.6 * a)
      const l = b.x + b.w * (s < 0 ? p : 1 - p)
      rect(l - 13, y, 26, w, WHITE, a)
      glow(l, y, 14, col, a * 0.55)
    }
    corners(b, col, phase(p, 0, 0.75), 1)
  }

  function charge(x: number, y: number, p: number, col: string, r = 35) {
    if (p <= 0 || p >= 1) return
    const count = wild ? 24 : 12
    for (let i = 0; i < count; i++) {
      const k = phase(p, noise(i) * 0.34, 0.78 + 0.22 * noise(i + 4))
      const a = i * 2.399 + 2 * k
      const l = (1 - k * k) * r
      const X = x + l * cos(a)
      const Y = y + l * sin(a)
      rect(X, Y, 3, 3, i % 4 ? col : WHITE, bell(k))
      rect(X + cos(a) * 4, Y + sin(a) * 4, 2, 2, col, bell(k) * 0.55)
    }
    glow(x, y, 22, col, p * 0.55)
  }

  function turbine(x: number, y: number, p: number, col: string, r: number) {
    if (!p || p >= 1) return
    const a = span(p, 0.1, 0.74)
    glow(x, y, r * 1.6, col, 0.65 * a)
    for (let j = 0; j < 4; j++) {
      for (let i = 0; i <= 18; i++) {
        const angle = j * PI * 0.5 + 5 * p + 0.055 * i
        const R = r * (0.8 + 0.2 * bell(p))
        rect(x + R * cos(angle) - 1, y + R * sin(angle) - 1, 3, 3, i > 15 ? WHITE : col, (0.2 + i / 24) * a)
      }
    }
  }

  function stamp(x: number, y: number, p: number, col: string, size: number, art: HTMLImageElement | null) {
    if (!p || p >= 1) return
    const f = span(p, 0.08, 0.74)
    const n = 1 + 1.07 * (1 - ease(sat(p * 5))) + 0.13 * sin(p * 21) * Math.exp(-p * 4)
    const r = round((size * n) / 2)
    glow(x, y, size * 0.97, col, 0.48 * f)
    if (wild) turbine(x, y, p, col, r + 6)
    if (art && art.complete && art.naturalWidth > 0) {
      ctx.save()
      ctx.globalAlpha = f
      ctx.imageSmoothingEnabled = false
      ctx.drawImage(art, round(x - r), round(y - r), r * 2, r * 2)
      ctx.restore()
    }
  }

  function feathers(x: number, y: number, p: number, col: string, w: number, spread = 12) {
    if (!p || p >= 1) return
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
        poly(T, BLACK, a)
        poly(T.map((v, j) => (j % 2 ? v - 2 : v)), i % 2 ? col : WHITE, a * (0.95 - i * 0.095))
        beam(x + side * (start + 1), y + sy + 1, x + side * (tip - 6), y - high, 2, col, a * 0.88)
      }
      flare(x + w * side * f, y - 19 * f, 7, col, s)
    }
  }

  function ribbon(x: number, y: number, title: string, col: string, p: number, w = 152, scale = 1) {
    if (!p || p >= 1) return
    const bounce = sin(p * 17) * Math.exp(-8 * p)
    const f = span(p, 0.09, 0.77)
    const ry = y + round((1 - ease(sat(p * 5))) * 12 - 6 * phase(p, 0.72, 1))
    const s = scale * (0.92 + 0.12 * ease(sat(p * 7)) + 0.19 * bounce)
    ctx.save()
    ctx.translate(round(x), round(ry))
    ctx.scale(s, s)
    const r = w / 2
    for (const j of [-1, 1]) {
      for (let i = 0; i < 3; i++) {
        const xx = j * (r + 5 + 6 * i)
        const h = 9 - 2 * i
        poly([xx, -h, xx + j * 5, -h, xx, h, xx - j * 5, h], col, f * (1 - i * 0.27))
      }
    }
    poly([-r - 4, 11, -r + 3, -13, r + 6, -13, r, 12, -r - 4, 12], BLACK, f)
    poly([-r - 2, 9, -r + 4, -12, r + 4, -12, r - 2, 9], col, f)
    poly([-r + 1, 7, -r + 6, -10, r + 2, -10, r - 3, 7], BLACK, f)
    rect(-r + 4, -12, w - 6, 1, WHITE, f)
    ctx.globalAlpha = f
    ctx.fillStyle = col
    ctx.font = '600 17px "Pixelify Sans", monospace'
    ctx.textAlign = "center"
    ctx.textBaseline = "middle"
    ctx.fillText(title, 0, -1, w - 12)
    ctx.restore()
  }

  function parry(x: number, y: number, p: number, col: string, wide = 22) {
    if (!p || p >= 1) return
    const f = phase(p, 0, 0.36)
    const e = phase(p, 0.3, 1)
    const a = span(p, 0.08, 0.41)
    for (const side of [-1, 1]) {
      const x1 = x + side * wide * (1 - 2 * e)
      const x2 = x + side * wide * (1 - 2 * f)
      const y1 = y - 20 + 40 * e
      const y2 = y - 20 + 40 * f
      beam(x1, y1, x2, y2, 6, col, 0.84 * a)
      beam(x1, y1, x2, y2, 2, WHITE, a)
    }
    glow(x, y, 34, col, 0.55 * a)
  }

  function streak(x: number, y: number, p: number, col: string, w = 210) {
    if (!p || p >= 1) return
    const f = smooth(p)
    for (let i = 0; i < 16; i++) {
      const distance = 20 + noise(i) * 37
      const y1 = y + round((noise(i + 43) - 0.5) * 14)
      rect(x + f * w - distance * noise(i + 13), y1, distance, 1 + (i % 2), i % 3 ? col : WHITE, bell(p) * 0.75)
    }
    flare(x + f * w, y, 14, col, bell(p))
  }

  function pixelRain(b: { x: number; b: number; w: number; h: number }, p: number, col: string, count = 42) {
    if (!p || p >= 1) return
    for (let i = 0; i < count; i++) {
      const q = phase(p, noise(i + 7) * 0.3, 0.7 + noise(i) * 0.3)
      if (q <= 0 || q >= 1) continue
      const x = b.x + noise(i + 22) * b.w + sin(11 * q + i) * 8
      const y = b.b - (b.h + 18) * q
      const h = bell(q)
      const a = h * (i % 4 ? 0.48 : 0.9)
      if (i % 7 === 0) flare(x, y, h * 6, col, a)
      else rect(x, y, i % 3 ? 2 : 4, 2 + 4 * noise(i), i % 3 ? col : WHITE, a)
    }
  }

  function path(points: [number, number][], p: number, col: string, len = 28) {
    if (p <= 0 || p >= 1 || points.length < 2) return
    const d: number[] = []
    let total = 0
    for (let i = 1; i < points.length; i++) {
      const [x, y] = points[i - 1]!
      const [xx, yy] = points[i]!
      const n = Math.hypot(xx - x, yy - y)
      d.push(n)
      total += n
    }
    if (total <= 0) return
    const pointAt = (l: number): [number, number] => {
      let rem = l
      for (let i = 0; i < d.length; i++) {
        if (rem <= d[i]!) {
          const q = rem / (d[i]! || 1)
          return [mix(points[i]![0], points[i + 1]![0], q), mix(points[i]![1], points[i + 1]![1], q)]
        }
        rem -= d[i]!
      }
      return points[points.length - 1]!
    }
    const head = total * (0.32 * p + 0.68 * smooth(p))
    const a = min(1, p * 12, (1 - p) * 12)
    for (let i = 0; i < len && i < head; i++) {
      const [x, y] = pointAt(head - i)
      rect(x - 1, y - 1, 3, 3, i < 5 ? WHITE : col, (1 - i / len) * a)
      if (i % 7 === 0) {
        rect(x + sin(i * 9 + p * 12) * i * 0.12, y + cos(i * 2 + p * 9) * i * 0.15, 2, 2, col, (1 - i / len) * 0.8)
      }
    }
    const [hx, hy] = pointAt(head)
    flare(hx, hy, 8, col, a)
  }

  return { rect, glow, flare, corners, hit, edge, charge, stamp, feathers, ribbon, parry, streak, pixelRain, path }
}

function clampRibbonX(x: number, w: number, clip: DOMRect): number {
  const pad = w / 2 + 12
  if (clip.width <= pad * 2) return clip.left + clip.width / 2
  return min(clip.right - pad, max(clip.left + pad, x))
}

function clampRibbonY(y: number, clip: DOMRect): number {
  if (clip.height <= 40) return clip.top + clip.height / 2
  return min(clip.bottom - 20, max(clip.top + 20, y))
}

function withProtectedClip(
  ctx: CanvasRenderingContext2D,
  clip: DOMRect,
  holes: [number, number, number, number][],
  drawFn: () => void,
) {
  ctx.save()
  ctx.beginPath()
  ctx.rect(clip.left, clip.top, clip.width, clip.height)
  for (const [x, y, w, h] of holes) {
    if (w > 0 && h > 0) ctx.rect(x, y, w, h)
  }
  ctx.clip("evenodd")
  drawFn()
  ctx.restore()
}

function protectBox(holes: [number, number, number, number][], b: Box | null, inset = 0) {
  if (!b) return
  const w = b.w - inset * 2
  const h = b.h - inset * 2
  if (w > 0 && h > 0) holes.push([b.x + inset, b.y + inset, w, h])
}

export function detailSceneByIndex(
  index: 3 | 4 | 5,
  detail: MomentDetail,
  root: HTMLElement,
): ImpactScene | null {
  if (!root || !root.isConnected) return null
  if (index === 5 && (!isConfirmedLiveDetail(detail) || (root.querySelector(DETAIL_IMPACT_SELECTORS.report) && !root.querySelector(DETAIL_IMPACT_SELECTORS.victoryHero)))) {
    return null
  }

  type StyleEntry = { el: HTMLElement; prop: string; orig: string; current: string; gen: number }
  const styleEntries = new Map<HTMLElement, Map<string, StyleEntry>>()
  type TextEntry = { orig: string | null; current: string | null; gen: number }
  const textEntries = new Map<HTMLElement, TextEntry>()
  const restingTranslates = new Map<HTMLElement, string>()
  let gen = 0

  const beginFrame = () => { gen++ }

  const putStyle = (el: HTMLElement | null, prop: string, val: string) => {
    if (!el || !el.isConnected) return
    let byProp = styleEntries.get(el)
    if (!byProp) {
      byProp = new Map()
      styleEntries.set(el, byProp)
    }
    let entry = byProp.get(prop)
    if (!entry) {
      const orig = el.style.getPropertyValue(prop)
      entry = { el, prop, orig, current: orig, gen }
      byProp.set(prop, entry)
    }
    entry.gen = gen
    if (entry.current !== val) {
      el.style.setProperty(prop, val)
      entry.current = val
    }
  }

  const putText = (el: HTMLElement | null, text: string) => {
    if (!el || !el.isConnected) return
    let entry = textEntries.get(el)
    if (!entry) {
      const orig = el.textContent
      entry = { orig, current: orig, gen }
      textEntries.set(el, entry)
    }
    entry.gen = gen
    if (entry.current !== text) {
      el.textContent = text
      entry.current = text
    }
  }

  const endFrame = () => {
    for (const [el, byProp] of styleEntries) {
      for (const [prop, entry] of byProp) {
        if (entry.gen !== gen) {
          if (el.isConnected && entry.current !== entry.orig) {
            if (entry.orig) el.style.setProperty(prop, entry.orig)
            else el.style.removeProperty(prop)
          }
          byProp.delete(prop)
        }
      }
      if (byProp.size === 0) styleEntries.delete(el)
    }
    for (const [el, entry] of textEntries) {
      if (entry.gen !== gen) {
        if (el.isConnected && entry.current !== entry.orig) el.textContent = entry.orig
        textEntries.delete(el)
      }
    }
  }

  const resetFrame = () => {
    for (const [el, byProp] of styleEntries) {
      for (const [prop, entry] of byProp) {
        if (el.isConnected && entry.current !== entry.orig) {
          if (entry.orig) el.style.setProperty(prop, entry.orig)
          else el.style.removeProperty(prop)
        }
      }
    }
    styleEntries.clear()
    for (const [el, entry] of textEntries) {
      if (el.isConnected && entry.current !== entry.orig) el.textContent = entry.orig
    }
    textEntries.clear()
    for (const [el, orig] of restingTranslates) {
      if (el.isConnected) {
        if (orig) el.style.setProperty("translate", orig)
        else el.style.removeProperty("translate")
      }
    }
    restingTranslates.clear()
  }

  const retainTranslate = (el: HTMLElement | null) => {
    if (!el || !el.isConnected || restingTranslates.has(el)) return
    const orig = el.style.getPropertyValue("translate")
    if (!orig) {
      restingTranslates.set(el, orig)
      el.style.setProperty("translate", "0 0")
    }
  }

  const kick = (el: HTMLElement | null, p: number, n: number, axis: "x" | "y", wild: boolean) => {
    if (!el || p <= 0 || p >= 1) return
    retainTranslate(el)
    const d = n * (wild ? 1 : 0.55) * Math.exp(-4 * p) * sin(p * 18)
    putStyle(el, "translate", axis === "x" ? `${d}px 0` : `0 ${d}px`)
  }

  const angelArt = index === 3 ? getAngelImage() : null
  const startPct = index === 5 ? ((detail.sample && detail.impact?.fromPct) ?? readProgressPercent(root) ?? 100) : 0
  const timing = DETAIL_IMPACT_TIMING[index]

  const offscreenNotice =
    index === 3 ? "Angel review started"
    : index === 4 ? repairRibbonLabel(detail)
    : "Quest is live"

  let cached3: { faceEl: HTMLElement | null; face: Box | null; angel: Box | null; summary: Box | null } | null = null
  let cached4: { journeyEl: HTMLElement | null; blockerEl: HTMLElement | null; angel: Box | null; build: Box | null; blocker: Box | null } | null = null
  let cached5: { pctEl: HTMLElement | null; heroEl: HTMLElement | null; last: Box | null; hero: Box | null; tryBox: Box | null; title: Box | null; beacon: Box | null; beatenCap: Box | null; newBox: Box | null } | null = null

  const scene: ImpactScene = {
    index,
    duration: timing.duration,
    sounds: [...timing.sounds],
    contact: timing.contact,
    offscreenNotice,
    cleanup() {
      cached3 = cached4 = cached5 = null
      resetFrame()
    },
    draw({ ctx, t, big, wild, clip, cache }) {
      if (t <= 0 || t >= 1 || clip.width <= 0 || clip.height <= 0) {
        cached3 = cached4 = cached5 = null
        resetFrame()
        return
      }

      const dirty = !cache || cache.isDirty()
      const currentRoot = liveRoot(root, detail.sample ? undefined : detail.questId)
      if (!currentRoot) {
        resetFrame()
        return
      }

      beginFrame()
      const at = (a: number, b: number) => phase(t, a, b)
      const fx = createFx(ctx, wild)

      if (index === 3) {
        if (dirty || !cached3) {
          const faceEl = qel(currentRoot, DETAIL_IMPACT_SELECTORS.hudFace)
          const angelEl = findStage(currentRoot, /\bangel\b/i) ?? findCurrentStage(currentRoot)
          const summaryEl = qel(currentRoot, DETAIL_IMPACT_SELECTORS.summary)
          cached3 = { faceEl, face: boxOf(faceEl), angel: boxOf(angelEl), summary: boxOf(summaryEl) }
        }
        const { faceEl, face, angel, summary } = cached3

        const anyVisible =
          (face && intersects(face, clip)) ||
          (angel && intersects(angel, clip)) ||
          (summary && intersects(summary, clip))
        if (!anyVisible) { endFrame(); return }

        withProtectedClip(ctx, clip, [], () => {
          if (face && intersects(face, clip)) {
            fx.charge(face.cx, face.cy, at(0.01, 0.33), ICE, 40)
          }
          if (t < 0.32 && angel && intersects(angel, clip)) {
            const w = min(165, max(72, angel.x - clip.left + 34))
            fx.streak(angel.x - w + 34, angel.y, at(0, 0.32), ICE, w)
            return
          }
          const p = at(0.32, 1)
          if (face && intersects(face, clip)) {
            putStyle(faceEl, "opacity", String(1 - span(p)))
            fx.stamp(face.cx, face.cy, p, ICE, 54, angelArt)
            fx.hit(face.cx, face.cy, at(0.38, 0.77), ICE, 32)
          }
          if (summary && intersects(summary, clip)) {
            fx.edge(summary, at(0.43, 0.96), ICE, 0.05)
            const q = at(0.43, 0.86)
            if (q > 0 && q < 1) {
              const Y = mix(summary.y, summary.b, smooth(q))
              const a = bell(q)
              fx.rect(summary.x, Y - 7, summary.w, 15, ICE, 0.09 * a)
              fx.rect(summary.x, Y, summary.w, 1, ICE, a * 0.26)
              fx.flare(summary.x, Y, 11, ICE, a)
              fx.flare(summary.r, Y, 11, ICE, a)
            }
          }
          if (big && angel && intersects(angel, clip)) {
            const rx = clampRibbonX(angel.cx, 64, clip)
            const ry = clampRibbonY(angel.y - 17, clip)
            fx.feathers(rx, ry, p, ICE, 83, 32)
            fx.ribbon(rx, ry, "Angel", ICE, p, 64, 0.97)
          }
        })
        endFrame()
        return
      }

      if (index === 4) {
        if (dirty || !cached4) {
          const journeyEl = qel(currentRoot, DETAIL_IMPACT_SELECTORS.journey)
          const angelEl = findStage(currentRoot, /\bangel\b/i) ?? findCurrentStage(currentRoot)
          const buildEl = findStage(currentRoot, /\bbuild\b/i) ?? findStage(currentRoot, /\bwork\b/i) ?? qel(currentRoot, DETAIL_IMPACT_SELECTORS.stages)
          const blockerEl = qel(currentRoot, DETAIL_IMPACT_SELECTORS.blocker)
          cached4 = { journeyEl, blockerEl, angel: boxOf(angelEl), build: boxOf(buildEl), blocker: boxOf(blockerEl) }
        }
        const { journeyEl, blockerEl, angel, build, blocker } = cached4

        const anyVisible =
          (angel && intersects(angel, clip)) ||
          (build && intersects(build, clip)) ||
          (blocker && intersects(blocker, clip))
        if (!anyVisible) { endFrame(); return }

        const holes: [number, number, number, number][] = []
        protectBox(holes, blocker, 6)

        withProtectedClip(ctx, clip, holes, () => {
          if (t < 0.37) {
            if (angel && intersects(angel, clip)) {
              fx.parry(angel.cx, angel.cy, at(0.01, 0.35), RED, 24)
              fx.hit(angel.cx, angel.cy, at(0.09, 0.37), RED, 50)
            }
            if (angel && build && intersects(build, clip)) {
              const dist = angel.cx - build.cx
              if (dist > 4) fx.streak(build.cx, angel.y, 1 - at(0.09, 0.37), RED, dist)
            }
            kick(journeyEl, at(0.08, 0.32), -7, "x", wild)
            return
          }

          kick(journeyEl, at(0.37, 0.65), -9, "x", wild)
          if (build && intersects(build, clip)) {
            fx.hit(build.cx, build.y, at(0.37, 0.68), RED, 39, 0.7, -1)
          }
          if (blocker && intersects(blocker, clip)) {
            if (build) {
              const railX = max(clip.left + 8, min(build.x, blocker.x) - 10)
              fx.path(
                [
                  [build.cx, build.y],
                  [railX, build.y],
                  [railX, blocker.cy],
                  [blocker.x, blocker.cy],
                ],
                at(0.37, 0.68),
                RED,
                44,
              )
            }
            fx.edge(blocker, at(0.56, 0.97), RED, 0.14)
            kick(blockerEl, at(0.6, 0.85), 7, "x", wild)
            fx.hit(blocker.x, blocker.cy, at(0.6, 0.97), RED, 21, 1.45)
            fx.hit(blocker.r, blocker.cy, at(0.6, 0.97), RED, 21, 1.45)
          }
          if (big && angel && intersects(angel, clip)) {
            const label = repairRibbonLabel(detail)
            const w = max(112, label.length * 9.5 + 24)
            const rx = clampRibbonX(angel.cx, w, clip)
            const ry = clampRibbonY(angel.y - 18, clip)
            fx.ribbon(rx, ry, label, RED_RIBBON, at(0.39, 0.96), w)
          }
        })
        endFrame()
        return
      }

      if (dirty || !cached5) {
        const lastEl = findLastStage(currentRoot)
        const pctEl = qel(currentRoot, DETAIL_IMPACT_SELECTORS.progress)
        const heroEl = qel(currentRoot, DETAIL_IMPACT_SELECTORS.victoryHero)
        const tryEl = qel(currentRoot, DETAIL_IMPACT_SELECTORS.tryLink)
        const titleEl = qel(currentRoot, DETAIL_IMPACT_SELECTORS.victoryTitle)
        const beaconEl = qel(currentRoot, DETAIL_IMPACT_SELECTORS.victoryBeacon)
        const newEl = qel(currentRoot, DETAIL_IMPACT_SELECTORS.victoryNew)
        const beatenCapEl = qel(currentRoot, DETAIL_IMPACT_SELECTORS.victoryBeatenCap)
        cached5 = {
          pctEl,
          heroEl,
          last: boxOf(lastEl),
          hero: boxOf(heroEl),
          tryBox: boxOf(tryEl),
          title: boxOf(titleEl),
          beacon: boxOf(beaconEl),
          beatenCap: boxOf(beatenCapEl),
          newBox: boxOf(newEl),
        }
      }
      const { pctEl, heroEl, last, hero, tryBox, title, beacon, beatenCap, newBox } = cached5

      const anyVisible =
        (last && intersects(last, clip)) ||
        (hero && intersects(hero, clip)) ||
        (tryBox && intersects(tryBox, clip))
      if (!anyVisible) { endFrame(); return }

      const holes: [number, number, number, number][] = []
      protectBox(holes, tryBox, 5)
      protectBox(holes, beatenCap, 0)
      protectBox(holes, newBox, 0)

      withProtectedClip(ctx, clip, holes, () => {
        if (t < 0.31) {
          if (last && intersects(last, clip)) {
            fx.charge(last.cx, last.y, at(0.01, 0.31), MINT, 38)
            fx.streak(last.x, last.y, at(0.03, 0.31), MINT, last.w)
          }
          return
        }

        const pctPhase = at(0.31, 0.6)
        if (pctEl && pctPhase < 1 && startPct < 100) {
          putText(pctEl, `${round(mix(startPct, 100, smooth(pctPhase)))}%`)
        }

        if (last && tryBox && intersects(tryBox, clip)) {
          const railX = min(clip.right - 10, max(hero?.r ?? tryBox.r, tryBox.r) + 10)
          fx.path(
            [
              [last.r, last.y],
              [railX, last.y],
              [railX, tryBox.cy],
              [tryBox.r, tryBox.cy],
            ],
            at(0.32, 0.65),
            MINT,
            48,
          )
        }

        const q = at(0.39, 1)
        if (hero && intersects(hero, clip)) {
          fx.edge(hero, at(0.31, 0.99), MINT, 0.1)
          kick(heroEl, at(0.48, 0.73), 6, "y", wild)

          const sigilArt = getQuestSigilImage(currentRoot)
          const stampX = tryBox
            ? min(hero.r - 28, (hero.r + tryBox.r) / 2)
            : beacon
              ? beacon.cx
              : hero.r - 36
          const stampY = tryBox ? tryBox.cy : beacon ? beacon.cy : hero.cy
          fx.stamp(stampX, stampY, q, MINT, 47, sigilArt)
          fx.hit(stampX, stampY, at(0.46, 0.86), MINT, 49)

          if (big) {
            for (const x of [hero.x + 9, hero.r - 9]) {
              fx.pixelRain({ x: x - 7, b: hero.b, w: 13, h: hero.h }, at(0.38, 1), MINT, 42)
              fx.hit(x, hero.y + 1, at(0.4, 0.96), MINT, 39, 0.69, -1)
            }
          }
        }

        if (tryBox && intersects(tryBox, clip)) {
          fx.edge(tryBox, at(0.53, 0.98), MINT, 0.12)
          if (big) {
            fx.hit(tryBox.x, tryBox.y, at(0.58, 1), MINT, 34, 0.65, -1)
            fx.hit(tryBox.r, tryBox.y, at(0.58, 1), MINT, 34, 0.65, -1)
          }
        }

        if (big && title && intersects(title, clip)) {
          const rightAnchor = hero ? hero.r - 58 : title.r - 48
          const rx = clampRibbonX(min(rightAnchor, max(title.cx, title.r - 73)), 60, clip)
          const ry = clampRibbonY(title.cy + 2, clip)
          fx.feathers(rx, ry, q, MINT, 77, 30)
          fx.ribbon(rx, ry, "LIVE", MINT, q, 60)
        }

        if (last && intersects(last, clip)) {
          const w = min(312, max(120, last.w + 140))
          fx.streak(last.x - (w - last.w), last.y, at(0.51, 0.86), MINT, w)
        }
      })
      endFrame()
    },
  }

  return scene
}

export function detailImpact(detail: MomentDetail, root: HTMLElement): ImpactScene | null {
  const index = resolveDetailSceneIndex(detail)
  if (index === null) return null
  return detailSceneByIndex(index, detail, root)
}
