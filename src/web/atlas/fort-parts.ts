import type { RealmStyle } from "./growth.ts"
import type { Bar, FortKit, Paint } from "./pixel-fort.ts"

// The map owns the Victorian Gothic material library. Gate and menu previews use the base fort.
const materials = {
  original: ["#710f26", "#5b2d56", "#3d4666", "#8c1d38", "#354f5e", "#6d2948"],
  ember: ["#9e1c2f", "#7a142d", "#82312a", "#bb203b", "#6e2624", "#70244a"],
  verdant: ["#2a584e", "#2b6b64", "#324c5c", "#476042", "#385b63", "#265c44"],
  frost: ["#4f6894", "#3e3769", "#3d6d8c", "#6c4b7d", "#2f5f70", "#556478"],
}

// Cities keep the original seeded material library. The Citadel uses Gothic fort-parts.
const cityMaterials = {
  original: ["#b7395b", "#795b99", "#49749a", "#ae603c", "#427981", "#a55281"],
  ember: ["#c63f3f", "#a33859", "#c76739", "#b64c6e", "#a7432b", "#98407a"],
  verdant: ["#377762", "#369787", "#437090", "#6c8951", "#518288", "#33815a"],
  frost: ["#668ccc", "#514890", "#5299c7", "#a66cae", "#388b97", "#708598"],
}

// Entrances leave the illuminated door and front steps in the same coordinates.
const cityGates = [
  "M28 57h1v9h-1zM36 57h1v9h-1zM30 55h5v1h-5z",
  "M26 59h2v4h-2zM37 59h2v4h-2zM31 54h3v3h-3z",
  "M28 58v-2h2v-2h5v2h2v2h-1v-1h-2v-2h-3v2h-2v1z",
  "M26 56h13v1H26zM27 57h1v4h-1zM37 57h1v4h-1z",
]

// Width of each roof, sampled from finial to eaves in eighths of a tower radius.
const cityProfiles = [
  [0,1,2,3,4,5,6,7,8], // spire
  [0,0,1,1,2,3,4,6,8], // flared
  [0,1,2,4,6,8,8,7,6], // dome
  [0,1,2,4,7,3,5,7,8], // twin eaves
  [0,1,2,3,3,6,6,8,8], // stepped
  null, // battlements with an exposed flagpole
]

export const cityParts = (id: string, realm: RealmStyle = "original") => parts(id, realm, false)
export const fortParts = (id: string, realm: RealmStyle = "original") => parts(id, realm, true)

function parts(id: string, realm: RealmStyle, gothic: boolean): FortKit {
  let seed = 0
  for (const c of id) seed = Math.imul(seed ^ c.codePointAt(0)!, 16777619)
  const choose = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor(seed / 4294967296 * n)
  }
  const palette = (gothic ? materials : cityMaterials)[realm]
  const roof = choose(palette.length)
  const shapes = gothic ? profiles : cityProfiles
  const main = choose(shapes.length), wing = choose(shapes.length)
  const gate = choose(gothic ? gates.length : cityGates.length), flag = choose(banners.length)
  return {
    roof: palette[roof]!, wing: palette[(roof + choose(palette.length - 1) + 1) % palette.length]!,
    crown: (paint, bar, x, y, a, color, trim) => crown(paint, bar, x, y, a, color, trim, a > 5 ? main : wing, gothic),
    flag: row => banners[flag]!(row),
    gate: (paint, trim) => {
      if (!gothic) return paint(trim, cityGates[gate]!)
      const entry = gates[gate]!
      paint("#10090f", entry.iron)
      paint(trim, entry.trim)
    },
  }
}

// A banner is drawn away from the central keep on both sides.
const banners: ((row: Bar) => string)[] = [
  r => r(1,-8,5,5) + r(6,-7,4,4) + r(10,-8,2,3),
  r => r(1,-8,9,5) + r(10,-8,3,1) + r(10,-4,3,1),
  r => r(1,-8,5,5) + r(6,-7,4,3) + r(10,-6,3,1),
  r => r(1,-8,6,4) + r(1,-4,4,3) + r(1,-1,2,1),
]

// Wrought-iron Victorian entrances leave the illuminated door and front steps in the same coordinates.
const gates: { iron: string; trim: string }[] = [
  {
    iron: "M27 54h1v12h-1zM28 56h1v10h-1zM36 56h1v10h-1zM37 54h1v12h-1zM27 53h1v1h-1zM37 53h1v1h-1zM30 55h5v1h-5zM32 53h1v2h-1z",
    trim: "M28 56h1v1h-1zM36 56h1v1h-1zM31 54h3v1h-3zM28 61h1v1h-1zM36 61h1v1h-1z",
  },
  {
    iron: "M26 59h2v5h-2zM37 59h2v5h-2zM28 57h2v1h-2zM35 57h2v1h-2zM30 55h5v1h-5zM31 54h3v1h-3zM32 52h1v2h-1z",
    trim: "M27 58h1v1h-1zM37 58h1v1h-1zM31 54h3v2h-3z",
  },
  {
    iron: "M26 55h1v10h-1zM38 55h1v10h-1zM26 57h13v1H26zM26 60h3v1h-3zM36 60h3v1h-3zM28 53h1v4h-1zM30 53h1v3h-1zM32 52h1v4h-1zM34 53h1v3h-1zM36 53h1v4h-1z",
    trim: "M26 54h1v1h-1zM38 54h1v1h-1zM29 56h7v1h-7z",
  },
  {
    iron: "M25 57h4v1h-4zM36 57h4v1h-4zM25 58h1v2h-1zM39 58h1v2h-1zM28 56h1v10h-1zM36 56h1v10h-1zM29 55h7v1h-7zM30 54h5v1h-5zM32 52h1v2h-1z",
    trim: "M27 55h1v1h-1zM37 55h1v1h-1zM31 54h3v1h-3zM26 59h1v1h-1zM38 59h1v1h-1z",
  },
]

// Width of each steep Gothic roof, sampled from finial to eaves in eighths of a tower radius.
const profiles = [
  [0,0,1,2,3,4,5,6,8], // needle spire
  [0,0,1,1,2,3,4,6,8], // flared spire
  [0,1,2,3,5,6,8,8,7], // Gothic belfry dome
  [0,0,1,2,4,3,5,7,8], // twin-eave mansard
  [0,1,1,3,3,5,5,8,8], // stepped cathedral spire
  null, // spiked wrought-iron battlements with an exposed finial
]

function crown(paint: Paint, bar: Bar, x: number, tip: number, a: number, color: string, trim: string, shape: number, gothic: boolean) {
  const profile = (gothic ? profiles : cityProfiles)[shape]
  const ink = gothic ? "#10090f" : "#190f21"
  if (!profile) {
    const y = tip + a
    const width = 2*a + 1
    const notch = Math.floor(a/2)
    const centers = [x-a, x-Math.floor(notch/2), x+a-notch]
    const teeth = (pad: number) => centers
      .map(left => bar(left-pad, y-pad, notch+1+2*pad, 4+pad)).join("")
    const pole = gothic ? bar(x, tip-3, 1, a+8) + (a >= 4 ? bar(x-1, tip-1, 3, 1) : "") : bar(x, tip-1, 1, a+6)
    const spikes = gothic ? centers.map(left => bar(left + Math.floor(notch/2), y-2, 1, 2)).join("") : ""
    paint(ink, pole + bar(x-a-1, y+2, width+2, a+1) + teeth(1) + spikes)
    paint(color, bar(x-a, y+3, width, a) + teeth(0))
    if (gothic) paint("#32101c88", bar(x+1, y+3, a, a))
    paint(trim, bar(x-a, y+4, width, 1))
    return
  }
  let outline = gothic ? bar(x, tip-4, 1, 4) + (a >= 4 ? bar(x-1, tip-2, 3, 1) : "") : bar(x, tip-2, 1, 2)
  let tiles = "", shade = "", edge = ""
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
  // Sharp overhanging Victorian eaves on the final row.
  if (gothic) {
    const eave = radius(rows - 1), eaveY = tip + rows - 1
    outline += bar(x-eave-2, eaveY, 1, 1) + bar(x+eave+2, eaveY, 1, 1)
  }
  paint(ink, outline)
  paint(color, tiles)
  paint(gothic ? "#32101c88" : "#220e344d", shade)
  paint(trim, edge)
}
