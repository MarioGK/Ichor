import { pixelIcon } from "./pixel-icon.ts"

export type SigilTone = "dark" | "light" | "mono" | "dim"
export type FillKey = "s1" | "s2" | "s3" | "r1" | "r2" | "r3" | "k"

export type SigilOpts = {
  tone?: SigilTone
  active?: boolean
  size?: number
  className?: string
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

const ICON_COLOR: Record<SigilTone, string> = { dark: "#f4f5f8", light: "#15171d", mono: "currentColor", dim: "#8b93a3" }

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

export type UiIconName =
  | "back" | "plus" | "close" | "down"
  | "send" | "clip" | "mic" | "stop"
  | "tune" | "server" | "gear" | "out"
  | "file" | "quests" | "chat" | "list"
  | "inbox" | "heroes" | "trophy"
  | "search" | "voice" | "picture"
  | "check" | "bolt" | "clock" | "repair"
  | "next" | "now" | "you" | "keys"
  | "info" | "empty" | "first"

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
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⢠⣤⣤⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⢀⣀⣶⣾⡿⠿⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⢠⣼⣿⣿⡟⠃⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⣶⣾⡿⠿⠉⠁⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⣿⣿⡇⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠿⢿⣷⣶⣀⡀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠘⢻⣿⣿⣧⡄⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠈⠉⠿⢿⣷⣶⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠘⠛⠛⠀⠀⠀⠀⠀
  `),
  plus: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⢠⣤⣤⣤⣤⡄⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⢸⣿⣿⣿⣿⡇⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⢸⣿⣿⣿⣿⡇⠀⠀⠀⠀⠀⠀
    ⠀⣶⣶⣶⣶⣶⣾⣿⣿⣿⣿⣷⣶⣶⣶⣶⣶⠀
    ⠀⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠀
    ⠀⠿⠿⠿⠿⠿⢿⣿⣿⣿⣿⡿⠿⠿⠿⠿⠿⠀
    ⠀⠀⠀⠀⠀⠀⢸⣿⣿⣿⣿⡇⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⢸⣿⣿⣿⣿⡇⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠘⠛⠛⠛⠛⠃⠀⠀⠀⠀⠀⠀
  `),
  close: pixelIcon(`
    ⠀⣤⣤⡄⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⢠⣤⣤⠀
    ⠀⠿⢿⣷⣶⣀⡀⠀⠀⠀⠀⢀⣀⣶⣾⡿⠿⠀
    ⠀⠀⠘⢻⣿⣿⣧⡄⠀⠀⢠⣼⣿⣿⡟⠃⠀⠀
    ⠀⠀⠀⠈⠉⠿⢿⣷⣶⣶⣾⡿⠿⠉⠁⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⢸⣿⣿⣿⣿⡇⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⢀⣀⣶⣾⡿⠿⠿⢿⣷⣶⣀⡀⠀⠀⠀
    ⠀⠀⢠⣼⣿⣿⡟⠃⠀⠀⠘⢻⣿⣿⣧⡄⠀⠀
    ⠀⣶⣾⡿⠿⠉⠁⠀⠀⠀⠀⠈⠉⠿⢿⣷⣶⠀
    ⠀⠛⠛⠃⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠘⠛⠛⠀
  `),
  down: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⣤⣤⡄⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⢠⣤⣤⠀
    ⠀⠿⢿⣷⣶⣀⡀⠀⠀⠀⠀⢀⣀⣶⣾⡿⠿⠀
    ⠀⠀⠘⢻⣿⣿⣧⡄⠀⠀⢠⣼⣿⣿⡟⠃⠀⠀
    ⠀⠀⠀⠈⠉⠿⢿⣷⣶⣶⣾⡿⠿⠉⠁⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠘⠛⠛⠛⠛⠃⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
  `),
  clip: pixelIcon(`
    ⠀⠀⠀⠀⠀⣤⣤⣤⣤⣤⣤⣤⣤⠀⠀⠀⠀⠀
    ⠀⠀⠀⢸⣿⡟⠛⠛⠛⠛⠛⠛⢻⣿⡇⠀⠀⠀
    ⠀⠀⠀⢸⣿⡇⠀⢠⣤⣤⡄⠀⢸⣿⡇⠀⠀⠀
    ⠀⠀⠀⢸⣿⡇⠀⢸⣿⣿⡇⠀⢸⣿⡇⠀⠀⠀
    ⠀⠀⠀⢸⣿⡇⠀⢸⣿⣿⡇⠀⢸⣿⡇⠀⠀⠀
    ⠀⠀⠀⢸⣿⡇⠀⢸⣿⣿⡇⠀⠸⠿⠇⠀⠀⠀
    ⠀⠀⠀⢸⣿⣇⡀⢸⣿⣿⡇⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠘⣿⣿⣿⣿⣿⣿⠇⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠛⠛⠛⠛⠃⠀⠀⠀⠀⠀⠀⠀⠀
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
    ⠀⠀⢠⣤⣤⣤⣤⣤⣤⣤⣤⡄⠀⠀⠀⠀⠀⠀
    ⠀⠀⢸⣿⡟⠛⠛⠛⠛⢻⣿⣿⣧⡄⠀⠀⠀⠀
    ⠀⠀⢸⣿⡇⠀⠀⠀⠀⢸⣿⣿⣿⣿⣧⡄⠀⠀
    ⠀⠀⢸⣿⡇⠀⠀⠀⠀⠘⠛⠛⠛⢻⣿⡇⠀⠀
    ⠀⠀⢸⣿⡇⠀⣿⣿⣿⣿⣿⣿⠀⢸⣿⡇⠀⠀
    ⠀⠀⢸⣿⡇⠀⣀⣀⣀⣀⡀⠀⠀⢸⣿⡇⠀⠀
    ⠀⠀⢸⣿⡇⠀⠿⠿⠿⠿⠇⠀⠀⢸⣿⡇⠀⠀
    ⠀⠀⢸⣿⣧⣤⣤⣤⣤⣤⣤⣤⣤⣼⣿⡇⠀⠀
    ⠀⠀⠘⠛⠛⠛⠛⠛⠛⠛⠛⠛⠛⠛⠛⠃⠀⠀
  `),
  list: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⣶⣶⣶⣶⣶⣶⣶⣶⣶⣶⣶⣶⣶⣶⣶⣶⠀
    ⠀⠛⠛⠛⠛⠛⠛⠛⠛⠛⠛⠛⠛⠛⠛⠛⠛⠀
    ⠀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⠀
    ⠀⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠀
    ⠀⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠀
    ⠀⣤⣤⣤⣤⣤⣤⣤⣤⣤⣤⣤⣤⣤⣤⣤⣤⠀
    ⠀⠿⠿⠿⠿⠿⠿⠿⠿⠿⠿⠿⠿⠿⠿⠿⠿⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
  `),
  send: pixelIcon(`
    ⢰⣶⣆⣀⡀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠘⣿⣿⣿⣷⣶⣆⣀⡀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⢿⣿⣿⣿⣿⣿⣿⣷⣶⣆⣀⡀⠀⠀⠀⠀⠀
    ⠀⢸⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣷⣶⣆⣀⡀⠀
    ⠀⠀⠀⠀⠀⠀⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡷⠆
    ⠀⢸⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡿⠿⠏⠉⠁⠀
    ⠀⣾⣿⣿⣿⣿⣿⣿⡿⠿⠏⠉⠁⠀⠀⠀⠀⠀
    ⢠⣿⣿⣿⡿⠿⠏⠉⠁⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠸⠿⠏⠉⠁⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
  `),
  mic: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⢠⣤⣤⣤⣤⡄⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⢸⣿⣿⣿⣿⣿⣿⡇⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⢸⣿⣿⣿⣿⣿⣿⡇⠀⠀⠀⠀⠀
    ⠀⠀⣀⣀⠀⢸⣿⣿⣿⣿⣿⣿⡇⠀⣀⣀⠀⠀
    ⠀⠀⣿⣿⠀⠸⢿⣿⣿⣿⣿⡿⠇⠀⣿⣿⠀⠀
    ⠀⠀⠿⣿⣶⠀⠈⠉⠉⠉⠉⠁⠀⣶⣿⠿⠀⠀
    ⠀⠀⠀⠉⠹⠿⠿⠿⣿⣿⠿⠿⠿⠏⠉⠀⠀⠀
    ⠀⠀⠀⠀⠀⢀⣀⣀⣿⣿⣀⣀⡀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠘⠛⠛⠛⠛⠛⠛⠃⠀⠀⠀⠀⠀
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
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⣤⣤⠀⣤⣿⣿⣿⣿⣤⠀⣤⣤⠀⠀⠀
    ⠀⠀⠀⠛⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠛⠀⠀⠀
    ⠀⣤⣤⣿⣿⣿⣿⠛⠛⠛⠛⣿⣿⣿⣿⣤⣤⠀
    ⠀⣿⣿⣿⣿⣿⣿⠀⠀⠀⠀⣿⣿⣿⣿⣿⣿⠀
    ⠀⠛⠛⣿⣿⣿⣿⣤⣤⣤⣤⣿⣿⣿⣿⠛⠛⠀
    ⠀⠀⠀⣤⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣤⠀⠀⠀
    ⠀⠀⠀⠛⠛⠀⠛⣿⣿⣿⣿⠛⠀⠛⠛⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
  `),
  quests: pixelIcon(`
    ⠀⠀⣤⣤⡄⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡟⠃⠀
    ⠀⠀⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡟⠃⠀⠀⠀
    ⠀⠀⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣧⡄⠀⠀
    ⠀⠀⣿⣿⡟⠛⠛⠛⠛⠛⠛⠛⠛⠛⠛⠛⠃⠀
    ⠀⠀⣿⣿⡇⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⣿⣿⡇⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⣀⣿⣿⣇⡀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠛⠛⠛⠛⠃⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
  `),
  chat: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⣀⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣀⠀
    ⠀⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠀
    ⠀⣿⣿⡏⠉⢹⣿⣿⠉⠉⣿⣿⡏⠉⢹⣿⣿⠀
    ⠀⣿⣿⣧⣤⣼⣿⣿⣤⣤⣿⣿⣧⣤⣼⣿⣿⠀
    ⠀⠿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠿⠀
    ⠀⠀⠉⢹⣿⡿⠏⠉⠉⠉⠉⠉⠉⠉⠉⠉⠀⠀
    ⠀⠀⠀⢸⡏⠁⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
  `),
  inbox: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⢠⣤⣤⡄⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⢸⣿⣿⡇⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⣤⣤⡄⠠⣤⣼⣿⣿⣧⣤⠄⢠⣤⣤⠀⠀
    ⠀⢰⣿⣿⠁⠀⠈⠻⣿⣿⠟⠁⠀⠈⣿⣿⡆⠀
    ⠀⣿⣿⣇⣀⡀⠀⠀⠘⠃⠀⠀⢀⣀⣸⣿⣿⠀
    ⠀⣿⣿⣿⣿⣇⡀⠀⠀⠀⠀⢀⣸⣿⣿⣿⣿⠀
    ⠀⣿⣿⣿⣿⣿⣷⣶⣶⣶⣶⣾⣿⣿⣿⣿⣿⠀
    ⠀⠿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠿⠀
    ⠀⠀⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠀⠀
  `),
  heroes: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⠀⣤⣤⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⣀⣀⣸⣿⣿⣿⣿⣇⣀⣀⠀⠀⠀⠀
    ⠀⠀⠀⣶⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣶⠀⠀⠀
    ⠀⢸⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡇⠀
    ⠀⢸⣿⡇⠀⠀⠀⢀⣀⣀⡀⠀⠀⠀⢸⣿⡇⠀
    ⠀⢸⣿⣷⣶⣶⣦⣼⣿⣿⣧⣴⣶⣶⣾⣿⡇⠀
    ⠀⢸⣿⣿⣿⣿⣿⣿⠀⠀⣿⣿⣿⣿⣿⣿⡇⠀
    ⠀⠈⠉⣿⣿⣿⣿⣿⠀⠀⣿⣿⣿⣿⣿⠉⠁⠀
    ⠀⠀⠀⠀⠛⠛⠛⠛⠀⠀⠛⠛⠛⠛⠀⠀⠀⠀
  `),
  trophy: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⢠⣤⣤⣤⣴⣶⣶⣶⣶⣶⣶⣶⣶⣦⣤⣤⣤⡄
    ⢸⣿⠛⠛⢻⣿⣿⣿⣿⣿⣿⣿⣿⡟⠛⠛⣿⡇
    ⠘⢻⣤⠀⢸⣿⣿⣿⣿⣿⣿⣿⣿⡇⠀⣤⡟⠃
    ⠀⠈⠹⠿⢿⣿⣿⣿⣿⣿⣿⣿⣿⡿⠿⠏⠁⠀
    ⠀⠀⠀⠀⠀⠘⠛⣿⣿⣿⣿⠛⠃⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⣀⣿⣿⣿⣿⣀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⢰⣶⣶⣿⣿⣿⣿⣿⣿⣶⣶⡆⠀⠀⠀
    ⠀⠀⠀⠈⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠁⠀⠀⠀
  `),
  search: pixelIcon(`
    ⠀⠀⠀⠀⠀⢀⣀⣀⣀⡀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⣀⣶⣶⡾⠿⠿⠿⢷⣶⣆⡀⠀⠀⠀⠀⠀
    ⠀⠀⣿⣿⠉⠁⠀⠀⠀⠈⢹⣿⡇⠀⠀⠀⠀⠀
    ⠀⣿⣿⠀⠀⠀⠀⠀⠀⠀⠀⢸⣿⣿⠀⠀⠀⠀
    ⠀⠀⣿⣿⣤⡄⠀⠀⠀⢠⣼⣿⡇⠀⠀⠀⠀⠀
    ⠀⠀⠀⠛⠛⢻⣿⣿⣿⡟⢻⣿⣧⣤⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠸⢿⣿⣿⣀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠈⠉⠿⣿⣶⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠉⠉⠀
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
    ⠀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⠀
    ⠀⣿⣿⠿⠿⠿⠿⠿⠿⠿⠿⠿⠿⠿⠿⣿⣿⠀
    ⠀⣿⣿⠀⠀⠀⠀⠀⠀⠀⠀⣤⣤⡄⠀⣿⣿⠀
    ⠀⣿⣿⠀⠀⠀⠀⠀⠀⠀⠀⠿⠿⠇⠀⣿⣿⠀
    ⠀⣿⣿⠀⠀⠀⠀⣀⣶⣶⣶⣶⣶⠀⠀⣿⣿⠀
    ⠀⣿⣿⠀⠀⣀⣶⣿⣿⣿⣿⣿⣿⣀⠀⣿⣿⠀
    ⠀⣿⣿⣀⣶⣿⣿⣿⣿⣿⣿⣿⣿⣿⣶⣿⣿⠀
    ⠀⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠀
    ⠀⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠀
  `),
  check: pixelIcon(tickPixels),
  bolt: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⢠⣤⣤⣤⣤⡄⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⣀⣸⣿⣿⣿⠿⠇⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⣶⣿⣿⣿⣿⠉⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⢠⣼⣿⣿⣿⣿⣧⣤⣤⣤⣤⣤⣤⠀⠀
    ⠀⠀⠶⠾⠿⠿⠿⠿⠿⢿⣿⣿⣿⡿⠏⠉⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⢠⣼⣿⣿⠛⠃⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⣀⣿⣿⡿⠿⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⢰⣶⣿⠉⠉⠁⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠘⠃⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
  `),
  clock: pixelIcon(`
    ⠀⠀⠀⠀⠀⣀⣤⣤⣤⣤⣤⣤⣀⠀⠀⠀⠀⠀
    ⠀⠀⢀⣴⣿⣿⣿⡿⠿⠿⢿⣿⣿⣿⣦⡀⠀⠀
    ⠀⢠⣿⣿⡿⠋⠁⠀⣶⣶⠀⠈⠙⢿⣿⣿⡄⠀
    ⠀⣿⣿⡿⠁⠀⠀⠀⣿⣿⠀⠀⠀⠈⢿⣿⣿⠀
    ⠀⣿⣿⡇⠀⠀⠀⠀⣿⣿⣿⣿⣿⠀⢸⣿⣿⠀
    ⠀⣿⣿⣷⡀⠀⠀⠀⠀⠀⠀⠀⠀⢀⣾⣿⣿⠀
    ⠀⠘⣿⣿⣷⣄⡀⠀⠀⠀⠀⢀⣠⣾⣿⣿⠃⠀
    ⠀⠀⠈⠻⣿⣿⣿⣷⣶⣶⣾⣿⣿⣿⠟⠁⠀⠀
    ⠀⠀⠀⠀⠀⠉⠛⠛⠛⠛⠛⠛⠉⠀⠀⠀⠀⠀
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
    ⢀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⣀⡀
    ⢸⣿⠿⠿⣿⠿⠿⣿⠿⠿⣿⠿⠿⣿⠿⠿⣿⡇
    ⢸⣿⠀⠀⣿⠀⠀⣿⠀⠀⣿⠀⠀⣿⠀⠀⣿⡇
    ⢸⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡇
    ⢸⣿⣿⣿⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⣿⣿⣿⡇
    ⢸⣿⣿⣿⣶⣶⣶⣶⣶⣶⣶⣶⣶⣶⣿⣿⣿⡇
    ⠈⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠁
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
  `),
  info: pixelIcon(`
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
    ⠀⠀⠀⠀⣤⣤⣿⣿⣿⣿⣿⣿⣤⣤⠀⠀⠀⠀
    ⠀⠀⣤⣿⣿⣿⣿⣿⠛⠛⣿⣿⣿⣿⣿⣤⠀⠀
    ⠀⣤⣿⣿⣿⣿⣿⣿⠛⠛⣿⣿⣿⣿⣿⣿⣤⠀
    ⠀⣿⣿⣿⣿⣿⣿⣿⠀⠀⣿⣿⣿⣿⣿⣿⣿⠀
    ⠀⠛⣿⣿⣿⣿⣿⣿⠀⠀⣿⣿⣿⣿⣿⣿⠛⠀
    ⠀⠀⠛⣿⣿⣿⣿⣿⣤⣤⣿⣿⣿⣿⣿⠛⠀⠀
    ⠀⠀⠀⠀⠛⠛⣿⣿⣿⣿⣿⣿⠛⠛⠀⠀⠀⠀
    ⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀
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

export function uiIcon(name: UiIconName, opts?: SigilOpts): string {
  return renderIcon("0 0 36 36", UI_SHAPES[name], opts)
}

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

export function questState(state: QuestStateName, opts?: SigilOpts): string {
  return renderIcon("0 0 36 36", QUEST_STATE_SHAPES[state], opts)
}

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

export function stepEmblem(step: StepName, opts?: SigilOpts): string {
  return renderIcon("0 0 36 36", STEP_SHAPES[step], opts)
}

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

export function classCrest(cls: ClassCrestName, opts?: SigilOpts): string {
  return renderIcon("0 0 36 36", CLASS_CREST_SHAPES[cls], opts)
}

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

export function judgeSign(state: JudgeState, opts?: SigilOpts): string {
  return renderIcon("0 0 36 36", JUDGE_SIGN_SHAPES[state], opts)
}

export const angelSign = judgeSign
