/**
 * City buildings for the Blood Atlas world map (96x72, standing on the lower edge).
 *
 * 20 distinct architectural silhouettes = 4 bodies (keep, hall, twin towers, bridge house)
 * × 5 crowns (dome, spire, battlement, horned, stepped), each growing across 5 stages
 * (1 = small house .. 5 = full city) and 3 lights (calm, run, you).
 *
 * Pure functions returning minimal SVG strings. Zero React, DOM, blur, filter, gradient,
 * text, or SMIL. Faceted lit-left / shaded-right forged silver in the family of ./world.ts.
 */

import type { SigilOpts, SigilTone } from "./icons.ts"

export type CityStage = 1 | 2 | 3 | 4 | 5
export type CityLight = "calm" | "run" | "you"
export const CITY_STAGES: readonly CityStage[] = [1, 2, 3, 4, 5]
export const CITY_KINDS = 20

type CityFill = "s1" | "s2" | "s3" | "k" | "r1" | "r2" | "g1" | "g2"
type CityShape = readonly [fill: CityFill, d: string, evenodd?: 1]
type WindowPair = readonly [leftD: string, rightD: string]
type BodyKind = 0 | 1 | 2 | 3
type CrownKind = 0 | 1 | 2 | 3 | 4

const DARK_PALETTE: Record<CityFill, string> = {
  s1: "#e9edf5",
  s2: "#9aa3b2",
  s3: "#565d6b",
  k: "#08090c",
  r1: "#f0203a",
  r2: "#b3122a",
  g1: "#f2b632",
  g2: "#b88922",
}

const DIM_PALETTE: Record<CityFill, string> = {
  s1: "#9aa3b2",
  s2: "#565d6b",
  s3: "#2d323d",
  k: "#08090c",
  r1: "#b3122a",
  r2: "#5c0a16",
  g1: "#b88922",
  g2: "#7a5a14",
}

const MONO_PALETTE: Record<CityFill, string> = {
  s1: "currentColor",
  s2: "currentColor",
  s3: "currentColor",
  k: "none",
  r1: "currentColor",
  r2: "currentColor",
  g1: "currentColor",
  g2: "currentColor",
}

function paletteFor(tone: SigilTone): Record<CityFill, string> {
  if (tone === "mono") return MONO_PALETTE
  if (tone === "dim") return DIM_PALETTE
  return DARK_PALETTE
}

const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")
const n = (v: number): string => String(Math.round(v * 2) / 2)

function normalizeKind(kind: number): number {
  if (!Number.isFinite(kind)) return 0
  const t = Math.trunc(kind)
  return ((t % CITY_KINDS) + CITY_KINDS) % CITY_KINDS
}

function renderCitySvg(shapes: readonly CityShape[], opts: SigilOpts = {}): string {
  const tone = opts.tone ?? "dark"
  const pal = paletteFor(tone)
  const attrs: string[] = [`xmlns="http://www.w3.org/2000/svg"`, `viewBox="0 0 96 72"`]
  if (opts.size !== undefined) attrs.push(`width="${opts.size}"`, `height="${opts.size}"`)
  if (opts.className) attrs.push(`class="${esc(opts.className)}"`)
  if (opts.label) attrs.push(`role="img"`, `aria-label="${esc(opts.label)}"`)
  else attrs.push(`aria-hidden="true"`)

  let body = ""
  for (let i = 0; i < shapes.length; i++) {
    const [key, d, eo] = shapes[i]!
    if (tone === "mono" && key === "k") continue
    body += `<path class="${key}" d="${d}" fill="${pal[key]}"${eo ? ` fill-rule="evenodd"` : ""}/>`
  }
  return `<svg ${attrs.join(" ")}>${body}</svg>`
}

function lightWindows(pairs: readonly WindowPair[], light: CityLight): CityShape[] {
  const out: CityShape[] = []
  const leftFill: CityFill = light === "run" ? "r1" : light === "you" ? "g1" : "k"
  const rightFill: CityFill = light === "run" ? "r2" : light === "you" ? "g2" : "k"
  for (let i = 0; i < pairs.length; i++) {
    const [l, r] = pairs[i]!
    out.push([leftFill, l], [rightFill, r])
  }
  return out
}

// ============================================================================
// 5 CROWNS: 0 dome | 1 spire | 2 battlement | 3 horned | 4 stepped
// Each returns faceted stone shapes + a crisp gold roof edge (used for `you`).
// ============================================================================

function crownShapes(
  crown: CrownKind,
  cx: number,
  ry: number,
  hw: number,
  h: number,
  sL: CityFill,
  sR: CityFill,
  compact = false,
): { stone: CityShape[]; gold: CityShape[] } {
  if (crown === 0) {
    // Dome: broad faceted cupola + forged apex boss
    const x0L = cx - hw
    const x0R = cx + hw
    const x1L = cx - hw * 0.92
    const x1R = cx + hw * 0.92
    const x2L = cx - hw * 0.56
    const x2R = cx + hw * 0.56
    const y1 = ry - h * 0.42
    const y2 = ry - h * 0.78
    const top = ry - h
    const finH = compact ? 2 : 3
    const finW = compact ? 1.5 : 2
    const t = compact ? 1.5 : 2.5
    return {
      stone: [
        [sL, `M${n(x0L)} ${n(ry)}L${n(x1L)} ${n(y1)}L${n(x2L)} ${n(y2)}L${n(cx)} ${n(top)}V${n(ry)}Z M${n(cx)} ${n(top - finH)}L${n(cx - finW)} ${n(top + 0.5)}H${n(cx)}Z`],
        [sR, `M${n(cx)} ${n(top)}L${n(x2R)} ${n(y2)}L${n(x1R)} ${n(y1)}L${n(x0R)} ${n(ry)}H${n(cx)}Z M${n(cx)} ${n(top - finH)}L${n(cx + finW)} ${n(top + 0.5)}H${n(cx)}Z`],
        ["s2", `M${n(x0L - 1)} ${n(ry - 1.5)}H${n(x0R + 1)}V${n(ry + 0.5)}H${n(x0L - 1)}Z`],
      ],
      gold: [
        ["g1", `M${n(x0L)} ${n(ry)}L${n(x1L)} ${n(y1)}L${n(x2L)} ${n(y2)}L${n(cx)} ${n(top)}V${n(top + t)}L${n(cx - hw * 0.48)} ${n(y2 + t * 0.9)}L${n(cx - hw * 0.78)} ${n(y1 + t * 0.7)}L${n(x0L + t)} ${n(ry)}Z`],
        ["g2", `M${n(cx)} ${n(top)}L${n(x2R)} ${n(y2)}L${n(x1R)} ${n(y1)}L${n(x0R)} ${n(ry)}H${n(x0R - t)}L${n(cx + hw * 0.78)} ${n(y1 + t * 0.7)}L${n(cx + hw * 0.48)} ${n(y2 + t * 0.9)}L${n(cx)} ${n(top + t)}Z`],
      ],
    }
  }

  if (crown === 1) {
    // Spire: steep pitched eave launching a soaring razor lancet needle
    const eave = hw + (compact ? 1 : 1.5)
    const waistX = hw * 0.44
    const waistY = ry - h * 0.32
    const top = ry - h
    const t = compact ? 1.5 : 2.5
    const inW = Math.max(1, waistX - t * 0.7)
    return {
      stone: [
        [sL, `M${n(cx - eave)} ${n(ry)}L${n(cx - waistX)} ${n(waistY)}L${n(cx)} ${n(top)}V${n(ry)}Z`],
        [sR, `M${n(cx)} ${n(top)}L${n(cx + waistX)} ${n(waistY)}L${n(cx + eave)} ${n(ry)}H${n(cx)}Z`],
      ],
      gold: [
        ["g1", `M${n(cx - eave)} ${n(ry)}L${n(cx - waistX)} ${n(waistY)}L${n(cx)} ${n(top)}V${n(top + t * 1.6)}L${n(cx - inW)} ${n(waistY + t * 0.7)}L${n(cx - eave + t)} ${n(ry)}Z`],
        ["g2", `M${n(cx)} ${n(top)}L${n(cx + waistX)} ${n(waistY)}L${n(cx + eave)} ${n(ry)}H${n(cx + eave - t)}L${n(cx + inW)} ${n(waistY + t * 0.7)}L${n(cx)} ${n(top + t * 1.6)}Z`],
      ],
    }
  }

  if (crown === 2) {
    // Battlement: flat crenellated fortress crown with deep open embrasures
    const ew = hw + (compact ? 1 : 2)
    const top = ry - h
    const ledge = ry - (compact ? 2.5 : 3.5)
    if (compact) {
      const gap = Math.max(1.5, ew * 0.3)
      return {
        stone: [
          [sL, `M${n(cx - ew)} ${n(ry)}V${n(top)}H${n(cx - gap)}V${n(ledge)}H${n(cx)}V${n(ry)}Z`],
          [sR, `M${n(cx)} ${n(ledge)}H${n(cx + gap)}V${n(top)}H${n(cx + ew)}V${n(ry)}H${n(cx)}Z`],
          ["s2", `M${n(cx - ew)} ${n(ry - 1.5)}H${n(cx + ew)}V${n(ry + 0.5)}H${n(cx - ew)}Z`],
        ],
        gold: [
          ["g1", `M${n(cx - ew)} ${n(top)}H${n(cx - gap)}V${n(top + 2)}H${n(cx - ew)}Z`],
          ["g2", `M${n(cx + gap)} ${n(top)}H${n(cx + ew)}V${n(top + 2)}H${n(cx + gap)}Z`],
        ],
      }
    }
    const m1 = ew * 0.56
    const m2 = ew * 0.24
    return {
      stone: [
        [sL, `M${n(cx - ew)} ${n(ry)}V${n(top)}H${n(cx - m1)}V${n(ledge)}H${n(cx - m2)}V${n(top)}H${n(cx)}V${n(ry)}Z`],
        [sR, `M${n(cx)} ${n(top)}H${n(cx + m2)}V${n(ledge)}H${n(cx + m1)}V${n(top)}H${n(cx + ew)}V${n(ry)}H${n(cx)}Z`],
        ["s2", `M${n(cx - ew)} ${n(ry - 2)}H${n(cx + ew)}V${n(ry + 0.5)}H${n(cx - ew)}Z`],
      ],
      gold: [
        ["g1", `M${n(cx - ew)} ${n(top)}H${n(cx - m1)}V${n(top + 2.5)}H${n(cx - ew)}Z M${n(cx - m2)} ${n(top)}H${n(cx)}V${n(top + 2.5)}H${n(cx - m2)}Z`],
        ["g2", `M${n(cx)} ${n(top)}H${n(cx + m2)}V${n(top + 2.5)}H${n(cx)}Z M${n(cx + m1)} ${n(top)}H${n(cx + ew)}V${n(top + 2.5)}H${n(cx + m1)}Z`],
      ],
    }
  }

  if (crown === 3) {
    // Horned: twin swept forged blade-horns cradling a deep hollow center
    const flare = compact ? 1.5 : Math.min(4.5, hw * 0.45)
    const oxL = cx - hw - flare
    const oxR = cx + hw + flare
    const top = ry - h
    const sadY = ry - (compact ? 1.5 : 2.5)
    return {
      stone: [
        [sL, `M${n(cx - hw)} ${n(ry)}C${n(cx - hw - flare * 1.1)} ${n(ry - h * 0.35)} ${n(oxL - 0.5)} ${n(ry - h * 0.72)} ${n(oxL)} ${n(top)}C${n(oxL + flare * 0.7 + hw * 0.22)} ${n(ry - h * 0.44)} ${n(cx - hw * 0.5)} ${n(ry - h * 0.12)} ${n(cx - hw * 0.14)} ${n(sadY)}H${n(cx)}V${n(ry)}Z`],
        [sR, `M${n(cx + hw)} ${n(ry)}C${n(cx + hw + flare * 1.1)} ${n(ry - h * 0.35)} ${n(oxR + 0.5)} ${n(ry - h * 0.72)} ${n(oxR)} ${n(top)}C${n(oxR - flare * 0.7 - hw * 0.22)} ${n(ry - h * 0.44)} ${n(cx + hw * 0.5)} ${n(ry - h * 0.12)} ${n(cx + hw * 0.14)} ${n(sadY)}H${n(cx)}V${n(ry)}Z`],
      ],
      gold: [
        ["g1", `M${n(oxL)} ${n(top)}C${n(oxL + flare * 0.7 + hw * 0.22)} ${n(ry - h * 0.44)} ${n(cx - hw * 0.5)} ${n(ry - h * 0.12)} ${n(cx - hw * 0.14)} ${n(sadY)}H${n(cx)}V${n(ry)}H${n(cx - hw * 0.24)}C${n(cx - hw * 0.65)} ${n(ry - h * 0.1)} ${n(oxL + flare * 0.3)} ${n(ry - h * 0.48)} ${n(oxL)} ${n(top)}Z`],
        ["g2", `M${n(oxR)} ${n(top)}C${n(oxR - flare * 0.7 - hw * 0.22)} ${n(ry - h * 0.44)} ${n(cx + hw * 0.5)} ${n(ry - h * 0.12)} ${n(cx + hw * 0.14)} ${n(sadY)}H${n(cx)}V${n(ry)}H${n(cx + hw * 0.24)}C${n(cx + hw * 0.65)} ${n(ry - h * 0.1)} ${n(oxR - flare * 0.3)} ${n(ry - h * 0.48)} ${n(oxR)} ${n(top)}Z`],
      ],
    }
  }

  // Crown 4: Stepped — 3-tier forged ziggurat with sharp horizontal ledges
  const y1 = ry - h * 0.34
  const y2 = ry - h * 0.68
  const y3 = ry - h
  const w1 = hw
  const w2 = hw * 0.66
  const w3 = hw * 0.34
  const t = compact ? 1.5 : 2
  return {
    stone: [
      [sL, `M${n(cx - w1)} ${n(ry)}V${n(y1)}H${n(cx - w2)}V${n(y2)}H${n(cx - w3)}V${n(y3)}H${n(cx)}V${n(ry)}Z`],
      [sR, `M${n(cx)} ${n(y3)}H${n(cx + w3)}V${n(y2)}H${n(cx + w2)}V${n(y1)}H${n(cx + w1)}V${n(ry)}H${n(cx)}Z`],
      ["s2", `M${n(cx - w1)} ${n(y1)}H${n(cx + w1)}V${n(y1 + 1.5)}H${n(cx - w1)}Z M${n(cx - w2)} ${n(y2)}H${n(cx + w2)}V${n(y2 + 1.5)}H${n(cx - w2)}Z`],
    ],
    gold: [
      ["g1", `M${n(cx - w1)} ${n(y1)}H${n(cx - w2)}V${n(y1 + t)}H${n(cx - w1)}Z M${n(cx - w2)} ${n(y2)}H${n(cx - w3)}V${n(y2 + t)}H${n(cx - w2)}Z M${n(cx - w3)} ${n(y3)}H${n(cx)}V${n(y3 + t)}H${n(cx - w3)}Z`],
      ["g2", `M${n(cx)} ${n(y3)}H${n(cx + w3)}V${n(y3 + t)}H${n(cx)}Z M${n(cx + w3)} ${n(y2)}H${n(cx + w2)}V${n(y2 + t)}H${n(cx + w3)}Z M${n(cx + w2)} ${n(y1)}H${n(cx + w1)}V${n(y1 + t)}H${n(cx + w2)}Z`],
    ],
  }
}

// ============================================================================
// 4 BODIES (Stage 1 core landmark): 0 keep | 1 hall | 2 twins | 3 bridge
// ============================================================================

const CROWN_H_KEEP: Record<CrownKind, number> = { 0: 14, 1: 27, 2: 11, 3: 20, 4: 18 }
const CROWN_H_HALL: Record<CrownKind, number> = { 0: 18, 1: 30, 2: 12, 3: 21, 4: 21 }
const CROWN_H_TWINS: Record<CrownKind, number> = { 0: 12, 1: 23, 2: 9, 3: 15, 4: 14 }
const CROWN_H_BRIDGE: Record<CrownKind, number> = { 0: 16, 1: 27, 2: 11, 3: 19, 4: 18 }
const CROWN_H_FLANK: Record<CrownKind, number> = { 0: 7, 1: 11, 2: 6.5, 3: 9.5, 4: 8 }

function addBodyStage1(body: BodyKind, crown: CrownKind, stone: CityShape[], gold: CityShape[], windows: WindowPair[]): void {
  if (body === 0) {
    // Keep: tall narrow battered central fortress tower
    stone.push(
      ["s3", "M30 72L33 67H63L66 72Z"],
      ["s2", "M33 67H48V70H31Z"],
      ["s1", "M35 67L38 36H48V67Z"],
      ["s3", "M48 36H58L61 67H48Z"],
      ["s2", "M37 36H59V39H37Z"],
    )
    const c = crownShapes(crown, 48, 36, crown === 0 || crown === 4 ? 11 : 10, CROWN_H_KEEP[crown], "s1", "s3")
    stone.push(...c.stone)
    gold.push(...c.gold)
    windows.push([
      "M41 44H44V52H41Z M48 56L44 61V67H48Z",
      "M52 44H55V52H52Z M48 56L52 61V67H48Z",
    ])
    return
  }

  if (body === 1) {
    // Hall: wide low-slung basilica with cantilevered eaves
    stone.push(
      ["s3", "M22 72L25 67H71L74 72Z"],
      ["s2", "M25 67H48V70H23Z"],
      ["s1", "M26 67V49L24 46H48V67Z"],
      ["s3", "M48 46H72L70 49V67H48Z"],
      ["s2", "M35 49H38V67H35Z M58 49H61V67H58Z"],
    )
    const c = crownShapes(crown, 48, 46, crown === 0 || crown === 4 ? 21 : 22, CROWN_H_HALL[crown], "s1", "s3")
    stone.push(...c.stone)
    gold.push(...c.gold)
    windows.push([
      "M30 53H33.5V60H30Z M40 53H44V60H40Z M48 59L45 63V67H48Z",
      "M52 53H56V60H52Z M62.5 53H66V60H62.5Z M48 59L51 63V67H48Z",
    ])
    return
  }

  if (body === 2) {
    // Twin towers: deep open central sky-chasm down to a low curtain wall
    stone.push(
      ["s3", "M24 72L27 67H69L72 72Z"],
      ["s2", "M27 67H48V70H25Z"],
      ["s1", "M28 67V38H34.5V67Z"],
      ["s2", "M34.5 38H41V67H34.5Z M55 38H61.5V67H55Z M41 57H48V67H41Z"],
      ["s3", "M61.5 38H68V67H61.5Z M48 57H55V67H48Z"],
    )
    const cL = crownShapes(crown, 34.5, 38, 6.5, CROWN_H_TWINS[crown], "s1", "s2", true)
    const cR = crownShapes(crown, 61.5, 38, 6.5, CROWN_H_TWINS[crown], "s2", "s3", true)
    stone.push(...cL.stone, ...cR.stone)
    gold.push(...cL.gold, ...cR.gold)
    windows.push([
      "M33 43H36V51H33Z M33 55H36V61H33Z M48 60L45 63V67H48Z",
      "M60 43H63V51H60Z M60 55H63V61H60Z M48 60L51 63V67H48Z",
    ])
    return
  }

  // Body 3: Bridge house — spanning upper hall on twin piers over a deep open archway
  stone.push(
    ["s3", "M24 72L27 67H39V72Z M57 67H69L72 72H57Z"],
    ["s2", "M27 67H39V70H25Z"],
    ["s1", "M28 67V49L26 46V37H48V49H42L38 54V67Z"],
    ["s3", "M48 37H70V46L68 49V67H58V54L54 49H48Z"],
    ["s2", "M26 46H70V49H54L58 54H55L52 50H44L41 54H38L42 49H26Z"],
  )
  const c = crownShapes(crown, 48, 37, crown === 0 || crown === 4 ? 19 : 20, CROWN_H_BRIDGE[crown], "s1", "s3")
  stone.push(...c.stone)
  gold.push(...c.gold)
  windows.push([
    "M31 40H36V44.5H31Z M41 40H45V44.5H41Z M31.5 54H34.5V62H31.5Z",
    "M51 40H55V44.5H51Z M60 40H65V44.5H60Z M61.5 54H64.5V62H61.5Z",
  ])
}

// ============================================================================
// STAGES 2..5: Additive outward city growth keeping Stage 1 intact
// ============================================================================

type FlankLayout = {
  // Stage 2: flanking low curtain wings
  w2Out: number; w2In: number; w2TopOut: number; w2TopIn: number
  p2Out: number; p2In: number; win2L: number; win2W: number
  // Stage 3: twin flanking watchtowers echoing the city's crown
  t3Out: number; t3In: number; t3Mid: number; t3Top: number; t3Hw: number
  p3Out: number; win3L: number; win3W: number
  // Stage 4: outer ramparts + flying buttresses
  r4Out: number; r4In: number; r4Top: number
  p4Out: number; win4L: number; win4W: number
  // Stage 5: outer barbican spires + inner wing finials
  b5Out: number; b5In: number; b5Mid: number; b5Top: number; b5Apex: number
  p5Out: number; win5L: number; win5W: number
  finL: number; finR: number; finTop: number; finBase: number
}

const FLANK_NARROW: FlankLayout = {
  w2Out: 24, w2In: 38, w2TopOut: 53, w2TopIn: 48, p2Out: 21, p2In: 33, win2L: 28, win2W: 3,
  t3Out: 16, t3In: 26, t3Mid: 21, t3Top: 41, t3Hw: 5, p3Out: 14, win3L: 19.5, win3W: 3,
  r4Out: 9, r4In: 17, r4Top: 52, p4Out: 7, win4L: 11.5, win4W: 2,
  b5Out: 3, b5In: 10, b5Mid: 6.5, b5Top: 46, b5Apex: 37, p5Out: 1, win5L: 5.5, win5W: 2,
  finL: 28, finR: 33, finTop: 43, finBase: 53,
}

const FLANK_WIDE: FlankLayout = {
  w2Out: 18, w2In: 29, w2TopOut: 54, w2TopIn: 49, p2Out: 16, p2In: 27, win2L: 22, win2W: 3,
  t3Out: 12, t3In: 20, t3Mid: 16, t3Top: 42, t3Hw: 4, p3Out: 10, win3L: 15, win3W: 2,
  r4Out: 6, r4In: 13, r4Top: 53, p4Out: 5, win4L: 8, win4W: 2,
  b5Out: 2, b5In: 7, b5Mid: 4.5, b5Top: 47, b5Apex: 38, p5Out: 1, win5L: 3.5, win5W: 2,
  finL: 20, finR: 24, finTop: 45, finBase: 54,
}

function addGrowthStages(
  stage: CityStage,
  body: BodyKind,
  crown: CrownKind,
  stone: CityShape[],
  gold: CityShape[],
  windows: WindowPair[],
): void {
  if (stage < 2) return
  const f = body === 0 ? FLANK_NARROW : FLANK_WIDE

  // Stage 2: low flanking curtain wings + widened plinth
  stone.push(
    ["s3", `M${f.p2Out} 72L${f.p2Out + 2} 67H${f.p2In}V72Z M${96 - f.p2In} 67H${96 - f.p2Out - 2}L${96 - f.p2Out} 72H${96 - f.p2In}Z`],
    ["s2", `M${f.p2Out + 2} 67H${f.p2In}V70H${f.p2Out + 1}Z`],
    ["s1", `M${f.w2Out} 67V${f.w2TopOut}L${f.w2In} ${f.w2TopIn}V67Z`],
    ["s3", `M${96 - f.w2In} ${f.w2TopIn}L${96 - f.w2Out} ${f.w2TopOut}V67H${96 - f.w2In}Z`],
  )
  windows.push([
    `M${f.win2L} 56H${f.win2L + f.win2W}V62H${f.win2L}Z`,
    `M${96 - f.win2L - f.win2W} 56H${96 - f.win2L}V62H${96 - f.win2L - f.win2W}Z`,
  ])
  if (stage < 3) return

  // Stage 3: twin flanking watchtowers echoing the city's crown
  stone.push(
    ["s3", `M${f.p3Out} 72L${f.p3Out + 2} 67H${f.p2Out + 3}V72Z M${96 - f.p2Out - 3} 67H${96 - f.p3Out - 2}L${96 - f.p3Out} 72H${96 - f.p2Out - 3}Z`],
    ["s2", `M${f.p3Out + 2} 67H${f.p2Out + 3}V70H${f.p3Out + 1}Z`],
    ["s1", `M${f.t3Out} 67V${f.t3Top}H${f.t3Mid}V67Z`],
    ["s2", `M${f.t3Mid} ${f.t3Top}H${f.t3In}V67H${f.t3Mid}Z M${96 - f.t3In} ${f.t3Top}H${96 - f.t3Mid}V67H${96 - f.t3In}Z`],
    ["s3", `M${96 - f.t3Mid} ${f.t3Top}H${96 - f.t3Out}V67H${96 - f.t3Mid}Z`],
  )
  const fh = CROWN_H_FLANK[crown]
  const cL = crownShapes(crown, f.t3Mid, f.t3Top, f.t3Hw, fh, "s1", "s2", true)
  const cR = crownShapes(crown, 96 - f.t3Mid, f.t3Top, f.t3Hw, fh, "s2", "s3", true)
  stone.push(...cL.stone, ...cR.stone)
  gold.push(...cL.gold, ...cR.gold)
  windows.push([
    `M${f.win3L} 47H${f.win3L + f.win3W}V55H${f.win3L}Z`,
    `M${96 - f.win3L - f.win3W} 47H${96 - f.win3L}V55H${96 - f.win3L - f.win3W}Z`,
  ])
  if (stage < 4) return

  // Stage 4: outer ramparts + flying buttress arches
  stone.push(
    ["s3", `M${f.p4Out} 72L${f.p4Out + 2} 67H${f.p3Out + 3}V72Z M${96 - f.p3Out - 3} 67H${96 - f.p4Out - 2}L${96 - f.p4Out} 72H${96 - f.p3Out - 3}Z`],
    ["s2", `M${f.p4Out + 2} 67H${f.p3Out + 3}V70H${f.p4Out + 1}Z M${f.r4Out + 1} ${f.r4Top}L${f.r4In} ${f.r4Top - 8}V${f.r4Top - 4}L${f.r4Out + 2} ${f.r4Top + 2}Z`],
    ["s1", `M${f.r4Out} 67V${f.r4Top}H${f.r4In}V67Z`],
    ["s3", `M${96 - f.r4In} ${f.r4Top}H${96 - f.r4Out}V67H${96 - f.r4In}Z M${96 - f.r4Out - 1} ${f.r4Top}L${96 - f.r4In} ${f.r4Top - 8}V${f.r4Top - 4}L${96 - f.r4Out - 2} ${f.r4Top + 2}Z`],
  )
  windows.push([
    `M${f.win4L} 56H${f.win4L + f.win4W}V62H${f.win4L}Z`,
    `M${96 - f.win4L - f.win4W} 56H${96 - f.win4L}V62H${96 - f.win4L - f.win4W}Z`,
  ])
  if (stage < 5) return

  // Stage 5: outer barbican spires + inner skyline finials
  const finMid = (f.finL + f.finR) / 2
  stone.push(
    ["s3", `M${f.p5Out} 72L${f.p5Out + 2} 67H${f.p4Out + 3}V72Z M${96 - f.p4Out - 3} 67H${96 - f.p5Out - 2}L${96 - f.p5Out} 72H${96 - f.p4Out - 3}Z`],
    ["s2", `M${f.p5Out + 2} 67H${f.p4Out + 3}V70H${f.p5Out + 1}Z M${f.b5Mid} ${f.b5Apex}L${f.b5In} ${f.b5Top}V67H${f.b5Mid}Z M${96 - f.b5In} ${f.b5Top}L${96 - f.b5Mid} ${f.b5Apex}V67H${96 - f.b5In}Z M${n(finMid)} ${f.finTop}L${f.finR} ${f.finTop + 3}V${f.finBase}H${n(finMid)}Z M${96 - f.finR} ${f.finBase}V${f.finTop + 3}L${n(96 - finMid)} ${f.finTop}V${f.finBase}Z`],
    ["s1", `M${f.b5Out} 67V${f.b5Top}L${f.b5Mid} ${f.b5Apex}V67Z M${f.finL} ${f.finBase}V${f.finTop + 3}L${n(finMid)} ${f.finTop}V${f.finBase}Z`],
    ["s3", `M${96 - f.b5Mid} ${f.b5Apex}L${96 - f.b5Out} ${f.b5Top}V67H${96 - f.b5Mid}Z M${n(96 - finMid)} ${f.finTop}L${96 - f.finL} ${f.finTop + 3}V${f.finBase}H${n(96 - finMid)}Z`],
  )
  windows.push([
    `M${f.win5L} 52H${f.win5L + f.win5W}V59H${f.win5L}Z`,
    `M${96 - f.win5L - f.win5W} 52H${96 - f.win5L}V59H${96 - f.win5L - f.win5W}Z`,
  ])
}

function buildCity(kind: number, stage: CityStage): { stone: CityShape[]; gold: CityShape[]; windows: WindowPair[] } {
  const k = normalizeKind(kind)
  const body = Math.floor(k / 5) as BodyKind
  const crown = (k % 5) as CrownKind
  const stone: CityShape[] = []
  const gold: CityShape[] = []
  const windows: WindowPair[] = []
  addBodyStage1(body, crown, stone, gold, windows)
  addGrowthStages(stage, body, crown, stone, gold, windows)
  return { stone, gold, windows }
}

/** Renders a city building (kind 0..19 modulo CITY_KINDS, stage 1..5, light calm|run|you) on 96x72. */
export function cityBuilding(kind: number, stage: CityStage, light: CityLight, opts?: SigilOpts): string {
  const built = buildCity(kind, stage)
  const shapes: CityShape[] = light === "you"
    ? [...built.stone, ...built.gold, ...lightWindows(built.windows, light)]
    : [...built.stone, ...lightWindows(built.windows, light)]
  return renderCitySvg(shapes, opts)
}

/** Renders only the lit windows of a city on 96x72 (empty SVG for calm), meant to fade over cityBuilding(). */
export function cityGlow(kind: number, stage: CityStage, light: CityLight, opts?: SigilOpts): string {
  if (light === "calm") return renderCitySvg([], opts)
  const built = buildCity(kind, stage)
  return renderCitySvg(lightWindows(built.windows, light), opts)
}
