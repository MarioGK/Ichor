import type { RealmStyle } from "./growth.ts"
import type { Bar, FortKit, Paint } from "./pixel-fort.ts"

// Cities keep the original seeded material library. The Citadel uses Gothic fort-parts.
const materials = {
  original: ["#b7395b", "#795b99", "#49749a", "#ae603c", "#427981", "#a55281"],
  ember: ["#c63f3f", "#a33859", "#c76739", "#b64c6e", "#a7432b", "#98407a"],
  verdant: ["#377762", "#369787", "#437090", "#6c8951", "#518288", "#33815a"],
  frost: ["#668ccc", "#514890", "#5299c7", "#a66cae", "#388b97", "#708598"],
}

export function cityParts(id: string, realm: RealmStyle = "original"): FortKit {
  let seed = 0
  for (const c of id) seed = Math.imul(seed ^ c.codePointAt(0)!, 16777619)
  const choose = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor(seed / 4294967296 * n)
  }
  const palette = materials[realm]
  const roof = choose(palette.length)
  const main = choose(profiles.length), wing = choose(profiles.length), gate = choose(gates.length), flag = choose(banners.length)
  return {
    roof: palette[roof]!, wing: palette[(roof + choose(palette.length - 1) + 1) % palette.length]!,
    crown: (paint, bar, x, y, a, color, trim) => crown(paint, bar, x, y, a, color, trim, a > 5 ? main : wing),
    flag: row => banners[flag]!(row),
    gate: (paint, trim) => paint(trim, gates[gate]!),
  }
}

// A banner is drawn away from the central keep on both sides.
const banners: ((row: Bar) => string)[] = [
  r => r(1,-8,5,5) + r(6,-7,4,4) + r(10,-8,2,3),
  r => r(1,-8,9,5) + r(10,-8,3,1) + r(10,-4,3,1),
  r => r(1,-8,5,5) + r(6,-7,4,3) + r(10,-6,3,1),
  r => r(1,-8,6,4) + r(1,-4,4,3) + r(1,-1,2,1),
]

// Entrances leave the illuminated door and front steps in the same coordinates.
const gates = [
  "M28 57h1v9h-1zM36 57h1v9h-1zM30 55h5v1h-5z",
  "M26 59h2v4h-2zM37 59h2v4h-2zM31 54h3v3h-3z",
  "M28 58v-2h2v-2h5v2h2v2h-1v-1h-2v-2h-3v2h-2v1z",
  "M26 56h13v1H26zM27 57h1v4h-1zM37 57h1v4h-1z",
]

// Width of each roof, sampled from finial to eaves in eighths of a tower radius.
const profiles = [
  [0,1,2,3,4,5,6,7,8], // spire
  [0,0,1,1,2,3,4,6,8], // flared
  [0,1,2,4,6,8,8,7,6], // dome
  [0,1,2,4,7,3,5,7,8], // twin eaves
  [0,1,2,3,3,6,6,8,8], // stepped
  null, // battlements with an exposed flagpole
]

function crown(paint: Paint, bar: Bar, x: number, tip: number, a: number, color: string, trim: string, shape: number) {
  const profile = profiles[shape]
  if (!profile) {
    const y = tip + a
    const width = 2*a + 1
    const notch = Math.floor(a/2)
    const teeth = (pad: number) => [x-a, x-Math.floor(notch/2), x+a-notch]
      .map(left => bar(left-pad, y-pad, notch+1+2*pad, 4+pad)).join("")
    paint("#190f21", bar(x, tip-1, 1, a+6) + bar(x-a-1, y+2, width+2, a+1) + teeth(1))
    paint(color, bar(x-a, y+3, width, a) + teeth(0))
    paint(trim, bar(x-a, y+4, width, 1))
    return
  }
  let outline = bar(x, tip-2, 1, 2), tiles = "", shade = "", edge = ""
  // Merge equal-width scanlines to keep the SVG small on crowded maps.
  const rows = 2*a+2
  const radius = (j: number) => Math.round(profile[Math.round(j * 8 / (rows-1))]! * a / 8)
  for (let j = 0; j < rows;) {
    const d = radius(j), y = tip + j
    let h = 1
    while (j+h < rows && radius(j+h) === d) h++
    outline += bar(x-d-1, y-1, 2*d+3, h+1)
    tiles += bar(x-d, y, 2*d+1, h)
    if (d > 1) shade += bar(x+1, y, d, h)
    edge += bar(x-d, y, 1, h)
    j += h
  }
  paint("#190f21", outline)
  paint(color, tiles)
  paint("#220e344d", shade)
  paint(trim, edge)
}
