/** Quest visual scenes, brand geometry (winged mark, crimson bloom, forged silver blades), and offscreen stamps. */
import { posted } from "./posted.ts"
import type { Landmarks, MomentDetail, MomentName, Particle, ParticleKind } from "./types.ts"

const TAU = Math.PI * 2
export const clamp = (x: number, a = 0, b = 1) => Math.min(b, Math.max(a, x))
export const span = (t: number, a: number, b: number) => clamp((t - a) / (b - a))
export const lerp = (a: number, b: number, k: number) => a + (b - a) * k
export const out3 = (k: number) => 1 - (1 - k) ** 3
export const inOut = (k: number) => (k < 0.5 ? 4 * k ** 3 : 1 - (-2 * k + 2) ** 3 / 2)
export const back = (k: number) => Math.max(0, 1 + 2.7 * (k - 1) ** 3 + 1.7 * (k - 1) ** 2)

export type BurstOpts = {
  life: number
  size: number
  g?: number
  drag?: number
  sway?: number
  a0?: number
  a1?: number
  white?: boolean
  /** When true, do not offset y by stage.up (used for exact DOM landmark positions). */
  raw?: boolean
}

export type StageView = {
  t: number
  onMap?: boolean
  light: boolean
  power: number
  half: [number, number]
  round: number
  up: number
  landmarks: Landmarks
  detail: MomentDetail
  sigil?: HTMLImageElement
  once: (key: string, at: number, fn: () => void) => void
  shake: (px: number) => void
  burst: (kind: ParticleKind, x: number, y: number, n: number, v0: number, v1: number, o: BurstOpts) => void
  seedParticles: (list: Particle[]) => void
}

export type Scene = {
  /** Total visual duration in seconds (always >= sound duration so audio finishes cleanly). */
  length: number
  /** Timestamp used for the single still frame in prefers-reduced-motion. */
  still: number
  /** Whether the scene can show a brief card shake on impact. */
  tick: (s: StageView) => void
  draw: (s: StageView, c: CanvasRenderingContext2D) => void
  /** Optional static particles for the prefers-reduced-motion still picture. */
  seedStill?: (s: StageView) => void
}

// --- Lazy-initialized brand Path2Ds (nothing runs until an effect plays) ---

type MarkPaths = Record<"wing" | "bevel" | "edge" | "drop" | "shine" | "petal" | "heart" | "vein", Path2D>
let markPaths: MarkPaths | undefined
function mark(): MarkPaths {
  if (!markPaths) {
    markPaths = {
      wing: new Path2D(
        "M164 64C102 108 70 176 70 244C70 306 98 358 148 390C186 376 224 402 249 452L249 406C249 388 240 372 224 360C178 328 158 296 176 270C138 232 124 184 132 134C137 104 148 82 164 64Z",
      ),
      bevel: new Path2D(
        "M148 92C110 136 94 188 96 244C98 292 118 334 152 362C186 352 218 374 242 424L242 404C242 388 234 374 220 364C174 330 154 296 170 270C134 232 120 184 128 134C133 114 140 102 148 92Z",
      ),
      edge: new Path2D(
        "M176 270C158 296 178 328 224 360C234 367 241 376 245 385C239 374 231 365 220 357C176 325 157 296 173 271Z",
      ),
      drop: new Path2D(
        "M256 76C284 146 314 194 314 248C314 300 288 338 256 364C224 338 198 300 198 248C198 194 228 146 256 76Z",
      ),
      shine: new Path2D("M244 126C225 168 213 206 215 244C218 220 229 182 246 140Z"),
      petal: new Path2D(
        "M144 150C138 218 164 288 220 334C234 346 246 356 256 364C244 302 222 240 184 190C169 170 156 158 144 150Z",
      ),
      heart: new Path2D("M256 256C272 290 274 328 256 364C238 328 240 290 256 256Z"),
      vein: new Path2D(
        "M256 364C235 330 218 286 198 244C220 276 239 310 256 344C273 310 292 276 314 244C294 286 277 330 256 364Z",
      ),
    }
  }
  return markPaths
}

// --- Shared drawing helpers (dark & light theme aware) ---

function shades(g: CanvasGradient, list: readonly [number, string][]) {
  for (const [at, color] of list) g.addColorStop(at, color)
  return g
}

export function silver(c: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number, light: boolean) {
  const g = c.createLinearGradient(x0, y0, x1, y1)
  if (light) {
    // Rich forged steel so silver reads clearly against white without a dark box.
    return shades(g, [
      [0, "#eef1f6"],
      [0.32, "#8f98a8"],
      [0.64, "#3f4654"],
      [1, "#b8c0ce"],
    ])
  }
  return shades(g, [
    [0, "#fbfcfd"],
    [0.35, "#b4b9c1"],
    [0.62, "#6c717a"],
    [1, "#d9dce1"],
  ])
}

function ofMark(c: CanvasRenderingContext2D, side = 1) {
  c.scale(side / 190, 1 / 190)
  c.translate(-256, -258)
}

function forge(c: CanvasRenderingContext2D, side: number, light: boolean) {
  const m = mark()
  c.scale(1 / 1.15, 1 / 1.15)
  ofMark(c, side)
  c.fillStyle = light
    ? shades(c.createLinearGradient(72, 64, 248, 452), [
        [0, "#e5e9f0"],
        [0.32, "#9ca5b5"],
        [0.68, "#565f70"],
        [1, "#2c3340"],
      ])
    : shades(c.createLinearGradient(72, 64, 248, 452), [
        [0, "#fff"],
        [0.32, "#dde2eb"],
        [0.68, "#9aa3b2"],
        [1, "#606978"],
      ])
  c.fill(m.wing)
  c.globalAlpha = 0.52
  c.fillStyle = shades(c.createLinearGradient(114, 126, 244, 444), [
    [0, light ? "rgba(255,255,255,.55)" : "rgba(255,255,255,.72)"],
    [0.48, "rgba(108,118,135,.65)"],
    [1, "rgba(32,38,48,.88)"],
  ])
  c.fill(m.bevel)
  c.globalAlpha = light ? 0.65 : 0.45
  c.fillStyle = light ? "#c81026" : "#ff3b4e"
  c.fill(m.edge)
  if (light) {
    c.globalAlpha = 0.35
    c.strokeStyle = "#262c36"
    c.lineWidth = 5
    c.stroke(m.wing)
  }
  c.globalAlpha = 1
}

function petals(c: CanvasRenderingContext2D, open: number) {
  const m = mark()
  c.save()
  ofMark(c)
  c.fillStyle = shades(c.createRadialGradient(256, 301, 0, 256, 272, 173), [
    [0, "#ff3b4e"],
    [0.44, "#d41328"],
    [0.82, "#690512"],
    [1, "#380208"],
  ])
  c.fill(m.drop)
  c.fillStyle = "rgba(255,194,201,.48)"
  c.fill(m.shine)
  const red = shades(c.createLinearGradient(142, 150, 256, 364), [
    [0, "#7a0715"],
    [0.44, "#c41125"],
    [0.82, "#ff2b40"],
    [1, "#ff6675"],
  ])
  for (const side of [1, -1]) {
    c.save()
    c.translate(256, 364)
    c.scale(side, 1)
    c.rotate((1 - open) * 0.55)
    c.translate(-256, -364)
    c.fillStyle = red
    c.fill(m.petal)
    c.restore()
  }
  c.fillStyle = shades(c.createRadialGradient(256, 338, 0, 256, 338, 52), [
    [0, "rgba(255,133,145,.95)"],
    [0.48, "rgba(255,36,56,.62)"],
    [1, "rgba(255,36,56,0)"],
  ])
  c.fill(m.heart)
  c.fillStyle = "rgba(255,84,102,.58)"
  c.fill(m.vein)
  c.restore()
}

function petalPath(c: CanvasRenderingContext2D, w: number) {
  c.beginPath()
  c.moveTo(0, 0.62)
  c.bezierCurveTo(-w, 0.2, -w, -0.42, 0, -1)
  c.bezierCurveTo(w, -0.42, w, 0.2, 0, 0.62)
  c.closePath()
}

export function halo(c: CanvasRenderingContext2D, x: number, y: number, r: number, color: string) {
  if (!(r > 0)) return
  const g = c.createRadialGradient(x, y, 0, x, y, r)
  g.addColorStop(0, color)
  g.addColorStop(1, color.replace(/[\d.]+\)$/, "0)"))
  c.fillStyle = g
  c.beginPath()
  c.arc(x, y, r, 0, TAU)
  c.fill()
}

function ring(c: CanvasRenderingContext2D, x: number, y: number, r: number, w: number, color: string) {
  if (r > 0 && w > 0) {
    c.beginPath()
    c.arc(x, y, r, 0, TAU)
    c.lineWidth = w
    c.strokeStyle = color
    c.stroke()
  }
}

function leaf(c: CanvasRenderingContext2D, color: string, rim: string) {
  c.scale(0.92, 0.92)
  petalPath(c, 0.6)
  c.fillStyle = color
  c.fill()
  c.lineWidth = 0.09
  c.strokeStyle = rim
  c.stroke()
}

// --- Offscreen stamps (created on demand while an effect plays, dropped completely on end) ---

type StampName = "left" | "right" | "flower" | "glow" | "ember" | "hot" | "dust" | "bright" | "dark" | "shard" | "gold"
const LARGE: Partial<Record<StampName, number>> = { left: 320, right: 320, flower: 320, glow: 224 }
const stamps = new Map<string, HTMLCanvasElement>()

function drawStampDef(c: CanvasRenderingContext2D, name: StampName, light: boolean) {
  switch (name) {
    case "left":
      forge(c, 1, light)
      break
    case "right":
      forge(c, -1, light)
      break
    case "flower":
      c.scale(1 / 1.15, 1 / 1.15)
      petals(c, 1)
      break
    case "glow":
      halo(c, 0, 0, 1, light ? "rgba(212,19,40,.28)" : "rgba(255,30,60,.42)")
      break
    case "ember":
      halo(c, 0, 0, 1, light ? "rgba(212,19,40,.58)" : "rgba(255,38,66,.7)")
      c.fillStyle = light ? "#b80d22" : "#ff6474"
      c.beginPath()
      c.arc(0, 0, 0.2, 0, TAU)
      c.fill()
      break
    case "hot":
      halo(c, 0, 0, 1, light ? "rgba(216,120,18,.58)" : "rgba(255,190,160,.75)")
      c.fillStyle = light ? "#c86d00" : "#ffd9d2"
      c.beginPath()
      c.arc(0, 0, 0.2, 0, TAU)
      c.fill()
      break
    case "gold":
      halo(c, 0, 0, 1, light ? "rgba(184,118,0,.52)" : "rgba(242,182,50,.72)")
      c.fillStyle = light ? "#a36200" : "#ffe08a"
      c.beginPath()
      c.arc(0, 0, 0.22, 0, TAU)
      c.fill()
      break
    case "dust":
      halo(c, 0, 0, 1, light ? "rgba(86,92,107,.24)" : "rgba(170,174,184,.2)")
      break
    case "bright":
      leaf(c, light ? "#d41328" : "#e01a38", light ? "rgba(120,10,24,.4)" : "rgba(255,150,160,.6)")
      break
    case "dark":
      leaf(c, light ? "#7d091a" : "#8f0a20", light ? "rgba(64,6,14,.4)" : "rgba(255,120,135,.45)")
      break
    case "shard":
      c.scale(0.45, 0.45)
      c.beginPath()
      c.moveTo(0, -2.1)
      c.quadraticCurveTo(0.95, -0.3, 0.2, 1.5)
      c.lineTo(-0.25, 1.1)
      c.quadraticCurveTo(-0.35, -0.5, 0, -2.1)
      c.fillStyle = silver(c, -0.6, -2, 0.7, 1.4, light)
      c.fill()
      if (light) {
        c.lineWidth = 0.14
        c.strokeStyle = "rgba(44,51,64,.55)"
        c.stroke()
      }
      break
  }
}

export function stamp(
  c: CanvasRenderingContext2D | null,
  name: StampName,
  light: boolean,
  x: number,
  y: number,
  sx: number,
  sy = sx,
) {
  const key = `${light ? "l" : "d"}:${name}`
  let p = stamps.get(key)
  if (!p) {
    p = document.createElement("canvas")
    p.width = p.height = LARGE[name] ?? 64
    const own = p.getContext("2d")
    if (own) {
      own.translate(p.width / 2, p.width / 2)
      own.scale(p.width / 2, p.width / 2)
      drawStampDef(own, name, light)
    }
    stamps.set(key, p)
  }
  c?.drawImage(p, x - sx, y - sy, sx * 2, sy * 2)
}

/** Releases every offscreen stamp canvas when an effect ends so no canvas lingers in memory. */
export function dropStamps() {
  for (const canvas of stamps.values()) {
    canvas.width = 0
    canvas.height = 0
  }
  stamps.clear()
}

export function drawParticle(c: CanvasRenderingContext2D, p: Particle, light: boolean) {
  const k = p.age / p.life
  c.save()
  c.globalAlpha = clamp(k < 0.12 ? k / 0.12 : 1 - ((k - 0.12) / 0.88) ** 2)
  if (p.kind === "spark") {
    if (!light) c.globalCompositeOperation = "lighter"
    c.lineCap = "square"
    c.lineWidth = Math.max(2, p.size * 0.75)
    c.strokeStyle = light
      ? p.white || p.hue > 0.72
        ? "#4a5364"
        : p.hue > 0.35
          ? "#c81026"
          : "#8f0a20"
      : p.white || p.hue > 0.75
        ? "#ffe9e4"
        : p.hue > 0.4
          ? "#ff5a6c"
          : "#e01535"
    c.beginPath()
    c.moveTo(p.x, p.y)
    c.lineTo(p.x - p.vx * 0.048, p.y - p.vy * 0.048)
    c.stroke()
  } else if (p.kind === "ember") {
    if (!light) c.globalCompositeOperation = "lighter"
    stamp(c, p.hue > 0.6 ? "hot" : "ember", light, p.x, p.y, p.size * 3.1)
  } else if (p.kind === "gold") {
    if (!light) c.globalCompositeOperation = "lighter"
    stamp(c, "gold", light, p.x, p.y, p.size * 3.0)
  } else if (p.kind === "dust") {
    stamp(c, "dust", light, p.x, p.y, p.size * (2 + 4.2 * k))
  } else if (p.kind === "shard") {
    c.translate(p.x, p.y)
    c.rotate(p.rot)
    stamp(
      c,
      "shard",
      light,
      0,
      0,
      p.size * 2.1,
      p.size * 2.1 * (0.35 + 0.65 * Math.abs(Math.cos(p.rot * 1.7 + p.hue * 6))),
    )
  } else {
    c.translate(p.x, p.y)
    c.rotate(p.rot)
    stamp(
      c,
      p.hue > 0.5 ? "bright" : "dark",
      light,
      0,
      0,
      p.size * 1.09 * (0.35 + 0.65 * Math.abs(Math.sin(p.rot + p.hue * 6))),
      p.size * 1.09,
    )
  }
  c.restore()
}

function blades(
  c: CanvasRenderingContext2D,
  x: number,
  y: number,
  s: number,
  light: boolean,
  open = 1,
  alpha = 1,
) {
  if (alpha <= 0 || s <= 0) return
  for (const side of [1, -1]) {
    c.save()
    c.globalAlpha *= alpha
    c.translate(x - side * (1 - open) * s * 1.6, y)
    c.rotate(side * (1 - open) * -1.1)
    c.scale(s, s)
    stamp(c, side > 0 ? "left" : "right", light, 0, 0, 1.15)
    c.restore()
  }
}

function bloomFlower(
  c: CanvasRenderingContext2D,
  x: number,
  y: number,
  s: number,
  light: boolean,
  open = 1,
  alpha = 1,
  glow = 1,
) {
  if (s <= 0 || alpha <= 0) return
  c.save()
  c.globalAlpha *= alpha
  c.translate(x, y)
  c.save()
  if (!light) c.globalCompositeOperation = "lighter"
  c.globalAlpha *= clamp(glow)
  stamp(c, "glow", light, 0, s * 0.2, s * 1.65)
  c.restore()
  c.scale(s, s)
  if (open >= 1) stamp(c, "flower", light, 0, 0, 1.15)
  else petals(c, open)
  c.restore()
}

/** Draws the Leader's sigil from `.face` inside a forged silver medallion, if loaded. */
function sigilMedallion(
  c: CanvasRenderingContext2D,
  img: HTMLImageElement | undefined,
  x: number,
  y: number,
  r: number,
  alpha: number,
  light: boolean,
) {
  if (!img || !img.complete || !img.naturalWidth || alpha <= 0 || r <= 0) return
  c.save()
  c.globalAlpha *= alpha
  c.translate(x, y)
  // Soft crimson halo behind medallion.
  halo(c, 0, 0, r * 1.55, light ? "rgba(212,19,40,.22)" : "rgba(255,46,68,.38)")
  c.beginPath()
  c.arc(0, 0, r, 0, TAU)
  c.save()
  c.clip()
  c.fillStyle = light ? "#14161b" : "#0b0c10"
  c.fill()
  const pad = r * 0.14
  c.drawImage(img, -r + pad, -r + pad, (r - pad) * 2, (r - pad) * 2)
  c.restore()
  c.lineWidth = Math.max(1.8, r * 0.1)
  c.strokeStyle = silver(c, -r, -r, r, r, light)
  c.stroke()
  c.beginPath()
  c.arc(0, 0, r + c.lineWidth * 0.7, 0, TAU)
  c.lineWidth = 1.1
  c.strokeStyle = light ? "rgba(184,15,36,.65)" : "rgba(255,85,101,.7)"
  c.stroke()
  c.restore()
}

/** Keep the world visible behind the artwork. Only darken the card under a scene. */
function cardVeil(c: CanvasRenderingContext2D, s: StageView, alpha: number, tint: "crimson" | "amber" | "silver" = "crimson") {
  if (s.onMap || alpha <= 0) return
  const [hw, hh] = s.half
  c.save()
  c.beginPath()
  c.roundRect(-hw, -hh, hw * 2, hh * 2, s.round)
  if (s.light) {
    c.fillStyle =
      tint === "amber"
        ? `rgba(255, 250, 238, ${0.72 * alpha})`
        : tint === "silver"
          ? `rgba(246, 248, 252, ${0.72 * alpha})`
          : `rgba(255, 248, 249, ${0.74 * alpha})`
    c.fill()
    c.lineWidth = 1.6
    c.strokeStyle =
      tint === "amber"
        ? `rgba(184, 114, 0, ${0.55 * alpha})`
        : tint === "silver"
          ? `rgba(92, 102, 120, ${0.45 * alpha})`
          : `rgba(212, 19, 40, ${0.45 * alpha})`
    c.stroke()
  } else {
    c.fillStyle =
      tint === "amber"
        ? `rgba(20, 12, 2, ${0.58 * alpha})`
        : tint === "silver"
          ? `rgba(8, 10, 14, ${0.6 * alpha})`
          : `rgba(8, 3, 5, ${0.64 * alpha})`
    c.fill()
  }
  c.restore()
}

function makeStill(x: number, y: number, kind: ParticleKind, size: number, rot = 0, hue = 0.5): Particle {
  return { kind, x, y, vx: 12, vy: -8, g: 0, drag: 1, sway: 0, age: 0.4, life: 1, size, rot, vr: 0, hue }
}

// --- Quest scenes ---

export const SCENES: Record<MomentName, Scene> = {
  posted,

  /** 2. taken: forged silver blades sweep in and clamp shut as a seal around the Leader's sigil. */
  taken: {
    length: 1.5,
    still: 0.72,
    tick(s) {
      s.once("clasp", 0.36, () => {
        s.shake(1.5)
        s.burst("spark", 0, 0, 12, 58, 185, { drag: 0.92, life: 0.6, size: 2.1, white: true })
        s.burst("ember", 0, 0, 6, 18, 64, { g: -20, drag: 0.96, life: 0.85, size: 1.8 })
      })
    },
    seedStill(s) {
      s.seedParticles([
        makeStill(-52, s.up - 22, "spark", 2.2, 0, 0.8),
        makeStill(56, s.up - 18, "spark", 2.2, 0, 0.5),
        makeStill(-40, s.up + 26, "ember", 1.9, 0, 0.3),
        makeStill(42, s.up + 20, "ember", 1.9, 0, 0.7),
      ])
    },
    draw(s, c) {
      const t = s.t
      const close = out3(span(t, 0.04, 0.4))
      const alpha = span(t, 0, 0.14) * (1 - inOut(span(t, 1.06, 1.48)))
      if (alpha <= 0) return
      const y = s.up
      cardVeil(c, s, span(t, 0.05, 0.25) * (1 - span(t, 0.95, 1.4)) * 0.48, "silver")
      // Silver shockwave on clasp.
      const q = span(t, 0.36, 1.05)
      if (q > 0) {
        ring(
          c,
          0,
          y,
          24 + 108 * out3(q),
          2.6 * (1 - q),
          s.light ? `rgba(74,83,100,${0.75 * (1 - q)})` : `rgba(235,238,245,${0.75 * (1 - q)})`,
        )
        ring(
          c,
          0,
          y,
          18 + 72 * out3(q),
          1.6 * (1 - q),
          s.light ? `rgba(200,16,38,${0.65 * (1 - q)})` : `rgba(255,66,86,${0.65 * (1 - q)})`,
        )
      }
      // Subtle crimson core behind the closing blades.
      const coreScale = 22 * (0.7 + 0.3 * back(span(t, 0.28, 0.62)))
      bloomFlower(c, 0, y, coreScale, s.light, 0.65, alpha * 0.88, 0.7)
      blades(c, 0, y, 48 * (0.9 + 0.12 * close), s.light, close, alpha)
      if (t > 0.34) {
        sigilMedallion(c, s.sigil, 0, y + 4, 19 * out3(span(t, 0.34, 0.56)), alpha, s.light)
      }
    },
  },

  /** 3. task: arterial crimson stream rushes along data-way to data-n and splashes cleanly on the node. */
  task: {
    length: 1.25,
    still: 0.58,
    tick(s) {
      s.once("splash", 0.38, () => {
        const [tx, ty] = s.landmarks.task ?? s.landmarks.wayEnd
        s.burst("spark", tx, ty, 10, 44, 148, { drag: 0.92, life: 0.52, size: 1.9, raw: true })
        s.burst("petal", tx, ty, 5, 28, 92, { g: 55, drag: 0.95, life: 0.7, size: 4.2, sway: 30, raw: true })
      })
    },
    seedStill(s) {
      const [tx, ty] = s.landmarks.task ?? s.landmarks.wayEnd
      s.seedParticles([
        makeStill(tx - 18, ty - 14, "petal", 4.2, 0.6, 0.8),
        makeStill(tx + 16, ty - 12, "petal", 4.0, -0.5, 0.3),
        makeStill(tx + 12, ty + 14, "ember", 1.9, 0, 0.7),
      ])
    },
    draw(s, c) {
      const t = s.t
      const [sx, sy] = s.landmarks.wayStart
      const [tx, ty] = s.landmarks.task ?? s.landmarks.wayEnd
      const travel = out3(span(t, 0.02, 0.38))
      const tailFade = 1 - inOut(span(t, 0.48, 1.02))
      const cx = (sx + tx) / 2
      const cy = Math.min(sy, ty) - Math.min(26, Math.abs(tx - sx) * 0.12)

      // Glowing arterial stream curving along the way to the completed task node.
      if (tailFade > 0) {
        const steps = 18
        const head = travel
        const tail = Math.max(0, head - 0.55)
        const pt = (u: number): [number, number] => [
          (1 - u) * (1 - u) * sx + 2 * (1 - u) * u * cx + u * u * tx,
          (1 - u) * (1 - u) * sy + 2 * (1 - u) * u * cy + u * u * ty,
        ]
        c.save()
        c.lineCap = "round"
        c.beginPath()
        for (let i = 0; i <= steps; i++) {
          const u = lerp(tail, head, i / steps)
          const [px, py] = pt(u)
          if (i === 0) c.moveTo(px, py)
          else c.lineTo(px, py)
        }
        c.strokeStyle = s.light
          ? `rgba(212,19,40,${0.85 * tailFade})`
          : `rgba(255,66,88,${0.92 * tailFade})`
        c.lineWidth = 4.2
        c.stroke()
        c.strokeStyle = s.light
          ? `rgba(255,140,152,${0.7 * tailFade})`
          : `rgba(255,220,224,${0.85 * tailFade})`
        c.lineWidth = 1.6
        c.stroke()
        // Comet head while traveling.
        if (t < 0.44) {
          const [hx, hy] = pt(head)
          halo(c, hx, hy, 18, s.light ? "rgba(212,19,40,.45)" : "rgba(255,60,80,.7)")
          c.fillStyle = s.light ? "#c81026" : "#fff0f2"
          c.beginPath()
          c.arc(hx, hy, 4.2, 0, TAU)
          c.fill()
        }
        c.restore()
      }

      // Crisp crimson splash ring and lit node diamond at the task landmark.
      const nodePop = back(span(t, 0.32, 0.56))
      const nodeFade = 1 - inOut(span(t, 0.84, 1.22))
      if (nodePop > 0 && nodeFade > 0) {
        const r = 11 * nodePop
        c.save()
        c.translate(tx, ty)
        c.globalAlpha = nodeFade
        halo(c, 0, 0, r * 2.4, s.light ? "rgba(212,19,40,.3)" : "rgba(255,44,68,.5)")
        c.beginPath()
        c.moveTo(0, -r)
        c.lineTo(r, 0)
        c.lineTo(0, r)
        c.lineTo(-r, 0)
        c.closePath()
        c.fillStyle = s.light ? "#c81026" : "#d41328"
        c.fill()
        c.lineWidth = 2
        c.strokeStyle = s.light ? "#2a303c" : "#edf0f7"
        c.stroke()
        c.restore()
      }
      const sp = span(t, 0.36, 1.12)
      if (sp > 0) {
        const a = 1 - sp
        ring(
          c,
          tx,
          ty,
          8 + 38 * out3(sp),
          2.6 * a,
          s.light ? `rgba(200,16,38,${0.85 * a})` : `rgba(255,95,112,${0.88 * a})`,
        )
        ring(
          c,
          tx,
          ty,
          5 + 22 * out3(sp),
          1.4 * a,
          s.light ? `rgba(74,83,100,${0.55 * a})` : `rgba(240,244,250,${0.6 * a})`,
        )
      }
    },
  },

  /** 4. judge: twin forged-silver blades scan inward and lock a diamond tribunal frame. */
  judge: {
    length: 1.55,
    still: 0.78,
    tick(s) {
      s.once("meet", 0.45, () => {
        s.burst("spark", 0, 0, 12, 50, 165, { drag: 0.93, life: 0.65, size: 1.9, white: true })
        s.burst("dust", 0, 0, 6, 16, 48, { drag: 0.95, life: 0.85, size: 2.1 })
      })
    },
    seedStill(s) {
      s.seedParticles([
        makeStill(-48, s.up - 10, "spark", 2.1, 0, 0.9),
        makeStill(48, s.up + 10, "spark", 2.1, 0, 0.8),
        makeStill(0, s.up - 42, "dust", 2.2, 0, 0.5),
      ])
    },
    draw(s, c) {
      const t = s.t
      const [hw, hh] = s.half
      const fade = span(t, 0, 0.16) * (1 - inOut(span(t, 1.1, 1.52)))
      if (fade <= 0) return
      const y = s.up
      cardVeil(c, s, fade * 0.45, "silver")

      // Twin opposing vertical silver inspection lines sweeping to center.
      const sweep = out3(span(t, 0.04, 0.48))
      const lx = lerp(-hw * 0.92, 0, sweep)
      const rx = lerp(hw * 0.92, 0, sweep)
      const lineAlpha = fade * (1 - span(t, 0.52, 0.95) * 0.75)
      if (lineAlpha > 0) {
        c.save()
        c.globalAlpha = lineAlpha
        for (const x of [lx, rx]) {
          const g = c.createLinearGradient(x, -hh * 0.85, x, hh * 0.85)
          g.addColorStop(0, "rgba(180,190,208,0)")
          g.addColorStop(0.5, s.light ? "rgba(56,64,80,.92)" : "rgba(235,240,248,.95)")
          g.addColorStop(1, "rgba(180,190,208,0)")
          c.strokeStyle = g
          c.lineWidth = 2.4
          c.beginPath()
          c.moveTo(x, -hh * 0.82)
          c.lineTo(x, hh * 0.82)
          c.stroke()
        }
        c.restore()
      }

      // Austere forged silver diamond tribunal frame locking at center.
      const lock = out3(span(t, 0.36, 0.78))
      if (lock > 0) {
        const sz = lerp(46, 30, lock)
        c.save()
        c.globalAlpha = fade
        c.translate(0, y)
        // Outer silver diamond
        c.beginPath()
        c.moveTo(0, -sz)
        c.lineTo(sz, 0)
        c.lineTo(0, sz)
        c.lineTo(-sz, 0)
        c.closePath()
        c.lineWidth = 3.2
        c.strokeStyle = silver(c, -sz, -sz, sz, sz, s.light)
        c.stroke()
        // Inner crimson trial diamond
        const inner = sz * 0.62
        c.beginPath()
        c.moveTo(0, -inner)
        c.lineTo(inner, 0)
        c.lineTo(0, inner)
        c.lineTo(-inner, 0)
        c.closePath()
        c.lineWidth = 1.8
        c.strokeStyle = s.light ? "rgba(184,15,36,.8)" : "rgba(255,70,88,.85)"
        c.stroke()
        // Balance beam horizontal bar
        const bw = sz * 1.65 * lock
        c.beginPath()
        c.moveTo(-bw, 0)
        c.lineTo(bw, 0)
        c.lineWidth = 1.5
        c.strokeStyle = s.light ? "rgba(60,68,82,.7)" : "rgba(220,226,238,.65)"
        c.stroke()
        c.restore()
      }

      const q = span(t, 0.45, 1.25)
      if (q > 0) {
        ring(
          c,
          0,
          y,
          20 + 96 * out3(q),
          2.0 * (1 - q),
          s.light ? `rgba(74,83,100,${0.65 * (1 - q)})` : `rgba(225,232,245,${0.65 * (1 - q)})`,
        )
      }
    },
  },

  /** 5. back: sharp silver-and-crimson fracture cracks across the card with a leftward return arrow. */
  back: {
    length: 1.6,
    still: 0.66,
    tick(s) {
      s.once("crack", 0.06, () => {
        s.shake(2.4)
        s.burst("shard", 0, 0, 10, 62, 195, { g: 220, drag: 0.96, life: 1.05, size: 3.1 })
        s.burst("spark", 0, 0, 14, 82, 235, { drag: 0.92, life: 0.65, size: 2.1 })
      })
    },
    seedStill(s) {
      s.seedParticles([
        makeStill(-54, s.up - 20, "shard", 3.1, 0.7, 0.2),
        makeStill(52, s.up - 24, "shard", 3.2, -0.9, 0.6),
        makeStill(-34, s.up + 30, "shard", 2.8, 1.3, 0.4),
        makeStill(18, s.up - 38, "spark", 2.2, 0, 0.3),
      ])
    },
    draw(s, c) {
      const t = s.t
      const grow = out3(span(t, 0.02, 0.24))
      const fade = 1 - inOut(span(t, 0.92, 1.56))
      if (fade <= 0) return
      const y = s.up
      cardVeil(c, s, span(t, 0, 0.12) * fade * 0.52, "crimson")

      // Flash glow at fracture origin.
      const flash = 1 - span(t, 0.04, 0.45)
      if (flash > 0) {
        halo(c, 0, y, 76 * (0.6 + 0.5 * grow), s.light ? `rgba(212,19,40,${0.36 * flash})` : `rgba(255,44,68,${0.55 * flash})`)
      }

      // Jagged radial fracture bolts across the card.
      const bolts: readonly [number, number][][] = [
        [
          [0, 0],
          [-26, -18],
          [-58, -10],
          [-96, -34],
          [-128, -26],
        ],
        [
          [0, 0],
          [24, -14],
          [56, -28],
          [88, -18],
          [124, -40],
        ],
        [
          [0, 0],
          [-22, 16],
          [-48, 32],
          [-84, 24],
          [-114, 46],
        ],
        [
          [0, 0],
          [28, 14],
          [60, 26],
          [94, 42],
        ],
        [
          [0, 0],
          [-6, -30],
          [10, -56],
        ],
      ]
      c.save()
      c.translate(0, y)
      c.globalAlpha = fade
      c.lineJoin = "miter"
      c.lineCap = "round"
      for (const pts of bolts) {
        const count = pts.length - 1
        const prog = grow * count
        const trace = () => {
          c.beginPath()
          c.moveTo(pts[0]![0], pts[0]![1])
          for (let i = 0; i < count; i++) {
            const seg = clamp(prog - i)
            if (seg <= 0) break
            const [x0, y0] = pts[i]!
            const [x1, y1] = pts[i + 1]!
            c.lineTo(lerp(x0, x1, seg), lerp(y0, y1, seg))
          }
        }
        // Crimson fissure glow
        trace()
        c.lineWidth = 5.2
        c.strokeStyle = s.light ? "rgba(212,19,40,.42)" : "rgba(255,36,60,.62)"
        c.stroke()
        // Crisp forged silver crack core
        trace()
        c.lineWidth = 2.0
        c.strokeStyle = s.light ? "#2a303c" : "#f2f5fa"
        c.stroke()
      }
      c.restore()

      // Crisp directional return chevron sliding leftward to signal sent-back work.
      const shift = lerp(18, -8, out3(span(t, 0.08, 0.48)))
      c.save()
      c.translate(shift, y)
      c.globalAlpha = fade
      c.lineCap = "square"
      c.lineJoin = "miter"
      c.beginPath()
      c.moveTo(10, -18)
      c.lineTo(-10, 0)
      c.lineTo(10, 18)
      c.moveTo(-10, 0)
      c.lineTo(28, 0)
      c.lineWidth = 6
      c.strokeStyle = s.light ? "rgba(212,19,40,.45)" : "rgba(212,19,40,.7)"
      c.stroke()
      c.lineWidth = 2.6
      c.strokeStyle = s.light ? "#2a303c" : "#f2f5fa"
      c.stroke()
      c.restore()

      const r = span(t, 0.06, 0.72)
      if (r > 0) {
        ring(
          c,
          0,
          y,
          16 + 86 * out3(r),
          2.4 * (1 - r),
          s.light ? `rgba(200,16,38,${0.7 * (1 - r)})` : `rgba(255,95,112,${0.72 * (1 - r)})`,
        )
      }
    },
  },

  /** 6. asks: warm gold heartbeat glow (the only scene using gold, reserved for owner attention). */
  asks: {
    length: 2.05,
    still: 0.85,
    tick(s) {
      s.once("beat1", 0.1, () => {
        s.burst("gold", 0, 0, 6, 18, 60, { g: -16, drag: 0.96, life: 0.9, size: 2.0 })
      })
      s.once("beat2", 0.8, () => {
        s.burst("gold", 0, 0, 8, 22, 68, { g: -18, drag: 0.96, life: 0.9, size: 2.2 })
      })
    },
    seedStill(s) {
      s.seedParticles([
        makeStill(-56, s.up - 20, "gold", 2.3, 0, 0.5),
        makeStill(58, s.up - 16, "gold", 2.3, 0, 0.5),
        makeStill(-32, s.up + 28, "gold", 2.0, 0, 0.5),
        makeStill(36, s.up + 24, "gold", 2.0, 0, 0.5),
      ])
    },
    draw(s, c) {
      const t = s.t
      const [hw, hh] = s.half
      const fade = span(t, 0, 0.14) * (1 - inOut(span(t, 1.58, 2.02)))
      if (fade <= 0) return
      const y = s.up

      // Two double-beat heartbeat pulses (lub-dub at ~0.12/0.30 and ~0.82/1.00, softer third echo at 1.48).
      const pulse = (at: number, w: number) => Math.exp(-(((t - at) / w) ** 2))
      const beat = clamp(
        pulse(0.14, 0.11) * 0.95 +
          pulse(0.32, 0.13) * 0.62 +
          pulse(0.84, 0.11) * 1.0 +
          pulse(1.02, 0.14) * 0.68 +
          pulse(1.48, 0.16) * 0.45,
      )

      cardVeil(c, s, fade * (0.28 + 0.35 * beat), "amber")

      // Warm amber perimeter aura around the card edge.
      c.save()
      c.beginPath()
      c.roundRect(-hw + 1, -hh + 1, hw * 2 - 2, hh * 2 - 2, s.round)
      c.lineWidth = 3.2 + beat * 4.5
      c.strokeStyle = s.light
        ? `rgba(184,116,0,${(0.45 + 0.5 * beat) * fade})`
        : `rgba(242,182,50,${(0.42 + 0.55 * beat) * fade})`
      c.stroke()
      c.restore()

      // Concentric amber heartbeat rings expanding from center.
      for (const start of [0.1, 0.8, 1.44]) {
        const k = span(t, start, start + 0.72)
        if (k > 0 && k < 1) {
          ring(
            c,
            0,
            y,
            18 + 94 * out3(k),
            3.0 * (1 - k),
            s.light ? `rgba(176,108,0,${0.78 * (1 - k)})` : `rgba(242,182,50,${0.82 * (1 - k)})`,
          )
        }
      }

      // Pulsing amber beacon diamond at center.
      const sz = 18 + beat * 9
      c.save()
      c.translate(0, y)
      c.globalAlpha = fade
      halo(c, 0, 0, sz * 2.8, s.light ? "rgba(196,124,0,.28)" : "rgba(242,182,50,.45)")
      c.beginPath()
      c.moveTo(0, -sz)
      c.lineTo(sz * 0.85, 0)
      c.lineTo(0, sz)
      c.lineTo(-sz * 0.85, 0)
      c.closePath()
      c.fillStyle = s.light ? "#c47a00" : "#f2b632"
      c.fill()
      c.lineWidth = 2
      c.strokeStyle = s.light ? "#fff7e6" : "#fff2cc"
      c.stroke()
      // Exclamation mark inside diamond
      c.fillStyle = s.light ? "#fff" : "#1a1100"
      c.fillRect(-1.8, -sz * 0.45, 3.6, sz * 0.52)
      c.beginPath()
      c.arc(0, sz * 0.28, 2.2, 0, TAU)
      c.fill()
      c.restore()
    },
  },

  /** 7. passed: diagonal forged-silver & emerald sweep locking a seal check at data-goal. */
  passed: {
    length: 1.55,
    still: 0.78,
    tick(s) {
      s.once("seal", 0.34, () => {
        const [gx, gy] = s.landmarks.goal
        s.burst("spark", gx, gy, 12, 48, 168, { drag: 0.93, life: 0.66, size: 2.0, white: true, raw: true })
        s.burst("ember", gx, gy, 6, 20, 62, { g: -22, drag: 0.96, life: 0.85, size: 1.8, raw: true })
      })
    },
    seedStill(s) {
      const [gx, gy] = s.landmarks.goal
      s.seedParticles([
        makeStill(gx - 38, gy - 20, "spark", 2.1, 0, 0.8),
        makeStill(gx + 36, gy - 18, "spark", 2.1, 0, 0.9),
        makeStill(gx + 22, gy + 24, "ember", 1.9, 0, 0.6),
      ])
    },
    draw(s, c) {
      const t = s.t
      const [hw, hh] = s.half
      const [gx, gy] = s.landmarks.goal
      const fade = span(t, 0, 0.14) * (1 - inOut(span(t, 1.1, 1.52)))
      if (fade <= 0) return

      // Clean diagonal luminous sweep across card.
      const sw = inOut(span(t, 0.02, 0.52))
      if (t < 0.62) {
        const sx = lerp(-hw * 1.15, hw * 1.15, sw)
        c.save()
        c.beginPath()
        c.roundRect(-hw, -hh, hw * 2, hh * 2, s.round)
        c.clip()
        const g = c.createLinearGradient(sx - 44, -hh, sx + 44, hh)
        g.addColorStop(0, "rgba(94,203,152,0)")
        g.addColorStop(0.5, s.light ? "rgba(11,112,69,.26)" : "rgba(94,203,152,.36)")
        g.addColorStop(1, "rgba(94,203,152,0)")
        c.fillStyle = g
        c.fillRect(-hw, -hh, hw * 2, hh * 2)
        c.restore()
      }

      // Twin rings & forged seal check at data-goal (or center).
      const q = span(t, 0.32, 1.15)
      if (q > 0) {
        ring(
          c,
          gx,
          gy,
          16 + 78 * out3(q),
          2.6 * (1 - q),
          s.light ? `rgba(11,112,69,${0.78 * (1 - q)})` : `rgba(94,203,152,${0.82 * (1 - q)})`,
        )
        ring(
          c,
          gx,
          gy,
          12 + 52 * out3(q),
          1.6 * (1 - q),
          s.light ? `rgba(74,83,100,${0.6 * (1 - q)})` : `rgba(235,238,245,${0.65 * (1 - q)})`,
        )
      }

      const pop = back(span(t, 0.24, 0.56))
      if (t > 0.22) {
        const r = 24 * pop
        c.save()
        c.translate(gx, gy)
        c.globalAlpha = fade
        halo(c, 0, 0, r * 2.1, s.light ? "rgba(11,112,69,.22)" : "rgba(94,203,152,.34)")
        c.beginPath()
        c.moveTo(0, -r)
        c.lineTo(r, 0)
        c.lineTo(0, r)
        c.lineTo(-r, 0)
        c.closePath()
        c.fillStyle = s.light ? "#0b7045" : "#185d3f"
        c.fill()
        c.lineWidth = 2.6
        c.strokeStyle = silver(c, -r, -r, r, r, s.light)
        c.stroke()
        // Checkmark stroke
        const drawCheck = out3(span(t, 0.34, 0.58))
        c.beginPath()
        c.moveTo(-r * 0.42, 0.04 * r)
        if (drawCheck < 0.45) {
          const k = drawCheck / 0.45
          c.lineTo(lerp(-r * 0.42, -r * 0.08, k), lerp(0.04 * r, 0.36 * r, k))
        } else {
          const k = (drawCheck - 0.45) / 0.55
          c.lineTo(-r * 0.08, 0.36 * r)
          c.lineTo(lerp(-r * 0.08, r * 0.46, k), lerp(0.36 * r, -r * 0.32, k))
        }
        c.lineWidth = 3.2
        c.lineCap = "round"
        c.lineJoin = "round"
        c.strokeStyle = s.light ? "#ffffff" : "#8cf5c3"
        c.stroke()
        c.restore()
      }
    },
  },

  /** 8. delivered: the full winged bloom with the Leader's sigil, petals, silver blades, and flight home. */
  delivered: {
    length: 3.15,
    still: 1.65,
    tick(s) {
      s.once("open", 0.85, () => {
        s.burst("petal", 0, 0, 16, 54, 178, { g: 64, drag: 0.955, life: 1.7, size: 6.4, sway: 48 })
        s.burst("spark", 0, 0, 18, 78, 255, { drag: 0.93, life: 0.72, size: 2.2 })
      })
      s.once("close", 1.32, () => {
        s.shake(2.5)
        s.burst("spark", 0, 62, 14, 54, 210, { a0: -2.7, a1: -0.4, g: 360, life: 0.7, size: 2.0, white: true })
        s.burst("ember", 0, 0, 10, 20, 68, { g: -24, life: 1.3, size: 2.0 })
      })
    },
    seedStill(s) {
      s.seedParticles([
        makeStill(-76, s.up - 28, "petal", 7, 0.8, 0.8),
        makeStill(78, s.up - 24, "petal", 6.8, -0.7, 0.2),
        makeStill(-58, s.up + 34, "petal", 6.2, 1.4, 0.6),
        makeStill(64, s.up + 28, "petal", 6.5, -1.2, 0.9),
        makeStill(-38, s.up - 52, "ember", 2.4, 0, 0.7),
        makeStill(42, s.up - 48, "ember", 2.4, 0, 0.3),
        makeStill(0, s.up - 68, "spark", 2.5, 0, 0.9),
      ])
    },
    draw(s, c) {
      const t = s.t
      const grow = back(span(t, 0.72, 1.28))
      const home = inOut(span(t, 2.35, 3.0))
      const gone = 1 - span(home, 0.78, 1)
      const veil = span(t, 0.45, 0.88) * (1 - home)
      cardVeil(c, s, veil * 0.84, "crimson")

      // Early crimson aura gathering before the flower bursts open.
      if (t < 0.95) {
        const gather = span(t, 0.05, 0.85)
        halo(
          c,
          0,
          s.up,
          28 + 68 * gather,
          s.light ? `rgba(212,19,40,${0.26 * gather})` : `rgba(255,34,58,${0.42 * gather})`,
        )
      }

      const [sx, sy, sz] = s.landmarks.seal
      const x = lerp(0, sx, home)
      const y = lerp(s.up, sy, home)
      const z = lerp(58, sz, home)

      if (t > 0.72) {
        bloomFlower(
          c,
          x,
          y,
          z * 1.12 * grow,
          s.light,
          0.3 + 0.7 * out3(span(t, 0.88, 1.55)),
          gone,
          0.72 + 0.28 * Math.sin(t * 4),
        )
        blades(c, x, y, z * 1.12, s.light, out3(span(t, 0.98, 1.35)), span(t, 0.94, 1.15) * gone)
        // Leader's sigil framed inside the clasped wings once they close.
        const sigAlpha = span(t, 1.22, 1.48) * (1 - span(home, 0.25, 0.85))
        sigilMedallion(c, s.sigil, x, y + z * 0.06, z * 0.44 * out3(span(t, 1.2, 1.5)), sigAlpha, s.light)
      }

      const q = span(t, 1.32, 2.02)
      if (q > 0) {
        ring(
          c,
          0,
          s.up,
          36 + 148 * out3(q),
          2.6 * (1 - q),
          s.light ? `rgba(74,83,100,${0.72 * (1 - q)})` : `rgba(235,238,245,${0.75 * (1 - q)})`,
        )
        ring(
          c,
          0,
          s.up,
          28 + 112 * out3(q),
          1.8 * (1 - q),
          s.light ? `rgba(200,16,38,${0.65 * (1 - q)})` : `rgba(255,70,88,${0.68 * (1 - q)})`,
        )
      }
    },
  },

  /** 9. level: ascending silver-and-crimson chevrons, radiant crest, and fountain of crimson embers. */
  level: {
    length: 2.15,
    still: 1.05,
    tick(s) {
      s.once("rise", 0.14, () => {
        s.burst("ember", 0, 22, 12, 44, 148, { a0: -Math.PI * 0.85, a1: -Math.PI * 0.15, g: -15, drag: 0.96, life: 1.25, size: 2.3 })
      })
      s.once("crown", 0.46, () => {
        s.shake(1.6)
        s.burst("spark", 0, -6, 16, 62, 198, { drag: 0.93, life: 0.78, size: 2.1, white: true })
      })
    },
    seedStill(s) {
      s.seedParticles([
        makeStill(-52, s.up - 24, "ember", 2.4, 0, 0.4),
        makeStill(54, s.up - 20, "ember", 2.4, 0, 0.7),
        makeStill(-34, s.up - 48, "spark", 2.2, 0, 0.9),
        makeStill(38, s.up - 44, "spark", 2.2, 0, 0.8),
      ])
    },
    draw(s, c) {
      const t = s.t
      const fade = span(t, 0, 0.15) * (1 - inOut(span(t, 1.58, 2.12)))
      if (fade <= 0) return
      const y = s.up
      cardVeil(c, s, fade * 0.5, "silver")

      // Three ascending silver-and-crimson chevrons rising behind the emblem.
      c.save()
      c.translate(0, y)
      for (let i = 0; i < 3; i++) {
        const k = span(t, 0.06 + i * 0.14, 1.25 + i * 0.14)
        if (k <= 0 || k >= 1) continue
        const cy = lerp(42, -58, out3(k))
        const a = Math.sin(k * Math.PI) * fade
        c.beginPath()
        c.moveTo(-48, cy + 16)
        c.lineTo(0, cy - 12)
        c.lineTo(48, cy + 16)
        c.lineWidth = 2.6
        c.lineCap = "round"
        c.strokeStyle =
          i === 1
            ? s.light
              ? `rgba(200,16,38,${0.85 * a})`
              : `rgba(255,85,101,${0.9 * a})`
            : s.light
              ? `rgba(74,83,100,${0.65 * a})`
              : `rgba(226,232,244,${0.72 * a})`
        c.stroke()
      }
      c.restore()

      // Miniature silver wings framing the level-up crest.
      const open = out3(span(t, 0.34, 0.72))
      blades(c, 0, y + 2, 40 * back(span(t, 0.3, 0.68)), s.light, open, fade * 0.95)

      // Center diamond crest with level number (or upward star).
      const pop = back(span(t, 0.38, 0.74))
      if (t > 0.34) {
        const r = 27 * pop
        c.save()
        c.translate(0, y)
        c.globalAlpha = fade
        halo(c, 0, 0, r * 2.5, s.light ? "rgba(212,19,40,.24)" : "rgba(255,46,68,.42)")
        c.beginPath()
        c.moveTo(0, -r)
        c.lineTo(r, 0)
        c.lineTo(0, r)
        c.lineTo(-r, 0)
        c.closePath()
        c.fillStyle = s.light ? "#c81026" : "#2e0810"
        c.fill()
        c.lineWidth = 2.8
        c.strokeStyle = silver(c, -r, -r, r, r, s.light)
        c.stroke()

        const lvl = s.detail.level !== undefined ? String(s.detail.level) : "↑"
        c.fillStyle = s.light ? "#ffffff" : "#eef1f6"
        c.font = `750 ${Math.round(r * 0.85)}px system-ui, -apple-system, sans-serif`
        c.textAlign = "center"
        c.textBaseline = "middle"
        c.fillText(lvl, 0, 1)
        c.restore()
      }

      const q = span(t, 0.46, 1.35)
      if (q > 0) {
        ring(
          c,
          0,
          y,
          24 + 110 * out3(q),
          2.6 * (1 - q),
          s.light ? `rgba(74,83,100,${0.75 * (1 - q)})` : `rgba(235,238,245,${0.8 * (1 - q)})`,
        )
      }
    },
  },

  /** 10. stuck: heavy dark-crimson warning shudder with stalled ring and sinking embers. */
  stuck: {
    length: 1.75,
    still: 0.72,
    tick(s) {
      s.once("halt1", 0.06, () => {
        s.shake(2.0)
        s.burst("dust", 0, 0, 10, 22, 74, { g: 48, drag: 0.94, life: 1.05, size: 2.5 })
        s.burst("ember", 0, 0, 8, 18, 64, { g: 82, drag: 0.95, life: 1.0, size: 2.0 })
      })
    },
    seedStill(s) {
      s.seedParticles([
        makeStill(-46, s.up + 18, "dust", 2.6, 0, 0.4),
        makeStill(48, s.up + 22, "dust", 2.5, 0, 0.6),
        makeStill(-26, s.up + 34, "ember", 2.0, 0, 0.3),
        makeStill(30, s.up + 30, "ember", 2.0, 0, 0.5),
      ])
    },
    draw(s, c) {
      const t = s.t
      const [hw, hh] = s.half
      const fade = span(t, 0, 0.12) * (1 - inOut(span(t, 1.24, 1.72)))
      if (fade <= 0) return
      const y = s.up

      const thump = Math.exp(-(((t - 0.1) / 0.1) ** 2)) + Math.exp(-(((t - 0.45) / 0.14) ** 2)) * 0.75
      cardVeil(c, s, fade * (0.34 + 0.22 * clamp(thump)), "crimson")

      // Dashed crimson perimeter warning frame.
      c.save()
      c.beginPath()
      c.roundRect(-hw + 2, -hh + 2, hw * 2 - 4, hh * 2 - 4, s.round)
      c.setLineDash([10, 7])
      c.lineWidth = 2.6 + clamp(thump) * 1.6
      c.strokeStyle = s.light
        ? `rgba(184,15,36,${0.74 * fade})`
        : `rgba(255,85,101,${0.8 * fade})`
      c.stroke()
      c.restore()

      // Stalled ring that expands and recoils inward.
      const k = span(t, 0.04, 1.2)
      const rad = 26 + 38 * Math.sin(Math.min(1, k * 1.35) * Math.PI * 0.65) - k * 14
      c.save()
      c.setLineDash([14, 8])
      ring(
        c,
        0,
        y,
        Math.max(16, rad),
        2.8 * fade,
        s.light ? `rgba(184,15,36,${0.75 * fade})` : `rgba(255,85,101,${0.8 * fade})`,
      )
      c.restore()

      // Heavy crossed halt mark at center.
      const pop = out3(span(t, 0.04, 0.28))
      const arm = 21 * pop
      c.save()
      c.translate(0, y)
      c.globalAlpha = fade
      halo(c, 0, 0, 48, s.light ? "rgba(184,15,36,.22)" : "rgba(212,19,40,.42)")
      c.lineCap = "square"
      c.lineWidth = 5.5
      c.strokeStyle = s.light ? "#8c0818" : "#d41328"
      c.beginPath()
      c.moveTo(-arm, -arm)
      c.lineTo(arm, arm)
      c.moveTo(arm, -arm)
      c.lineTo(-arm, arm)
      c.stroke()
      c.lineWidth = 2.2
      c.strokeStyle = s.light ? "#fff4f6" : "#edf0f7"
      c.stroke()
      c.restore()
    },
  },

  /** 11. wound: jagged arterial fracture splitting the frame with sharp ember sparks. */
  wound: {
    length: 0.95,
    still: 0.34,
    tick(s) {
      s.once("crack", 0.04, () => {
        s.shake(1.8)
        s.burst("shard", 0, 0, 8, 42, 138, { g: 92, drag: 0.95, life: 0.65, size: 2.9 })
        s.burst("spark", 0, 0, 8, 46, 152, { g: 40, drag: 0.94, life: 0.58, size: 2.0 })
      })
    },
    seedStill(s) {
      s.seedParticles([
        makeStill(-34, s.up - 14, "shard", 2.9, 0.4, 0.2),
        makeStill(38, s.up + 12, "shard", 2.7, -0.6, 0.7),
        makeStill(16, s.up - 24, "spark", 2.0, 0.2, 0.5),
      ])
    },
    draw(s, c) {
      const t = s.t
      const fade = span(t, 0, 0.08) * (1 - inOut(span(t, 0.58, 0.92)))
      if (fade <= 0) return
      const y = s.up
      const cut = out3(span(t, 0, 0.24))
      cardVeil(c, s, fade * 0.34, "crimson")

      // Jagged diagonal wound fracture across center.
      const pts: [number, number][] = [
        [-64, y - 24],
        [-22, y - 6],
        [-6, y + 10],
        [24, y - 8],
        [64, y + 22],
      ]
      c.save()
      c.globalAlpha = fade
      c.lineCap = "square"
      c.lineJoin = "miter"
      c.beginPath()
      const segs = pts.length - 1
      const total = cut * segs
      c.moveTo(pts[0]![0], pts[0]![1])
      for (let i = 0; i < segs; i++) {
        const f = clamp(total - i)
        if (f <= 0) break
        const [x0, y0] = pts[i]!
        const [x1, y1] = pts[i + 1]!
        c.lineTo(lerp(x0, x1, f), lerp(y0, y1, f))
      }
      c.lineWidth = 6.5
      c.strokeStyle = s.light ? "rgba(184,15,36,0.45)" : "rgba(212,19,40,0.68)"
      c.stroke()
      c.lineWidth = 2.4
      c.strokeStyle = s.light ? "#8c0818" : "#ff6675"
      c.stroke()
      c.restore()

      const r = span(t, 0.04, 0.62)
      if (r > 0) {
        ring(c, 0, y, 14 + 62 * out3(r), 2.2 * (1 - r), s.light ? `rgba(184,15,36,${0.65 * (1 - r)})` : `rgba(255,85,101,${0.75 * (1 - r)})`)
      }
    },
  },

  /** 12. healed: crimson scar drawing closed with forged silver sutures and emerald seal pulse. */
  healed: {
    length: 1.15,
    still: 0.48,
    tick(s) {
      s.once("knit", 0.14, () => {
        s.burst("spark", 0, 0, 10, 32, 112, { g: -20, drag: 0.96, life: 0.7, size: 2.0, white: true })
      })
    },
    seedStill(s) {
      s.seedParticles([
        makeStill(-26, s.up - 16, "spark", 2.0, 0, 0.3),
        makeStill(28, s.up + 14, "spark", 1.9, 0, 0.7),
      ])
    },
    draw(s, c) {
      const t = s.t
      const fade = span(t, 0, 0.1) * (1 - inOut(span(t, 0.78, 1.12)))
      if (fade <= 0) return
      const y = s.up
      const close = out3(span(t, 0.06, 0.56))
      cardVeil(c, s, fade * 0.28, "silver")

      c.save()
      c.globalAlpha = fade
      // Closing scar narrows from 6px crimson to 1.5px forged silver seam.
      c.beginPath()
      c.moveTo(-54, y - 16)
      c.lineTo(0, y + 4 * (1 - close))
      c.lineTo(54, y + 16)
      c.lineWidth = lerp(5.5, 1.8, close)
      c.strokeStyle = close > 0.5
        ? (s.light ? "#0a6840" : "#5ecb98")
        : (s.light ? "#be0f23" : "#ff5565")
      c.stroke()

      // Four silver suture staples locking across the seam.
      const stitches = [-32, -11, 11, 32]
      for (const [i, sx] of stitches.entries()) {
        const k = out3(span(t, 0.12 + i * 0.07, 0.34 + i * 0.07))
        if (k <= 0) continue
        const sy = y + (sx / 54) * 16
        const h = 11 * k
        c.beginPath()
        c.moveTo(sx - 3, sy - h)
        c.lineTo(sx + 3, sy + h)
        c.lineWidth = 2.2
        c.strokeStyle = s.light ? "#2c3342" : "#edf0f7"
        c.stroke()
      }
      c.restore()

      const q = span(t, 0.34, 0.98)
      if (q > 0) {
        ring(c, 0, y, 16 + 78 * out3(q), 2.2 * (1 - q), s.light ? `rgba(10,104,64,${0.65 * (1 - q)})` : `rgba(94,203,152,${0.75 * (1 - q)})`)
      }
    },
  },

  /** 13. vein: arterial crimson stream surging from wayStart to wayEnd and lighting the goal diamond. */
  vein: {
    length: 0.92,
    still: 0.46,
    tick(s) {
      s.once("surge", 0.22, () => {
        const [gx, gy] = s.landmarks.goal
        s.burst("ember", gx, gy, 10, 30, 108, { g: 18, drag: 0.96, life: 0.62, size: 2.2, raw: true })
      })
    },
    seedStill(s) {
      const [gx, gy] = s.landmarks.goal
      s.seedParticles([
        makeStill(gx - 18, gy - 12, "ember", 2.2, 0, 0.2),
        makeStill(gx + 16, gy + 10, "ember", 2.0, 0, 0.6),
      ])
    },
    draw(s, c) {
      const t = s.t
      const fade = span(t, 0, 0.08) * (1 - inOut(span(t, 0.62, 0.9)))
      if (fade <= 0) return
      const [x0, y0] = s.landmarks.wayStart
      const [x1, y1] = s.landmarks.wayEnd
      const flow = out3(span(t, 0.02, 0.4))
      const hx = lerp(x0, x1, flow)
      const hy = lerp(y0, y1, flow)

      c.save()
      c.globalAlpha = fade
      c.lineCap = "round"
      c.beginPath()
      c.moveTo(x0, y0)
      c.lineTo(hx, hy)
      c.lineWidth = 7
      c.strokeStyle = s.light ? "rgba(190,15,35,0.28)" : "rgba(212,19,40,0.45)"
      c.stroke()
      c.lineWidth = 3
      c.strokeStyle = s.light ? "#be0f23" : "#ff5565"
      c.stroke()
      halo(c, hx, hy, 22, s.light ? "rgba(190,15,35,0.34)" : "rgba(255,85,101,0.68)")
      c.restore()

      // Lit crimson-and-silver diamond node at wayEnd when flow arrives.
      const node = back(span(t, 0.26, 0.48))
      if (node > 0) {
        const r = 10 * node
        c.save()
        c.translate(x1, y1)
        c.globalAlpha = fade
        c.beginPath()
        c.moveTo(0, -r)
        c.lineTo(r, 0)
        c.lineTo(0, r)
        c.lineTo(-r, 0)
        c.closePath()
        c.fillStyle = s.light ? "#be0f23" : "#d41328"
        c.fill()
        c.lineWidth = 1.8
        c.strokeStyle = s.light ? "#2a303c" : "#edf0f7"
        c.stroke()
        c.restore()
      }

      const q = span(t, 0.3, 0.85)
      if (q > 0) {
        ring(c, x1, y1, 10 + 54 * out3(q), 2.2 * (1 - q), s.light ? `rgba(190,15,35,${0.65 * (1 - q)})` : `rgba(255,85,101,${0.78 * (1 - q)})`)
      }
    },
  },

  /** 14. live: quest going live — forged beacon ignites in arterial crimson and stays lit. */
  live: {
    length: 2.15,
    still: 0.92,
    tick(s) {
      s.once("ignite", 0.24, () => {
        s.shake(2.0)
        s.burst("ember", 0, 0, 16, 40, 150, { g: -30, drag: 0.96, life: 1.25, size: 2.4 })
        s.burst("spark", 0, 0, 14, 52, 180, { g: 24, drag: 0.95, life: 1.0, size: 2.1, white: true })
      })
    },
    seedStill(s) {
      s.seedParticles([
        makeStill(-48, s.up - 22, "ember", 2.4, 0, 0.2),
        makeStill(52, s.up - 18, "spark", 2.2, 0, 0.5),
        makeStill(-30, s.up + 26, "spark", 2.0, 0, 0.8),
        makeStill(34, s.up + 24, "ember", 2.3, 0, 0.4),
      ])
    },
    draw(s, c) {
      const t = s.t
      const fade = span(t, 0, 0.14) * (1 - inOut(span(t, 1.58, 2.1)))
      if (fade <= 0) return
      const y = s.up
      const pop = back(span(t, 0.16, 0.56))
      cardVeil(c, s, fade * 0.46, "crimson")

      // Twin forged rings expanding from the beacon.
      for (const [delay, maxR] of [[0.22, 118], [0.42, 146]] as const) {
        const q = span(t, delay, delay + 1.05)
        if (q > 0) {
          ring(c, 0, y, 22 + maxR * out3(q), 2.5 * (1 - q), s.light ? `rgba(190,15,35,${0.7 * (1 - q)})` : `rgba(255,90,106,${0.8 * (1 - q)})`)
        }
      }

      // Beacon diamond stays lit with crisp silver checkmark core.
      const r = 30 * pop
      if (r > 1) {
        c.save()
        c.translate(0, y)
        c.globalAlpha = fade
        halo(c, 0, 0, r * 2.8, s.light ? "rgba(190,15,35,0.28)" : "rgba(212,19,40,0.56)")
        c.beginPath()
        c.moveTo(0, -r)
        c.lineTo(r, 0)
        c.lineTo(0, r)
        c.lineTo(-r, 0)
        c.closePath()
        c.fillStyle = s.light ? "#be0f23" : "#d41328"
        c.fill()
        c.lineWidth = 2.6
        c.strokeStyle = s.light ? "#141822" : "#edf0f7"
        c.stroke()

        // Crisp geometric check inside beacon.
        c.beginPath()
        c.moveTo(-r * 0.34, 0)
        c.lineTo(-r * 0.08, r * 0.28)
        c.lineTo(r * 0.38, -r * 0.26)
        c.lineWidth = 3.2
        c.lineCap = "square"
        c.lineJoin = "miter"
        c.strokeStyle = "#ffffff"
        c.stroke()
        c.restore()
      }
    },
  },

  /** 15. streak: chained forged silver-and-crimson diamonds igniting left to right for first-try Angel passes. */
  streak: {
    length: 1.75,
    still: 0.78,
    tick(s) {
      s.once("s1", 0.08, () => s.burst("spark", -42, 0, 6, 28, 102, { g: -15, drag: 0.96, life: 0.78, size: 2.0, white: true }))
      s.once("s2", 0.22, () => s.burst("spark", 0, 0, 8, 32, 118, { g: -18, drag: 0.96, life: 0.85, size: 2.2, white: true }))
      s.once("s3", 0.36, () => {
        s.shake(1.6)
        s.burst("ember", 42, 0, 10, 36, 132, { g: -20, drag: 0.96, life: 0.92, size: 2.2 })
      })
    },
    seedStill(s) {
      s.seedParticles([
        makeStill(-46, s.up - 16, "spark", 2.1, 0, 0.2),
        makeStill(0, s.up - 22, "spark", 2.3, 0, 0.5),
        makeStill(46, s.up - 16, "ember", 2.2, 0, 0.8),
      ])
    },
    draw(s, c) {
      const t = s.t
      const fade = span(t, 0, 0.12) * (1 - inOut(span(t, 1.28, 1.72)))
      if (fade <= 0) return
      const y = s.up
      cardVeil(c, s, fade * 0.4, "silver")

      const count = Math.min(5, Math.max(3, s.detail.count ?? 3))
      const spacing = 34
      const startX = -((count - 1) * spacing) / 2
      // Crisp forged silver thread connecting the streak chain.
      const linkProg = out3(span(t, 0.08, 0.36 + (count - 1) * 0.11))
      if (linkProg > 0) {
        c.save()
        c.globalAlpha = fade
        c.beginPath()
        c.moveTo(startX, y)
        c.lineTo(lerp(startX, startX + (count - 1) * spacing, linkProg), y)
        c.lineWidth = 2.4
        c.strokeStyle = s.light ? "#4a5364" : "#d9dce1"
        c.stroke()
        c.restore()
      }
      for (let i = 0; i < count; i++) {
        const k = back(span(t, 0.06 + i * 0.11, 0.36 + i * 0.11))
        if (k <= 0) continue
        const cx = startX + i * spacing
        const r = 13 * k
        c.save()
        c.translate(cx, y)
        c.globalAlpha = fade
        halo(c, 0, 0, r * 2.2, s.light ? "rgba(190,15,35,0.22)" : "rgba(255,66,88,0.4)")
        c.beginPath()
        c.moveTo(0, -r)
        c.lineTo(r, 0)
        c.lineTo(0, r)
        c.lineTo(-r, 0)
        c.closePath()
        c.fillStyle = i === count - 1
          ? (s.light ? "#be0f23" : "#d41328")
          : (s.light ? "#4a5364" : "#8e96a6")
        c.fill()
        c.lineWidth = 2
        c.strokeStyle = s.light ? "#141822" : "#edf0f7"
        c.stroke()
        c.restore()
      }

      const q = span(t, 0.36, 1.2)
      if (q > 0) {
        ring(c, 0, y, 26 + 98 * out3(q), 2.2 * (1 - q), s.light ? `rgba(74,83,100,${0.7 * (1 - q)})` : `rgba(235,238,245,${0.78 * (1 - q)})`)
      }
    },
  },
}
