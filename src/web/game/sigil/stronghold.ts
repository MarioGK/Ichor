/** Skyline cut from layers of steel. Windows are a separate layer so only light moves. */
import type { CityLight } from "./city.ts"

const path = (fill: string, d: string) => `<path fill="${fill}" d="${d}"/>`
const scene = (body: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 100">${body}</svg>`

export function stronghold(slot: number, stage: number, tone: CityLight, glow = false, cracked = false) {
  const capital = slot < 0
  const kind = capital ? 0 : slot % 5
  const light = tone === "you" ? "#ffcc60" : tone === "run" ? "#ff4056" : "#c9daeb"
  const ink = "#0d111a"
  const silver = "#c4d2e3"
  const steel = "#55647e"
  let lamps = ""
  let body = `<circle cx="${kind % 2 ? 103 : 58}" cy="47" r="35" fill="#364054"/>`
  body += path("#2c3647","M0 75L21 48 27 52 40 31 63 63 108 52 121 34 137 56 144 50 160 73V89H0Z")
  body += path("#727f95","M8 65L21 48 27 52 40 31 35 49 33 44 27 56 21 51ZM106 57L121 34 116 51 120 47 109 63Z")
  body += path("#1a2230","M0 78L19 64 25 70 35 56 59 77 103 69 123 51 131 70 145 60 160 80V92H0Z")
  function tower(x: number, y: number, w: number, roof: number) {
    const l = x - w, r = x + w
    const peak = Math.max(3, y - w * 2 - 4)
    let shape = path(ink, `M${l-2} ${y-2}H${r+2}V89H${l-2}Z`)
    shape += path(steel, `M${l} ${y}H${r}V87H${l}Z`)
    shape += path("#263043", `M${x} ${y}H${r}V87H${x}Z`)
    shape += path(silver, `M${l} ${y}h3V87h-3ZM${l-2} ${y}H${r+2}l-2 3H${l}Z`)
    if (roof === 1) {
      shape += path(silver, `M${l-2} ${y}v-7h5v4h${w-5}v-4h5v4h${w-6}v-4h5v7Z`)
    } else if (roof === 2) {
      shape += path(silver, `M${l-1} ${y}Q${l} ${y-w} ${x} ${peak+4}Q${r} ${y-w} ${r+1} ${y}Z`)
      shape += path("#374962", `M${l+4} ${y}Q${l+4} ${y-w} ${x} ${peak+4}Q${r} ${y-w} ${r+1} ${y}Z`)
    } else {
      shape += path(silver, `M${l-3} ${y}L${x} ${peak} ${r+3} ${y}Z`)
      shape += path("#39475c", `M${l+3} ${y-2}L${x} ${peak} ${r+3} ${y}Z`)
      shape += path(ink, `M${x} ${peak+4}L${r+2} ${y}H${x}Z`)
    }
    for (const a of [x-4,x+2]) {
      const d = `M${a} ${y+17}v-8l2-3 1 3v8Z`
      shape += path(light, d)
      lamps += d
    }
    return shape
  }
  const high = capital || stage >= 3
  if (high) body += tower(51, 45, 6, 0) + tower(107, 40, 6, 0)
  if (kind === 3) body += tower(64, 30, 9, 0) + tower(96, 30, 9, 0)
  else body += tower(80, kind === 1 ? 24 : 34, 13, kind)
  const rise = capital ? 10 : (slot % 4) * 3
  body += tower(39, 59-rise, 8, kind === 4 ? 2 : 0)
  body += tower(121, high ? 46 : 59, 8, kind === 0 ? 1 : 0)
  body += path("#222c3e","M42 72L80 51 118 72V88H42Z")
  body += path(silver,"M39 72L80 48 120 72 80 54Z")
  body += path(ink,"M60 87V68L80 50 100 68V87Z")
  body += path("#8391aa","M60 87V68L80 50 65 70V87ZM98 87V68L80 50 102 68V87Z")
  const gate = "M74 88V74L80 65 86 74V88Z"
  lamps += gate
  body += path(light, gate) + path(ink,"M78 88V75L80 70 82 75V88Z")
  if (stage > 1) body += path("#8997ac","M25 85V72H30V76H36V72H41V76H47V72H52V76H58V85ZM102 85V72H107V76H113V72H118V76H124V72H129V76H135V85Z")
  body += path(ink, "M0 90L19 79 31 83 47 80 70 88H90L117 79 132 83 140 78 160 90V100H0Z")
  body += path(steel,"M13 89L19 79 31 83 47 80 70 88 46 84 34 89 37 85 26 86 20 83ZM99 87L117 79 132 83 140 78 145 84 138 82 132 87 117 83Z")
  body += path("#57637a","M58 99L76 88H84L103 99 83 94 73 94Z")
  if (cracked) body += path(ink,"M87 4L73 35 84 37 72 61 79 59 68 88 88 54 82 55 93 32 83 30Z")
  return scene(glow ? path("#ffe6dc", lamps) : body)
}

/** Nested contours share the same edges at the tile boundary. */
export function contours() {
  let d = ""
  for (let i = 0; i < 9; i++) {
    const a = i * 6
    d += `M${35+a} 0C${35+a} 82 ${178-a} 46 ${178-a} 118S${35+a} 161 ${35+a} 240`
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 240"><path d="${d}" fill="none" stroke="#53627c" stroke-width=".8"/></svg>`
}
