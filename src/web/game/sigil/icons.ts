/**
 * Ichor core forged-silver & arterial-crimson UI icons (24x24) and emblems (64x64).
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
  const attrs: string[] = [`xmlns="http://www.w3.org/2000/svg"`, `viewBox="${viewBox}"`]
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
// 1. CORE UI ICONS (24x24 grid — 23 core icons + 10 game-kit Glyphs = 33)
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

const UI_SHAPES: Record<UiIconName, readonly Shape[]> = {
  // --- QUIET MOVES & CHROME (pure cut silver, ZERO red) ---

  // Back: forged left chevron blade with chiseled ends
  back: [
    ["s1", "M16.5 3.5L19 5L11.5 12H6.5Z"],
    ["s3", "M6.5 12H11.5L19 19L16.5 20.5Z"],
  ],

  // Plus: forged iron cross with 45-deg cut bevels
  plus: [
    ["s1", "M10.5 3.5H13.5V10.5H20.5V12H12V20.5H10.5V13.5H3.5V10.5H10.5Z"],
    ["s3", "M12 12H20.5V13.5H13.5V20.5H12Z"],
  ],

  // Close: crossed forged X-blades with chiseled diagonal tips
  close: [
    ["s1", "M4.5 6.5L6.5 4.5L12 10L17.5 4.5L19.5 6.5L14 12L12 10L10 12Z"],
    ["s3", "M10 12L4.5 17.5L6.5 19.5L12 14L17.5 19.5L19.5 17.5L14 12L12 14Z"],
  ],

  // Down: forged downward chevron wedge
  down: [
    ["s1", "M3.5 7.5L5 5.5L12 13V18Z"],
    ["s3", "M20.5 7.5L19 5.5L12 13V18Z"],
  ],

  // Clip: open-ended diagonal forged paperclip (pure cut silver)
  clip: [
    ["s1", "M12.5 2.5H16L21 7.5V11L12.5 19.5H10L18.5 11V8.5L15 5H13.5L5.5 13V15L8.5 18H10.5L15.5 13L17 14.5L11.5 20H7.5L3 15.5V12Z"],
    ["s3", "M9.5 14L8 12.5L14 6.5L15.5 8L11 12.5Z"],
  ],

  // Stop: solid chamfered forged halt square (pure cut silver; form-following bevel)
  stop: [
    ["s1", "M7 4.5H17L19.5 7L16.5 10H10V16.5L7 19.5L4.5 17V7Z"],
    ["s2", "M10 10H16.5L19.5 7V17L17 19.5H7L10 16.5Z"],
    ["s3", "M16.5 10L19.5 7V17L17 19.5H7L10 16.5H16.5Z"],
  ],

  // Tune: three vertical forged equalizer rails with chiseled knobs (pure cut silver)
  tune: [
    ["s2", "M4.5 3H7.5V10.5H4.5Z M4.5 17.5H7.5V21H4.5Z M10.5 3H13.5V5.5H10.5Z M10.5 12.5H13.5V21H10.5Z M16.5 3H19.5V12.5H16.5Z M16.5 19.5H19.5V21H16.5Z"],
    ["s1", "M6 11L2.5 14L6 17L9.5 14Z M12 6L8.5 9L12 12L15.5 9Z"],
    ["s3", "M18 13L14.5 16L18 19L21.5 16Z"],
  ],

  // Out: chamfered open-corner portal frame + diagonal exit arrow (pure cut silver)
  out: [
    ["s2", "M3 5L5 3H11V6H6V18H18V13H21V19L19 21H5L3 19Z"],
    ["s1", "M13 3H21V11L18 8V6H16Z M10.5 15.5L8.5 13.5L15.5 6.5L17.5 8.5Z"],
  ],

  // File: beveled document slab with folded corner (pure cut silver)
  file: [
    ["s1", "M5 3.5L6.5 2H14V8.5H19V11H5Z"],
    ["s2", "M5 11H19V20.5L17.5 22H6.5L5 20.5Z"],
    ["s3", "M15 2L19 6V7.5H15Z M16 11H19V20.5L17.5 22H16Z"],
  ],

  // List: three stacked chiseled bars with cut ends (pure cut silver)
  list: [
    ["s1", "M3 4.5H21L19.5 7.5H3Z M3 10.5H18L16.5 13.5H3Z"],
    ["s3", "M3 16.5H21L19.5 19.5H3Z"],
  ],

  // --- LIVE, ACTIVE, OR RECORDING CORE ICONS (approved & varied arterial accent) ---

  // Send: razor swept dart spearhead + arterial propulsion notch (approved)
  send: [
    ["s1", "M2 10.5L21 3L11.5 12.5Z"],
    ["s3", "M21 3L13.5 22L11.5 12.5Z"],
    ["r1", "M9.5 14.5L5.5 18.5L11.5 16.5V12.5Z"],
  ],

  // Mic: faceted hexagonal capsule in angular cradle + arterial live core (approved)
  mic: [
    ["s1", "M9 4.5L12 2.5V14.5L9 12.5Z"],
    ["s3", "M12 2.5L15 4.5V12.5L12 14.5Z"],
    ["s2", "M5 10.5H7.5V13L12 16.5L16.5 13V10.5H19V14L13.5 18.5V20H16.5V22H7.5V20H10.5V18.5L5 14Z"],
    ["r1", "M12 5L10.5 8.5L12 12L13.5 8.5Z"],
  ],

  // Server: twin stacked forged blade-racks with cutout vents + arterial live indicator bar (approved)
  server: [
    ["s1", "M3 4.5L4.5 3H19.5L21 4.5V10H3ZM12.5 5.5V7.5H18.5V5.5Z", 1],
    ["s2", "M3 14H21V19.5L19.5 21H4.5L3 19.5ZM12.5 16.5V18.5H18.5V16.5Z", 1],
    ["s3", "M11.5 14H21V19.5L19.5 21H11.5ZM12.5 16.5V18.5H18.5V16.5Z", 1],
    ["r1", "M5.5 5.5H9.5V7.5H5.5Z"],
  ],

  // Gear (canonical Settings icon — approved; wrench deleted)
  gear: [
    ["s1", "M10 2H14L14.5 4.8L16.2 5.5L18.5 3.8L21.2 6.5L19.5 8.8L16.5 8.8L15 7.5H9L7.5 9V15L8.8 16.5V19.5L6.5 21.2L3.8 18.5L5.5 16.2L4.8 14.5L2 14V10L4.8 9.5L5.5 7.8L3.8 5.5L6.5 2.8L8.8 4.5L9.5 4.8Z"],
    ["s3", "M19.5 8.8L22 10V14L19.2 14.5L18.5 16.2L20.2 18.5L17.5 21.2L15.2 19.5L14.5 19.2L14 22H10L9.5 19.2L8.8 19.5V16.5H15L16.5 15V8.8Z"],
    ["r1", "M12 9L9 12L12 15L15 12Z"],
  ],

  // Quests: forged swallowtail war-pennant on spear-staff + arterial stripe (approved)
  quests: [
    ["s1", "M4 3L5.5 2L7 3V22H4Z M8 4H20.5L16.5 9.5H8Z"],
    ["s3", "M8 9.5H16.5L20.5 15H8Z"],
    ["r1", "M8 8H16.5L15 11H8Z"],
  ],

  // Chat: chamfered speech plate with sharp tail + arterial active bar (approved)
  chat: [
    ["s1", "M3 5L5 3H19L21 5V11H3Z"],
    ["s3", "M3 11H21V15.5L19 17.5H10.5L5.5 21.5V17.5H5L3 15.5Z"],
    ["r1", "M7 8.5L9 6.5H17L15 10.5H7Z"],
  ],

  // Inbox: forged receiving hopper tray + arterial incoming wedge-arrow (approved)
  inbox: [
    ["s1", "M4.5 9H7.5L5.5 14H9L10.5 16H12V20.5H4.5L2.5 18.5V14Z"],
    ["s3", "M16.5 9H19.5L21.5 14V18.5L19.5 20.5H12V16H13.5L15 14H18.5Z"],
    ["r1", "M10.5 3H13.5V9H16.5L12 14L7.5 9H10.5Z"],
  ],

  // Map: three-panel folded forged atlas + arterial waypoint pin (approved)
  map: [
    ["s1", "M2.5 5.5L8.5 3.5V18.5L2.5 20.5Z"],
    ["s2", "M9.5 3.5L14.5 5.5V20.5L9.5 18.5Z"],
    ["s3", "M15.5 5.5L21.5 3.5V18.5L15.5 20.5Z"],
    ["r1", "M12 8L9.5 11.5L12 15L14.5 11.5Z"],
  ],

  // Heroes: forged horned champion bust with form-following mantle + arterial gorget stripe
  heroes: [
    ["s1", "M12 2.5L8 7L10 11.5H14L16 7Z M5 13L10 12.5H14L19 13L21 16.5H3Z"],
    ["s2", "M3 16.5H21L20.5 21.5H3.5Z"],
    ["s3", "M14 16.5H21L20.5 21.5H14Z"],
    ["r1", "M10 12.5H14L12 18.5Z"],
  ],

  // Trophy: forged angular chalice with twin blade handles + arterial rim glow (approved)
  trophy: [
    ["s1", "M6.5 3.5H17.5V7H7L6.5 3.5Z M3 4.5H5.5V9.5L7.5 11.5L6.5 13L3 10.5Z M7.5 18.5H16.5L18 21H6Z"],
    ["s2", "M7 7H17.5V9L15 13.5L12 15L9 13.5L7 9Z M10.5 14.5H13.5V18.5H10.5Z"],
    ["s3", "M18.5 4.5H21V10.5L17.5 13L16.5 11.5L18.5 9.5Z M14 7H17.5V9L15 13.5L12 15V13.5Z"],
    ["r1", "M9 6.5H15L12 12Z"],
  ],

  // Search: forged octagonal magnifying lens + chiseled handle + arterial lens glint (approved)
  search: [
    ["s1", "M7 2.5H13L16.5 6V8H13.5V6.8L11.8 5H8.2L5.5 7.7V11.8L7.2 13.5H9.5V16.5H7L2.5 12V7Z"],
    ["s3", "M16.5 8V12.5L13 16.5H9.5V13.5H12L13.5 12V8Z M15.5 13.5L21.5 19.5L19.5 21.5L13.5 15.5Z"],
    ["r1", "M8 7L11 7L7 11V8Z"],
  ],

  // Voice: symmetrical 5-bar forged soundwave crest + tall arterial center pulse (approved)
  voice: [
    ["s1", "M3 9.5L4.5 8L6 9.5V14.5L4.5 16L3 14.5Z M7 6.5L8.5 5L10 6.5V17.5L8.5 19L7 17.5Z"],
    ["s3", "M14 6.5L15.5 5L17 6.5V17.5L15.5 19L14 17.5Z M18 9.5L19.5 8L21 9.5V14.5L19.5 16L18 14.5Z"],
    ["r1", "M10.5 4L12 2L13.5 4V20L12 22L10.5 20Z"],
  ],

  // Picture: chamfered gallery frame + sharp twin peaks + arterial sun (approved)
  picture: [
    ["s1", "M3 5L5 3H19L21 5V7H18.5V5.5H5.5V14L3 16.5Z"],
    ["s3", "M21 7V19L19 21H5L3 19V16.5L5.5 14L9.5 10L13.5 14L16 11.5L18.5 14V7Z"],
    ["s2", "M5.5 18.5H18.5V14.5L16 12L13.5 14.5L9.5 10.5L5.5 14.5Z"],
    ["r1", "M15.5 6.5L13.5 8.5L15.5 10.5L17.5 8.5Z"],
  ],

  // --- 10 GAME-KIT GLYPHS (from origin/ui/game-kit src/web/game/kit.tsx) ---

  // Check: forged verification blade-tick (pure cut silver)
  check: [
    ["s1", "M2.5 13L5.5 10L9.5 14L19 4.5L21.5 7L9.5 19Z"],
    ["s3", "M5.5 10L9.5 14V19L2.5 13Z"],
  ],

  // Bolt: forged lightning-charge shard with arterial cutting edge (alive / power)
  bolt: [
    ["s1", "M13.5 2L4.5 13.5H11.5L9.5 22L19.5 10.5H12.5Z"],
    ["r1", "M13.5 2L12.5 10.5H19.5L15 15.5L14 11.5H10.5Z"],
  ],

  // Clock: chamfered octagonal dial with forged hands (pure cut silver)
  clock: [
    ["s1", "M7.5 2.5H16.5L21.5 7.5V16.5L16.5 21.5H7.5L2.5 16.5V7.5ZM8.5 5.5L5.5 8.5V15.5L8.5 18.5H15.5L18.5 15.5V8.5L15.5 5.5Z", 1],
    ["s2", "M10.5 7H13V11.5L16.5 14L15 16L10.5 13Z"],
  ],

  // Repair: mended split iron plate fused by a diagonal arterial weld seam (no cross look!)
  repair: [
    ["s1", "M5.5 3.5H13.5L9.5 11.5L12 14L7 20.5H4.5L3 19V6Z"],
    ["s3", "M17 3.5H19.5L21 5V18L18.5 20.5H10.5L14.5 12.5L12 10Z"],
    ["r1", "M15 2.5L17.5 4L12.5 11.5L15 14L9 21.5L6.5 20L11.5 12.5L9 10Z"],
  ],

  // Next: forged right-pointing step arrow with cut shaft (pure cut silver)
  next: [
    ["s1", "M3.5 10.5H15L11.5 6.5L13.5 4.5L21 12H3.5Z"],
    ["s3", "M3.5 12H21L13.5 19.5L11.5 17.5L15 13.5H3.5Z"],
  ],

  // Now: twin drive chevrons, lead chevron edged in arterial red (live motion)
  now: [
    ["s1", "M3 5H7.5L13 12L7.5 19H3L8.5 12Z"],
    ["r1", "M11.5 5H16L21.5 12L16 19H11.5L17 12Z"],
  ],

  // You: stark chamfered diamond beacon with vertical call-blade (owner action; no gold inside SVG!)
  you: [
    ["s1", "M12 2L22 12L12 22L2 12ZM12 5.5L5.5 12L12 18.5L18.5 12Z", 1],
    ["r1", "M10.5 7.5H13.5V13.5H10.5Z M10.5 15H13.5V17.5H10.5Z"],
  ],

  // Keys: forged shortcut keycap plate with chamfered key rows (pure cut silver)
  keys: [
    ["s1", "M2.5 7L4.5 5H19.5L21.5 7V17L19.5 19H4.5L2.5 17ZM5.5 7.5V16.5H18.5V7.5Z", 1],
    ["s2", "M7 9.5H9V11.5H7Z M11 9.5H13V11.5H11Z M15 9.5H17V11.5H15Z M8 13H16V15H8Z"],
  ],

  // Info: chamfered octagonal seal with crisp vertical glyph (pure cut silver)
  info: [
    ["s2", "M7.5 2.5H16.5L21.5 7.5V16.5L16.5 21.5H7.5L2.5 16.5V7.5ZM8.5 5.5L5.5 8.5V15.5L8.5 18.5H15.5L18.5 15.5V8.5L15.5 5.5Z", 1],
    ["s1", "M10.5 7H13.5V9.5H10.5Z M10.5 11H13.5V17H10.5Z"],
  ],

  // Empty: hollow unlit diamond outline (pure cut silver)
  empty: [
    ["s2", "M12 2.5L21.5 12L12 21.5L2.5 12ZM12 6.5L6.5 12L12 17.5L17.5 12Z", 1],
    ["s1", "M12 2.5L2.5 12H6.5L12 6.5Z"],
  ],

  // First: horizontal front-of-line bar + forged upward arrow (one colour)
  first: [
    ["s1", "M4 3.5H20V6.5H4Z M12 8.5L5.5 15H9.5V21H14.5V15H18.5Z"],
  ],
}

export const UI_ICON_NAMES = Object.keys(UI_SHAPES) as UiIconName[]

/** Renders one of the 33 core forged UI icons on a 24x24 grid. */
export function uiIcon(name: UiIconName, opts?: SigilOpts): string {
  return renderIcon("0 0 24 24", UI_SHAPES[name], opts)
}

// ============================================================================
// 2. QUEST STATE EMBLEMS (64x64 grid — 6 states told apart without color)
//    Approved set preserved; `judging` and `live` are reused by `stepEmblem`
//    (one meaning, one sign).
// ============================================================================

export type QuestStateName = "planned" | "building" | "waiting" | "judging" | "live" | "stuck"

const QUEST_STATE_SHAPES: Record<QuestStateName, readonly Shape[]> = {
  // Planned (approved): hollow beveled blueprint diamond frame + small inner seed
  planned: [
    ["s1", "M32 4L4 32H14L32 14Z M32 4L46 18L39 25L32 14Z"],
    ["s2", "M4 32L32 60V50L14 32Z"],
    ["s3", "M60 32L32 60V50L50 32L39 25L46 18Z"],
    ["r1", "M32 25L25 32L32 39Z"],
    ["r2", "M32 25L39 32L32 39Z"],
  ],

  // Building (approved): twin forged drive chevrons — rear silver, lead arterial blade
  building: [
    ["s1", "M7 10H19L34 32H22Z"],
    ["s3", "M22 32H34L19 54H7Z"],
    ["s2", "M28 10H36L51 32H43Z"],
    ["s3", "M43 32H51L36 54H28Z"],
    ["r1", "M36 10H43L58 32H51Z"],
    ["r2", "M51 32H58L43 54H36Z"],
  ],

  // Waiting (approved): forged hourglass with pooled arterial sand cone
  waiting: [
    ["s1", "M12 6H32V12H20L32 29L27 32L14 13V12H12Z"],
    ["s3", "M32 6H52V12H50V13L37 32L32 29L44 12H32Z"],
    ["s2", "M27 32L32 35L20 52H32V58H12V52H14V51Z"],
    ["s3", "M37 32L50 51V52H52V58H32V52H44L32 35Z"],
    ["r1", "M32 39L23 50H32Z"],
    ["r2", "M32 39L41 50H32Z"],
  ],

  // Judging (canonical sign for both state & Judge step — scales with open pans!)
  judging: [
    ["s1", "M32 5L28 12V51L19 57H32Z"],
    ["s3", "M32 5L36 12V51L45 57H32Z"],
    ["s1", "M9 17L13 14H51L55 17L51 20H13Z"],
    ["s2", "M15 21L5 37L9 44H21L25 37ZM15 27L10 36H20Z", 1],
    ["s3", "M49 21L39 37L43 44H55L59 37ZM49 27L44 36H54Z", 1],
    ["r1", "M27 15.5H37L32 23Z"],
    ["r2", "M27 15.5L32 10.5L37 15.5Z"],
  ],

  // Live (canonical sign for both state & Live step — blazing 4-point beacon star!)
  live: [
    ["s1", "M32 4L24 22L32 17Z M4 32L22 24L17 32Z"],
    ["s2", "M4 32L22 40L17 32Z M32 60L24 42L32 47Z"],
    ["s3", "M32 4L40 22L32 17Z M60 32L42 24L47 32Z M60 32L42 40L47 32Z M32 60L40 42L32 47Z"],
    ["r1", "M32 19L19 32L32 45Z"],
    ["r2", "M32 19L45 32L32 45Z"],
  ],

  // Stuck (approved): fractured octagonal iron seal split cleanly by open diagonal chasm
  stuck: [
    ["s1", "M20 6H42L45 9L25 27L29 31L9 45L6 42V20Z"],
    ["s2", "M22 10H40L22 27L26 31L10 41V22Z"],
    ["s2", "M55 19L58 22V44L44 58H22L19 55L39 37L35 33Z"],
    ["s3", "M54 23V42L42 54H24L42 37L38 33L54 23Z"],
    ["r1", "M49 9L54 14L41 26L38 22Z M23 38L26 42L15 55L10 50Z"],
  ],
}

export const QUEST_STATE_NAMES = Object.keys(QUEST_STATE_SHAPES) as QuestStateName[]

/** Renders one of the 6 Quest State emblems on a 64x64 grid. */
export function questState(state: QuestStateName, opts?: SigilOpts): string {
  return renderIcon("0 0 64 64", QUEST_STATE_SHAPES[state], opts)
}

// ============================================================================
// 3. STEP EMBLEMS (64x64 grid: Plan, Build, Check, Judge, Live)
//    One meaning, one sign: `judge` uses `judging`; `live` uses `live`.
// ============================================================================

export type StepName = "plan" | "build" | "check" | "judge" | "live"

const STEP_SHAPES: Record<StepName, readonly Shape[]> = {
  // Plan (approved): drafting compass with swept arc & arterial pivot
  plan: [
    ["s1", "M26 11L32 5V19H25L12 56L19 54L29 24H32V19Z"],
    ["s3", "M32 5L38 11V19H35L45 54L52 56L39 19H32Z"],
    ["s2", "M8 42C16 49 24 52 32 52C40 52 48 49 56 42L53 38C46 44 39 47 32 47C25 47 18 44 11 38Z"],
    ["r1", "M32 10L27 16L32 22Z"],
    ["r2", "M32 10L37 16L32 22Z"],
  ],

  // Build (approved): angled 45-deg forged smith's hammer + arterial impact spark
  build: [
    ["s1", "M22 10L31 6L46 21L38 29L27 18L19 18Z"],
    ["s3", "M46 21L53 28L41 40L34 33L38 29Z"],
    ["s2", "M28 28L34 34L14 54L8 48Z"],
    ["s3", "M31 31L34 34L14 54L11 51Z"],
    ["r1", "M50 10L45 18L53 19L58 12Z"],
    ["r2", "M58 12L53 19L57 24L59 17Z"],
  ],

  // Check (approved): broad forged verification blade-tick + arterial cutting tip
  check: [
    ["s1", "M6 34L13 27L25 39L48 16V27L25 50Z"],
    ["s3", "M13 27L25 39V50L6 34Z"],
    ["r1", "M44 20L52 12L58 18L44 32Z"],
    ["r2", "M52 12L58 18L48 28L44 24Z"],
  ],

  // Judge: identical sign to questState("judging")
  judge: QUEST_STATE_SHAPES.judging,

  // Live: identical sign to questState("live")
  live: QUEST_STATE_SHAPES.live,
}

export const STEP_NAMES = Object.keys(STEP_SHAPES) as StepName[]

/** Renders one of the 5 Quest Step emblems on a 64x64 grid. */
export function stepEmblem(step: StepName, opts?: SigilOpts): string {
  return renderIcon("0 0 64 64", STEP_SHAPES[step], opts)
}

// ============================================================================
// 4. CLASS CRESTS (64x64 grid: Smith, Scout, Healer, Mason, Seer, Warden)
//    Approved 5 preserved; Healer redesigned as closing petals + mended suture
//    (zero cross / zero iron cross).
// ============================================================================

export type ClassCrestName = "smith" | "scout" | "healer" | "mason" | "seer" | "warden"

const CLASS_CREST_SHAPES: Record<ClassCrestName, readonly Shape[]> = {
  // Smith (approved): solid horned forged anvil + arterial forge-spark
  smith: [
    ["s1", "M4 30H32V52H11L19 42V38L4 34Z"],
    ["s3", "M32 30H58L55 39H44L52 52H32Z"],
    ["s1", "M8 52H32V58H8Z"],
    ["s3", "M32 52H56V58H32Z"],
    ["r1", "M32 6L21 17L32 26Z"],
    ["r2", "M32 6L43 17L32 26Z"],
  ],

  // Scout (approved): swept falcon-blade wings flanking a compass spear
  scout: [
    ["s1", "M32 4L24 23L32 19Z"],
    ["s3", "M32 4L40 23L32 19Z"],
    ["s1", "M21 24L5 39L14 43L24 33Z"],
    ["s2", "M24 33L14 43L20 57L27 45Z"],
    ["s2", "M43 24L59 39L50 43L40 33Z"],
    ["s3", "M40 33L50 43L44 57L37 45Z"],
    ["r1", "M32 25L25 36L32 48Z"],
    ["r2", "M32 25L39 36L32 48Z"],
  ],

  // Healer (NEW — closing forged blade-petals cradling a stitched arterial wound seam)
  healer: [
    // Left protective blade-petal arching inward (upper-left lit rim + steel body)
    ["s1", "M24 7C11 15 6 28 9 41C12 50 19 56 28 59L27 51C20 47 16 40 16 32C16 23 20 15 27 11Z"],
    ["s2", "M27 11C20 15 16 23 16 32C16 40 20 47 27 51L28 45C23 41 21 37 21 32C21 25 23 19 28 15Z"],
    // Right protective blade-petal closing opposite (mid upper, shadow underside)
    ["s2", "M40 7C53 15 58 28 55 41C52 50 45 56 36 59L37 51C44 47 48 40 48 32C48 23 44 15 37 11Z"],
    ["s3", "M37 11C44 15 48 23 48 32C48 40 44 47 37 51L36 45C41 41 43 37 43 32C43 25 41 19 36 15Z"],
    // Glowing arterial vertical wound seam being closed between the two petals
    ["r1", "M32 13L29 22V42L32 51L35 42V22Z"],
    // Three crisp forged silver suture clasps stitching the wound shut
    ["s1", "M23 21H41L39 25H25Z M22 30H42L40 34H24Z M24 39H40L38 43H26Z"],
  ],

  // Mason (approved): battlemented tower-arch & keystone courses
  mason: [
    ["s1", "M8 10H18V18H26V10H32V26H22V56H8Z"],
    ["s3", "M32 10H38V18H46V10H56V56H42V26H32Z"],
    ["s2", "M8 28H22V33H8Z M8 43H22V48H8Z"],
    ["s2", "M42 28H56V33H42Z M42 43H56V48H42Z"],
    ["r1", "M32 31L25 43L32 55Z"],
    ["r2", "M32 31L39 43L32 55Z"],
  ],

  // Seer (approved): sharp forged all-seeing almond eye
  seer: [
    ["s1", "M4 32L18 16H32V23L19 25L12 32Z"],
    ["s2", "M32 16H46L60 32H52L45 25L32 23Z"],
    ["s2", "M4 32H12L19 39L32 41V48H18Z"],
    ["s3", "M60 32L46 48H32V41L45 39L52 32Z"],
    ["r1", "M32 25L24 32L32 39Z"],
    ["r2", "M32 25L40 32L32 39Z"],
  ],

  // Warden (approved): horned bastion shield with unified keel
  warden: [
    ["s1", "M10 7L21 12H32V19H21V36L32 47V59L12 46L10 34Z"],
    ["s3", "M54 7L43 12H32V19H43V36L32 47V59L52 46L54 34Z"],
    ["s2", "M15 15H30V19H20V35L30 45V52L15 42Z"],
    ["r1", "M32 21L25 31L28 41L32 45Z"],
    ["r2", "M32 21L39 31L36 41L32 45Z"],
  ],
}

export const CLASS_CREST_NAMES = Object.keys(CLASS_CREST_SHAPES) as ClassCrestName[]

/** Renders one of the 6 Class Crests on a 64x64 grid. */
export function classCrest(cls: ClassCrestName, opts?: SigilOpts): string {
  return renderIcon("0 0 64 64", CLASS_CREST_SHAPES[cls], opts)
}

// ============================================================================
// 5. ANGEL OF JUDGEMENT SIGN (32x32 compact boss sign simplified from 256px)
//    Exported as both `judgeSign` (preserved name) and `angelSign` (alias).
//    Silhouettes at 32px:
//    - waiting:  a closed drop (folded blade-wings cloak, whole halo, level scales)
//    - fighting: a wide star of wings (3 blade-wings per side, burning halo & chest, swung scales)
//    - beaten:   a low wide triangle (kneeling frontal, lowered wings, halo ring in front, ember)
// ============================================================================

export type JudgeState = "waiting" | "fighting" | "beaten"
export type AngelState = JudgeState

const JUDGE_SIGN_SHAPES: Record<JudgeState, readonly Shape[]> = {
  // Waiting: CLOSED DROP — whole forged broken-ring halo, faceless helm, level scales, folded blade-wings cloak
  waiting: [
    // Whole forged steel broken-ring halo behind helm
    ["s1", "M15 1.5C10 2 7 5.5 7.5 10L9.5 9.5C9.2 6.2 11.4 3.5 15 3.2Z"],
    ["s2", "M17 1.5C22 2 25 5.5 24.5 10L22.5 9.5C22.8 6.2 20.6 3.5 17 3.2Z"],
    // Faceless sleek lancet helm (no horns!) + recessed dim slits
    ["s1", "M16 3L13 5.8L13.5 11L16 12.6L18.5 11L19 5.8ZM14 7.4L16 8.4L18 7.4L17.4 9.6L16 10.2L14.6 9.6Z", 1],
    ["r2", "M14.4 8L15.7 8.6V9.2L14.6 8.8Z M17.6 8L16.3 8.6V9.2L17.4 8.8Z"],
    // Level scales as arms
    ["s1", "M2.5 13L7 11.8H25L29.5 13L25 14.2H7Z"],
    ["s2", "M5 14.6L2.8 19.2L5 21L7.2 19.2ZM5 16.5L4 18.8H6Z", 1],
    ["s3", "M27 14.6L24.8 19.2L27 21L29.2 19.2ZM27 16.5L26 18.8H28Z", 1],
    // Folded blade-wings cloak forming a clean CLOSED DROP (subtle red core inside)
    ["r2", "M16 14.5L12 20.5L16 30.2L20 20.5Z"],
    ["s1", "M9 14.5C7 18.5 8.5 23.5 12.6 28L12.2 23.8C10.5 20.8 10.4 17.5 11.2 14.5Z M11.6 14.5C10.8 19 11.8 24.5 15.4 30.8V14.5Z"],
    ["s2", "M23 14.5C25 18.5 23.5 23.5 19.4 28L19.8 23.8C21.5 20.8 21.6 17.5 20.8 14.5Z M20.4 14.5C21.2 19 20.2 24.5 16.6 30.8V14.5Z"],
  ],

  // Fighting: WIDE STAR OF WINGS — burning red halo, 3 curved blade-wings per side wide open + red fire, swung scales
  fighting: [
    // Burning red broken-ring halo
    ["r1", "M15 1C9.5 1.5 6 5.5 6.8 10.5L8.8 9.8C8.3 6.2 10.8 3.2 15 2.8Z M17 1C22.5 1.5 26 5.5 25.2 10.5L23.2 9.8C23.7 6.2 21.2 3.2 17 2.8Z"],
    // Roaring chest furnace & inner wing fire (recessed so all 6 wing tips break free into a star!)
    ["r1", "M16 14.2L11.5 21L14 27L16 31L18 27L20.5 21Z"],
    ["r2", "M12 14.5L4.5 10.5L6.5 14.5L11.8 16.5Z M20 14.5L27.5 10.5L25.5 14.5L20.2 16.5Z M12 18L6 23.2L9.2 24.6L13.5 20.2Z M20 18L26 23.2L22.8 24.6L18.5 20.2Z"],
    // 3 forged-silver blade-wings per side flaring into a WIDE STAR!
    ["s1", "M12.2 12.8C7.2 9.5 3.8 5.2 1.5 1.8C2.2 7.2 5.6 11.8 11.8 15Z M11.8 16L0.8 17.5L3.4 20.4L12.4 18.2Z M13 19L5.2 30.5L9.5 29.8L14.5 21.4Z"],
    ["s2", "M19.8 12.8C24.8 9.5 28.2 5.2 30.5 1.8C29.8 7.2 26.4 11.8 20.2 15Z M20.2 16L31.2 17.5L28.6 20.4L19.6 18.2Z M19 19L26.8 30.5L22.5 29.8L17.5 21.4Z"],
    // Swung tilted weaponized scale-arms
    ["s1", "M2 14.5L30 9L29.5 11.2L2.5 16.4Z"],
    ["s2", "M3.5 16.2L1.5 20L3.5 22L5.8 19.8Z M28.5 11L26.5 14.8L28.5 16.8L30.5 14.6Z"],
    // Bowed faceless helm w/ 2 burning slits
    ["s1", "M16 4L12 6.8L13 13.5L16 15.6L19 13.5L20 6.8ZM13.2 8.6L16 10.2L18.8 8.6L18 12.2L16 13.4L14 12.2Z", 1],
    ["r1", "M13.6 9.4L15.6 10.6V11.8L14 10.8Z M18.4 9.4L16.4 10.6V11.8L18 10.8Z"],
  ],

  // Beaten (Satisfied): LOW WIDE TRIANGLE — lowered blade-wings, bowed faceless helm, level scales, intact halo ring in front, small ember
  beaten: [
    // 3 lowered blade-wings per side sweeping down to the ground in a LOW WIDE TRIANGLE!
    ["s1", "M12.8 10.5C7.8 13.8 4 19.8 1.5 26.5H5.2C7.2 21.2 9.8 16.5 13.4 13.5Z M12.2 15C8.5 18.2 6.4 22.2 6 26.5H9.4C10 22.8 11.4 19 13.4 16.8Z M12.6 19L10.2 26.5H13L14.5 20.8Z"],
    ["s2", "M19.2 10.5C24.2 13.8 28 19.8 30.5 26.5H26.8C24.8 21.2 22.2 16.5 18.6 13.5Z M19.8 15C23.5 18.2 25.6 22.2 26 26.5H22.6C22 22.8 20.6 19 18.6 16.8Z M19.4 19L21.8 26.5H19L17.5 20.8Z"],
    // Level scales balanced calmly across lowered shoulders
    ["s1", "M2.5 16.5L7.5 15.2H24.5L29.5 16.5L24.5 17.8H7.5Z"],
    ["s2", "M4.5 18L3 21.5L4.5 23L6 21.5Z M27.5 18L26 21.5L27.5 23L29 21.5Z"],
    // Bowed faceless helm + dim eye line + small chest ember
    ["s1", "M16 10.5L13 13L13.5 18L16 19.8L18.5 18L19 13Z"],
    ["r2", "M14.2 15.8H17.8V16.8H14.2Z M15.4 21H16.6V23.8L16 24.6L15.4 23.8Z"],
    // Intact forged halo ring resting flat on the ground IN FRONT OF HIM!
    ["s1", "M15 25.8C9.5 26 5.8 27.2 5.8 28.5C5.8 29.8 9.8 31 16 31C22.2 31 26.2 29.8 26.2 28.5C26.2 27.2 22.5 26 17 25.8V27C21.2 27.2 24 27.8 24 28.5C24 29.2 20.5 29.8 16 29.8C11.5 29.8 8 29.2 8 28.5C8 27.8 10.8 27.2 15 27Z"],
  ],
}

export const JUDGE_STATES: readonly JudgeState[] = ["waiting", "fighting", "beaten"]
export const ANGEL_STATES: readonly AngelState[] = JUDGE_STATES

/** Renders the compact 32x32 Angel of Judgement boss sign (for cards, strips, and atlas markers). */
export function judgeSign(state: JudgeState, opts?: SigilOpts): string {
  return renderSvg("0 0 32 32", JUDGE_SIGN_SHAPES[state], opts)
}

/** Alias of `judgeSign` for the Angel of Judgement. */
export const angelSign = judgeSign
