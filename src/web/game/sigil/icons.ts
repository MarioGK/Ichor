/**
 * Ichor forged-silver & arterial-crimson UI icons (24x24) and game emblems (64x64).
 * Pure functions returning minimal SVG strings. Zero DOM or React dependencies.
 * Palette strictly locked to true black (#08090c), forged silver (#e9edf5/#9aa3b2/#565d6b),
 * and arterial red (#f0203a/#b3122a/#5c0a16). Gold is never part of an asset.
 */

export type SigilTone = "dark" | "light" | "mono" | "dim"
export type FillKey = "s1" | "s2" | "s3" | "r1" | "r2" | "r3" | "k"

export type SigilOpts = {
  /** Color surface mode. Defaults to "dark". */
  tone?: SigilTone
  /** Whether the arterial accent facet is lit ("on" or "alive"). Defaults to true. */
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

// ============================================================================
// 1. UI ICONS (24x24 grid, forged cut ends, one arterial accent facet)
//    16 replacing src/web/ui.tsx + 8 core game/app icons = 24 total
// ============================================================================

export type UiIconName =
  | "back" | "plus" | "close" | "down"
  | "send" | "clip" | "mic" | "stop"
  | "tune" | "server" | "gear" | "out"
  | "file" | "quests" | "chat" | "list"
  | "inbox" | "map" | "heroes" | "trophy"
  | "search" | "settings" | "voice" | "picture"

const UI_SHAPES: Record<UiIconName, readonly Shape[]> = {
  // 1. Back: forged left chevron blade with cut ends + arterial inner hinge pip
  back: [
    ["s1", "M16 3L19 4.5L11.5 12H6.5Z"],
    ["s3", "M6.5 12H11.5L19 19.5L16 21Z"],
    ["r1", "M16.5 9.5L14 12L16.5 14.5L19 12Z"],
  ],

  // 2. Plus: chiseled iron cross with 45-deg cut ends + arterial center diamond
  plus: [
    ["s1", "M10.5 3H13.5V9.5L9.5 13.5H3V10.5H10.5Z"],
    ["s3", "M14.5 10.5H21V13.5H13.5V21H10.5V14.5Z"],
    ["r1", "M12 9.5L9.5 12L12 14.5L14.5 12Z"],
  ],

  // 3. Close: crossed forged X-blades with chiseled diagonal ends + arterial rivet
  close: [
    ["s1", "M4.5 6.5L6.5 4.5L12 10L17.5 4.5L19.5 6.5L14 12L12 10L10 12Z"],
    ["s3", "M10 12L4.5 17.5L6.5 19.5L12 14L17.5 19.5L19.5 17.5L14 12L12 14Z"],
    ["r1", "M12 10L10 12L12 14L14 12Z"],
  ],

  // 4. Down: forged downward chevron wedge + arterial apex diamond
  down: [
    ["s1", "M3 7.5L4.5 5.5L12 13V17.5Z"],
    ["s3", "M21 7.5L19.5 5.5L12 13V17.5Z"],
    ["r1", "M12 5.5L9.5 8L12 10.5L14.5 8Z"],
  ],

  // 5. Send: razor swept dart spearhead + arterial tail thruster facet
  send: [
    ["s1", "M2 10.5L21 3L11.5 12.5Z"],
    ["s3", "M21 3L13.5 22L11.5 12.5Z"],
    ["r1", "M9.5 14.5L5.5 18.5L11.5 16.5L11.5 12.5Z"],
  ],

  // 6. Clip: open-ended forged diagonal paperclip with 45-deg cut ends + arterial clasp tip
  clip: [
    ["s1", "M12.5 2.5H16L21 7.5V11L12.5 19.5H10L18.5 11V8.5L15 5H13.5L5.5 13V15L8.5 18H10.5L15.5 13L17 14.5L11.5 20H7.5L3 15.5V12Z"],
    ["s3", "M9.5 14L8 12.5L13 7.5L14.5 9L11 12.5L9.5 14Z"],
    ["r1", "M15 6.5L12.5 9L15 11.5L17.5 9Z"],
  ],

  // 7. Mic: faceted hexagonal capsule in angular cradle + arterial live core
  mic: [
    ["s1", "M9 4.5L12 2.5V14.5L9 12.5Z"],
    ["s3", "M12 2.5L15 4.5V12.5L12 14.5Z"],
    ["s2", "M5 10.5H7.5V13L12 16.5L16.5 13V10.5H19V14L13.5 18.5V20H16.5V22H7.5V20H10.5V18.5L5 14Z"],
    ["r1", "M12 5L10.5 8.5L12 12L13.5 8.5Z"],
  ],

  // 8. Stop: solid chamfered forged halt square + one crisp arterial corner bevel
  stop: [
    ["s1", "M7 4.5H17L19.5 7V7.5L7.5 19.5H7L4.5 17V7Z"],
    ["s3", "M19.5 7.5V17L17 19.5H7.5Z"],
    ["r1", "M12 8.5L8.5 12L12 15.5L15.5 12Z"],
  ],

  // 9. Tune: three vertical forged equalizer rails + arterial active diamond fader
  tune: [
    ["s1", "M4.5 3H7.5V10.5H4.5Z M4.5 17.5H7.5V21H4.5Z M10.5 3H13.5V5.5H10.5Z M10.5 12.5H13.5V21H10.5Z"],
    ["s3", "M16.5 3H19.5V12.5H16.5Z M16.5 19.5H19.5V21H16.5Z"],
    ["s2", "M6 11L2.5 14L6 17L9.5 14Z M18 13L14.5 16L18 19L21.5 16Z"],
    ["r1", "M12 6L8.5 9L12 12L15.5 9Z"],
  ],

  // 10. Server: twin stacked forged blade-racks with clean cutout vents + arterial status jewel
  server: [
    ["s1", "M3 4.5L4.5 3H19.5L21 4.5V10H3ZM12.5 5.5V7.5H18.5V5.5Z", 1],
    ["s2", "M3 14H21V19.5L19.5 21H4.5L3 19.5ZM12.5 16.5V18.5H18.5V16.5Z", 1],
    ["s3", "M11.5 14H21V19.5L19.5 21H11.5ZM12.5 16.5V18.5H18.5V16.5Z", 1],
    ["r1", "M7 4.8L5.2 6.5L7 8.2L8.8 6.5Z"],
  ],

  // 11. Gear: forged 8-tooth octagonal iron cog (open cutout!) + arterial bearing gem
  gear: [
    ["s1", "M10 2H14L14.5 4.8L16.2 5.5L18.5 3.8L21.2 6.5L19.5 8.8L16.5 8.8L15 7.5H9L7.5 9V15L8.8 16.5L8.8 19.5L6.5 21.2L3.8 18.5L5.5 16.2L4.8 14.5L2 14V10L4.8 9.5L5.5 7.8L3.8 5.5L6.5 2.8L8.8 4.5L9.5 4.8Z"],
    ["s3", "M19.5 8.8L22 10V14L19.2 14.5L18.5 16.2L20.2 18.5L17.5 21.2L15.2 19.5L14.5 19.2L14 22H10L9.5 19.2L8.8 19.5L8.8 16.5L9 16.5H15L16.5 15V9L16.5 8.8Z"],
    ["r1", "M12 9L9 12L12 15L15 12Z"],
  ],

  // 12. Out: forged chamfered portal frame + diagonal exit spear with arterial tip
  out: [
    ["s1", "M3 5L5 3H11V6H6V18H18V13H21V19L19 21H5L3 19Z"],
    ["s2", "M10.5 15.5L8.5 13.5L15 7L17 9Z"],
    ["r1", "M13 3H21V11L18 8V6H16Z"],
  ],

  // 13. File: forged beveled document slab + arterial folded dog-ear corner
  file: [
    ["s1", "M5 3.5L6.5 2H14V8.5H19V11H5Z"],
    ["s2", "M5 11H19V20.5L17.5 22H6.5L5 20.5Z"],
    ["s3", "M12 11H19V20.5L17.5 22H12Z"],
    ["r1", "M15 2L19 6V7.5H15Z"],
  ],

  // 14. Quests: forged swallowtail war-pennant on spear-staff + arterial emblem
  quests: [
    ["s1", "M4 3L5.5 2L7 3V22H4Z M8 4H20.5L16.5 9.5H8Z"],
    ["s3", "M8 9.5H16.5L20.5 15H8Z"],
    ["r1", "M12.5 6.5L9.5 9.5L12.5 12.5L15.5 9.5Z"],
  ],

  // 15. Chat: chamfered speech plate with sharp tail + one crisp arterial message facet
  chat: [
    ["s1", "M3 5L5 3H19L21 5V11H3Z"],
    ["s3", "M3 11H21V15.5L19 17.5H10.5L5.5 21.5V17.5H5L3 15.5Z"],
    ["r1", "M7 8.5L9 6.5H17L15 10.5H7Z"],
  ],

  // 16. List: three chiseled bars with cut ends + arterial active lead diamond
  list: [
    ["r1", "M4.5 4L2 6.5L4.5 9L7 6.5Z"],
    ["s1", "M9 5H21.5L20 8H9Z M3 10.5H18.5L17 13.5H3Z"],
    ["s3", "M3 16H21.5L20 19H3Z"],
  ],

  // 17. Inbox: forged receiving hopper tray + arterial incoming diamond-arrow
  inbox: [
    ["s1", "M4.5 9H7.5L5.5 14H9L10.5 16H12V20.5H4.5L2.5 18.5V14Z"],
    ["s3", "M16.5 9H19.5L21.5 14V18.5L19.5 20.5H12V16H13.5L15 14H18.5Z"],
    ["r1", "M10.5 3H13.5V9H16.5L12 14L7.5 9H10.5Z"],
  ],

  // 18. Map: three-panel folded forged atlas + arterial waypoint diamond
  map: [
    ["s1", "M2.5 5.5L8.5 3.5V18.5L2.5 20.5Z"],
    ["s2", "M9.5 3.5L14.5 5.5V20.5L9.5 18.5Z"],
    ["s3", "M15.5 5.5L21.5 3.5V18.5L15.5 20.5Z"],
    ["r1", "M12 8L9.5 11.5L12 15L14.5 11.5Z"],
  ],

  // 19. Heroes: forged horned champion bust (diamond helm + armored mantle + arterial core)
  heroes: [
    ["s1", "M12 2.5L8 7L10 11.5H12Z M5 13L10 12.5L12 15V21.5H3.5L3 16.5Z"],
    ["s3", "M12 2.5L16 7L14 11.5H12Z M19 13L14 12.5L12 15V21.5H20.5L21 16.5Z"],
    ["r1", "M12 13L9.5 16.5L12 20L14.5 16.5Z"],
  ],

  // 20. Trophy: forged angular chalice with twin blade handles + arterial bowl gem
  trophy: [
    ["s1", "M6.5 3.5H12V15L9 13.5L7 9V3.5Z M3 4.5H5.5V9.5L7.5 11.5L6.5 13L3 10.5Z M7.5 18.5H12V21H6L7.5 18.5Z"],
    ["s3", "M12 3.5H17.5V9L15 13.5L12 15Z M18.5 4.5H21V10.5L17.5 13L16.5 11.5L18.5 9.5Z M12 18.5H16.5L18 21H12Z"],
    ["s2", "M10.5 14.5H13.5V18.5H10.5Z"],
    ["r1", "M12 6L9.5 9.5L12 13L14.5 9.5Z"],
  ],

  // 21. Search: forged octagonal magnifying lens + chiseled handle + arterial glint
  search: [
    ["s1", "M7 2.5H13L16.5 6V8L13.5 8V6.8L11.8 5H8.2L5.5 7.7V11.8L7.2 13.5H9.5V16.5H7L2.5 12V7Z"],
    ["s3", "M16.5 8V12.5L13 16.5H9.5V13.5H12L13.5 12V8Z M15.5 13.5L21.5 19.5L19.5 21.5L13.5 15.5Z"],
    ["r1", "M10 7L7.5 9.5L10 12L12.5 9.5Z"],
  ],

  // 22. Settings: forged diagonal spanner/wrench gripping an arterial hex nut
  settings: [
    ["s1", "M11 3L13.5 5.5L11.5 7.5L14 10L16.5 8L19 10.5L15 14.5H12.5L5.5 21.5L3 19L10 12V9.5L10.5 5Z"],
    ["s3", "M19 10.5L21 12.5L16.5 17L13.5 16L7 22L5.5 21.5L12.5 14.5H15Z"],
    ["r1", "M16 3.5L19 4.5L20 7.5L17.5 9L14.5 8L13.5 5Z"],
  ],

  // 23. Voice: forged symmetrical 5-bar soundwave crest with tall arterial center wave
  voice: [
    ["s1", "M3 9.5L4.5 8L6 9.5V14.5L4.5 16L3 14.5Z M7 6.5L8.5 5L10 6.5V17.5L8.5 19L7 17.5Z"],
    ["s3", "M14 6.5L15.5 5L17 6.5V17.5L15.5 19L14 17.5Z M18 9.5L19.5 8L21 9.5V14.5L19.5 16L18 14.5Z"],
    ["r1", "M10.5 4L12 2L13.5 4V20L12 22L10.5 20Z"],
  ],

  // 24. Picture: chamfered gallery frame + sharp twin peaks + arterial diamond sun
  picture: [
    ["s1", "M3 5L5 3H19L21 5V7H18.5V5.5H5.5V14L3 16.5Z"],
    ["s3", "M21 7V19L19 21H5L3 19V16.5L5.5 14L9.5 10L13.5 14L16 11.5L18.5 14V7Z"],
    ["s2", "M5.5 18.5H18.5V14.5L16 12L13.5 14.5L9.5 10.5L5.5 14.5Z"],
    ["r1", "M15.5 6.5L13.5 8.5L15.5 10.5L17.5 8.5Z"],
  ],
}

export const UI_ICON_NAMES = Object.keys(UI_SHAPES) as UiIconName[]

/** Renders one of the 24 forged UI icons on a 24x24 grid. */
export function uiIcon(name: UiIconName, opts?: SigilOpts): string {
  return renderSvg("0 0 24 24", UI_SHAPES[name], opts)
}

// ============================================================================
// 2. QUEST STATE EMBLEMS (64x64 grid, 6 states told apart without color)
// ============================================================================

export type QuestStateName = "planned" | "building" | "waiting" | "judging" | "live" | "stuck"

const QUEST_STATE_SHAPES: Record<QuestStateName, readonly Shape[]> = {
  // Planned: hollow forged blueprint diamond frame with 4 cardinal ticks + small seed core
  planned: [
    ["s1", "M32 4L4 32H14L32 14Z M32 4L46 18L39 25L32 14Z"],
    ["s2", "M4 32L32 60V50L14 32Z"],
    ["s3", "M60 32L32 60V50L50 32L39 25L46 18Z"],
    ["r1", "M32 25L25 32L32 39Z"],
    ["r2", "M32 25L39 32L32 39Z"],
  ],

  // Building: twin forged drive chevrons — rear silver, lead arterial spear
  building: [
    ["s1", "M7 10H19L34 32H22Z"],
    ["s3", "M22 32H34L19 54H7Z"],
    ["s2", "M28 10H36L51 32H43Z"],
    ["s3", "M43 32H51L36 54H28Z"],
    ["r1", "M36 10H43L58 32H51Z"],
    ["r2", "M51 32H58L43 54H36Z"],
  ],

  // Waiting: forged hourglass with heavy plinth caps + pooled arterial sand cone
  waiting: [
    ["s1", "M12 6H32V12H20L32 29L27 32L14 13V12H12Z"],
    ["s3", "M32 6H52V12H50V13L37 32L32 29L44 12H32Z"],
    ["s2", "M27 32L32 35L20 52H32V58H12V52H14V51Z"],
    ["s3", "M37 32L50 51V52H52V58H32V52H44L32 35Z"],
    ["r1", "M32 39L23 50H32Z"],
    ["r2", "M32 39L41 50H32Z"],
  ],

  // Judging: forged sword-scales (10/10 jury winner!)
  judging: [
    ["s1", "M32 5L28 12V51L19 57H32Z"],
    ["s3", "M32 5L36 12V51L45 57H32Z"],
    ["s1", "M9 17L13 14H51L55 17L51 20H13Z"],
    ["s2", "M15 21L5 37L9 44H21L25 37ZM15 27L10 36H20Z", 1],
    ["s3", "M49 21L39 37L43 44H55L59 37ZM49 27L44 36H54Z", 1],
    ["r1", "M32 11L26 17L32 23Z"],
    ["r2", "M32 11L38 17L32 23Z"],
  ],

  // Live: blazing four-point forged beacon star with bold arterial heart diamond
  live: [
    ["s1", "M32 4L24 22L32 17Z M4 32L22 24L17 32Z"],
    ["s2", "M4 32L22 40L17 32Z M32 60L24 42L32 47Z"],
    ["s3", "M32 4L40 22L32 17Z M60 32L42 24L47 32Z M60 32L42 40L47 32Z M32 60L40 42L32 47Z"],
    ["r1", "M32 19L19 32L32 45Z"],
    ["r2", "M32 19L45 32L32 45Z"],
  ],

  // Stuck: fractured octagonal iron seal split cleanly by open diagonal fault (reads at 20px mono!)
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
  return renderSvg("0 0 64 64", QUEST_STATE_SHAPES[state], opts)
}

// ============================================================================
// 3. STEP EMBLEMS (64x64 grid: Plan, Build, Check, Judge, Live)
// ============================================================================

export type StepName = "plan" | "build" | "check" | "judge" | "live"

const STEP_SHAPES: Record<StepName, readonly Shape[]> = {
  // Plan: forged drafting compass with octagonal hinge crown, needle legs & swept blueprint arc
  plan: [
    ["s1", "M26 11L32 5V19H25L12 56L19 54L29 24H32V19Z"],
    ["s3", "M32 5L38 11V19H35L45 54L52 56L39 19H32Z"],
    ["s2", "M8 42C16 49 24 52 32 52C40 52 48 49 56 42L53 38C46 44 39 47 32 47C25 47 18 44 11 38Z"],
    ["r1", "M32 10L27 16L32 22Z"],
    ["r2", "M32 10L37 16L32 22Z"],
  ],

  // Build: angled 45-deg forged smith's war-hammer striking cleanly + arterial forge spark
  build: [
    // Heavy diagonal forged hammer head (peen + flat face)
    ["s1", "M22 10L31 6L46 21L38 29L27 18L19 18Z"],
    ["s3", "M46 21L53 28L41 40L34 33L38 29Z"],
    // Angled stout haft descending lower-left
    ["s2", "M28 28L34 34L14 54L8 48Z"],
    ["s3", "M31 31L34 34L14 54L11 51Z"],
    // Arterial impact spark diamond bursting off the striking face
    ["r1", "M50 10L45 18L53 19L58 12Z"],
    ["r2", "M58 12L53 19L57 24L59 17Z"],
  ],

  // Check: forged broad chamfered verification blade-tick + arterial check-tip
  check: [
    ["s1", "M6 34L13 27L25 39L48 16L48 27L25 50Z"],
    ["s3", "M13 27L25 39V50L6 34Z"],
    ["r1", "M44 20L52 12L58 18L44 32Z"],
    ["r2", "M52 12L58 18L48 28L44 24Z"],
  ],

  // Judge: upright executioner balance crest (pillar sword + angled twin blades)
  judge: [
    ["s1", "M32 4L27 14V49L21 58H32Z"],
    ["s3", "M32 4L37 14V49L43 58H32Z"],
    ["s1", "M8 20L14 16H50L56 20L50 24H14Z"],
    ["s2", "M12 26L6 38L12 45L18 38Z"],
    ["s3", "M52 26L46 38L52 45L58 38Z"],
    ["r1", "M32 13L25 20L32 27Z"],
    ["r2", "M32 13L39 20L32 27Z"],
  ],

  // Live: ascending twin-winged arterial beacon launching from forged threshold bar
  live: [
    ["s1", "M8 52H32V58H12Z M18 30L8 44L17 47L24 38Z"],
    ["s3", "M32 52H56L52 58H32Z M46 30L56 44L47 47L40 38Z"],
    ["s1", "M32 5L21 26L27 29L32 18Z"],
    ["s3", "M32 5L43 26L37 29L32 18Z"],
    ["r1", "M32 22L23 36L32 49Z"],
    ["r2", "M32 22L41 36L32 49Z"],
  ],
}

export const STEP_NAMES = Object.keys(STEP_SHAPES) as StepName[]

/** Renders one of the 5 Quest Step emblems on a 64x64 grid. */
export function stepEmblem(step: StepName, opts?: SigilOpts): string {
  return renderSvg("0 0 64 64", STEP_SHAPES[step], opts)
}

// ============================================================================
// 4. LEVEL MARKS (64x64 grid: Levels 1-5 exemplifying the 1-50 rank system)
// ============================================================================

export type LevelMarkNum = 1 | 2 | 3 | 4 | 5

const LEVEL_SHAPES: Record<LevelMarkNum, readonly Shape[]> = {
  // Level 1: Single forged chevron blade + arterial initiate pip
  1: [
    ["s1", "M12 24L32 44V54L8 30Z"],
    ["s3", "M52 24L32 44V54L56 30Z"],
    ["r1", "M32 16L25 24L32 32Z"],
    ["r2", "M32 16L39 24L32 32Z"],
  ],

  // Level 2: Twin stacked forged chevrons + arterial apex pip
  2: [
    ["s1", "M12 31L32 50V58L8 36Z M12 19L32 38V45L8 24Z"],
    ["s3", "M52 31L32 50V58L56 36Z M52 19L32 38V45L56 24Z"],
    ["r1", "M32 10L25 18L32 26Z"],
    ["r2", "M32 10L39 18L32 26Z"],
  ],

  // Level 3: Triple forged chevron triad + arterial center jewel
  3: [
    ["s1", "M12 37L32 54V60L8 41Z M12 26L32 43V49L8 30Z M12 15L32 32V38L8 19Z"],
    ["s3", "M52 37L32 54V60L56 41Z M52 26L32 43V49L56 30Z M52 15L32 32V38L56 19Z"],
    ["r1", "M32 6L26 14L32 22Z"],
    ["r2", "M32 6L38 14L32 22Z"],
  ],

  // Level 4: Triple chevron stack locked beneath a horned iron keystone bar + arterial core
  4: [
    ["s1", "M10 12L18 7H32V16H14Z M13 39L32 54V60L9 43Z M13 28L32 43V49L9 32Z"],
    ["s3", "M54 12L46 7H32V16H50Z M51 39L32 54V60L55 43Z M51 28L32 43V49L55 32Z"],
    ["r1", "M32 18L23 27L32 37Z"],
    ["r2", "M32 18L41 27L32 37Z"],
  ],

  // Level 5 (Tier I Half-Milestone): Forged shield-chevron cradle + crowned arterial star
  5: [
    ["s1", "M8 14L17 9L22 20L15 24V38L32 52V60L8 42Z"],
    ["s3", "M56 14L47 9L42 20L49 24V38L32 52V60L56 42Z"],
    ["s2", "M18 35L32 46L46 35V41L32 52L18 41Z"],
    ["s1", "M32 4L27 14H32Z"],
    ["s3", "M32 4L37 14H32Z"],
    ["r1", "M32 17L21 29L32 41Z"],
    ["r2", "M32 17L43 29L32 41Z"],
  ],
}

export const LEVEL_MARK_NUMS: readonly LevelMarkNum[] = [1, 2, 3, 4, 5]

/** Renders a Level Mark (1-5) on a 64x64 grid. */
export function levelMark(level: LevelMarkNum, opts?: SigilOpts): string {
  return renderSvg("0 0 64 64", LEVEL_SHAPES[level], opts)
}

// ============================================================================
// 5. CLASS CRESTS (64x64 grid: Smith, Scout, Healer, Mason, Seer, Warden)
// ============================================================================

export type ClassCrestName = "smith" | "scout" | "healer" | "mason" | "seer" | "warden"

const CLASS_CREST_SHAPES: Record<ClassCrestName, readonly Shape[]> = {
  // Smith: Iconic solid horned forged anvil (zero waist notch!) + arterial forge-ember diamond
  smith: [
    // Left lit horn sweeping to needle tip + solid flat table + smooth flared waist
    ["s1", "M4 30H32V52H11L19 42L19 38L4 34Z"],
    // Right shadow heel + solid waist
    ["s3", "M32 30H58L55 39H44L52 52H32Z"],
    // Stepped heavy base plinth
    ["s1", "M8 52H32V58H8Z"],
    ["s3", "M32 52H56V58H32Z"],
    // Glowing arterial forge-spark diamond suspended cleanly above the anvil table
    ["r1", "M32 6L21 17L32 26Z"],
    ["r2", "M32 6L43 17L32 26Z"],
  ],

  // Scout: Swept falcon-blade reconnaissance wings flanking a compass spear + arterial sight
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

  // Healer: Forged flared heraldic cross with wide central void + arterial heart diamond
  healer: [
    // Top & Left lit arms (flared chiseled tips, clean 4-unit gap around center diamond)
    ["s1", "M21 6H32V19L25 21Z M6 21L21 25L19 32H6Z"],
    ["s2", "M32 6H43L39 21L32 19Z M6 32H19L21 39L6 43Z"],
    // Bottom & Right shadow arms
    ["s2", "M25 43L32 45V58H21Z M45 32L43 25L58 21V32Z"],
    ["s3", "M32 45L39 43L43 58H32Z M45 32H58V43L43 39Z"],
    // Suspended arterial heart diamond
    ["r1", "M32 23L23 32L32 41Z"],
    ["r2", "M32 23L41 32L32 41Z"],
  ],

  // Mason: Forged battlemented tower-arch & stepped keystone courses + arterial foundation core
  mason: [
    // Crenellated crown & left buttress wall
    ["s1", "M8 10H18V18H26V10H32V26H22V56H8Z"],
    // Right crenellated crown & shadow buttress wall
    ["s3", "M32 10H38V18H46V10H56V56H42V26H32Z"],
    // Horizontal bevel courses (architectural depth)
    ["s2", "M8 28H22V33H8Z M8 43H22V48H8Z"],
    ["s2", "M42 28H56V33H42Z M42 43H56V48H42Z"],
    // Arterial foundation keystone diamond in the archway
    ["r1", "M32 31L25 43L32 55Z"],
    ["r2", "M32 31L39 43L32 55Z"],
  ],

  // Seer: Sharp forged all-seeing almond eye with vertical arterial slit iris
  seer: [
    // Upper-left lit forged brow lid
    ["s1", "M4 32L18 16H32V23L19 25L12 32Z"],
    // Upper-right mid lid
    ["s2", "M32 16H46L60 32L52 32L45 25L32 23Z"],
    // Lower-left mid lid
    ["s2", "M4 32L12 32L19 39L32 41V48H18Z"],
    // Lower-right shadow lid
    ["s3", "M60 32L46 48H32V41L45 39L52 32Z"],
    // Vertical arterial slit-iris diamond (clean gap from lids!)
    ["r1", "M32 25L24 32L32 39Z"],
    ["r2", "M32 25L40 32L32 39Z"],
  ],

  // Warden: Forged horned bastion shield with unified razor keel + arterial spine core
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
  return renderSvg("0 0 64 64", CLASS_CREST_SHAPES[cls], opts)
}
