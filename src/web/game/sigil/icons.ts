import { pixelIcon } from "./pixel-icon.ts"

/**
 * Ichor pixel UI icons (36x36) and emblems (36x36).
 * Pure functions returning minimal SVG strings. Zero DOM or React dependencies.
 * Kept intentionally lean for first-page paint; extended icons live in ./icons-more.ts,
 * level 1-50 marks in ./levels.ts, composable relics in ./relics.ts, and world art in ./world.ts.
 *
 * Palette strictly locked to true black (#08090c), forged silver (#e9edf5/#9aa3b2/#565d6b),
 * and arterial red (#f0203a/#b3122a/#5c0a16). Gold (#f2b632) is never inside an asset.
 */

export type SigilTone = "dark" | "light" | "mono" | "dim"
export type FillKey = "s1" | "s2" | "s3" | "r1" | "r2" | "r3" | "k"

export type SigilOpts = {
  /** Surface color mode. Defaults to "dark". */
  tone?: SigilTone
  /** Whether arterial facets are lit ("on", "alive", or "recording"). Defaults to true. */
  active?: boolean
  /** Optional width/height attribute in px. Omitted keeps responsive viewBox only. */
  size?: number
  /** Optional CSS class on the root <svg>. */
  className?: string
  /** Accessible label. When omitted, sets aria-hidden="true". */
  label?: string
}

export type Shape = readonly [fill: FillKey, d: string, evenodd?: 1]

export const PALETTES: Record<SigilTone, Record<FillKey, string>> = {
  dark:  { s1: "#e9edf5", s2: "#9aa3b2", s3: "#565d6b", r1: "#f0203a", r2: "#b3122a", r3: "#5c0a16", k: "#08090c" },
  light: { s1: "#9aa3b2", s2: "#565d6b", s3: "#08090c", r1: "#f0203a", r2: "#b3122a", r3: "#5c0a16", k: "#f5f6f8" },
  mono:  { s1: "currentColor", s2: "currentColor", s3: "currentColor", r1: "currentColor", r2: "currentColor", r3: "currentColor", k: "none" },
  dim:   { s1: "#9aa3b2", s2: "#565d6b", s3: "#2d323d", r1: "#565d6b", r2: "#3b414e", r3: "#20242c", k: "#08090c" },
}

const INACTIVE_MAP: Record<FillKey, FillKey> = {
  s1: "s1", s2: "s2", s3: "s3", r1: "s1", r2: "s2", r3: "s3", k: "k",
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")

export function renderSvg(viewBox: string, shapes: readonly Shape[], opts: SigilOpts = {}): string {
  const tone = opts.tone ?? "dark"
  const active = opts.active ?? true
  const pal = PALETTES[tone]
  const attrs: string[] = [`xmlns="http://www.w3.org/2000/svg"`, `viewBox="${viewBox}"`]
  if (opts.size !== undefined) attrs.push(`width="${opts.size}"`, `height="${opts.size}"`)
  if (opts.className) attrs.push(`class="${esc(opts.className)}"`)
  if (opts.label) attrs.push(`role="img"`, `aria-label="${esc(opts.label)}"`)
  else attrs.push(`aria-hidden="true"`)

  let body = ""
  for (let i = 0; i < shapes.length; i++) {
    const [rawKey, d, eo] = shapes[i]!
    const key = active ? rawKey : INACTIVE_MAP[rawKey]
    if (tone === "mono" && key === "k") continue
    body += `<path class="${key}" d="${d}" fill="${pal[key]}"${eo ? ` fill-rule="evenodd"` : ""}/>`
  }
  return `<svg ${attrs.join(" ")}>${body}</svg>`
}

/** The one colour of an icon. The owner: "I want the icons to be only white, not multi color." On a light page that is near black. */
const ICON_COLOR: Record<SigilTone, string> = { dark: "#f4f5f8", light: "#15171d", mono: "currentColor", dim: "#8b93a3" }

/** An icon in one colour: every part of it solid, and the black parts cut out as real holes. */
export function renderIcon(viewBox: string, shapes: readonly Shape[], opts: SigilOpts = {}): string {
  const color = ICON_COLOR[opts.tone ?? "dark"]
  const attrs: string[] = [`xmlns="http://www.w3.org/2000/svg"`, `viewBox="${viewBox}"`, `shape-rendering="crispEdges"`]
  if (opts.size !== undefined) attrs.push(`width="${opts.size}"`, `height="${opts.size}"`)
  if (opts.className) attrs.push(`class="${esc(opts.className)}"`)
  if (opts.label) attrs.push(`role="img"`, `aria-label="${esc(opts.label)}"`)
  else attrs.push(`aria-hidden="true"`)
  const path = ([, d, eo]: Shape, fill: string) => `<path d="${d}"${fill ? ` fill="${fill}"` : ""}${eo ? ` fill-rule="evenodd"` : ""}/>`
  if (!shapes.some(x => x[0] === "k")) return `<svg ${attrs.join(" ")}><g fill="${color}">${shapes.map(x => path(x, "")).join("")}</g></svg>`
  const side = viewBox.split(" ")[2]
  return `<svg ${attrs.join(" ")}><mask id="k" maskUnits="userSpaceOnUse" x="0" y="0" width="${side}" height="${side}">${shapes.map(x => path(x, x[0] === "k" ? "#000" : "#fff")).join("")}</mask><path d="M0 0H${side}V${side}H0Z" fill="${color}" mask="url(#k)"/></svg>`
}

// ============================================================================
// 1. CORE UI ICONS (36x36 grid — 34 hand-drawn icons)
//    Rule: one colour, white (near black on a light page). The parts below are drawn solid and "k" is a hole.
//    Settings uses `gear` (wrench removed).
// ============================================================================

export type UiIconName =
  // 16 replacing src/web/ui.tsx
  | "back" | "plus" | "close" | "down"
  | "send" | "clip" | "mic" | "stop"
  | "tune" | "server" | "gear" | "out"
  | "file" | "quests" | "chat" | "list"
  // 7 new primary destinations & media (settings = gear)
  | "inbox" | "map" | "heroes" | "trophy"
  | "search" | "voice" | "picture"
  // 10 game-kit Glyphs (from origin/ui/game-kit kit.tsx) + first
  | "check" | "bolt" | "clock" | "repair"
  | "next" | "now" | "you" | "keys"
  | "info" | "empty" | "first"

// The navigation, quest and step badges use the same drawings at different scales.
const drivePixels = `
  ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
  ⢰⣿⣷⣄⠀⠀⠀⠀⢰⣿⣷⣄⠀⠀⠀⠀⠀⠀
  ⠀⠙⢿⣿⣷⡄⠀⠀⠀⠙⢿⣿⣷⡄⠀⠀⠀⠀
  ⠀⠀⠀⠻⣿⣿⣦⡀⠀⠀⠀⠻⣿⣿⣦⡀⠀⠀
  ⠀⠀⠀⠀⢈⣿⣿⣿⠀⠀⠀⠀⢈⣿⣿⣿⠀⠀
  ⠀⠀⠀⣴⣿⣿⠟⠁⠀⠀⠀⣴⣿⣿⠟⠁⠀⠀
  ⠀⣠⣾⣿⡿⠃⠀⠀⠀⣠⣾⣿⡿⠃⠀⠀⠀⠀
  ⠸⣿⡿⠋⠀⠀⠀⠀⠸⣿⡿⠋⠀⠀⠀⠀⠀⠀
  ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
`
const tickPixels = `
  ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
  ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⢀⣴⣶⣶⡄
  ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⢀⣴⣿⣿⣿⣿⠇
  ⠀⣀⣀⡀⠀⠀⠀⠀⠀⢀⣴⣿⣿⣿⣿⠟⠁⠀
  ⢸⣿⣿⣿⣦⡀⠀⠀⣠⣾⣿⣿⣿⠟⠁⠀⠀⠀
  ⠈⠻⣿⣿⣿⣿⣦⣾⣿⣿⣿⡿⠋⠀⠀⠀⠀⠀
  ⠀⠀⠈⠻⣿⣿⣿⣿⣿⡿⠋⠀⠀⠀⠀⠀⠀⠀
  ⠀⠀⠀⠀⠈⠻⠿⠿⠋⠀⠀⠀⠀⠀⠀⠀⠀⠀
  ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
`
export const scalesPixels = `
  ⠀⠀⠀⠀⠀⠀⠀⣀⣶⣶⣀⠀⠀⠀⠀⠀⠀⠀
  ⠀⠀⣀⣀⣀⣀⣀⣿⣿⣿⣿⣀⣀⣀⣀⣀⠀⠀
  ⠀⠸⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠇⠀
  ⠀⠀⣼⣿⣧⠀⠀⢸⣿⣿⡇⠀⠀⣼⣿⣧⠀⠀
  ⠀⣰⣿⠉⣿⣆⠀⢸⣿⣿⡇⠀⣰⣿⠉⣿⣆⠀
  ⣰⣿⣃⣀⣘⣿⣆⢸⣿⣿⡇⣰⣿⣃⣀⣘⣿⣆
  ⠉⠿⣿⣿⣿⡿⠋⢸⣿⣿⡇⠙⢿⣿⣿⣿⠿⠉
  ⠀⠀⠀⠀⠀⣠⣤⣼⣿⣿⣧⣤⣄⠀⠀⠀⠀⠀
  ⠀⠀⠀⠀⠀⠻⠿⠿⠿⠿⠿⠿⠟⠀⠀⠀⠀⠀
`

export const UI_SHAPES: Record<UiIconName, readonly Shape[]> = {
  back: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⢀⣤⣤⣄⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⢀⣴⣿⣿⣿⣿⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⢀⣴⣿⣿⣿⣿⠟⠁⠀⠀⠀⠀⠀
    ⠀⠀⠀⢀⣴⣿⣿⣿⣿⠟⠁⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⢸⣿⣿⣿⣿⡁⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠈⠻⣿⣿⣿⣿⣦⡀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠈⠻⣿⣿⣿⣿⣦⡀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠈⠻⣿⣿⣿⣿⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠈⠛⠛⠋⠀⠀⠀⠀⠀
  `),
  plus: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⠀⣀⣀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⢸⣿⣿⡇⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⢸⣿⣿⡇⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⣀⣀⣀⣀⣀⣼⣿⣿⣧⣀⣀⣀⣀⣀⠀⠀
    ⠀⢸⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡇⠀
    ⠀⠀⠉⠉⠉⠉⠉⢻⣿⣿⡟⠉⠉⠉⠉⠉⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⢸⣿⣿⡇⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⢸⣿⣿⡇⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠉⠉⠀⠀⠀⠀⠀⠀⠀⠀
  `),
  close: pixelIcon(`
    ⠀⠀⣀⣀⡀⠀⠀⠀⠀⠀⠀⠀⠀⢀⣀⣀⠀⠀
    ⠀⢸⣿⣿⣿⣦⡀⠀⠀⠀⠀⢀⣴⣿⣿⣿⡇⠀
    ⠀⠈⠻⣿⣿⣿⣿⣦⡀⢀⣴⣿⣿⣿⣿⠟⠁⠀
    ⠀⠀⠀⠈⠻⣿⣿⣿⣿⣿⣿⣿⣿⠟⠁⠀⠀⠀
    ⠀⠀⠀⠀⠀⢈⣿⣿⣿⣿⣿⣿⡁⠀⠀⠀⠀⠀
    ⠀⠀⠀⢀⣴⣿⣿⣿⣿⣿⣿⣿⣿⣦⡀⠀⠀⠀
    ⠀⢀⣴⣿⣿⣿⣿⠟⠁⠈⠻⣿⣿⣿⣿⣦⡀⠀
    ⠀⢸⣿⣿⣿⠟⠁⠀⠀⠀⠀⠈⠻⣿⣿⣿⡇⠀
    ⠀⠀⠉⠉⠁⠀⠀⠀⠀⠀⠀⠀⠀⠈⠉⠉⠀⠀
  `),
  down: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⣠⣤⣤⡀⠀⠀⠀⠀⠀⠀⠀⠀⢀⣤⣤⣄⠀
    ⠀⣿⣿⣿⣿⣦⡀⠀⠀⠀⠀⢀⣴⣿⣿⣿⣿⠀
    ⠀⠈⠻⣿⣿⣿⣿⣦⡀⢀⣴⣿⣿⣿⣿⠟⠁⠀
    ⠀⠀⠀⠈⠻⣿⣿⣿⣿⣿⣿⣿⣿⠟⠁⠀⠀⠀
    ⠀⠀⠀⠀⠀⠈⠻⣿⣿⣿⣿⠟⠁⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠈⠉⠉⠁⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
  `),
  clip: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⢀⣴⣶⣶⣶⣶⣄⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⢀⣴⣿⣿⠟⠛⠛⢿⣿⣷⡄
    ⠀⠀⠀⠀⠀⢀⣴⣿⣿⠟⣡⣤⡀⠀⠀⣿⣿⡇
    ⠀⠀⠀⢀⣴⣿⣿⠟⣡⣾⣿⣿⣿⣿⡆⣿⣿⡇
    ⠀⢀⣴⣿⣿⠟⣡⣾⣿⣿⣿⣿⡿⣫⣾⣿⡿⠃
    ⠀⣿⣿⡟⠁⣾⣿⣿⣿⣿⡿⣫⣾⣿⡿⠋⠀⠀
    ⠀⣿⣿⣧⣀⣨⣿⣿⡿⣫⣾⣿⡿⠋⠀⠀⠀⠀
    ⠀⠈⠻⣿⣿⣿⡿⢫⣾⣿⡿⠋⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠈⠛⠋⠀⠀⠀⠀⠀⠀⠀⠀
  `),
  stop: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⢀⣴⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣦⡀⠀⠀
    ⠀⠀⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠀⠀
    ⠀⠀⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠀⠀
    ⠀⠀⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠀⠀
    ⠀⠀⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠀⠀
    ⠀⠀⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠀⠀
    ⠀⠀⠈⠻⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠟⠁⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
  `),
  tune: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⣀⣀⣀⡀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⢀⣾⣿⣿⣿⣿⣆⠀⠀
    ⣴⣶⣶⣶⣶⣶⣶⣶⣾⣿⣿⣿⣿⣿⣿⣿⣿⣦
    ⠻⠿⠿⠿⠿⠿⠿⠿⠿⠿⣿⣿⣿⣿⣿⡿⠿⠟
    ⠀⠀⠀⣠⣤⣤⣤⡀⠀⠀⠈⠛⠛⠛⠋⠀⠀⠀
    ⣴⣶⣾⣿⣿⣿⣿⣿⣶⣶⣶⣶⣶⣶⣶⣶⣶⣦
    ⠻⣿⣿⣿⣿⣿⣿⣿⣿⡿⠿⠿⠿⠿⠿⠿⠿⠟
    ⠀⠀⠹⣿⣿⣿⣿⡿⠁⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠈⠉⠉⠉⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
  `),
  out: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⣠⣤⣤⣤⣤⣤⣤⣄⠀
    ⠀⣠⣾⣿⣿⣿⣿⠀⠀⠻⠿⠿⠿⣿⣿⣿⣿⠀
    ⠀⣿⣿⡏⠉⠉⠉⠀⠀⠀⠀⣠⣾⣿⣿⣿⣿⠀
    ⠀⣿⣿⡇⠀⠀⠀⠀⠀⣠⣾⣿⡿⠋⢸⣿⣿⠀
    ⠀⣿⣿⡇⠀⠀⠀⣠⣾⣿⡿⠋⠀⠀⠈⠛⠋⠀
    ⠀⣿⣿⡇⠀⠀⠸⣿⡿⠋⠀⠀⠀⣀⣀⡀⠀⠀
    ⠀⣿⣿⡇⠀⠀⠀⠀⠀⠀⠀⠀⠀⣿⣿⡇⠀⠀
    ⠀⢿⣿⣷⣶⣶⣶⣶⣶⣶⣶⣶⣶⣿⣿⠇⠀⠀
    ⠀⠀⠙⠛⠛⠛⠛⠛⠛⠛⠛⠛⠛⠛⠁⠀⠀⠀
  `),
  file: pixelIcon(`
    ⠀⠀⠀⣠⣤⣤⣤⣤⣤⣤⢠⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⢸⣿⣿⣿⣿⣿⣿⣿⢸⣿⣤⠀⠀⠀⠀⠀
    ⠀⠀⢸⣿⣿⣿⣿⣿⣿⣿⢸⣿⣿⣿⣤⠀⠀⠀
    ⠀⠀⢸⣿⣿⣿⣿⣿⣿⣿⣶⣶⣶⣶⣶⡆⠀⠀
    ⠀⠀⢸⣿⣿⠉⠉⠉⠉⠉⠉⠉⠉⣿⣿⡇⠀⠀
    ⠀⠀⢸⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡇⠀⠀
    ⠀⠀⢸⣿⣿⣀⣀⣀⣀⣀⣸⣿⣿⣿⣿⡇⠀⠀
    ⠀⠀⢸⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡇⠀⠀
    ⠀⠀⠀⠙⠛⠛⠛⠛⠛⠛⠛⠛⠛⠛⠋⠀⠀⠀
  `),
  list: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⣾⣿⣷⠀⠀⣾⣿⣿⣿⣿⣿⣿⣿⣿⣿⣷⠀
    ⠀⠙⠛⠋⠀⠀⠙⠛⠛⠛⠛⠛⠛⠛⠛⠛⠋⠀
    ⠀⢀⣀⡀⠀⠀⢀⣀⣀⣀⣀⣀⣀⠀⠀⠀⠀⠀
    ⠀⣿⣿⣿⠀⠀⣿⣿⣿⣿⣿⣿⣿⡇⠀⠀⠀⠀
    ⠀⠈⠉⠁⠀⠀⠈⠉⠉⠉⠉⠉⠉⠀⠀⠀⠀⠀
    ⠀⣠⣤⣄⠀⠀⣠⣤⣤⣤⣤⣤⣤⣤⣤⣤⣄⠀
    ⠀⢿⣿⡿⠀⠀⢿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡿⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
  `),
  send: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⢀⣀⠄
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⢀⣀⣤⣴⣶⣿⣿⠏⠀
    ⠀⠀⠀⠀⣀⣠⣤⣶⣾⣿⣿⡿⠟⣭⣿⡏⠀⠀
    ⠀⠶⣾⣿⣿⣿⣿⣿⠿⠛⠁⣤⣿⣿⡟⠀⠀⠀
    ⠀⠀⠀⠙⠻⠟⠋⠀⠀⣤⣿⣿⣿⡟⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⣤⣿⣿⣿⣿⡟⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠘⣿⣿⣿⡿⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠈⢿⡿⠁⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠈⠁⠀⠀⠀⠀⠀⠀⠀
  `),
  mic: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⢀⣴⣶⣶⣦⡀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⢰⣿⣿⣿⣿⣿⣿⡆⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⢠⣤⣤⣿⣿⣿⣿⡇⠀⠀⠀⠀⠀
    ⠀⠀⣾⣿⡆⢈⣉⣉⣿⣿⣿⣿⡇⢰⣿⣷⠀⠀
    ⠀⠀⣻⣿⡇⠈⠻⣿⣿⣿⣿⠟⠁⢸⣿⣟⠀⠀
    ⠀⠀⢿⣿⣷⣄⠀⠈⠉⠉⠁⠀⣠⣾⣿⡿⠀⠀
    ⠀⠀⠀⠙⢿⣿⣿⣿⣿⣿⣿⣿⣿⡿⠋⠀⠀⠀
    ⠀⠀⠀⠀⠀⣉⣉⣹⣿⣿⣏⣉⣉⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠘⠿⠿⠿⠿⠿⠿⠿⠿⠃⠀⠀⠀⠀
  `),
  server: pixelIcon(`
    ⠀⢀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⡀⠀
    ⢰⣿⣿⠿⠿⠿⠿⠿⣿⣿⣿⣿⣿⡿⠿⣿⣿⡆
    ⢸⣿⣇⠀⠀⠀⠀⠀⣸⣿⣿⣿⣿⡀⠀⣸⣿⡇
    ⠘⢿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡿⠃
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⢠⣾⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣷⡄
    ⢸⣿⡏⠀⠀⠀⠀⠀⢹⣿⣿⣿⣿⠁⠀⢹⣿⡇
    ⠸⣿⣿⣶⣶⣶⣶⣶⣿⣿⣿⣿⣿⣷⣶⣿⣿⠇
    ⠀⠈⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠁⠀
  `),
  gear: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⣴⣶⣶⣦⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⣾⣿⣿⣦⣤⣿⣿⣿⣿⣤⣴⣿⣿⣷⠀⠀
    ⠀⠀⠻⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠟⠀⠀
    ⢀⣤⣤⣿⣿⣿⠟⠁⠀⠀⠈⠻⣿⣿⣿⣤⣤⡀
    ⢸⣿⣿⣿⣿⣿⠀⠀⠀⠀⠀⠀⣿⣿⣿⣿⣿⡇
    ⠈⠛⠛⣿⣿⣿⣦⡀⠀⠀⢀⣴⣿⣿⣿⠛⠛⠁
    ⠀⠀⣴⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣦⠀⠀
    ⠀⠀⢿⣿⣿⠟⠛⣿⣿⣿⣿⠛⠻⣿⣿⡿⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠻⠿⠿⠟⠀⠀⠀⠀⠀⠀⠀
  `),
  quests: pixelIcon(`
    ⠀⣤⣿⣤⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⢻⣿⣿⠀⢸⣿⣿⣿⣿⣿⣦⣀⣀⣀⣀⣀⡀
    ⠀⢸⣿⣿⠀⢸⣿⡟⠛⢻⣿⣿⣿⣿⣿⣿⠏⠀
    ⠀⢸⣿⣿⠀⢸⣿⣧⣤⡄⠀⢸⣿⣿⡿⠃⠀⠀
    ⠀⢸⣿⣿⠀⢸⣿⣿⣿⣿⣿⣿⣿⣿⣷⡄⠀⠀
    ⠀⢸⣿⣿⠀⠸⠿⠿⠿⠿⢿⣿⣿⣿⣿⣿⣆⠀
    ⠀⢸⣿⣿⠀⠀⠀⠀⠀⠀⠀⠈⠉⠉⠉⠉⠉⠁
    ⠀⢸⣿⣿⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠘⠿⠟⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
  `),
  chat: pixelIcon(`
    ⠀⠀⠀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⠀⠀⠀
    ⠀⣠⣾⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣷⣄⠀
    ⠀⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠀
    ⠀⣿⣿⣿⠉⠉⣿⣿⠉⠉⣿⣿⠉⠉⣿⣿⣿⠀
    ⠀⣿⣿⣿⣶⣶⣿⣿⣶⣶⣿⣿⣶⣶⣿⣿⣿⠀
    ⠀⢿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡿⠀
    ⠀⠀⠙⣿⣿⣿⣿⠿⠿⠿⠿⠿⠿⠿⠿⠋⠀⠀
    ⠀⠀⠀⣿⡿⠋⠁⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠋⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
  `),
  inbox: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⢰⣶⣶⡆⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⢸⣿⣿⡇⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⣀⣀⣀⣸⣿⣿⣇⣀⣀⣀⠀⠀⠀⠀
    ⠀⠀⣾⣿⡏⠛⣿⣿⣿⣿⣿⣿⠛⢹⣿⣷⠀⠀
    ⠀⣼⣿⡟⠀⠀⠀⠛⣿⣿⠛⠀⠀⠀⢻⣿⣧⠀
    ⢰⣿⣿⣥⣤⣤⣄⠀⠀⠀⠀⣠⣤⣤⣬⣿⣿⡆
    ⢸⣿⣿⣿⣿⣿⣿⣦⣤⣤⣴⣿⣿⣿⣿⣿⣿⡇
    ⠘⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠃
    ⠀⠀⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠀⠀
  `),
  map: pixelIcon(`
    ⠀⠀⠀⠀⢀⠀⢀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⡀
    ⠀⣀⣤⣾⣿⠀⢸⣿⣶⣤⣀⠀⠀⢀⣠⣶⣿⡇
    ⢸⣿⣿⣿⣿⠀⢸⣿⣿⣿⣿⡇⠀⣿⣿⣿⣿⡇
    ⢸⣿⣿⣀⣀⠀⢸⡏⠉⢹⣿⡇⠀⣿⣿⡇⠀⠀
    ⢀⣀⣸⣿⣿⠀⢸⣷⣶⡾⠿⠇⠀⠉⠉⣿⣿⡇
    ⢸⣿⣿⣿⣿⠀⢸⣿⣿⣧⣤⡄⠀⣶⣶⣿⣿⡇
    ⢸⣿⣿⣿⣿⠀⢸⣿⣿⣿⣿⡇⠀⣿⣿⣿⣿⡇
    ⢸⣿⣿⠟⠋⠀⠈⠛⠿⣿⣿⡇⠀⣿⣿⠿⠛⠁
    ⠘⠉⠀⠀⠀⠀⠀⠀⠀⠀⠉⠃⠀⠋⠁⠀⠀⠀
  `),
  heroes: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⣠⣶⣶⣄⠀⠀⠀⠀⠀⠀⠀
    ⠀⢳⣄⡀⢀⣴⣿⣿⣿⣿⣿⣿⣦⡀⢀⣠⡞⠀
    ⠀⠘⣿⣿⡿⠿⠿⠿⣿⣿⠿⠿⠿⢿⣿⣿⠃⠀
    ⠀⠀⠈⢻⣇⣀⣀⠀⣿⣿⠀⣀⣀⣸⡟⠁⠀⠀
    ⠀⠀⠀⠈⠻⣿⡿⢶⣿⣿⡶⢿⣿⠟⠁⠀⠀⠀
    ⠀⠀⠀⠀⠀⠈⠃⠘⠛⠛⠃⠘⠁⠀⠀⠀⠀⠀
    ⠀⢀⣴⣶⣦⣾⣷⣤⠄⠠⣤⣾⣷⣴⣶⣦⡀⠀
    ⠀⢿⣿⣿⣿⣿⣿⣿⣦⣴⣿⣿⣿⣿⣿⣿⡿⠀
    ⠀⠀⠙⠛⠋⠙⠛⠛⠛⠛⠛⠛⠋⠙⠛⠋⠀⠀
  `),
  trophy: pixelIcon(`
    ⠀⠀⠀⢀⣤⣤⣤⣤⣤⣤⣤⣤⣤⣤⡀⠀⠀⠀
    ⠀⠀⣠⣼⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣧⣄⠀⠀
    ⢠⣾⡟⠛⣿⣿⣿⠿⠉⠉⠿⣿⣿⣿⠛⢻⣷⡄
    ⢸⣿⡇⠀⣿⣿⣿⣶⣀⣀⣶⣿⣿⣿⠀⢸⣿⡇
    ⠈⠻⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠟⠁
    ⠀⠀⠈⠉⠉⠙⢿⣿⣿⣿⣿⡿⠋⠉⠉⠁⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⢹⣿⣿⡏⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⢀⣤⣤⣼⣿⣿⣧⣤⣤⡀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠘⠿⠿⠿⠿⠿⠿⠿⠿⠃⠀⠀⠀⠀
  `),
  search: pixelIcon(`
    ⠀⠀⠀⠀⢀⣤⣤⣤⣤⣤⡀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⢀⣴⣿⣿⣿⣿⣿⣿⣿⣦⡀⠀⠀⠀⠀⠀
    ⠀⣴⣿⣿⡿⠋⠀⠀⠀⠙⢿⣿⣿⣦⠀⠀⠀⠀
    ⠀⣿⣿⣿⠀⠀⠀⠀⠀⠀⠀⣿⣿⣿⠀⠀⠀⠀
    ⠀⣿⣿⣿⣄⠀⠀⠀⠀⠀⣠⣿⣿⣿⠀⠀⠀⠀
    ⠀⠈⠻⣿⣿⣷⣤⣤⣤⣾⣿⣿⣿⣧⡀⠀⠀⠀
    ⠀⠀⠀⠈⠻⣿⣿⣿⣿⣿⠿⣿⣿⣿⣿⣦⡀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠈⠻⣿⣿⣿⣿⣦
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠈⠻⣿⣿⡿
  `),
  voice: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⠀⣠⣄⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⡀⠀⢸⣿⣿⡇⠀⢀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⣾⣿⡆⢸⣿⣿⡇⢰⣿⣷⠀⠀⠀⠀
    ⢠⣾⣦⠀⣿⣿⡇⢸⣿⣿⡇⢸⣿⣿⠀⣴⣷⡄
    ⢸⣿⣿⠀⣿⣿⡇⢸⣿⣿⡇⢸⣿⣿⠀⣿⣿⡇
    ⠘⢿⠟⠀⣿⣿⡇⢸⣿⣿⡇⢸⣿⣿⠀⠻⡿⠃
    ⠀⠀⠀⠀⠻⡿⠃⢸⣿⣿⡇⠘⢿⠟⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⢸⣿⣿⡇⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠙⠋⠀⠀⠀⠀⠀⠀⠀⠀
  `),
  picture: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⢀⣴⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣦⡀
    ⢸⣿⣿⠉⠉⠉⠉⠉⠉⠉⠉⢉⡉⠉⠉⣿⣿⡇
    ⢸⣿⣿⠀⠀⠀⠀⠀⠀⠀⠰⣿⣿⠆⠀⣿⣿⡇
    ⢸⣿⣿⠀⠀⣠⣶⣄⠀⠀⠀⠈⠁⠀⠀⣿⣿⡇
    ⢸⣿⣿⣠⣾⣿⣿⣿⣷⣄⠀⣠⣾⣤⠀⣿⣿⡇
    ⢸⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡇
    ⠈⠻⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠟⠁
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
  `),
  check: pixelIcon(tickPixels),
  bolt: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⣴⣿⣿⣿⠗⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⣰⣾⣿⡿⠏⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⢀⣠⣿⣿⡿⠛⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⢀⣤⣾⣿⣿⣿⣅⣀⣀⣀⣀⡀⠀⠀⠀
    ⠀⠀⠀⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠀⠀⠀
    ⠀⠀⠀⠈⠉⠉⠉⠉⢙⣿⣿⣿⡿⠛⠁⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⣤⣾⣿⣿⠋⠁⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⢀⣴⣾⣿⡿⠏⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠸⣿⣿⠟⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
  `),
  clock: pixelIcon(`
    ⠀⠀⠀⠀⢀⣴⣶⣶⣶⣶⣶⣶⣦⡀⠀⠀⠀⠀
    ⠀⠀⢀⣴⣿⣿⠟⠛⠛⠛⠛⠻⣿⣿⣦⡀⠀⠀
    ⢀⣴⣿⣿⠟⠁⠀⠀⣶⣶⠀⠀⠈⠻⣿⣿⣦⡀
    ⢸⣿⣿⠁⠀⠀⠀⠀⣿⣿⠀⠀⠀⠀⠈⣿⣿⡇
    ⢸⣿⣿⠀⠀⠀⠀⠀⣿⣿⣶⣄⡀⠀⠀⣿⣿⡇
    ⢸⣿⣿⡀⠀⠀⠀⠀⠈⠛⢿⣿⣿⡆⢀⣿⣿⡇
    ⠈⠻⣿⣿⣦⡀⠀⠀⠀⠀⠀⠈⢉⣴⣿⣿⠟⠁
    ⠀⠀⠈⠻⣿⣿⣦⣤⣤⣤⣤⣴⣿⣿⠟⠁⠀⠀
    ⠀⠀⠀⠀⠈⠻⠿⠿⠿⠿⠿⠿⠟⠁⠀⠀⠀⠀
  `),
  repair: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⠀⣠⣾⣿⣿⡿⠂⠀⣾⣦⡀
    ⠀⠀⠀⠀⠀⠀⠀⢸⣿⣿⡿⠁⠀⠀⣰⣿⣿⣿
    ⠀⠀⠀⠀⠀⠀⠀⢸⣿⣿⣿⣶⣶⣿⣿⣿⣿⡿
    ⠀⠀⠀⠀⠀⠀⠀⣼⣿⣿⣿⣿⣿⣿⣿⡟⠉⠀
    ⠀⠀⠀⠀⠀⣰⣾⣿⣿⣿⣿⡿⠟⠛⠋⠀⠀⠀
    ⠀⠀⢀⣠⣿⣿⣿⣿⣿⡿⠛⠀⠀⠀⠀⠀⠀⠀
    ⢀⣤⣾⣿⣿⢿⣿⣿⣿⠁⠀⠀⠀⠀⠀⠀⠀⠀
    ⣿⣿⣿⣿⣷⣴⣿⠿⠋⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠈⠻⣿⣿⣿⡿⠃⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
  `),
  next: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⢀⣀⡀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⣿⣿⣿⣆⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠈⠛⢿⣿⣿⣄⡀⠀⠀⠀⠀⠀
    ⢀⣀⣀⣀⣀⣀⣀⣀⣨⣿⣿⣿⣷⣤⡀⠀⠀⠀
    ⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠀⠀⠀
    ⠈⠉⠉⠉⠉⠉⠉⠉⢙⣿⣿⣿⡿⠛⠁⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⢀⣤⣾⣿⣿⠋⠁⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⣿⣿⣿⠏⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠈⠉⠁⠀⠀⠀⠀⠀⠀⠀⠀⠀
  `),
  now: pixelIcon(drivePixels),
  you: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⣀⣶⣶⣀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⣀⣶⣿⠿⠿⣿⣶⣀⠀⠀⠀⠀⠀
    ⠀⠀⠀⣀⣶⣿⠿⠉⣶⣶⠉⠿⣿⣶⣀⠀⠀⠀
    ⠀⣀⣶⣿⠿⠉⠀⠀⣿⣿⠀⠀⠉⠿⣿⣶⣀⠀
    ⠶⣿⣿⣉⠀⠀⠀⠀⠿⠿⠀⠀⠀⠀⣉⣿⣿⠶
    ⠀⠉⠿⣿⣶⣀⠀⠀⣤⣤⠀⠀⣀⣶⣿⠿⠉⠀
    ⠀⠀⠀⠉⠿⣿⣶⣀⠛⠛⣀⣶⣿⠿⠉⠀⠀⠀
    ⠀⠀⠀⠀⠀⠉⠿⣿⣶⣶⣿⠿⠉⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠉⠿⠿⠉⠀⠀⠀⠀⠀⠀⠀
  `),
  keys: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⢀⣤⣤⣤⣤⣤⣤⣤⣤⣤⣤⣤⣤⣤⣤⡀⠀
    ⣴⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣦
    ⣿⣯⣨⣿⣯⣨⣿⣯⣨⣿⣯⣨⣿⣯⣨⣿⣿⣿
    ⣿⣿⣿⠟⢿⣿⠟⢿⣿⠟⢿⣿⠟⢿⣿⠟⢿⣿
    ⣿⣿⣿⣷⣿⣿⣷⣿⣿⣷⣿⣿⣷⣿⣿⣷⣿⣿
    ⠻⣿⣿⣅⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣨⣿⣿⠟
    ⠀⠈⠛⠛⠛⠛⠛⠛⠛⠛⠛⠛⠛⠛⠛⠛⠁⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
  `),
  info: pixelIcon(`
    ⠀⠀⠀⢀⣀⣠⣾⣿⣿⣿⣿⣷⣄⣀⡀⠀⠀⠀
    ⠀⢀⣴⣿⣿⡿⠟⠛⠛⠛⠛⠻⢿⣿⣿⣦⡀⠀
    ⠀⣸⣿⡿⠛⠀⠀⠠⣶⣶⠄⠀⠀⠛⢿⣿⣇⠀
    ⣾⣿⣿⠁⠀⠀⢀⣀⣀⣀⠀⠀⠀⠀⠈⣿⣿⣷
    ⣿⣿⣿⠀⠀⠀⠙⢿⣿⣿⡇⠀⠀⠀⠀⣿⣿⣿
    ⢿⣿⣿⡀⠀⠀⠀⣸⣿⣿⣇⠀⠀⠀⢀⣿⣿⡿
    ⠀⢹⣿⣷⣤⣀⠴⠿⠿⠿⠿⠦⣀⣤⣾⣿⡏⠀
    ⠀⠈⠻⣿⣿⣿⣦⣤⣤⣤⣤⣴⣿⣿⣿⠟⠁⠀
    ⠀⠀⠀⠈⠉⠙⢿⣿⣿⣿⣿⡿⠋⠉⠁⠀⠀⠀
  `),
  empty: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⣴⣿⣿⣦⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⣰⣾⣿⣿⣿⣿⣷⣆⠀⠀⠀⠀⠀
    ⠀⠀⢀⣠⣿⣿⡿⠛⠉⠉⠛⢿⣿⣿⣄⡀⠀⠀
    ⢀⣤⣾⣿⣿⠋⠁⠀⠀⠀⠀⠈⠙⣿⣿⣷⣤⡀
    ⣿⣿⣿⣿⡇⠀⠀⠀⠀⠀⠀⠀⠀⢸⣿⣿⣿⣿
    ⠈⠛⢿⣿⣿⣄⡀⠀⠀⠀⠀⢀⣠⣿⣿⡿⠛⠁
    ⠀⠀⠈⠙⣿⣿⣷⣤⣀⣀⣤⣾⣿⣿⠋⠁⠀⠀
    ⠀⠀⠀⠀⠀⠹⢿⣿⣿⣿⣿⡿⠏⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠻⣿⣿⠟⠀⠀⠀⠀⠀⠀⠀
  `),
  first: pixelIcon(`
    ⠀⠀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⠀⠀
    ⠀⢸⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡇⠀
    ⠀⠀⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⣴⣿⣿⣦⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⣰⣾⣿⣿⣿⣿⣷⣆⠀⠀⠀⠀⠀
    ⠀⠀⠀⢴⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡦⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⢹⣿⣿⡏⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⢸⣿⣿⡇⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠉⠉⠀⠀⠀⠀⠀⠀⠀⠀
  `),
}

export const UI_ICON_NAMES = Object.keys(UI_SHAPES) as UiIconName[]

/** Renders a core pixel icon on a 36x36 grid. */
export function uiIcon(name: UiIconName, opts?: SigilOpts): string {
  return renderIcon("0 0 36 36", UI_SHAPES[name], opts)
}

// ============================================================================
// 2. QUEST STATE EMBLEMS (36x36 grid — 6 states told apart without color)
//    `judging` and `live` are reused by `stepEmblem`.
// ============================================================================

export type QuestStateName = "planned" | "building" | "waiting" | "judging" | "live" | "stuck"

export const QUEST_STATE_SHAPES: Record<QuestStateName, readonly Shape[]> = {
  planned: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⣀⣶⣶⣀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⣀⣶⣿⣿⣿⣿⣶⣀⠀⠀⠀⠀⠀
    ⠀⠀⠀⣀⣶⣿⣿⠛⠀⠀⠛⣿⣿⣶⣀⠀⠀⠀
    ⠀⣀⣶⣿⣿⠛⠀⠀⣀⣀⠀⠀⠛⣿⣿⣶⣀⠀
    ⠶⣿⣿⣿⠀⠀⠀⠶⣿⣿⠶⠀⠀⠀⣿⣿⣿⠶
    ⠀⠉⠿⣿⣿⣤⠀⠀⠉⠉⠀⠀⣤⣿⣿⠿⠉⠀
    ⠀⠀⠀⠉⠿⣿⣿⣤⠀⠀⣤⣿⣿⠿⠉⠀⠀⠀
    ⠀⠀⠀⠀⠀⠉⠿⣿⣿⣿⣿⠿⠉⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠉⠿⠿⠉⠀⠀⠀⠀⠀⠀⠀
  `),
  building: pixelIcon(drivePixels),
  waiting: pixelIcon(`
    ⠀⠀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⠀⠀
    ⠀⢸⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡇⠀
    ⠀⠸⣿⣿⣟⠉⠉⠉⠉⠉⠉⠉⠉⣻⣿⣿⠇⠀
    ⠀⠀⠈⠙⣿⣦⣄⣀⣀⣀⣀⣠⣴⣿⠋⠁⠀⠀
    ⠀⠀⠀⠀⠀⠹⣿⣿⣿⣿⣿⣿⠏⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⣀⣼⡿⠛⠉⠉⠛⢿⣧⣀⠀⠀⠀⠀
    ⠀⠀⣠⣴⣿⠋⠁⠀⣀⣀⠀⠈⠙⣿⣦⣄⠀⠀
    ⠀⢸⣿⣿⣷⣤⣤⣾⣿⣿⣷⣤⣤⣾⣿⣿⡇⠀
    ⠀⠸⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠇⠀
  `),
  judging: pixelIcon(scalesPixels),
  live: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⠀⢰⡆⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⢠⣿⣿⡄⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⢀⣿⣿⣿⣿⡀⠀⠀⠀⠀⠀⠀
    ⠀⠀⢀⣀⣤⣶⣿⣿⠿⠿⣿⣿⣶⣤⣀⡀⠀⠀
    ⠰⢾⣿⣿⣿⣿⣿⣉⠀⠀⣉⣿⣿⣿⣿⣿⡷⠆
    ⠀⠀⠈⠉⠛⠿⣿⣿⣶⣶⣿⣿⠿⠛⠉⠁⠀⠀
    ⠀⠀⠀⠀⠀⠀⠈⣿⣿⣿⣿⠁⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠘⣿⣿⠃⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠸⠇⠀⠀⠀⠀⠀⠀⠀⠀
  `),
  stuck: pixelIcon(`
    ⠀⠀⠀⠀⣴⣿⣿⣿⣿⣿⣿⣿⣿⣿⠗⠀⠀⠀
    ⠀⠀⣰⣾⣿⣿⣿⣿⣿⣿⣿⡿⠏⠀⠀⣠⣤⣄
    ⣴⣿⣿⣿⣿⣿⣿⣿⣿⡿⠛⠀⠀⣀⣼⣿⣿⣿
    ⣿⣿⣿⣿⣿⣿⣿⣿⠋⠁⠀⠀⠺⣿⣿⣿⣿⣿
    ⣿⣿⣿⣿⡿⠛⠛⠁⠀⠀⢀⣤⣤⣾⣿⣿⣿⣿
    ⣿⣿⣿⣿⣿⡦⠀⠀⢀⣠⣿⣿⣿⣿⣿⣿⣿⣿
    ⣿⣿⣿⡟⠉⠀⠀⣤⣾⣿⣿⣿⣿⣿⣿⣿⣿⠟
    ⠙⠛⠋⠀⠀⣰⣾⣿⣿⣿⣿⣿⣿⣿⡿⠏⠀⠀
    ⠀⠀⠀⢴⣿⣿⣿⣿⣿⣿⣿⣿⣿⠟⠀⠀⠀⠀
  `),
}

export const QUEST_STATE_NAMES = Object.keys(QUEST_STATE_SHAPES) as QuestStateName[]

/** Renders one of the 6 Quest State emblems on a 36x36 grid. */
export function questState(state: QuestStateName, opts?: SigilOpts): string {
  return renderIcon("0 0 36 36", QUEST_STATE_SHAPES[state], opts)
}

// ============================================================================
// 3. STEP EMBLEMS (36x36 grid: Plan, Build, Check, Judge, Live)
//    One meaning, one sign: `judge` uses `judging`; `live` uses `live`.
// ============================================================================

export type StepName = "plan" | "build" | "check" | "judge" | "live"

export const STEP_SHAPES: Record<StepName, readonly Shape[]> = {
  plan: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⢀⣴⣿⣿⣦⡀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⣿⣿⣿⣿⣿⣿⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⢠⣾⣿⣿⣿⣿⣿⣿⣷⡄⠀⠀⠀⠀
    ⠀⠀⠀⠀⢸⣿⣿⡏⠀⠀⢹⣿⣿⡇⠀⠀⠀⠀
    ⠀⠀⠀⣠⣾⣿⠟⠁⠀⠀⠈⠻⣿⣷⣄⠀⠀⠀
    ⠀⠀⢀⣿⣿⣿⡀⠀⠀⠀⠀⢀⣿⣿⣿⡀⠀⠀
    ⠀⢰⣿⣿⣿⠿⠿⣿⣿⣿⣿⠿⠿⣿⣿⣿⡆⠀
    ⣠⣾⣿⠏⠀⠀⠀⠈⠛⠛⠁⠀⠀⠀⠹⣿⣷⣄
    ⢿⣿⡿⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⢿⣿⡿
  `),
  build: pixelIcon(`
    ⠀⠀⠀⠀⠀⢠⣾⣿⣿⣿⣦⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⣠⣶⣿⣿⣿⣿⣿⣿⣷⣆⠀⠀⠀⠀⠀
    ⠀⠀⠀⠈⠉⠙⠻⣿⣿⣿⣿⣿⣿⣿⣄⡀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⣽⣿⣿⣿⣿⣿⣿⣿⣷⣤⡀
    ⠀⠀⠀⠀⠀⣰⣾⣿⣿⣿⠿⠛⠛⠿⣿⣿⣿⣿
    ⠀⠀⢀⣠⣿⣿⣿⣿⠟⠃⠀⠀⠀⠀⠘⢿⠟⠁
    ⢀⣤⣾⣿⣿⣿⡟⠉⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠙⢿⣿⣿⡿⠁⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠉⠉⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
  `),
  check: pixelIcon(tickPixels),
  judge: QUEST_STATE_SHAPES.judging,
  live: QUEST_STATE_SHAPES.live,
}

export const STEP_NAMES = Object.keys(STEP_SHAPES) as StepName[]

/** Renders one of the 5 Quest Step emblems on a 36x36 grid. */
export function stepEmblem(step: StepName, opts?: SigilOpts): string {
  return renderIcon("0 0 36 36", STEP_SHAPES[step], opts)
}

// ============================================================================
// 4. CLASS CRESTS (36x36 grid: Smith, Scout, Healer, Mason, Seer, Warden)
// ============================================================================

export type ClassCrestName = "smith" | "scout" | "healer" | "mason" | "seer" | "warden"

export const CLASS_CREST_SHAPES: Record<ClassCrestName, readonly Shape[]> = {
  smith: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⢀⣴⣿⣿⣦⡀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠙⢿⣿⣿⡿⠋⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠉⠉⠀⠀⠀⠀⠀⠀⠀⠀
    ⣾⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣷
    ⠙⢿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡿⠋
    ⠀⠀⠉⠉⠛⢿⣿⣿⣿⣿⣿⣿⡿⠛⠉⠉⠀⠀
    ⠀⠀⠀⠀⠀⢨⣿⣿⣿⣿⣿⣿⡅⠀⠀⠀⠀⠀
    ⠀⠀⠀⢀⣶⣿⣿⣿⣿⣿⣿⣿⣿⣶⡀⠀⠀⠀
    ⠀⠠⣾⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣷⠄⠀
  `),
  scout: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⢰⣿⣿⡆⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⣠⣾⣿⣿⣷⣄⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⢿⣿⣿⣿⣿⡿⠀⠀⠀⠀⠀⠀
    ⣾⣿⣿⣿⣦⡀⠀⢹⣿⣿⡏⠀⢀⣴⣿⣿⣿⣷
    ⠙⠿⣿⣿⣿⣿⠀⢸⣿⣿⡇⠀⣿⣿⣿⣿⡿⠋
    ⠀⠀⠘⣿⣿⡿⠀⢸⣿⣿⡇⠀⠈⢻⣿⣿⠇⠀
    ⠀⠀⠀⠻⠋⠀⠀⢸⣿⣿⡇⠀⠀⠘⠟⠁⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⢸⣿⣿⡇⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠉⠉⠀⠀⠀⠀⠀⠀⠀⠀
  `),
  healer: pixelIcon(`
    ⠀⠀⠀⠀⠀⣀⣀⠀⠀⠀⠀⣀⣀⠀⠀⠀⠀⠀
    ⠀⠀⠀⢀⣾⣿⣿⡇⠀⠀⢸⣿⣿⣷⡀⠀⠀⠀
    ⠀⣀⣼⡿⠛⠉⠉⢱⣶⣶⡎⠉⠉⠛⢿⣧⣀⠀
    ⣾⣿⣿⠁⠀⣀⣀⣼⣿⣿⣧⣀⣀⠀⠈⣿⣿⣷
    ⣿⣿⣿⠀⠈⠛⠛⢿⣿⣿⡿⠛⠛⠁⠀⣿⣿⣿
    ⢿⣿⣿⡀⢠⣶⣶⣿⣿⣿⣿⣶⣶⡄⢀⣿⣿⡿
    ⠀⠉⢻⣿⣧⣀⣀⡹⠿⠿⢏⣀⣀⣼⣿⡟⠉⠀
    ⠀⠀⠀⠈⢿⣿⣿⡇⠀⠀⢸⣿⣿⡿⠁⠀⠀⠀
    ⠀⠀⠀⠀⠀⠉⠉⠀⠀⠀⠀⠉⠉⠀⠀⠀⠀⠀
  `),
  mason: pixelIcon(`
    ⠀⠀⣀⣀⠀⠀⠀⠀⣀⣀⠀⠀⠀⠀⣀⣀⠀⠀
    ⠀⢸⣿⣿⡇⠀⠀⢸⣿⣿⡇⠀⠀⢸⣿⣿⡇⠀
    ⠀⢸⣿⣿⣿⣶⣶⣿⣿⣿⣿⣶⣶⣿⣿⣿⡇⠀
    ⠀⢸⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡇⠀
    ⠀⢸⣿⣿⣿⣿⣿⠿⠛⠛⠿⣿⣿⣿⣿⣿⡇⠀
    ⠀⢸⣿⣿⣿⣿⠃⠀⠀⠀⠀⠘⣿⣿⣿⣿⡇⠀
    ⠀⢸⣿⣿⣿⣿⠀⠀⠀⠀⠀⠀⣿⣿⣿⣿⡇⠀
    ⠀⢸⣿⣿⣿⣿⠀⠀⠀⠀⠀⠀⣿⣿⣿⣿⡇⠀
    ⠀⠀⠉⠉⠉⠁⠀⠀⠀⠀⠀⠀⠈⠉⠉⠉⠀⠀
  `),
  seer: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⣠⣤⣤⣤⣤⣄⠀⠀⠀⠀⠀⠀
    ⠀⠀⢀⣴⣶⣾⣿⣿⣿⣿⣿⣿⣷⣶⣦⡀⠀⠀
    ⢀⣤⣾⣿⣿⠋⠁⠀⣀⣀⠀⠈⠙⣿⣿⣷⣤⡀
    ⣿⣿⣿⣿⡇⠀⠀⢸⣿⣿⡇⠀⠀⢸⣿⣿⣿⣿
    ⠈⠛⢿⣿⣿⣄⡀⠀⠉⠉⠀⢀⣠⣿⣿⡿⠛⠁
    ⠀⠀⠈⠻⠿⢿⣿⣿⣿⣿⣿⣿⡿⠿⠟⠁⠀⠀
    ⠀⠀⠀⠀⠀⠀⠙⠛⠛⠛⠛⠋⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
  `),
  warden: pixelIcon(`
    ⠀⠀⠀⠀⠀⣀⣀⣴⣿⣿⣦⣀⣀⠀⠀⠀⠀⠀
    ⠀⢀⣤⣤⣾⣿⣿⣿⣿⣿⣿⣿⣿⣷⣤⣤⡀⠀
    ⠀⢸⣿⣿⡟⠉⠉⠉⠉⠉⠉⠉⠉⢻⣿⣿⡇⠀
    ⠀⢸⣿⣿⡇⠀⢀⣴⣿⣿⣦⡀⠀⢸⣿⣿⡇⠀
    ⠀⢸⣿⣿⡇⠀⠙⢿⣿⣿⡿⠋⠀⢸⣿⣿⡇⠀
    ⠀⠸⣿⣿⣇⠀⠀⠀⠉⠉⠀⠀⠀⣸⣿⣿⠇⠀
    ⠀⠀⠈⠙⣿⣦⡄⠀⠀⠀⠀⢠⣴⣿⠋⠁⠀⠀
    ⠀⠀⠀⠀⠀⠹⢿⣶⣤⣤⣶⡿⠏⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠻⣿⣿⠟⠀⠀⠀⠀⠀⠀⠀
  `),
}

export const CLASS_CREST_NAMES = Object.keys(CLASS_CREST_SHAPES) as ClassCrestName[]

/** Renders one of the 6 Class Crests on a 36x36 grid. */
export function classCrest(cls: ClassCrestName, opts?: SigilOpts): string {
  return renderIcon("0 0 36 36", CLASS_CREST_SHAPES[cls], opts)
}

// ============================================================================
// 5. ANGEL OF JUDGEMENT SIGN (36x36 compact boss sign simplified from 256px)
//    Exported as both `judgeSign` (preserved name) and `angelSign` (alias).
//    Silhouettes at 32px:
//    - waiting:  a closed drop (folded blade-wings cloak, whole halo, level scales)
//    - fighting: flared wings, raised halo and extended arms
//    - beaten:   a low triangle of folded wings above a lowered halo
// ============================================================================

export type JudgeState = "waiting" | "fighting" | "beaten"
export type AngelState = JudgeState

const JUDGE_SIGN_SHAPES: Record<JudgeState, readonly Shape[]> = {
  waiting: pixelIcon(`
    ⠀⠀⠀⢀⣴⣿⣿⣿⣿⣿⣿⣿⣿⣦⡀⠀⠀⠀
    ⠀⠀⠀⣿⣿⣿⠟⠛⠛⠛⠛⠻⣿⣿⣿⠀⠀⠀
    ⠀⠀⠀⢿⣿⡿⠀⢠⣶⣶⡄⠀⢿⣿⡿⠀⠀⠀
    ⢀⣀⣀⣀⣀⣀⣀⣼⣿⣿⣧⣀⣀⣀⣀⣀⣀⡀
    ⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿
    ⠈⢻⣿⣿⡟⠉⠉⢻⣿⣿⡟⠉⠉⢻⣿⣿⡟⠁
    ⠀⠘⢿⣿⣧⣀⣀⣼⣿⣿⣧⣀⣀⣼⣿⡿⠃⠀
    ⠀⠀⠀⠈⠿⣿⣿⣿⣿⣿⣿⣿⣿⠿⠁⠀⠀⠀
    ⠀⠀⠀⠀⠀⠘⢿⣿⣿⣿⣿⡿⠃⠀⠀⠀⠀⠀
  `),
  fighting: pixelIcon(`
    ⣾⣿⣷⠀⠀⢠⣾⣿⣿⣿⣿⣷⡄⠀⠀⣾⣿⣷
    ⣿⣿⣿⣦⣶⡿⠟⠛⠛⠛⠛⠻⢿⣶⣴⣿⣿⣿
    ⠈⠛⢿⣿⣟⠀⠀⣀⣀⣀⣀⠀⠀⣻⣿⡿⠛⠁
    ⢀⣀⣨⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣅⣀⡀
    ⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿
    ⠈⠉⠉⠉⣻⣿⣿⣿⣿⣿⣿⣿⣿⣟⠉⠉⠉⠁
    ⠀⠀⢠⣴⣿⠿⠿⣿⣿⣿⣿⠿⠿⣿⣦⡄⠀⠀
    ⣠⣶⣿⠏⠀⠀⠀⢸⣿⣿⡇⠀⠀⠀⠹⣿⣶⣄
    ⢿⣿⡿⠀⠀⠀⠀⠸⣿⣿⠇⠀⠀⠀⠀⢿⣿⡿
  `),
  beaten: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⣠⣤⣤⣤⣤⣄⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⢿⣿⣿⣿⣿⡿⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⣀⣀⣽⣿⣿⣯⣀⣀⠀⠀⠀⠀⠀
    ⠀⠀⠀⢀⣾⣿⣿⣿⣿⣿⣿⣿⣿⣷⡀⠀⠀⠀
    ⠀⣀⣼⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣧⣀⠀
    ⣾⣿⣿⡿⣿⣿⣿⡏⠀⠀⢹⣿⣿⣿⢿⣿⣿⣷
    ⠙⠛⠛⣤⣾⣿⣿⣷⣤⣤⣾⣿⣿⣷⣤⠛⠛⠋
    ⠀⠀⠀⢿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡿⠀⠀⠀
  `),
}

export const JUDGE_STATES: readonly JudgeState[] = ["waiting", "fighting", "beaten"]
export const ANGEL_STATES: readonly AngelState[] = JUDGE_STATES

/** Renders the compact 36x36 Angel of Judgement boss sign (for cards, strips, and atlas markers). */
export function judgeSign(state: JudgeState, opts?: SigilOpts): string {
  return renderIcon("0 0 36 36", JUDGE_SIGN_SHAPES[state], opts)
}

/** Alias of `judgeSign` for the Angel of Judgement. */
export const angelSign = judgeSign
