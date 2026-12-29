/**
 * Pure SVG renderer for Ichor Leader & Hero Beings (<= 7 paths, strict 7-colour palette).
 *
 * State contrast at 24 px:
 * - resting  : muted cool steel + dim shadow-crimson eyes (#5c0a16)
 * - working  : sculpted finish (silver / split / crimson) + vivid arterial eyes (#f0203a)
 * - fighting : shadow half burns arterial red (#f0203a / #b3122a) + pure white eyes (#e9edf5)
 * - won      : lit from below in gleaming silver (#e9edf5 / #9aa3b2 under-planes, #565d6b upper brow) + calm/closed eyes
 */

import type { BeingOptions, BeingSpec, BeingState, BeingTheme, FinishKind, Sculpt } from "./types.ts"

type Palette = { lo: string; mid: string; hi: string; red: string; voids: string; eye: string; spark: string }

function paletteFor(theme: BeingTheme, state: BeingState, finish: FinishKind, level: number): Palette {
  if (theme === "mono") {
    return { lo: "#08090c", mid: "#08090c", hi: "#08090c", red: "#08090c", voids: "#ffffff", eye: "#ffffff", spark: "none" }
  }
  if (theme === "mono-dark") {
    return { lo: "#e9edf5", mid: "#e9edf5", hi: "#e9edf5", red: "#e9edf5", voids: "#08090c", eye: "#08090c", spark: "none" }
  }
  if (theme === "unlit") {
    return { lo: "#565d6b", mid: "#565d6b", hi: "#9aa3b2", red: "#5c0a16", voids: "#08090c", eye: "#5c0a16", spark: "none" }
  }

  const light = theme === "light"
  const crimson = finish === "crimson"
  const burnSpark = level >= 5

  if (state === "resting") {
    return light
      ? { lo: "#08090c", mid: "#565d6b", hi: "#565d6b", red: "#5c0a16", voids: "#08090c", eye: "#5c0a16", spark: "none" }
      : { lo: crimson ? "#5c0a16" : "#565d6b", mid: "#565d6b", hi: "#9aa3b2", red: "#5c0a16", voids: "#08090c", eye: "#5c0a16", spark: "none" }
  }

  if (state === "fighting") {
    // Unmistakable at 24 px: shadow half burns arterial red (#b3122a / #f0203a) and eyes blaze pure white (#e9edf5)
    return light
      ? { lo: "#b3122a", mid: "#f0203a", hi: "#08090c", red: "#f0203a", voids: "#08090c", eye: "#e9edf5", spark: "#e9edf5" }
      : { lo: "#b3122a", mid: "#f0203a", hi: "#9aa3b2", red: "#f0203a", voids: "#08090c", eye: "#e9edf5", spark: "#e9edf5" }
  }

  if (state === "won") {
    // Unmistakable shining victory at 24 px: radiant bright silver lit from below + luminous ruby accents + calm gleaming eyes
    return light
      ? { lo: "#9aa3b2", mid: "#565d6b", hi: "#08090c", red: "#f0203a", voids: "#08090c", eye: "#e9edf5", spark: "#e9edf5" }
      : { lo: "#e9edf5", mid: "#e9edf5", hi: "#9aa3b2", red: "#f0203a", voids: "#08090c", eye: "#e9edf5", spark: "#e9edf5" }
  }

  // working (default active)
  if (light) {
    return {
      lo: crimson ? "#5c0a16" : "#08090c",
      mid: crimson ? "#b3122a" : "#565d6b",
      hi: "#9aa3b2",
      red: crimson ? "#f0203a" : "#b3122a",
      voids: "#08090c",
      eye: "#f0203a",
      spark: burnSpark ? "#e9edf5" : "none",
    }
  }
  return {
    lo: crimson ? "#5c0a16" : "#565d6b",
    mid: crimson ? "#b3122a" : "#9aa3b2",
    hi: "#e9edf5",
    red: "#b3122a",
    voids: "#08090c",
    eye: "#f0203a",
    spark: burnSpark ? "#e9edf5" : "none",
  }
}

/** The same mask, including its milestone upgrades, is used by both renderers. */
export function sculptPlanes(sc: Sculpt, level: number, state: BeingState) {
  const steps = level >= 20 ? 3 : level >= 10 ? 2 : level >= 5 ? 1 : 0
  let lo = ""
  let mid = ""
  let hi = ""
  let red = ""
  let voids = ""
  let eyeAdd = ""
  let sparkAdd = ""

  for (let i = 0; i < steps; i++) {
    const g = sc.grow[i]!
    if (g.lo) lo += g.lo
    if (g.mid) mid += g.mid
    if (g.hi) hi += g.hi
    if (g.red) red += g.red
    if (g.voids) voids += g.voids
    if (g.eye) eyeAdd += g.eye
    if (g.spark) sparkAdd += g.spark
  }

  const fullLo = lo + sc.lo
  const fullMid = mid + sc.mid
  const fullHi = hi + sc.hi
  const fullRed = red + sc.red
  const fullVoids = sc.voids + voids
  const fullEye = state === "won" ? sc.wonEye : sc.eye + eyeAdd
  const fullSpark = state === "won" ? "" : sc.spark + sparkAdd

  return [fullLo, fullMid, fullHi, fullRed, fullVoids, fullEye, fullSpark] as const
}

export function renderSculpt(
  spec: Pick<BeingSpec, "id" | "finish">,
  sc: Sculpt,
  level = 1,
  state: BeingState = "working",
  options: BeingOptions = {},
): string {
  const theme = options.theme ?? "dark"
  const pal = paletteFor(theme, state, spec.finish, level)

  const [fullLo, fullMid, fullHi, fullRed, fullVoids, fullEye, fullSpark] = sculptPlanes(sc, level, state)
  const sizeAttr = options.size ? ` width="${options.size}" height="${options.size}"` : ""
  const titleEl = options.title ? `<title>${options.title.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</title>` : ""

  const paths: string[] = []
  if (fullLo) paths.push(`<path class="ib-lo" fill="${pal.lo}" d="${fullLo}"/>`)
  if (fullMid && pal.mid !== pal.lo) paths.push(`<path class="ib-mid" fill="${pal.mid}" d="${fullMid}"/>`)
  if (fullHi && pal.hi !== pal.lo) paths.push(`<path class="ib-hi" fill="${pal.hi}" d="${fullHi}"/>`)
  if (fullRed && pal.red !== pal.lo) paths.push(`<path class="ib-r" fill="${pal.red}" d="${fullRed}"/>`)
  if (fullVoids) paths.push(`<path class="ib-v" fill="${pal.voids}" d="${fullVoids}"/>`)
  if (fullEye) paths.push(`<path class="ib-e" fill="${pal.eye}" d="${fullEye}"/>`)
  if (fullSpark && pal.spark !== "none") paths.push(`<path class="ib-s" fill="${pal.spark}" d="${fullSpark}"/>`)

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"${sizeAttr} data-being="${spec.id}" data-lv="${level}" data-state="${state}">${titleEl}${paths.join("")}</svg>`
}

/** Tiny fallback mask (2 paths, ~240 B) shown only if a caller renders synchronously before its pack loads. */
export function vacantBeingSvg(id: string, options: BeingOptions = {}): string {
  const sizeAttr = options.size ? ` width="${options.size}" height="${options.size}"` : ""
  const fill = options.theme === "mono" ? "#08090c" : "#565d6b"
  const hole = options.theme === "mono" ? "#ffffff" : "#08090c"
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"${sizeAttr} data-being="${id}" data-lv="1" data-state="resting"><path class="ib-lo" fill="${fill}" d="M32 10L48 20L45 45L32 56L19 45L16 20Z"/><path class="ib-v" fill="${hole}" d="M22 29H29V34H22ZM35 29H42V34H35Z"/></svg>`
}
