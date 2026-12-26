import type { CityTone } from "./cities.ts"

const roofs = ["#b42543", "#844579", "#4f547e", "#a05934", "#416373"] as const

/** One SVG pixel grid for the Atlas and the project list. Only the windows pulse. */
export function pixelFort(slot: number, stage: number, tone: CityTone, glow = false, damaged = false): string {
  const capital = slot < 0
  const roof = roofs[(slot + 1) % roofs.length]!
  const ink = "#190f21"
  const level = Math.min(capital ? 8 : 5, Math.max(0, stage))
  const pieces: string[] = []
  const paint = (color: string, path: string) => pieces.push(`<path fill="${color}" d="${path}"/>`)
  const bar = (x: number, y: number, w: number, h: number) => `M${x} ${y}h${w}v${h}h-${w}Z`
  const tower = (x: number, y: number, a: number, height: number, color: string, flag = false) => {
    const top = y - height, tip = top - 2 * a - 3
    paint(ink, bar(x-a-1, top, 2*a+3, height+1) + bar(x-a-2, top-2, 2*a+5, 4))
    paint("#60334a", bar(x-a, top, 2*a+1, height))
    paint("#342036", bar(x, top, a+1, height))
    paint("#cc715d", bar(x-a, top, 1, height) + bar(x-a-2, top, 2*a+5, 1))
    let lights = "", recesses = "", tiles = "", edge = ""
    for (let j = top+3; j < y-2; j += 6) for (let i = x-a+2; i < x+a; i += 4) {
      recesses += bar(i-1, j-1, 3, 5)
      lights += bar(i, j, 1, 3)
    }
    paint(ink, recesses)
    paint("#ffbd69", lights)
    for (let j = 0; j <= 2*a+1; j++) {
      const d = Math.floor(j / 2)
      tiles += bar(x-d, tip+j, 2*d+1, 1)
      edge += bar(x-d, tip+j, 1, 1)
    }
    paint(ink, `M${x} ${tip-3}l${a+3} ${a*2+5}h-${a*2+5}Z`)
    paint(color, tiles)
    paint("#f68562", edge)
    if (flag) {
      paint(ink, bar(x, tip-8, 1, 10))
      paint(tone === "you" ? "#ffce70" : tone === "run" ? "#70c5fa" : "#ed3550",
        bar(x+1, tip-8, 5, 5) + bar(x+6, tip-7, 4, 4) + bar(x+10, tip-8, 2, 3))
      paint("#ffe3ac", bar(x+1, tip-8, 4, 1))
    }
  }
  if (glow) {
    paint("#ff903f55", "M25 55h14v11H25Z")
    paint("#fff3a6", "M30 58h5v8h-5Z")
  } else {
    paint(ink, "M5 64h54v7H5zM10 61h44v13H10zM18 74h28v2H18z")
    paint("#9f5152", "M7 62h50v6H7zM12 60h40v11H12z")
    paint("#54253b", "M8 64h48v4H8zM14 63h36v9H14z")
    for (const side of [-1,1]) {
      if (capital || level >= 3) tower(32+side*21, 64, 3, 10+level, "#a63845", capital)
      if (capital || level >= 2 || slot % 2 === 1) tower(32+side*13, 61, 4, (capital ? 20 : 12)+level, "#515077")
    }
    tower(32, 61, capital ? 7 : 6, (capital ? 28 : 19)+level, roof, true)
    for (const side of [-1,1]) {
      const x = 32+side*10
      if (capital || (slot+side+1)%3 === 0) tower(x, 65, 3, 9+level, roof)
      else {
        paint(ink, bar(x-7, 55, 14, 12) + `M${x} 45l10 12h-20Z`)
        paint("#99524e", bar(x-6, 56, 12, 9))
        paint(roof, `M${x} 47l8 9h-16Z`)
        paint("#ffd27b", bar(x-4, 59, 2, 3) + bar(x+2, 59, 2, 3))
        paint(ink, bar(x-1, 59, 2, 6))
      }
    }
    tower(32, 66, 5, 8+level, roof)
    paint(ink, "M29 57h7v10h-7z")
    paint("#ff6c39", "M30 58h5v8h-5z")
    paint("#ffd78b", "M31 58h3v8h-3zM28 67h9v1h-9zM26 69h13v1H26zM24 71h17v1H24z")
    if (damaged) paint(ink, "M36 28h4l-6 8 4 4-9 10 4-9-3-4Z")
  }
  const view = capital ? "0 0 64 76" : "0 10 64 66"
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${view}" shape-rendering="crispEdges">${pieces.join("")}</svg>`
}
