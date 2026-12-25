/** Decides whether a workspace logo needs a quiet plate behind it on a given ground. */
import { useSyncExternalStore } from "react"

export type RGB = readonly [number, number, number]
export type PlateKind = "none" | "light" | "dark"
export type Theme = "dark" | "light"
export type Surface = "ground" | "plate" | "raise" | "dark" | "light"

/** Theme grounds matching the CSS tokens in style.css. */
export const GROUNDS: Record<Theme, Record<"ground" | "plate" | "raise", RGB>> = {
  dark: {
    ground: [0, 0, 0],
    plate: [10, 11, 14],
    raise: [20, 22, 27],
  },
  light: {
    ground: [255, 255, 255],
    plate: [245, 246, 248],
    raise: [234, 236, 241],
  },
}

const LIGHT_PLATE: RGB = [238, 240, 244]
const DARK_PLATE: RGB = [24, 27, 34]

const ALPHA_MIN = 24
const OPAQUE_ALPHA = 230
const CONTRAST_MIN = 2.0
const EDGE_CONTRAST_MIN = 1.6
const MIN_STANDING_FRAC = 0.4
const SAMPLE_SIZE = 32

function srgb(channel: number): number {
  const s = Math.max(0, Math.min(255, channel)) / 255
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}

/** WCAG relative luminance in [0, 1]. */
export function luminance(rgb: RGB): number {
  return 0.2126 * srgb(rgb[0]) + 0.7152 * srgb(rgb[1]) + 0.0722 * srgb(rgb[2])
}

/** WCAG contrast ratio in [1, 21]. */
export function contrast(l1: number, l2: number): number {
  const hi = Math.max(l1, l2)
  const lo = Math.min(l1, l2)
  return (hi + 0.05) / (lo + 0.05)
}

/** Which plate tone contrasts with `ground`: light behind a dark logo on dark, dark behind a light logo on light. */
export function plateFor(ground: RGB): "light" | "dark" {
  return luminance(ground) < 0.5 ? "light" : "dark"
}

export function resolveGround(theme: Theme, surface: Surface = "ground"): RGB {
  if (surface === "dark") return GROUNDS.dark.plate
  if (surface === "light") return GROUNDS.light.plate
  return GROUNDS[theme][surface]
}

function composite(r: number, g: number, b: number, a: number, bg: RGB): RGB {
  const inv = 1 - a
  return [r * a + bg[0] * inv, g * a + bg[1] * inv, b * a + bg[2] * inv]
}

/**
 * Pure plate decision from RGBA pixels and ground RGB.
 * - Opaque pictures that fill their square need no plate unless their outer edge vanishes into the ground.
 * - Transparent-background logos get a plate when too few visible pixels stand out from the ground,
 *   provided the contrasting plate actually improves readability.
 * - Empty or unmeasurable inputs fall back to the contrasting plate for the ground.
 */
export function needsPlate(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  ground: RGB,
): PlateKind {
  const fallback = plateFor(ground)
  const total = width * height
  if (!Number.isFinite(total) || total <= 0 || pixels.length < total * 4) return fallback

  const lg = luminance(ground)
  const plateRgb = fallback === "light" ? LIGHT_PLATE : DARK_PLATE
  const lp = luminance(plateRgb)

  let opaqueCount = 0
  let edgeTotal = 0
  let edgeOpaque = 0
  let edgeStanding = 0
  let visibleWeight = 0
  let standingWeight = 0
  let plateStandingWeight = 0
  let groundContrastSum = 0
  let plateContrastSum = 0

  for (let y = 0; y < height; y++) {
    const onYEdge = y === 0 || y === height - 1
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      const r = pixels[i]!
      const g = pixels[i + 1]!
      const b = pixels[i + 2]!
      const a = pixels[i + 3]!
      const onEdge = onYEdge || x === 0 || x === width - 1

      if (onEdge) edgeTotal++
      if (a >= OPAQUE_ALPHA) {
        opaqueCount++
        if (onEdge) {
          edgeOpaque++
          const w = a / 255
          const cr = contrast(luminance(composite(r, g, b, w, ground)), lg)
          if (cr >= EDGE_CONTRAST_MIN) edgeStanding++
        }
      }

      if (a < ALPHA_MIN) continue
      const w = a / 255
      const crGround = contrast(luminance(composite(r, g, b, w, ground)), lg)
      const crPlate = contrast(luminance(composite(r, g, b, w, plateRgb)), lp)
      visibleWeight += w
      groundContrastSum += crGround * w
      plateContrastSum += crPlate * w
      if (crGround >= CONTRAST_MIN) standingWeight += w
      if (crPlate >= CONTRAST_MIN) plateStandingWeight += w
    }
  }

  if (visibleWeight < 0.5) return fallback

  const fillsSquare = opaqueCount / total >= 0.85 && edgeTotal > 0 && edgeOpaque / edgeTotal >= 0.5
  if (fillsSquare) {
    return edgeOpaque > 0 && edgeStanding / edgeOpaque >= 0.5 ? "none" : fallback
  }

  if (standingWeight / visibleWeight >= MIN_STANDING_FRAC) return "none"
  if (plateStandingWeight > standingWeight || plateContrastSum > groundContrastSum) return fallback
  return "none"
}

// --- Browser theme tracking and cached image measurement ---

const plateCache = new Map<string, PlateKind>()
let sampleCanvas: HTMLCanvasElement | undefined

export function cacheKey(logoId: string, ground: RGB): string {
  return `${logoId}:${ground[0]},${ground[1]},${ground[2]}`
}

export function cachedPlate(logoId: string, ground: RGB): PlateKind | undefined {
  return plateCache.get(cacheKey(logoId, ground))
}

/** Draws a loaded <img> onto a 32×32 canvas and decides + caches whether it needs a plate on `ground`. */
export function measureLogoPlate(logoId: string, img: HTMLImageElement, ground: RGB): PlateKind {
  const key = cacheKey(logoId, ground)
  const hit = plateCache.get(key)
  if (hit) return hit

  const fallback = plateFor(ground)
  let result: PlateKind = fallback
  try {
    if (typeof document !== "undefined" && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      sampleCanvas ??= document.createElement("canvas")
      sampleCanvas.width = SAMPLE_SIZE
      sampleCanvas.height = SAMPLE_SIZE
      const ctx = sampleCanvas.getContext("2d", { willReadFrequently: true })
      if (ctx) {
        ctx.clearRect(0, 0, SAMPLE_SIZE, SAMPLE_SIZE)
        const scale = Math.min(SAMPLE_SIZE / img.naturalWidth, SAMPLE_SIZE / img.naturalHeight)
        const dw = Math.max(1, Math.round(img.naturalWidth * scale))
        const dh = Math.max(1, Math.round(img.naturalHeight * scale))
        const dx = Math.floor((SAMPLE_SIZE - dw) / 2)
        const dy = Math.floor((SAMPLE_SIZE - dh) / 2)
        ctx.drawImage(img, dx, dy, dw, dh)
        const data = ctx.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE).data
        result = needsPlate(data, SAMPLE_SIZE, SAMPLE_SIZE, ground)
      }
    }
  } catch {
    result = fallback
  }
  plateCache.set(key, result)
  return result
}

const themeListeners = new Set<() => void>()
let lightQuery: MediaQueryList | undefined

function readTheme(): Theme {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return "dark"
  lightQuery ??= window.matchMedia("(prefers-color-scheme: light)")
  return lightQuery.matches ? "light" : "dark"
}

function subscribeTheme(listener: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {}
  lightQuery ??= window.matchMedia("(prefers-color-scheme: light)")
  if (!themeListeners.size) {
    const notify = () => { for (const f of themeListeners) f() }
    lightQuery.addEventListener("change", notify)
    themeUnsub = () => lightQuery?.removeEventListener("change", notify)
  }
  themeListeners.add(listener)
  return () => {
    themeListeners.delete(listener)
    if (!themeListeners.size) {
      themeUnsub?.()
      themeUnsub = undefined
    }
  }
}
let themeUnsub: (() => void) | undefined

export function useTheme(): Theme {
  return useSyncExternalStore(subscribeTheme, readTheme, () => "dark")
}
