import type { CityTone } from "./cities.ts"

export type Paint = (color: string, path: string) => void
export type Bar = (x: number, y: number, w: number, h: number) => string
export type FortKit = {
  roof: string
  wing: string
  crown: (paint: Paint, bar: Bar, x: number, tip: number, radius: number, color: string, trim: string) => void
  flag: (bar: Bar) => string
  gate: (paint: Paint, trim: string) => void
}

const roofs = ["#b42543", "#844579", "#4f547e", "#a05934", "#416373"] as const

const capitalHeight = (level: number) => 19 + level*2
// Central tower at y=61, with a 17px roof and 8px pole on the 64 × 76 grid.
export const capitalFlagTop = (level: number) => 61 - capitalHeight(level) - 17 - 8

/** One SVG pixel grid for the Atlas and the project list. Only the windows pulse. */
export function pixelFort(slot: number, stage: number, tone: CityTone, glow = false, damaged = false, delivered = 0, kit?: FortKit): string {
  const capital = slot < 0
  const gothic = capital && Boolean(kit)
  const roof = kit?.roof ?? roofs[(slot + 1) % roofs.length]!
  const ink = gothic ? "#10090f" : "#190f21"
  const wallLit = gothic ? "#4b2a3b" : "#60334a"
  const wallShade = gothic ? "#32101c" : "#342036"
  const level = Math.min(capital ? 8 : 5, Math.max(1, stage))
  const rank = Math.min(4, Math.floor(delivered / (capital ? 50 : 20)) - (capital ? 0 : 1))
  const trim = gothic ? (rank >= 1 ? "#bb203b" : "#8c7a84") : (rank >= 1 ? "#ffd878" : "#cc715d")
  const windowLight = gothic ? "#bb203b" : "#ffbd69"
  const pieces: string[] = []
  const paint = (color: string, path: string) => pieces.push(`<path fill="${color}" d="${path}"/>`)
  const bar = (x: number, y: number, w: number, h: number) => `M${x} ${y}h${w}v${h}h-${w}Z`
  const tower = (x: number, y: number, a: number, height: number, color: string, flag = false) => {
    const top = y - height, tip = top - 2 * a - 3
    paint(ink, bar(x-a-1, top, 2*a+3, height+1) + bar(x-a-2, top-2, 2*a+5, 4))
    paint(wallLit, bar(x-a, top, 2*a+1, height))
    paint(wallShade, bar(x, top, a+1, height))
    if (gothic) {
      let courses = ""
      for (let j = top+6; j < y-2; j += 6) courses += bar(x-a, j, 2*a+1, 1)
      if (courses) paint(wallShade, courses)
    }
    paint(trim, bar(x-a, top, 1, height) + bar(x-a-2, top, 2*a+5, 1))
    let lights = "", recesses = "", tiles = "", edge = ""
    for (let j = top+3; j < y-2; j += 6) for (let i = x-a+2; i < x+a; i += 4) {
      recesses += gothic ? bar(i-1, j, 3, 4) + bar(i, j-1, 1, 1) : bar(i-1, j-1, 3, 5)
      lights += bar(i, j, 1, 3)
    }
    paint(ink, recesses)
    paint(windowLight, lights)
    const edgeColor = gothic ? (rank >= 3 ? "#e0d3d8" : "#a8939f") : (rank >= 3 ? "#ffe491" : "#f68562")
    if (kit) kit.crown(paint, bar, x, tip, a, color, edgeColor)
    else {
      for (let j = 0; j <= 2*a+1; j++) {
        const d = Math.floor(j / 2)
        tiles += bar(x-d, tip+j, 2*d+1, 1)
        edge += bar(x-d, tip+j, 1, 1)
      }
      paint(ink, `M${x} ${tip-3}l${a+3} ${a*2+5}h-${a*2+5}Z`)
      paint(color, tiles)
      paint(edgeColor, edge)
    }
    if (rank >= 2) paint(trim, bar(x-a+1, top-4, 2*a-1, 1))
    if (flag) {
      paint(ink, bar(x, tip-8, 1, 10) + (gothic ? bar(x-1, tip-8, 3, 1) : ""))
      const flagRow = (offset: number, y: number, w: number, h: number) =>
        bar(x < 32 ? x+1-offset-w : x+offset, tip+y, w, h)
      paint(tone === "you" ? "#ffce70" : tone === "run" ? "#70c5fa" : "#ed3550",
        kit ? kit.flag(flagRow) : flagRow(1, -8, 5, 5) + flagRow(6, -7, 4, 4) + flagRow(10, -8, 2, 3))
      paint(gothic ? "#ffffff38" : "#ffe3ac", flagRow(1, -8, 4, 1))
    }
  }
  if (glow) {
    paint("#ff903f55", "M25 55h14v11H25Z")
    paint("#fff3a6", "M30 58h5v8h-5Z")
  } else {
    const cottage = (x: number) => {
      paint(ink, bar(x-7, 55, 14, 12) + `M${x} 45l10 12h-20Z` + (gothic ? bar(x, 42, 1, 4) : ""))
      paint(gothic ? wallLit : "#99524e", bar(x-6, 56, 12, 9))
      if (gothic) {
        paint(wallShade, bar(x, 56, 6, 9))
        paint("#710f26", bar(x-6, 63, 12, 2))
      }
      paint(roof, `M${x} 47l8 9h-16Z`)
      if (gothic) paint("#32101c66", `M${x} 47l8 9h-8Z`)
      paint(gothic ? windowLight : "#ffd27b", bar(x-4, 59, 2, 3) + bar(x+2, 59, 2, 3))
      paint(ink, bar(x-1, 59, 2, 6))
    }
    if (!capital && level === 1) {
      // A newly founded city begins as one small watch post on a modest foundation.
      paint(ink, "M20 64h24v6H20zM23 62h18v10H23z")
      paint("#9f5152", "M21 63h22v4H21zM24 61h16v8H24z")
      paint("#54253b", "M22 65h20v2H22zM25 64h14v5H25z")
      tower(32, 66, 5, 6, roof, true)
    } else if (!capital && level === 2) {
      // Early growth widens the yard and adds a flanking dwelling beside the rising keep.
      const flank = slot % 2 ? 1 : -1
      paint(ink, "M13 64h38v7H13zM16 61h32v13H16zM20 74h24v2H20z")
      paint("#9f5152", "M15 62h34v6H15zM18 60h28v11H18z")
      paint("#54253b", "M16 64h32v4H16zM20 63h24v9H20z")
      tower(32, 61, 6, 12 + level*3, roof, true)
      cottage(32 + flank*10)
      tower(32, 66, 5, 6 + level, roof)
    } else {
      paint(ink, "M5 64h54v7H5zM10 61h44v13H10zM18 74h28v2H18z")
      paint(gothic ? "#542235" : "#9f5152", "M7 62h50v6H7zM12 60h40v11H12z")
      if (gothic) paint("#710f26", "M7 62h50v2H7zM12 60h40v2H12z")
      paint(gothic ? "#32101c" : "#54253b", "M8 64h48v4H8zM14 63h36v9H14z")
      // The old watch post becomes a keep, then gains a second ward and a curtain wall.
      const height = capital ? capitalHeight(level) : 12 + level*3
      const flank = slot % 2 ? 1 : -1
      for (const side of [-1,1]) {
        if (level >= (side === flank ? 3 : 4)) tower(32+side*22, 64, 3, height-12, roof)
        if (level >= 3 || (level === 2 && (capital || side === flank))) {
          const rise = capital ? (level >= 6 ? 4 : 0) : (side === flank ? 3 : -2)
          tower(32+side*13, 61, 4, height-8+rise, kit?.wing ?? "#515077", capital ? level >= 7 : level >= 5 && side === flank)
        }
      }
      tower(32, 61, capital ? 7 : 6, height, roof, true)
      for (const side of [-1,1]) {
        const x = 32+side*10
        if (level >= 5 || (level >= 2 && side === -flank)) tower(x, 65, 3, 9+level, roof)
        else cottage(x)
        if (level >= (capital ? 8 : 5)) {
          const wall = side < 0 ? 4 : 41
          paint(ink, bar(wall-1, 56, 21, 13))
          paint(gothic ? wallLit : "#733947", bar(wall, 57, 19, 10))
          if (gothic) {
            paint(wallShade, bar(wall, 63, 19, 4))
            paint("#710f26", bar(wall, 65, 19, 2))
          }
          for (let j = wall; j < wall+19; j += 5) {
            paint(ink, bar(j-1, 53, 5, 5) + bar(j+1, 61, 1, 4) + (gothic ? bar(j+1, 51, 1, 2) : ""))
            paint(trim, bar(j, 54, 3, 3))
          }
          paint(trim, bar(wall, 58, 19, 1))
          if (rank >= 4) tower(wall+9, 66, 3, 9, gothic ? "#710f26" : "#975032")
        }
      }
      tower(32, 66, 5, 6+level, roof)
    }
    paint(ink, "M29 57h7v10h-7z")
    paint(gothic ? "#710f26" : "#ff6c39", "M30 58h5v8h-5z")
    paint(gothic ? "#bb203b" : "#ffd78b", "M31 58h3v8h-3z")
    paint(gothic ? "#8c7a84" : "#ffd78b", "M28 67h9v1h-9zM26 69h13v1H26zM24 71h17v1H24z")
    kit?.gate(paint, trim)
    if (damaged) paint(ink, "M36 28h4l-6 8 4 4-9 10 4-9-3-4Z")
  }
  const view = capital ? "0 0 64 76" : "0 10 64 66"
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${view}" shape-rendering="crispEdges">${pieces.join("")}</svg>`
}
