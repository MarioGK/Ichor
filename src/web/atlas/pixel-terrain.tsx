import { memo, useLayoutEffect, useRef } from "react"
import { HORIZON, SUN_HEIGHT, SUN_RADIUS } from "./sky.ts"
import type { RealmStyle } from "./growth.ts"

// Keep the sunset across the realm styles. The river, hills and forest reflect
// the player's selection without a screen-sized compositing filter.
const land = {
  original: ["#522039", "#321c35", "#151931", "#100f22"],
  ember: ["#672037", "#44192b", "#271221", "#140e1e"],
  verdant: ["#493144", "#29323b", "#13242a", "#0c1521"],
  frost: ["#50203e", "#321e43", "#1b2141", "#11132b"],
}
const water = { original: "#1d2548", ember: "#522137", verdant: "#194044", frost: "#2a3f69" }

/** The geography is fixed per God. Repaint only on a new seed or a resize,
 * independently of weather, quest ticks and camera movement. */
export const PixelTerrain = memo(function PixelTerrain({ width, height, homeland, seed, sky = true, className = "pixel-terrain", realmStyle = "original" }: {
  className?: string
  realmStyle?: RealmStyle
  width: number
  height: number
  homeland?: { width: number; height: number }
  seed: string
  sky?: boolean
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const step = Math.max((homeland?.width ?? width) < 600 ? 1.6 : 2, width / (homeland ? 1080 : 680), height / (homeland ? 860 : 510))
  const w = Math.round(width / step), h = Math.round(height / step)
  const homeW = homeland ? Math.round(homeland.width / step) : w
  const homeH = homeland ? Math.round(homeland.height / step) : h
  useLayoutEffect(() => {
    const context = canvas.current?.getContext("2d")
    if (context) paint(context, w, h, seed, realmStyle, sky, homeW, homeH)
  }, [w, h, seed, realmStyle, sky, homeW, homeH])
  return <canvas ref={canvas} className={className} width={w} height={h} data-home-height={homeH} aria-hidden="true" />
})

function paint(g: CanvasRenderingContext2D, w: number, h: number, seed: string, style: RealmStyle, sky: boolean, homeW: number, homeH: number) {
  let state = 1
  for (const c of seed) state = Math.imul(state, 31) + c.charCodeAt(0)
  const pick = (n: number) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0
    return Math.floor(n * state / 4294967296)
  }
  const rect = (x: number, y: number, a: number, b: number, color: string | CanvasGradient) => {
    g.fillStyle = color
    g.fillRect(Math.round(x), Math.round(y), Math.round(a), Math.round(b))
  }
  const gradient = (top: number, bottom: number, palette: string[]) => {
    const colors = g.createLinearGradient(0, top, 0, bottom)
    palette.forEach((color, i) => colors.addColorStop(i / (palette.length - 1), color))
    rect(0, top, w, bottom-top, colors)
  }
  const mid = w/2, horizon = Math.round(homeH * HORIZON), base = sky ? horizon + 7 : 0
  if (sky) {
    gradient(0, base, ["#150f25", "#581730", "#b52940", "#ff955c"])
    for (let i = 0; i < w/2; i++) rect(pick(w), pick(horizon), 1, 1, pick(3) ? "#ffded58a" : "#ffdde9")
    for (const [size, color] of [[1.9,"#ff71491c"], [1.5,"#ff754329"], [1.19,"#ff80534a"], [1,"#ff805d"], [.92,"#ffb976"]] as const) {
      const radius = Math.round(size * horizon * SUN_RADIUS)
      for (let j = -radius; j <= radius; j++) {
        const dx = Math.round(Math.sqrt(radius*radius - j*j))
        rect(mid-dx, horizon * SUN_HEIGHT + j, 2*dx+1, 1, color)
      }
    }
    for (let i = 0; i < w/6; i++) rect(pick(w), 6+pick(horizon-9), 3+pick(31), 1, i%3 ? "#ee656d49" : "#ffbc7b78")
    const ridges = ["#842841", "#4b213b", "#2c1933"]
    ridges.forEach((color, row) => {
      let noise = 0
      for (let x = 0; x < w; x++) {
        noise = .84*noise + pick(5)-2
        let y = horizon-8+row*9 + 6*Math.sin(x/18+row*3) + Math.sin(x/6+row)*3 + noise - Math.abs(x-mid)*.084
        if (homeH < h) y = Math.max(y, horizon * (.9 - Math.min(.65, Math.abs(x-mid) / homeW)))
        rect(x, y, 1, base-y, color)
        if (!row && pick(3)) rect(x, y, 1, 1, "#fa7963")
      }
    })
  }
  gradient(base, h, land[style])
  const river = (y: number) => mid + Math.sin((y-homeH*.42)/23)*homeW*.08 + Math.sin(y/14)*homeW*.045
  const bank = (y: number) => Math.round(4+10*y/h+4*Math.sin(y/11))
  // Two valleys drain toward the main river beyond the first screen.
  if (homeH < h) for (const side of [-1, 1]) {
    const join = Math.round(homeH + (h-homeH)*(side < 0 ? .35 : .75))
    const end = river(join)
    for (let i = 0; i < w; i++) {
      const x = end + side*i, y = join - i*.42 + Math.sin(i/21)*12 + Math.sin(i/6)*2
      if (y < base + 10 || x < 0 || x >= w) break
      const a = 3 + pick(3) + Math.sin(i/12)*2
      rect(x, y-a-2, 1, a*2+5, "#150f23")
      rect(x, y-a, 1, a*2+1, "#5183a0")
      rect(x, y-a+1, 1, a*2, water[style])
    }
  }
  for (let y = base; y < h; y++) {
    const x = river(y), a = bank(y)+pick(4)
    rect(x-a-4, y, 2*a+9, 1, "#150f23")
    rect(x-a-2, y, 2*a+5, 1, "#953d50")
    rect(x-a, y, 2*a+1, 1, "#263558")
    rect(x-a+1, y, 2*a-1, 1, water[style])
    rect(x-a+pick(a*2), y, 1+pick(7), 1, "#5183a088")
    rect(x-a+pick(a), y, 2+pick(6), 1, "#9e6b8588")
    if (y > h*.68) rect(x-2+pick(4), y, pick(7), 1, "#dc6b6068")
  }
  // Leave open space between copses on the wider maps.
  const area = w * (h-base) * (homeH < h ? .56 : 1)
  const grass = ["#68304499", "#8651564a", "#200f2f99"]
  for (let i = 0; i < area/42; i++) {
    const x = pick(w), y = base+pick(h-base)
    if (Math.abs(x-river(y)) > bank(y)+5) rect(x, y, 1+pick(3), 1, grass[pick(3)]!)
  }
  const trees = style === "verdant" ? ["#0e1b22", "#18262d", "#0c121a"] : ["#180f25", "#21162d", "#111020"]
  function pine(x: number, y: number, size: number, depth = 0) {
    rect(x, y-size, 1, size, "#180d21")
    for (let i = 0; i < size-1; i++) {
      const a = Math.floor((i%(size>11 ? 5 : 3)+i*.59)/3.1)
      rect(x-a, y-size+i, a*2+1, 1, trees[depth]!)
      if (i%4 === 2) rect(x+(x>mid ? -a : a), y-size+i, 1+a/2, 1, depth === 2 ? "#34223c" : "#79344b")
    }
  }
  const treeline = sky && homeH < h ? Math.ceil(horizon*.85) : -h
  for (let x = 0; x < w; x += 2) {
    const y = base+5+pick(12)
    pine(x, y, Math.min(6+pick(19), y-treeline))
  }
  // Staggered foothills catch sunset on their inward faces.
  for (const side of [-1, 1]) for (let d = homeW/2+30; d < mid; d += 20+pick(26)) {
    const x = mid + side*d, size = 18 + pick(24), y = base + size + pick(35)
    for (let i = 0; i < size; i++) {
      const a = Math.floor(i*.8) + pick(2), ridge = Math.floor(i*.25) + pick(3)
      rect(x-a, y-size+i, a*2+1, 1, "#21162d")
      rect(x-side*a, y-size+i, side*(a+ridge), 1, i < size*.24+pick(5) ? "#db7969" : "#70354b")
    }
    for (let i = -size; i < size; i += 4) pine(x+i, y+pick(7), 7+pick(11))
  }
  for (let i = 0; i < area/650; i++) {
    const x = pick(w), y = base+9+pick(h-base), d = 5+pick(12)
    if (Math.abs(x-river(y)) < bank(y)+7) continue
    for (let j = 0; j < 6; j++) pine(x+pick(14), y+pick(5), d-3+pick(10), pick(2))
  }
  for (let i = 0; i < w/4; i++) rect(pick(w), base+pick(h-base), 2, 1, "#ed8a6266")
  for (let x = 0; x < w; x += 3) pine(x, h+4+pick(8), 15+pick(17), 2)
  for (let y = base; y <= h+10; y += 4) {
    pine(pick(8), y, 12+pick(16), 2)
    pine(w-pick(7), y, 12+pick(16), 2)
  }
}
