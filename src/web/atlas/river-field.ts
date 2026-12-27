import { HORIZON } from "./sky.ts"
import type { territory } from "./territory.ts"

type Size = { width: number; height: number }

export function terrainSize(width: number, height: number, homeland?: Size) {
  const step = Math.max((homeland?.width ?? width) < 600 ? 1.6 : 2, width / (homeland ? 1080 : 680), height / (homeland ? 860 : 510))
  const w = Math.round(width / step), h = Math.round(height / step)
  const homeW = homeland ? Math.round(homeland.width / step) : w
  const homeH = homeland ? Math.round(homeland.height / step) : h
  return { w, h, homeW, homeH }
}

type Span = { start: number; length: number }

// Interpolate fixed, unrelated samples so reaches widen and turn at different scales.
function drift(t: number, seed: number) {
  const i = Math.floor(t), f = t-i
  const value = (n: number) => {
    const v = Math.sin(n*127.1 + seed*311.7)*43758.5453
    return 2*(v-Math.floor(v))-1
  }
  const a = value(i)
  return a + (value(i+1)-a)*f*f*(3-2*f)
}

/** Horizontal channel and vertical tributary spans use an exclusive far edge. */
export function riverShape({ w, h, homeW, homeH }: ReturnType<typeof terrainSize>, sky: boolean) {
  const horizon = Math.round(homeH * HORIZON), base = sky ? horizon + 7 : 0
  const reach = Math.max(30, homeW*.11)
  const river = (y: number) => {
    const t = (y-homeH*.42)/reach
    return w/2 + homeW*(.102*Math.sin(t + .65*drift(t/2,1)) + .037*drift(t/1.2,2))
  }
  const rows: Span[] = []
  for (let y = base; y < h; y++) {
    const center = river(y)
    const radius = 16 + 17*y/h + 3*drift(y/39,3) + 1.5*drift(y/15,4)
    const shore = (seed: number) => radius + 2*drift(y/12,seed) + drift(y/4,seed+1)
    const start = Math.round(center-shore(5))
    rows[y] = { start, length: Math.round(center+shore(7))+1-start }
  }
  const bank = (y: number) => {
    const span = rows[Math.round(y)]
    if (!span) return 0
    const center = river(y)
    return Math.ceil(Math.max(center-span.start, span.start+span.length-center))
  }
  const branches = [-1, 1].map(side => {
    const columns: Span[] = []
    if (homeH >= h) return columns
    const join = Math.min(h-1, Math.round(homeH + (h-homeH)*(side < 0 ? .35 : .75)))
    const mouth = Math.round(river(join))
    const seed = side < 0 ? 10 : 20
    for (let x = mouth; x >= 0 && x < w; x += side) {
      const i = Math.abs(x-mouth)
      const bend = 13*drift(i/42,seed) + 5*drift(i/17,seed+1)
      const y = join - i*.42 + Math.min(1,i/42)*bend
      if (y < base+14) break
      const radius = 8 + 3*Math.exp(-i/40) + 2*drift(i/26,seed+2)
      const start = Math.max(base, Math.round(y-radius-2*drift(i/9,seed+3)))
      const end = Math.min(h, Math.round(y+radius+2*drift(i/7,seed+4))+1)
      columns[x] = { start, length: end-start }
    }
    return columns
  })
  return { horizon, base, river, bank, rows, branches }
}

function contains(span: Span | undefined, pixel: number) {
  return !!span && pixel >= span.start && pixel < span.start + span.length
}

/** Full territory CSS coordinates, before camera translation and zoom. */
export function riverField(land: ReturnType<typeof territory>, sky: boolean): (x: number, y: number) => boolean {
  return riverMap(land, sky).wet
}

export function riverMap(land: ReturnType<typeof territory>, sky: boolean) {
  const size = terrainSize(land.width, land.height, land.homeland)
  const { rows, branches: [west, east] } = riverShape(size, sky)
  function wet(x: number, y: number) {
    if (x < 0 || y < 0 || x >= land.width || y >= land.height) return false
    const col = Math.floor(x * size.w / land.width), row = Math.floor(y * size.h / land.height)
    return contains(rows[row], col) || contains(west![col], row) || contains(east![col], row)
  }

  // Compare the dry pixels beside a run. Opposite banks stay opposite
  // even when their local slopes turn through more than ninety degrees.
  function across(ax: number, ay: number, bx: number, by: number) {
    const x = Math.floor(ax*size.w/land.width), y = Math.floor(ay*size.h/land.height)
    const u = Math.floor(bx*size.w/land.width), v = Math.floor(by*size.h/land.height)
    function opposite(a: Span | undefined, p: number, b: Span | undefined, q: number) {
      return !!a && !!b && (p < a.start) !== (q < b.start)
    }
    return opposite(rows[y],x,rows[v],u) || opposite(west![x],y,west![u],v) || opposite(east![x],y,east![u],v)
  }
  return { wet, across }
}
