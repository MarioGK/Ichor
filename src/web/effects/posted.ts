/** A quest is forged. The blade lands, a blood-red pennant drops and the wings spread. */
import type { Scene } from "./scenes.ts"

const palette: Record<string, string> = {
  x: "#190e22", a: "#48344d", b: "#877c98", c: "#bfc7db", d: "#eef1ff", w: "#fffbed",
  r: "#640f31", s: "#af153b", t: "#e92c46", u: "#ff6971", v: "#ffc3b4",
}

// Merge adjacent pixels when the lazy stage loads. No asset fetch or frame-by-frame resampling.
function sprite(rows: string[]) {
  const runs: [string, number, number, number][] = []
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length;) {
      const start = x, ink = row[x++]!
      while (row[x] === ink) x++
      if (ink !== ".") runs.push([palette[ink]!, start, y, x - start])
    }
  })
  return (c: CanvasRenderingContext2D, left: number, top: number) => {
    // Snap both ends of adjacent runs to the same backing pixel, even mid-unfurl.
    const { a, d, e, f } = c.getTransform()
    c.save()
    c.resetTransform()
    for (const [fill, x, y, width] of runs) {
      const x0 = Math.round(e + a * (left + x)), x1 = Math.round(e + a * (left + x + width))
      const y0 = Math.round(f + d * (top + y)), y1 = Math.round(f + d * (top + y + 1))
      c.fillStyle = fill
      c.fillRect(x0, y0, x1 - x0, y1 - y0)
    }
    c.restore()
  }
}

const wing = sprite([
  "..............xx",
  "............xxwx",
  ".........xxxwwdx",
  "......xxxwwwdcx",
  "..xxxxwwwdddcbx",
  ".xwwwddddcccax",
  "xddcccccbaaxxx",
  "xccbbaaxxwwdx",
  "xbaxxwwwddcx",
  "xxwwddccbbx",
  "xcccbaaxxx",
  "xbaxxxddx",
  "xxdddccx",
  "xcbbaxx",
  "xaxx",
  "xx",
])

const pennant = sprite([
  "xxxxxxxxxxxxxxxxxxx",
  "xvuuuuuttttttttttsx",
  "xuttttttssssttttssx",
  "xutrssssrrrrsssrtsx",
  "xutrsrrrrrrrrrrstsx",
  "xutrsrrrrrrrrrrstsx",
  "xutrsrrrrrrrrrrstsx",
  "xutrsrrrrrrrrrrstsx",
  "xutrsrrrrrrrrrrstsx",
  ".xutrsrrrrrrrrstsx",
  ".xuttrsrrrrrrsttsx",
  "..xuttrsrrrrsttsx",
  "...xuttrsrrsttsx",
  "....xuttrssttsx",
  ".....xutttttsx",
  "......xutttsx",
  ".......xutsx",
  "........xtx",
  ".........x",
])

const blade = sprite([
  "........xxx",
  ".......xwdcx",
  ".......xcsbx",
  "........xbx",
  "........xdx",
  "........xbx",
  "........xdx",
  "........xbx",
  ".xx....xxxxx....xx.",
  "xwdxxxxxuuxxxxxxdwx",
  "xwcdddxuvutxdddccwx",
  ".xxbbbxuttsxbbbaxx",
  "...xxxxxtsxxxxx",
  ".......xwbax",
  ".......xwdcx",
  ".......xwdcx",
  ".......xwdcx",
  ".......xwdcx",
  ".......xwdcx",
  ".......xwdcx",
  ".......xwdcx",
  ".......xwdcx",
  "........xdx",
  "........xdx",
  ".........x",
])

function star(c: CanvasRenderingContext2D, x: number, y: number, radius: number) {
  c.fillStyle = palette.v!
  c.fillRect(x - radius, y, radius * 2 + 1, 1)
  c.fillRect(x, y - radius, 1, radius * 2 + 1)
  c.fillStyle = palette.w!
  c.fillRect(x, y, 1, 1)
}

const phase = (t: number, start: number, duration: number) => Math.min(1, Math.max(0, (t - start) / duration))
const open = (k: number) => 1 - (1 - k) ** 3
const easeInOut = (k: number) => (k < 0.5 ? 4 * k ** 3 : 1 - (-2 * k + 2) ** 3 / 2)

export const posted: Scene = {
  length: 1.8,
  still: 0.74,
  tick(s) {
    s.once("strike", 0.22, () => {
      s.burst("spark", 0, 24, 24, 72, 235, { drag: 0.95, g: 120, life: 0.68, size: 2.5 })
      s.burst("ember", 0, 24, 14, 30, 128, { drag: 0.95, g: -52, life: 1.15, size: 2.3 })
    })
    s.once("unfurl", 0.46, () => {
      for (const side of [-1, 1]) {
        s.burst("spark", side * 62, -28, 6, 44, 118, { a0: -2.8, a1: -0.3, g: 185, life: 0.66, size: 2.2, white: true })
      }
    })
  },
  draw(s, c) {
    const t = s.t
    const strike = phase(t, 0, 0.22)
    const spread = open(phase(t, 0.22, 0.36))
    const leave = easeInOut(phase(t, 1.3, 0.48))
    const flare = phase(t, 0.2, 0.78)
    const settle = Math.sin(phase(t, 0.58, 0.72) * Math.PI) * 0.5
    const size = 4 * (1 - 0.68 * leave)
    c.save()
    c.globalAlpha = phase(t, 0, 0.08) * (1 - leave)
    c.translate(0, s.up - settle)
    c.scale(size, size)

    // A descending trail, then a ring of embers flung out by the impact.
    if (t < 0.52) {
      c.save()
      c.globalAlpha *= 1 - phase(t, 0.22, 0.3)
      c.fillStyle = palette.s!
      c.fillRect(-2, -35, 5, 42 * strike)
      c.fillStyle = palette.v!
      c.fillRect(0, -35, 1, 42 * strike)
      c.restore()
    }
    if (flare > 0 && flare < 1) {
      c.save()
      c.globalAlpha *= 1 - flare ** 2
      for (let i = 0; i < 24; i++) {
        const angle = Math.PI * i / 12
        const radius = 5 + open(flare) * (i % 2 ? 21 : 25)
        const x = Math.round(Math.cos(angle) * radius)
        const y = Math.round(Math.sin(angle) * radius * 0.72)
        if (i % 4 === 0) star(c, x, y, 1)
        else {
          c.fillStyle = i % 2 ? palette.t! : palette.u!
          c.fillRect(x, y, 1, 1)
        }
      }
      c.restore()
    }

    if (spread > 0) {
      for (const side of [-1, 1]) {
        c.save()
        c.translate(0.5 + side * 7, -4)
        c.scale(side * spread, 1)
        wing(c, 0, -8 + Math.round((1 - spread) * 6))
        c.restore()
      }
      c.save()
      c.translate(0, -7)
      c.scale(1, open(phase(t, 0.22, 0.31)))
      pennant(c, -9, 0)
      c.restore()
    }

    blade(c, -9, -16 - Math.round(22 * (1 - strike ** 2)))
    if (spread > 0) {
      const glint = phase(t, 0.55, 0.36)
      if (glint > 0 && glint < 1) star(c, 0, Math.round(-3 + 8 * glint), 1)
      const tip = Math.round(2 * Math.sin(Math.PI * phase(t, 0.45, 0.7)))
      if (tip) for (const side of [-1, 1]) star(c, side * 22, -13, tip)
    }
    c.restore()
  },
}
