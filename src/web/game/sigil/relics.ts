/**
 * Ichor Trophy Hall Relics — Curated Treasures Worth Owning (64x64 grid).
 * Pure functions returning minimal SVG strings. Lazy-load only on Trophy Hall views.
 *
 * Design philosophy:
 * - Each of the 10 work-specific CORES fills ~75% of the square (y=6..51) as a bold,
 *   sculptural treasure of 2-4 iconic shapes (never thin or fussy).
 * - Quiet, low BASES (y=52..60) mark quest size: small, medium, large.
 * - Special CROWNS appear ONLY when a quest earned distinction (first-try, great-size, streak)
 *   and grow directly out of the core instead of floating disconnected above it.
 * - Three RANK METALS transform any treasure: silver (forged silver), steel (dark tempered steel),
 *   glass (faceted arterial red glass with forged silver trim).
 */

import { PALETTES, type FillKey, type Shape, type SigilOpts, type SigilTone } from "./icons.ts"

export type RelicCore =
  | "pages" | "engine" | "speed" | "safety" | "words"
  | "pictures" | "sound" | "data" | "people" | "repair"

export type RelicSize = "small" | "medium" | "large"
export type RelicCrown = "none" | "first-try" | "great-size" | "streak"
export type RelicMetal = "silver" | "steel" | "glass"

export type RelicSpec = {
  core: RelicCore
  /** Quest size controls the low quiet base. Defaults to "medium". */
  size?: RelicSize
  /** Distinction crown growing out of the core. Defaults to "none". */
  crown?: RelicCrown
  /** Rank finish material. Defaults to "silver". */
  metal?: RelicMetal
}

export type RelicCoreMeta = {
  id: RelicCore
  title: string
  treasure: string
  when: string
}

export const RELIC_CORES_META: readonly RelicCoreMeta[] = [
  { id: "pages",    title: "Pages",    treasure: "Book of Blades",          when: "Use when a quest ships a new screen, layout, or visual flow." },
  { id: "engine",   title: "Engine",   treasure: "Beating Iron Heart",      when: "Use when a quest builds core runtime logic, orchestration, or infrastructure." },
  { id: "speed",    title: "Speed",    treasure: "Winged Arrowhead",        when: "Use when a quest cuts latency, boosts frame rate, or shrinks load cost." },
  { id: "safety",   title: "Safety",   treasure: "Locked Eye",              when: "Use when a quest hardens auth, permissions, data safety, or privacy." },
  { id: "words",    title: "Words",    treasure: "Quill in a Wound",        when: "Use when a quest refines copy, docs, prompts, or plain-language clarity." },
  { id: "pictures", title: "Pictures", treasure: "Blood Glass Mirror",      when: "Use when a quest delivers artwork, icons, logos, or media handling." },
  { id: "sound",    title: "Sound",    treasure: "Forged War-Horn",         when: "Use when a quest adds audio effects, voice messages, or sound craft." },
  { id: "data",     title: "Data",     treasure: "Hourglass of Bone",       when: "Use when a quest shapes storage, indexing, sync, search, or state." },
  { id: "people",   title: "People",   treasure: "Twin Masks",              when: "Use when a quest serves shared rooms, invites, roles, or team workflows." },
  { id: "repair",   title: "Repair",   treasure: "Sword Mended in Red",     when: "Use when a quest fixes a bug, heals a broken flow, or closes an Angel wound." },
]

// ============================================================================
// 10 LARGE SCULPTURAL TREASURE CORES (y = 6..51, ~75% of canvas, 2-4 bold shapes)
// ============================================================================

const RELIC_CORES: Record<RelicCore, readonly Shape[]> = {
  // 1. Pages — A Book of Blades: open tome whose fanned leaves are razor pointed sword-blades around an arterial spine
  pages: [
    // Left fanned razor sword-pages (upper blade + separated lower blade tip)
    ["s1", "M30 17L12 7L7 23L30 33Z M30 34L4 28L7 47L30 50Z"],
    // Right fanned razor sword-pages
    ["s2", "M34 17L52 7L57 23L34 33Z"],
    ["s3", "M34 34L60 28L57 47L34 50Z"],
    // Burning arterial binding spine
    ["r1", "M29.5 11H34.5V51L32 54L29.5 51Z"],
  ],

  // 2. Engine — An Iron Heart of Plates: angular armor plates (no round lobes, no stalk!) + two cut pipes + glowing arterial seam
  engine: [
    // Two angled cut steel pipes jutting crisply from the upper plates (industrial aorta conduits)
    ["s1", "M21 6L29 8V19H21Z"],
    ["s2", "M35 11L44 7L47 15L36 21Z"],
    // Heavy faceted angular armor plates forming an asymmetrical iron heart
    ["s1", "M11 24L20 17L30 22L28 47L14 36Z"],
    ["s3", "M34 22L45 16L53 24L49 38L34 51Z"],
    // Glowing arterial seam pulsing cleanly between the iron plates!
    ["r1", "M29 18L34 18L36 31L33 52L29 49L31 32Z M18 29L32 34L46 27L45 31L32 38L17 33Z"],
  ],

  // 3. Speed — A Winged Arrowhead: massive upward spearhead fused with sweeping falcon-blade wings
  speed: [
    // Swept forged falcon-wings arching wide behind the arrowhead
    ["s2", "M26 24L4 17L12 31L26 35Z M38 24L60 17L52 31L38 35Z"],
    ["s3", "M60 17L52 31L38 35L41 27Z"],
    // Huge razor forged arrowhead piercing straight up
    ["s1", "M32 6L17 42L28 37L32 50L36 37L47 42Z"],
    // Blazing arterial velocity fuller slicing down the blade spine
    ["r1", "M32 12L28 34L32 48L36 34Z"],
  ],

  // 4. Safety — A Locked Eye: monumental forged almond eye clamped by a heavy iron lock shackle & glowing watcher iris
  safety: [
    // Bold armored almond eye frame (true evenodd opening!)
    ["s1", "M5 29L20 13H44L59 29L44 45H20ZM22 19L13 29L22 39H42L51 29L42 19Z", 1],
    ["s3", "M59 29L44 45H20L24 39H42L51 29Z"],
    // Fierce arterial watcher-iris glowing wide inside the eye!
    ["r1", "M32 19L21 29L32 39L43 29Z"],
    // Heavy iron lock shackle arching above + bolted keyhole plate locking the lower lid
    ["s1", "M25 14V10L29 6H35L39 10V14H35V11L33.5 9.5H30.5L29 11V14Z M26 32H38V48H26ZM30.5 36V44H33.5V36Z", 1],
  ],

  // 5. Words — A Quill in a Wound: sweeping silver feather-blade plunged cleanly into a glowing arterial cleft
  words: [
    // Glowing arterial ink-wound cleft split across the lower stone
    ["r1", "M12 41L26 35L48 41L36 49L18 47Z"],
    ["r2", "M18 47L36 49L48 41L34 45Z"],
    // Sweeping forged silver feather-blade quill arcing boldly from upper-right into the wound
    ["s1", "M54 7C41 8 29 18 22 34L20 45L31 38C45 30 53 19 54 7Z"],
    // Razor dark vane-notch & quill spine shadow
    ["s3", "M54 7L24 39L31 38C45 30 53 19 54 7Z"],
  ],

  // 6. Pictures — A Blood Glass Mirror: sculpted horned mirror frame holding faceted crimson glass
  pictures: [
    // Faceted arterial blood-glass mirror plate (deep crimson glass + diagonal light glint!)
    ["r2", "M32 11L17 20V38L32 47L47 38V20Z"],
    ["r1", "M32 11L17 20V34L42 17Z M22 39L44 24V31L26 43Z"],
    // Forged horned gothic mirror bezel framing the blood glass
    ["s1", "M20 7L12 16V40L32 51L52 40V16L44 7L40 13L46 20V37L32 45L18 37V20L24 13Z"],
    ["s3", "M52 16V40L32 51V45L46 37V20Z"],
  ],

  // 7. Sound — A Forged War-Horn: sweeping coiled iron oliphant flaring into a roaring arterial bell
  sound: [
    // Sculpted sweeping horn body curving from narrow coiled tail left to wide flared bell right
    ["s1", "M10 34C8 44 17 50 28 46C39 42 44 33 52 24L40 12C35 22 30 31 22 36C17 39 14 37 15 33L19 30L14 26C11 28 10 31 10 34Z"],
    ["s3", "M14 45C20 49 27 48 34 43C42 37 47 30 52 24L47 19C41 28 34 36 24 41C20 43 16 44 14 45Z"],
    // Wide flared arterial crimson horn-mouth blasting outward!
    ["r1", "M40 11L56 26L46 33L35 21Z"],
    ["r2", "M43 15L53 25L46 31L38 22Z"],
  ],

  // 8. Data — An Hourglass of Bone: sculpted rib-arch skeletal frame pinching tight around an arterial sand stream
  data: [
    // Twin bone-silver sculpted arch pillars + heavy top/bottom bone caps
    ["s1", "M15 8H49V14H45C45 24 39 29 35 31C39 33 45 38 45 47H49V51H15V47H19C19 38 25 33 29 31C25 29 19 24 19 14H15ZM24 14C24 22 28 26 32 28C36 26 40 22 40 14ZM32 34C28 36 24 40 24 47H40C40 40 36 36 32 34Z", 1],
    ["s3", "M32 8H49V14H45C45 24 39 29 35 31C39 33 45 38 45 47H49V51H32V47H40C40 40 36 36 32 34V28C36 26 40 22 40 14H32Z"],
    // Glowing arterial sand pouring down into the lower bone chamber
    ["r1", "M27 16H37L32 24Z M31 26H33V38H31Z M32 37L24 47H40Z"],
  ],

  // 9. People — Twin Masks: proud forged silver mask overlapping a crimson-shadow partner mask
  people: [
    // Rear companion mask (deep crimson & shadow steel, tilted slightly right)
    ["r2", "M30 14L46 11L56 22L50 44L36 49L28 41ZM35 24L43 26V30L36 28ZM51 23L45 26V30L50 28Z", 1],
    ["s3", "M46 11L56 22L50 44L36 49L44 36L47 22Z"],
    // Front forged silver mask (sculpted brow, clean open eyes, tilted slightly left!)
    ["s1", "M10 17L24 11L38 17L34 43L22 50L11 42ZM14 25L22 28V32L15 30ZM33 25L25 28V32L32 30Z", 1],
    ["s2", "M24 11L38 17L34 43L22 50V36L31 32L33 25L24 28Z"],
  ],

  // 10. Repair — Slim Broken & Shifted Sword: long slim blade broken in two & shifted right, held by a glowing red seam, clear crossguard & grip
  repair: [
    // Long slim blade broken cleanly in two (upper blade shifted +3u right!)
    ["s1", "M35 4L31.5 10V20.5L38.5 18V10Z M28.5 23L35.5 20.5V37H28.5Z"],
    ["s3", "M35 4L38.5 10V18L35 19.2Z M32 21.8L35.5 20.5V37H32Z"],
    // Glowing diagonal arterial weld seam holding the shifted halves together
    ["r1", "M27.5 21.5L39.5 17V20.5L27.5 25Z"],
    // Clear swept forged crossguard, slim grip & faceted diamond pommel
    ["s1", "M15 36L18 41H46L49 36L43 38H21Z M29.5 41H34.5V48H29.5Z M32 47.5L28.5 50.5L32 53L35.5 50.5Z"],
    ["s3", "M32 38H43L49 36L46 41H32Z M32 41H34.5V48H32Z"],
  ],
}

// ============================================================================
// 3 QUIET LOW BASES BY QUEST SIZE (y = 52..60 — grounded, never competes w/ core)
// ============================================================================

const RELIC_BASES: Record<RelicSize, readonly Shape[]> = {
  small: [
    ["s2", "M21 54H43L45 58H19Z"],
    ["s3", "M32 54H43L45 58H32Z"],
  ],
  medium: [
    ["s2", "M16 53H48L51 56H13Z"],
    ["s3", "M13 56H51L49 60H15Z"],
  ],
  large: [
    ["s1", "M12 52H52L55 55H9Z"],
    ["s2", "M9 55H55L57 58H7Z"],
    ["s3", "M7 58H57L54 61H10Z"],
  ],
}

// ============================================================================
// SPECIAL CROWNS — ONLY FOR DISTINCTION, GROWING DIRECTLY OUT OF THE CORE!
// ============================================================================

const RELIC_CROWNS: Record<RelicCrown, readonly Shape[]> = {
  none: [],
  // First-try: sharp twin crest-spires rising straight out of the core's upper shoulders
  "first-try": [
    ["s1", "M22 14L27 2L30 14Z M42 14L37 2L34 14Z"],
    ["s3", "M42 14L37 2L36 14Z"],
  ],
  // Great-size: sweeping sovereign blade-horns arching directly out from behind the core
  "great-size": [
    ["s1", "M12 5C4 16 6 28 18 34L22 26C14 22 13 14 17 5Z"],
    ["s2", "M52 5C60 16 58 28 46 34L42 26C50 22 51 14 47 5Z"],
  ],
  // Streak: blazing arterial flame-crest erupting straight from the core's apex
  streak: [
    ["r1", "M32 2L25 14L32 18L39 14Z M19 8L24 16L27 13Z M45 8L40 16L37 13Z"],
  ],
}

// ============================================================================
// 3 RANK METALS (silver | steel | glass) mapped cleanly to the 7-color palette
// ============================================================================

function resolveRelicPalette(tone: SigilTone, metal: RelicMetal): Record<FillKey, string> {
  const base = PALETTES[tone]
  if (tone === "mono" || tone === "dim" || metal === "silver") return base
  if (metal === "steel") {
    // Dark tempered steel: brooding slate-iron body with crisp arterial glow
    return tone === "dark"
      ? { s1: "#9aa3b2", s2: "#565d6b", s3: "#282d38", r1: "#f0203a", r2: "#b3122a", r3: "#5c0a16", k: "#08090c" }
      : { s1: "#565d6b", s2: "#282d38", s3: "#08090c", r1: "#f0203a", r2: "#b3122a", r3: "#5c0a16", k: "#f5f6f8" }
  }
  // Red Glass (mythic rank): faceted arterial crimson glass body + forged silver seams/trim!
  return tone === "dark"
    ? { s1: "#f0203a", s2: "#b3122a", s3: "#5c0a16", r1: "#e9edf5", r2: "#9aa3b2", r3: "#565d6b", k: "#08090c" }
    : { s1: "#f0203a", s2: "#b3122a", s3: "#5c0a16", r1: "#08090c", r2: "#565d6b", r3: "#9aa3b2", k: "#f5f6f8" }
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")

export const RELIC_CORES_LIST = Object.keys(RELIC_CORES) as RelicCore[]
export const RELIC_SIZES_LIST: readonly RelicSize[] = ["small", "medium", "large"]
export const RELIC_CROWNS_LIST: readonly RelicCrown[] = ["none", "first-try", "great-size", "streak"]
export const RELIC_METALS_LIST: readonly RelicMetal[] = ["silver", "steel", "glass"]

/** Ten flagship showcase relics (one per work kind). */
export const RELIC_SHOWCASE: Record<RelicCore, RelicSpec> = {
  pages:    { core: "pages",    size: "medium", crown: "none",       metal: "silver" },
  engine:   { core: "engine",   size: "large",  crown: "great-size", metal: "steel" },
  speed:    { core: "speed",    size: "small",  crown: "first-try",  metal: "silver" },
  safety:   { core: "safety",   size: "medium", crown: "none",       metal: "steel" },
  words:    { core: "words",    size: "small",  crown: "none",       metal: "silver" },
  pictures: { core: "pictures", size: "medium", crown: "streak",     metal: "silver" },
  sound:    { core: "sound",    size: "medium", crown: "none",       metal: "silver" },
  data:     { core: "data",     size: "large",  crown: "none",       metal: "steel" },
  people:   { core: "people",   size: "medium", crown: "none",       metal: "silver" },
  repair:   { core: "repair",   size: "large",  crown: "streak",     metal: "glass" },
}

/** Renders a Trophy Hall Relic treasure (64x64). */
export function relic(spec: RelicSpec, opts: SigilOpts = {}): string {
  const tone = opts.tone ?? "dark"
  const metal = spec.metal ?? "silver"
  const size = spec.size ?? "medium"
  const crown = spec.crown ?? "none"
  const pal = resolveRelicPalette(tone, metal)

  const shapes: Shape[] = [
    ...RELIC_CROWNS[crown],
    ...RELIC_BASES[size],
    ...RELIC_CORES[spec.core],
  ]

  const attrs = [`xmlns="http://www.w3.org/2000/svg"`, `viewBox="0 0 64 64"`]
  if (opts.size !== undefined) attrs.push(`width="${opts.size}"`, `height="${opts.size}"`)
  if (opts.className) attrs.push(`class="${esc(opts.className)}"`)
  if (opts.label) attrs.push(`role="img"`, `aria-label="${esc(opts.label)}"`)
  else attrs.push(`aria-hidden="true"`)

  let body = ""
  for (let i = 0; i < shapes.length; i++) {
    const [k, d, eo] = shapes[i]!
    if (tone === "mono" && k === "k") continue
    body += `<path class="${k}" d="${d}" fill="${pal[k]}"${eo ? ` fill-rule="evenodd"` : ""}/>`
  }
  return `<svg ${attrs.join(" ")}>${body}</svg>`
}
