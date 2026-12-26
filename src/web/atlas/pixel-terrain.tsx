import { memo, useLayoutEffect, useRef } from "react"
import { HORIZON, SUN_HEIGHT, SUN_RADIUS } from "./sky.ts"
import type { RealmStyle } from "./growth.ts"

// Shared Victorian vampire realm anchors across the blood river and landscape.
const INK = "#10090f"
const SHADOW = "#32101c"
const BLOOD = "#710f26"
const CRIMSON = "#bb203b"

type TerrainPalette = {
  land: [string, string, string, string]
  bankLip: string
  deep: string
  blood: string
  edge: string
  current: string
  glint: string
  grass: [string, string, string]
  trees: [string, string, string]
  treeRim: string
  treeRimFar: string
  crag: string
  cragShade: string
  cragLit: string
  ridge: [string, string, string]
  ridgeLit: string
  mist: string
}

// Keep the blood-sunset sky across realm styles. Each style varies the stone,
// earth and arterial blood tints without a screen-sized compositing filter.
const palettes: Record<RealmStyle, TerrainPalette> = {
  original: {
    land: ["#3e1223", "#2b0f1b", "#190b15", INK],
    bankLip: SHADOW,
    deep: "#420918",
    blood: BLOOD,
    edge: "#8f1731",
    current: CRIMSON,
    glint: "#e06878",
    grass: ["#4a172888", "#32101cb0", "#10090fb0"],
    trees: [INK, "#180b14", "#0c070c"],
    treeRim: "#6b182e",
    treeRimFar: "#2a121d",
    crag: "#1a0b15",
    cragShade: SHADOW,
    cragLit: "#8f2238",
    ridge: ["#4b1326", "#2a0e1b", "#170a13"],
    ridgeLit: "#9e2a42",
    mist: "#9c485a1c",
  },
  ember: {
    land: ["#4d1422", "#341019", "#1e0c13", INK],
    bankLip: "#3a121b",
    deep: "#4d0a16",
    blood: "#841326",
    edge: "#9e1d2e",
    current: "#cc2638",
    glint: "#e87872",
    grass: ["#5c1c2888", "#3d121cb0", "#12080db0"],
    trees: ["#14090d", "#1d0d12", "#0e070a"],
    treeRim: "#7d1f2d",
    treeRimFar: "#33141a",
    crag: "#210c12",
    cragShade: "#3f141e",
    cragLit: "#ad2d39",
    ridge: ["#5a1624", "#32101a", "#1c0b13"],
    ridgeLit: "#b83440",
    mist: "#b84a4c1e",
  },
  verdant: {
    land: ["#321b26", "#211d22", "#14161a", INK],
    bankLip: "#2a111a",
    deep: "#3d0b1a",
    blood: "#6a1126",
    edge: "#821830",
    current: "#b2223a",
    glint: "#d66575",
    grass: ["#27282888", "#2d141fb0", "#0b0e10b0"],
    trees: ["#0c1213", "#141c1d", "#090d0e"],
    treeRim: "#512230",
    treeRimFar: "#1f2124",
    crag: "#161519",
    cragShade: "#271b22",
    cragLit: "#7c2a3c",
    ridge: ["#3b1c29", "#211520", "#130f15"],
    ridgeLit: "#853042",
    mist: "#6d5e661c",
  },
  frost: {
    land: ["#3b182c", "#2a1428", "#1a1122", INK],
    bankLip: "#301324",
    deep: "#3d091d",
    blood: "#6e0f2b",
    edge: "#8a1839",
    current: "#b82144",
    glint: "#e27590",
    grass: ["#44223a88", "#2f152ab0", "#100a16b0"],
    trees: ["#120c18", "#1b1224", "#0d0912"],
    treeRim: "#6c2442",
    treeRimFar: "#2a1932",
    crag: "#190f20",
    cragShade: "#33172e",
    cragLit: "#992f50",
    ridge: ["#481a34", "#291225", "#170b1a"],
    ridgeLit: "#a43658",
    mist: "#9c688420",
  },
}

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
  const pal = palettes[style]
  const mid = w/2, horizon = Math.round(homeH * HORIZON), base = sky ? horizon + 7 : 0
  if (sky) {
    gradient(0, base, [INK, "#240a16", "#581124", "#9e1c36"])
    for (let i = 0; i < w/2; i++) rect(pick(w), pick(horizon), 1, 1, pick(3) ? "#f2c6cc66" : "#f5d7dcbb")
    // Keep the solar disc luminance high while shifting the halo toward blood crimson.
    for (const [size, color] of [[1.9,"#99142b28"], [1.5,"#b51c3536"], [1.19,"#d4354848"], [1,"#e64a52"], [.92,"#ff9c84"]] as const) {
      const radius = Math.round(size * horizon * SUN_RADIUS)
      for (let j = -radius; j <= radius; j++) {
        const dx = Math.round(Math.sqrt(radius*radius - j*j))
        rect(mid-dx, horizon * SUN_HEIGHT + j, 2*dx+1, 1, color)
      }
    }
    for (let i = 0; i < w/6; i++) rect(pick(w), 6+pick(horizon-9), 3+pick(28), 1, i%3 ? "#710f264f" : "#bb203b38")
    const sunClear = horizon * SUN_RADIUS * 1.45
    pal.ridge.forEach((color, row) => {
      let noise = 0
      for (let x = 0; x < w; x++) {
        noise = .8*noise + pick(5)-2
        const peak = Math.abs(((x + row * 19) % 36) - 18) * .48
        const jag = Math.abs(((x + row * 7) % 13) - 6) * .42
        let y = horizon-10+row*9 + peak + jag + noise - Math.abs(x-mid)*.09
        if (homeH < h) y = Math.max(y, horizon * (.9 - Math.min(.65, Math.abs(x-mid) / homeW)))
        rect(x, y, 1, base-y, color)
        if (!row && pick(3)) rect(x, y, 1, 1, pal.ridgeLit)
        // Distant pointed spires and Gothic gables clear of the sun disc.
        if (row > 0 && Math.abs(x - mid) > sunClear && x % (row === 1 ? 37 : 53) === 0 && pick(2)) {
          const spireH = 5 + pick(row === 1 ? 8 : 6)
          rect(x, y - spireH, 1, spireH + 1, color)
          if (spireH >= 7) rect(x - 1, y - spireH + 3, 3, spireH - 2, color)
          if (spireH >= 10) rect(x - 2, y - spireH + 6, 5, spireH - 5, color)
        }
      }
    })
  }
  gradient(base, h, pal.land)
  const river = (y: number) => mid + Math.sin((y-homeH*.42)/23)*homeW*.08 + Math.sin(y/14)*homeW*.045
  const riverSlope = (y: number) => Math.cos((y-homeH*.42)/23)*(homeW*.08/23) + Math.cos(y/14)*(homeW*.045/14)
  const bank = (y: number) => Math.round(4+10*y/h+4*Math.sin(y/11))
  // Two valleys drain toward the main blood river beyond the first screen.
  if (homeH < h) for (const side of [-1, 1]) {
    const join = Math.round(homeH + (h-homeH)*(side < 0 ? .35 : .75))
    const end = river(join)
    for (let i = 0; i < w; i++) {
      const x = end + side*i, y = join - i*.42 + Math.sin(i/21)*12 + Math.sin(i/6)*2
      if (y < base + 10 || x < 0 || x >= w) break
      const a = Math.max(2, Math.round(3 + pick(2) + Math.sin(i/12)*1.5))
      const core = Math.max(1, a - 1)
      rect(x, y-a-2, 1, a*2+5, INK)
      rect(x, y-a-1, 1, a*2+3, pal.bankLip)
      rect(x, y-a, 1, a*2+1, pal.deep)
      rect(x, y-core, 1, core*2+1, pal.blood)
      // Continuous sinuous crimson current following the tributary bend.
      const cOff = Math.round(Math.sin(i/8 + side) * Math.max(0, core - 0.5) * 0.5)
      rect(x, y + cOff, 1, core >= 2 ? 2 : 1, pal.current)
      if (Math.sin(i/11 + side*2) > 0.76) rect(x, y + cOff, 1, 1, pal.glint)
    }
  }
  for (let y = base; y < h; y++) {
    const x = river(y), a = bank(y)+pick(3)
    const core = Math.max(1, a - 2)
    const inner = Math.max(0, a - 2)
    const flow = Math.max(-1, Math.min(1, riverSlope(y) * 0.65))
    // Near-black bank, damp burgundy shelf, deep burgundy edge and rich blood body.
    rect(x-a-3, y, 2*a+7, 1, INK)
    rect(x-a-1, y, 2*a+3, 1, pal.bankLip)
    rect(x-a, y, 2*a+1, 1, pal.deep)
    rect(x-core, y, 2*core+1, 1, pal.blood)
    // Continuous braided crimson currents follow each curve of the river.
    const c1 = Math.round((Math.sin(y/8.5)*0.42 - flow*0.22) * inner)
    rect(x+c1, y, inner >= 3 ? 2 : 1, 1, pal.current)
    if (inner >= 3) {
      const c2 = Math.round((Math.sin(y/11+2.5)*0.58 + flow*0.14) * inner)
      rect(x+c2, y, 1, 1, Math.sin(y/15+1.1) > -0.35 ? pal.current : pal.edge)
    }
    if (inner >= 5) {
      const c3 = Math.round(Math.sin(y/13.5-1.9) * (inner - 1) * 0.72)
      rect(x+c3, y, 1, 1, pal.edge)
    }
    // Sparse narrow pale-red reflections ride the current crest instead of horizontal glitter.
    if (Math.sin(y/6.8+0.5) > 0.72 && Math.sin(y/23) > -0.25) {
      rect(x+c1, y, 1, 1, pal.glint)
    }
    if (y > h*.64 && Math.sin(y/9.2+2.1) > 0.8) {
      const gOff = inner >= 3 ? Math.round((Math.sin(y/11+2.5)*0.58 + flow*0.14) * inner) : c1
      rect(x+gOff, y, 1, 1, pal.glint)
    }
  }
  // Dark ground tufts and shale flecks away from the carved river banks.
  const area = w * (h-base) * (homeH < h ? .56 : 1)
  for (let i = 0; i < area/46; i++) {
    const x = pick(w), y = base+pick(h-base)
    if (Math.abs(x-river(y)) > bank(y)+5) rect(x, y, 1+pick(3), 1, pal.grass[pick(3)]!)
  }
  function pine(x: number, y: number, size: number, depth = 0) {
    if (size < 3) return
    const col = pal.trees[depth]!
    const rim = depth === 2 ? pal.treeRimFar : pal.treeRim
    rect(x, y-size, 1, size, INK)
    if (pick(5) === 0 && size >= 8) {
      // Bare twisted Gothic snag with angular branches.
      for (let i = 2; i < size-2; i += 3) {
        const dir = (i+x)%2 ? 1 : -1
        const reach = 1 + Math.floor(i/4)
        rect(x+(dir > 0 ? 1 : -reach), y-size+i, reach, 1, col)
        rect(x+dir*reach, y-size+i-1, 1, 1, INK)
      }
      return
    }
    for (let i = 0; i < size-1; i++) {
      const tier = i%(size > 11 ? 4 : 3)
      const a = Math.max(0, Math.floor((tier*.8 + i*.44)/3.2))
      rect(x-a, y-size+i, a*2+1, 1, col)
      if (a > 0 && i%4 === 1) rect(x+(x > mid ? -a : a), y-size+i, 1, 1, rim)
    }
  }
  const treeline = sky && homeH < h ? Math.ceil(horizon*.85) : -h
  for (let x = 0; x < w; x += 2) {
    const y = base+5+pick(12)
    pine(x, y, Math.min(7+pick(20), y-treeline))
  }
  // Sharp dark crags frame the outer valley and catch restrained crimson rim light.
  for (const side of [-1, 1]) for (let d = homeW/2+30; d < mid; d += 20+pick(26)) {
    const x = mid + side*d, size = 19 + pick(24), y = base + size + pick(35)
    for (let i = 0; i < size; i++) {
      const a = Math.floor(i*.72) + pick(2), ridge = Math.floor(i*.2) + pick(2)
      rect(x-a, y-size+i, a*2+1, 1, pal.crag)
      rect(x-side*a, y-size+i, side*(a+ridge), 1, i < size*.22+pick(4) ? pal.cragLit : pal.cragShade)
    }
    if (pick(2)) {
      const spireH = 5 + pick(6)
      rect(x, y-size-spireH, 1, spireH, INK)
      rect(x-1, y-size-3, 3, 3, pal.crag)
    }
    for (let i = -size; i < size; i += 4) pine(x+i, y+pick(7), 7+pick(12))
  }
  for (let i = 0; i < area/650; i++) {
    const x = pick(w), y = base+9+pick(h-base), d = 6+pick(12)
    if (Math.abs(x-river(y)) < bank(y)+7) continue
    for (let j = 0; j < 6; j++) pine(x+pick(14), y+pick(5), d-3+pick(10), pick(2))
  }
  // Subdued static mist bands integrate with the animated Weather layer.
  for (let i = 0; i < (homeH < h ? 18 : 8); i++) {
    const my = base + 8 + pick(Math.max(1, h - base - 16))
    const mw = Math.round(w * (0.14 + pick(18) / 100))
    const mx = pick(Math.max(1, w - mw))
    rect(mx, my, mw, 1 + (i % 3 === 0 ? 1 : 0), pal.mist)
  }
  for (let x = 0; x < w; x += 3) pine(x, h+4+pick(8), 16+pick(18), 2)
  for (let y = base; y <= h+10; y += 4) {
    pine(pick(8), y, 12+pick(17), 2)
    pine(w-pick(7), y, 12+pick(17), 2)
  }
}
