import { dress } from "./wardrobe.ts"
import { sculptPlanes } from "./render.ts"
import type { BeingOptions, BeingSpec, BeingState, Sculpt } from "./types.ts"

const side = 128
const cache = new WeakMap<Sculpt, Map<string, string>>()
let sample: CanvasRenderingContext2D | null | undefined
let output: CanvasRenderingContext2D | null | undefined

function canvas(width: number, read: boolean) {
  const el = document.createElement("canvas")
  el.width = width
  el.height = side
  return el.getContext("2d", { willReadFrequently: read })
}

// Each metal has a cut edge, shadow, base, reflection, rim and point light.
const iron = [0x0d0e17, 0x1d1f2e, 0x343849, 0x525871, 0x8792ab, 0xbdc8db]
const steel = [0x1d1f2e, 0x343849, 0x60687e, 0x8792ab, 0xbdc8db, 0xf3f3ef]
const ivory = [0x343849, 0x656d85, 0xaab7ca, 0xd7dfea, 0xf3f3ef, 0xfff8eb]
const crimson = [0x370e18, 0x581217, 0x92151b, 0xc51c21, 0xf03228, 0xff7960]
const ember = [0x581217, 0x92151b, 0xc51c21, 0xf03228, 0xff7960, 0xffce9f]

// The original masks keep their individual growth paths and eye poses. Sample
// all seven planes in one read, leaving room below the chin for the clasp.
function mask(spec: BeingSpec, sc: Sculpt, level: number, state: BeingState) {
  const key = `${level}-${state}`
  const forms = cache.get(sc) ?? new Map<string, string>()
  const hit = forms.get(key)
  if (hit) return hit
  if (typeof Path2D === "undefined") return
  if (sample === undefined) sample = canvas(side * 7, true)
  if (output === undefined) output = canvas(side, false)
  const ctx = sample
  if (!ctx || !output) return

  const stride = side * 7
  ctx.resetTransform()
  ctx.clearRect(0, 0, stride, side)
  sculptPlanes(sc, level, state).forEach((d, plane) => {
    if (!d) return
    ctx.setTransform(1.75, 0, 0, 1.75, plane * side + 8, 0)
    ctx.fill(new Path2D(d))
  })
  const planes = ctx.getImageData(0, 0, stride, side).data
  const cells = new Uint8Array(side * side)
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      for (let i = 6; i >= 0; i--) {
        if (planes[(y * stride + i * side + x) * 4 + 3]! < (i >= 4 ? 86 : 128)) continue
        cells[y * side + x] = i + 1
        break
      }
    }
  }

  // Shade the original cells, so a bevel never propagates into the next
  // pixel. The reflected band crosses the brow, then breaks at each facet.
  const hot = state === "fighting" || spec.finish === "crimson"
  const won = state === "won"
  const rest = state === "resting"
  const paints = [iron, hot ? crimson : iron, hot ? ember : won ? ivory : steel, ivory, rest ? crimson : ember]
  const image = output.createImageData(side, side)
  const rgba = image.data
  for (let i = 0; i < cells.length; i++) {
    const ink = cells[i]!
    let rgb = 0x0d0e17
    if (!ink) {
      if (!cells[i - 1] && !cells[i + 1] && !cells[i - side] && !cells[i + side]) continue
    } else if (ink <= 4) {
      const x = i % side
      const y = Math.floor(i / side)
      const band = (x + (y >> 1) + ink * 13) % 50
      let shade = band < 5 ? 4 : band < 18 || band === 21 ? 3 : band > 43 ? 1 : 2
      if (ink !== cells[i - side] || ink !== cells[i - 1]) shade = 5
      else if (ink !== cells[i + side] || ink !== cells[i + 1]) shade = 0
      else if (ink !== cells[i - 2 * side] || ink !== cells[i - 3]) shade = 4
      else if (ink !== cells[i + 4 * side] || ink !== cells[i + 3]) shade = 1
      else if (y > 68 && x > 64 && shade > 1) shade--
      rgb = paints[ink]![shade]!
    } else if (ink === 6) {
      rgb = rest ? 0x8a3332 : won ? 0xfff8eb : cells[i - 2 * side] === 6 ? 0xff3828 : 0xff9970
    } else if (ink === 7) {
      rgb = rest ? 0xc0acaa : 0xfff8eb
    }
    rgba[i * 4] = rgb >> 16
    rgba[i * 4 + 1] = rgb >> 8 & 255
    rgba[i * 4 + 2] = rgb & 255
    rgba[i * 4 + 3] = 255
  }
  output.putImageData(image, 0, 0)
  const portrait = output.canvas.toDataURL()
  forms.set(key, portrait)
  cache.set(sc, forms)
  return portrait
}

/** Native faces and forged masks share one wardrobe. No network requests, no
 * wearer strings in the image and no raster work when only the size changes. */
export function pixelBeing(spec: BeingSpec, sc: Sculpt, index: number, level: number, state: BeingState, options: BeingOptions, seed: number) {
  if (index < 0 || options.theme?.startsWith("mono") || typeof document === "undefined") return
  const form = level >= 20 ? 20 : level >= 10 ? 10 : level >= 5 ? 5 : 1
  const unlit = options.theme === "unlit"
  const pose = unlit ? "resting" : state
  const face = sc.portrait?.startsWith("data:image/png;base64,") ? sc.portrait : mask(spec, sc, form, pose)
  if (!face) return
  const { back, front } = dress(spec.role, seed, form, pose)
  const size = options.size ? ` width="${options.size}" height="${options.size}"` : ""
  const title = options.title ? `<title>${options.title.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</title>` : ""
  const shade = unlit ? ' style="filter:grayscale(1)" opacity=".46"' : pose === "resting" ? ' opacity=".72"' : ""
  // Downsample small rows so a one-pixel eye is not dropped. At dossier size
  // keep the original pixels, even when the page enlarges them to 240px.
  const sampling = options.size && options.size < side ? "" : ' image-rendering="pixelated"'
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" shape-rendering="crispEdges"${sampling}${size} data-being="${spec.id}" data-lv="${level}" data-state="${state}">${title}<g${shade}>${back}<image width="128" height="128" href="${face}"/>${front}</g></svg>`
}
