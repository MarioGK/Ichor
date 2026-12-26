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

/** One horizontal water span per row and one vertical span per tributary
 * per column. Round origin and extent separately, just like fillRect. */
export function riverShape({ w, h, homeW, homeH }: ReturnType<typeof terrainSize>, sky: boolean) {
  const horizon = Math.round(homeH * HORIZON), base = sky ? horizon + 7 : 0
  const river = (y: number) => w/2 + Math.sin((y-homeH*.42)/23)*homeW*.08 + Math.sin(y/14)*homeW*.045
  const bank = (y: number) => Math.round(4+10*y/h+4*Math.sin(y/11))
  const rows: Span[] = []
  for (let y = base; y < h; y++) {
    const radius = bank(y) + 2
    rows[y] = { start: Math.round(river(y)) - radius, length: 2*radius + 1 }
  }
  const branches = [-1, 1].map(side => {
    const columns: Span[] = []
    if (homeH >= h) return columns
    const join = Math.round(homeH + (h-homeH)*(side < 0 ? .35 : .75))
    const end = river(join)
    for (let i = 0; i < w; i++) {
      const x = end + side*i, y = join - i*.42 + Math.sin(i/21)*12 + Math.sin(i/6)*2
      if (y < base + 10 || x < 0 || x >= w) break
      const radius = 4 + Math.sin(i/12)*2
      columns[Math.round(x)] = { start: Math.round(y-radius), length: Math.round(2*radius+1) }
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
  const size = terrainSize(land.width, land.height, land.homeland)
  const { rows, branches: [west, east] } = riverShape(size, sky)
  return (x, y) => {
    if (x < 0 || y < 0 || x >= land.width || y >= land.height) return false
    const col = Math.floor(x * size.w / land.width), row = Math.floor(y * size.h / land.height)
    return contains(rows[row], col) || contains(west![col], row) || contains(east![col], row)
  }
}
