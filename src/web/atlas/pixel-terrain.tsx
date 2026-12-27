import { memo, useLayoutEffect, useRef } from "react"
import { riverShape, terrainSize } from "./river-field.ts"
import { SUN_HEIGHT, SUN_RADIUS } from "./sky.ts"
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
  const { w, h, homeW, homeH } = terrainSize(width, height, homeland)
  useLayoutEffect(() => {
    const context = canvas.current?.getContext("2d")
    if (context) paint(context, w, h, seed, realmStyle, sky, homeW, homeH)
  }, [w, h, seed, realmStyle, sky, homeW, homeH])
  return <canvas ref={canvas} className={className} width={w} height={h} data-home-width={homeW} data-home-height={homeH} aria-hidden="true" />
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
  const mid = w/2
  const { horizon, base, river, rows, branches } = riverShape({ w, h, homeW, homeH }, sky)
  const [west, east] = branches
  const contains = (span: { start: number; length: number } | undefined, pixel: number) =>
    !!span && span.length > 0 && pixel >= span.start && pixel < span.start + span.length
  const spanOverlaps = (span: { start: number; length: number } | undefined, from: number, to: number) =>
    !!span && span.length > 0 && to >= span.start && from < span.start + span.length
  const isMainWet = (x: number, y: number) => y >= base && y < h && contains(rows[y], x)
  const isBranchWet = (x: number, y: number) =>
    x >= 0 && x < w && y >= base && y < h && (contains(west?.[x], y) || contains(east?.[x], y))
  const nearWater = (x0: number, x1: number, y0: number, y1: number) => {
    const r0 = Math.max(base, Math.floor(y0)), r1 = Math.min(h - 1, Math.ceil(y1))
    const c0 = Math.max(0, Math.floor(x0)), c1 = Math.min(w - 1, Math.ceil(x1))
    for (let y = r0; y <= r1; y++) {
      if (spanOverlaps(rows[y], c0, c1)) return true
    }
    for (let x = c0; x <= c1; x++) {
      if (spanOverlaps(west?.[x], r0, r1) || spanOverlaps(east?.[x], r0, r1)) return true
    }
    return false
  }
  const hSpan = (x0: number, x1: number, y: number, color: string) => {
    if (y < base || y >= h) return
    const left = Math.max(0, Math.round(x0)), right = Math.min(w, Math.round(x1))
    if (right <= left) return
    g.fillStyle = color
    g.fillRect(left, Math.round(y), right - left, 1)
  }
  const vSpan = (x: number, y0: number, y1: number, color: string) => {
    if (x < 0 || x >= w) return
    const top = Math.max(base, Math.round(y0)), bottom = Math.min(h, Math.round(y1))
    if (bottom <= top) return
    g.fillStyle = color
    g.fillRect(Math.round(x), top, 1, bottom - top)
  }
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
  // Pass 1: Irregular dark recessed banks and damp shelves outside all channels
  // so no bank stripe can ever cross a tributary-to-main join.
  for (const columns of branches) columns.forEach((span, x) => {
    if (!span || span.length <= 0) return
    const end = span.start + span.length
    const topBank = 2 + Math.max(0, Math.round(1 + Math.sin(x / 5.8 + 0.7) * 0.8 + Math.sin(x / 2.9 + 2.1) * 0.5))
    const botBank = 2 + Math.max(0, Math.round(1 + Math.sin(x / 6.4 + 2.5) * 0.8 + Math.sin(x / 3.2 + 0.8) * 0.5))
    const topLip = Math.sin(x / 4.7 + 1.4) > 0.25 ? 2 : 1
    const botLip = Math.sin(x / 5.1 + 3.1) > 0.2 ? 2 : 1
    vSpan(x, span.start - topBank, end + botBank, INK)
    vSpan(x, span.start - topLip, end + botLip, pal.bankLip)
  })
  rows.forEach((span, y) => {
    if (!span || span.length <= 0) return
    const end = span.start + span.length
    const leftBank = 2 + Math.max(0, Math.round(1.6 + Math.sin(y / 6.3 + 0.4) * 1.1 + Math.sin(y / 2.7 + 1.2) * 0.7))
    const rightBank = 2 + Math.max(0, Math.round(1.6 + Math.sin(y / 7.1 + 2.3) * 1.1 + Math.sin(y / 3.1 + 0.5) * 0.7))
    const leftLip = Math.sin(y / 5.4 + 0.9) > 0.1 ? 2 : 1
    const rightLip = Math.sin(y / 5.9 + 2.7) > 0.15 ? 2 : 1
    hSpan(span.start - leftBank, end + rightBank, y, INK)
    hSpan(span.start - leftLip, end + rightLip, y, pal.bankLip)
  })
  // Pass 2: Full wet water base for both channels using shared integer spans.
  for (const columns of branches) columns.forEach((span, x) => {
    if (!span || span.length <= 0) return
    vSpan(x, span.start, span.start + span.length, pal.deep)
  })
  rows.forEach((span, y) => {
    if (!span || span.length <= 0) return
    hSpan(span.start, span.start + span.length, y, pal.deep)
  })
  // Pass 3: Tributary interiors, suppressing recessed rims where they meet the main river.
  for (const columns of branches) columns.forEach((span, x) => {
    if (!span || span.length <= 0) return
    const start = span.start, len = span.length, end = start + len
    const rim = len >= 11 ? 2 : 1
    const topJoin = isMainWet(x, start - 1) || isMainWet(x, start - 2)
    const botJoin = isMainWet(x, end) || isMainWet(x, end + 1)
    const bodyStart = start + (topJoin ? 0 : rim)
    const bodyEnd = end - (botJoin ? 0 : rim)
    const bodyLen = bodyEnd - bodyStart
    if (bodyLen <= 0) return
    vSpan(x, bodyStart, bodyEnd, pal.blood)
    if (len >= 9) {
      if (!topJoin) vSpan(x, bodyStart, Math.min(bodyStart + 1, bodyEnd), pal.edge)
      if (!botJoin && bodyEnd - 1 > bodyStart) vSpan(x, bodyEnd - 1, bodyEnd, pal.edge)
    }
    const midY = bodyStart + (bodyLen - 1) / 2
    const half = (bodyLen - 1) / 2
    const cw = bodyLen >= 7 ? 2 : 1
    const crestRaw = Math.round(midY + Math.sin(x / 8.5) * half * 0.45)
    const crest = Math.max(bodyStart, Math.min(bodyEnd - cw, crestRaw))
    vSpan(x, crest, crest + cw, pal.current)
    if (bodyLen >= 8) {
      const braidRaw = Math.round(midY + Math.sin(x / 11 + 2.2) * half * 0.65)
      const braid = Math.max(bodyStart, Math.min(bodyEnd - 1, braidRaw))
      vSpan(x, braid, braid + 1, Math.sin(x / 14 + 0.8) > -0.2 ? pal.current : pal.edge)
    }
    if (Math.sin(x / 11.5) > 0.78) vSpan(x, crest, crest + 1, pal.glint)
  })
  // Pass 4: Main river interior, depth steps, continuous braided currents and confluence blend.
  rows.forEach((span, y) => {
    if (!span || span.length <= 0) return
    const start = span.start, len = span.length, end = start + len
    const slope = (river(y + 1) - river(y - 1)) / 2
    const flow = Math.max(-1, Math.min(1, slope * 0.65))
    const leftJoin = isBranchWet(start - 1, y) || isBranchWet(start - 2, y)
    const rightJoin = isBranchWet(end, y) || isBranchWet(end + 1, y)
    const maxRim = len >= 18 ? 3 : len >= 10 ? 2 : 1
    const leftRim = leftJoin ? 0 : Math.min(maxRim, Math.max(1, Math.round(1 + (len >= 12 ? 0.6 : 0) + Math.sin(y / 5.7 + 0.3) * 0.65)))
    const rightRim = rightJoin ? 0 : Math.min(maxRim, Math.max(1, Math.round(1 + (len >= 12 ? 0.6 : 0) + Math.sin(y / 6.1 + 2.1) * 0.65)))
    const bodyStart = Math.min(end, start + leftRim)
    const bodyEnd = Math.max(bodyStart, end - rightRim)
    const bodyLen = bodyEnd - bodyStart
    if (bodyLen <= 0) return
    hSpan(bodyStart, bodyEnd, y, pal.blood)
    // Transitional edge shelves inside non-joining recessed rims for deeper water gradation.
    if (len >= 10) {
      const shelf = len >= 24 ? 2 : 1
      if (!leftJoin) hSpan(bodyStart, Math.min(bodyStart + shelf, bodyEnd), y, pal.edge)
      if (!rightJoin) hSpan(Math.max(bodyEnd - shelf, bodyStart), bodyEnd, y, pal.edge)
    }
    const bodyCenter = bodyStart + (bodyLen - 1) / 2
    const halfBody = (bodyLen - 1) / 2
    // Connected crimson current ribbons following local bend direction.
    const c1w = len >= 32 ? 3 : len >= 12 ? 2 : 1
    const c1Raw = Math.round(bodyCenter + (Math.sin(y / 9.2) * 0.30 - flow * 0.24) * halfBody)
    const c1 = Math.max(bodyStart, Math.min(bodyEnd - c1w, c1Raw))
    hSpan(c1, c1 + c1w, y, pal.current)
    let c2 = c1
    if (bodyLen >= 8) {
      const c2w = len >= 28 ? 2 : 1
      const c2Raw = Math.round(bodyCenter + (Math.sin(y / 12.5 + 2.4) * 0.52 + flow * 0.16) * halfBody)
      c2 = Math.max(bodyStart, Math.min(bodyEnd - c2w, c2Raw))
      hSpan(c2, c2 + c2w, y, Math.sin(y / 15 + 1.1) > -0.35 ? pal.current : pal.edge)
    }
    if (bodyLen >= 12) {
      const c3Raw = Math.round(bodyCenter + (Math.sin(y / 15.0 - 1.8) * 0.70 - flow * 0.10) * halfBody)
      const c3 = Math.max(bodyStart, Math.min(bodyEnd - 1, c3Raw))
      hSpan(c3, c3 + 1, y, pal.edge)
    }
    if (bodyLen >= 22) {
      const c4Raw = Math.round(bodyCenter + (Math.sin(y / 10.7 + 4.1) * 0.64 + flow * 0.12) * halfBody)
      const c4 = Math.max(bodyStart, Math.min(bodyEnd - 1, c4Raw))
      hSpan(c4, c4 + 1, y, Math.sin(y / 17 + 0.4) > 0.2 ? pal.current : pal.edge)
    }
    // Bridge tributary mouths smoothly into the main crimson body.
    if (leftJoin) hSpan(start, Math.min(start + 2, bodyEnd), y, pal.edge)
    if (rightJoin) hSpan(Math.max(end - 2, bodyStart), end, y, pal.edge)
    // Sparse restrained reflections ride the current crests.
    if (Math.sin(y / 7.2 + 0.5) > 0.78 && Math.sin(y / 23) > -0.25) {
      hSpan(c1, c1 + 1, y, pal.glint)
    }
    if (y > h * 0.6 && Math.sin(y / 9.8 + 2.1) > 0.84) {
      hSpan(c2, c2 + 1, y, pal.glint)
    }
  })
  // Dark ground tufts and shale flecks away from both channels and their banks.
  const area = w * (h-base) * (homeH < h ? .56 : 1)
  for (let i = 0; i < area/46; i++) {
    const x = pick(w), y = base+pick(h-base), gw = 1+pick(3)
    if (!nearWater(x - 4, x + gw + 3, y - 3, y + 3)) rect(x, y, gw, 1, pal.grass[pick(3)]!)
  }
  function pine(x: number, y: number, size: number, depth = 0) {
    if (size < 3) return
    // Choose the tree before checking the bend so the rest of the forest stays put.
    const snag = pick(5) === 0 && size >= 8
    const halfWidth = Math.ceil(size/4)
    if (nearWater(x - halfWidth - 1, x + halfWidth + 1, y - size, y + 1)) return
    const col = pal.trees[depth]!
    const rim = depth === 2 ? pal.treeRimFar : pal.treeRim
    rect(x, y-size, 1, size, INK)
    if (snag) {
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
    if (nearWater(x - size, x + size, y - size - 10, y)) continue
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
    if (nearWater(x - 4, x + 4, y - 4, y + 4)) continue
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
