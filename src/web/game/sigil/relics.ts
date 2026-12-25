/**
 * Ichor Trophy Hall Relic Forge — 8 Bases × 10 Work-Specific Cores × 10 Crowns (800 trophies).
 * Pure functions returning minimal 64x64 SVG strings. Lazy-load only on Trophy Hall views.
 *
 * Craft rules honored:
 * - Planes follow the sculpted 3D form (upper-left beveled rim `s1`, main forged body `s2`,
 *   underside/recess shadow `s3`) instead of mechanical left-light / right-dark halves.
 * - Arterial red varies by work kind (edge, weld, blade, wave, conduit, glow) — never a habit diamond.
 * - Socket seams strictly bounded: Base y=44..58, Core y=18..46, Crown y=4..24.
 */

import { renderSvg, type Shape, type SigilOpts } from "./icons.ts"

export type RelicBase =
  | "plinth" | "claw" | "anvil" | "pillar"
  | "bastion" | "keel" | "tripod" | "altar"

export type RelicCore =
  | "pages" | "engine" | "speed" | "safety" | "words"
  | "pictures" | "sound" | "data" | "people" | "repair"

export type RelicCrown =
  | "horns" | "halo" | "spire" | "wreath" | "crown"
  | "crest" | "wings" | "antlers" | "eclipse" | "aegis"

export type RelicSpec = { base: RelicBase; core: RelicCore; crown: RelicCrown }

export type RelicCoreMeta = {
  id: RelicCore
  title: string
  when: string
}

export const RELIC_CORES_META: readonly RelicCoreMeta[] = [
  { id: "pages",    title: "Pages",    when: "Use when a quest ships a new screen, layout, or visual flow." },
  { id: "engine",   title: "Engine",   when: "Use when a quest builds core runtime logic, orchestration, or infrastructure." },
  { id: "speed",    title: "Speed",    when: "Use when a quest cuts latency, boosts frame rate, or shrinks load cost." },
  { id: "safety",   title: "Safety",   when: "Use when a quest hardens auth, permissions, data safety, or privacy." },
  { id: "words",    title: "Words",    when: "Use when a quest refines copy, docs, prompts, or plain-language clarity." },
  { id: "pictures", title: "Pictures", when: "Use when a quest delivers artwork, icons, logos, or media handling." },
  { id: "sound",    title: "Sound",    when: "Use when a quest adds audio effects, voice messages, or sound craft." },
  { id: "data",     title: "Data",     when: "Use when a quest shapes storage, indexing, sync, search, or state." },
  { id: "people",   title: "People",   when: "Use when a quest serves shared rooms, invites, roles, or team workflows." },
  { id: "repair",   title: "Repair",   when: "Use when a quest fixes a bug, heals a broken flow, or closes a Judge wound." },
]

// ============================================================================
// 8 BASES (y = 44..58, sculpted upper rim s1, forged body s2, shadow foot s3)
// ============================================================================

const RELIC_BASES: Record<RelicBase, readonly Shape[]> = {
  // 1. Plinth: heavy stepped architectural dais
  plinth: [
    ["s1", "M16 45H48L51 48H13Z M11 52H53L55 55H9Z"],
    ["s2", "M13 48H51V52H13Z"],
    ["s3", "M9 55H55L53 58H11Z"],
  ],

  // 2. Claw: twin forged talon-brackets cradling the core
  claw: [
    ["s1", "M11 42L16 42L21 49H43L48 42L53 42L46 53H18Z"],
    ["s2", "M18 51H46L50 57H14Z"],
    ["s3", "M22 54H42L46 58H18Z"],
  ],

  // 3. Anvil: horned forge-foot pedestal
  anvil: [
    ["s1", "M8 46H56L52 49H12Z"],
    ["s2", "M14 49H50L46 53L52 58H12L18 53Z"],
    ["s3", "M22 52H46L52 58H18Z"],
  ],

  // 4. Pillar: fluted gothic pedestal foot
  pillar: [
    ["s1", "M21 44H43L45 47H19Z M15 53H49L51 56H13Z"],
    ["s2", "M23 47H41L45 53H19Z"],
    ["s3", "M13 56H51V58H13Z M34 47H41L45 53H36Z"],
  ],

  // 5. Bastion: crenellated fortress pedestal
  bastion: [
    ["s1", "M11 45H18V48H25V45H39V48H46V45H53V51H11Z"],
    ["s2", "M11 51H53L56 58H8Z"],
    ["s3", "M38 51H53L56 58H42Z"],
  ],

  // 6. Keel: sharp sweeping prow-rest stand
  keel: [
    ["s1", "M14 45H50L44 51H20Z"],
    ["s2", "M20 51H44L32 59Z"],
    ["s3", "M32 51H44L32 59Z M10 55H24L20 58H12Z M40 55H54L52 58H44Z"],
  ],

  // 7. Tripod: three-footed angled forge brazier legs
  tripod: [
    ["s1", "M19 45H45L42 49H22Z"],
    ["s2", "M20 49L10 58H17L24 51H40L47 58H54L44 49Z"],
    ["s3", "M29 49H35V58H29Z"],
  ],

  // 8. Altar: ceremonial sanctuary step with glowing arterial undercut
  altar: [
    ["s1", "M15 45H49L46 49H18Z"],
    ["r2", "M19 49H45V52H19Z"],
    ["s2", "M11 52H53L56 58H8Z"],
    ["s3", "M14 55H50L53 58H11Z"],
  ],
}

// ============================================================================
// 10 WORK-SPECIFIC CORES (y = 18..46, form-following steel + varied arterial red)
// ============================================================================

const RELIC_CORES: Record<RelicCore, readonly Shape[]> = {
  // 1. Pages: framed angled screen-slate with glowing arterial header edge
  pages: [
    ["s1", "M16 20H48V24H20V41H16Z"],
    ["s2", "M16 20H48V44H16ZM21 26V40H43V26Z", 1],
    ["r1", "M21 22H43V25.5H21Z"],
    ["s3", "M23 29H39V32H23Z M23 34H34V37H23Z"],
  ],

  // 2. Engine: heavy 6-tooth forged turbine-cog with arterial drive core bar
  engine: [
    ["s1", "M28 19H36L37 23L41 21L46 26L43 30L47 32L43 36L46 40L41 44H23L18 40L21 36L17 32L21 28L18 24L23 21L27 23ZM32 26L26 32L32 38L38 32Z", 1],
    ["s3", "M38 32L32 38L26 32L21 36L18 40L23 44H41L46 40L43 36L47 32Z"],
    ["r1", "M28.5 28.5H35.5V35.5H28.5Z"],
  ],

  // 3. Speed: swept razor lightning-blade with burning arterial cutting edge
  speed: [
    ["s1", "M36 18L19 33H30L26 46L45 30H34Z"],
    ["s3", "M30 33L26 46L45 30H35Z"],
    ["r1", "M36 18L42 22L36 30H45L36 37L34 30H30Z"],
  ],

  // 4. Safety: warded octagonal armor-lock with arterial inner bolt
  safety: [
    ["s1", "M24 19H40L46 25V37L32 46L18 37V25ZM26 23L22 27V35L32 41L42 35V27L38 23Z", 1],
    ["s3", "M46 25V37L32 46V41L42 35V27Z"],
    ["r1", "M29 26H35V33L32 38L29 33Z"],
  ],

  // 5. Words: sculpted forged calligraphy nib with arterial ink-channel slit
  words: [
    ["s1", "M32 18L20 32L25 45H39L44 32Z"],
    ["s2", "M32 18L44 32L39 45H32V33Z"],
    ["s3", "M25 41H39V45H25Z"],
    ["r1", "M30.5 18H33.5V33L32 36L30.5 33Z"],
  ],

  // 6. Pictures: faceted optical lens-prism with arterial horizon edge
  pictures: [
    ["s1", "M16 32L24 20H40L48 32L40 44H24ZM25.5 24L20.5 32L25.5 40H38.5L43.5 32L38.5 24Z", 1],
    ["s2", "M23 36L29 28L34 33L38 29L42 36Z"],
    ["r1", "M22 36H42L38.5 40H25.5Z"],
  ],

  // 7. Sound: sculpted forged tuning-fork blades with arterial resonance bar
  sound: [
    ["s1", "M20 19H25V33L32 38L39 33V19H44V35L35 42V45H29V42L20 35Z"],
    ["s3", "M39 19H44V35L35 42V45H32V38L39 33Z"],
    ["r1", "M28 22H36V25H28Z M26.5 27.5H37.5V30.5H26.5Z M29.5 33H34.5V35.5H29.5Z"],
  ],

  // 8. Data: three stacked beveled crystal-vault strata with arterial conduit vein
  data: [
    ["s1", "M18 22L24 19H40L46 22L40 25H24Z"],
    ["s2", "M18 29L24 26H40L46 29L40 32H24Z M18 36L24 33H40L46 36L40 39H24Z"],
    ["s3", "M20 40L24 43H40L44 40L40 45H24Z"],
    ["r1", "M30 21H34V43H30Z"],
  ],

  // 9. People: two bold overlapping forged rings united by a glowing arterial bridge
  people: [
    ["s1", "M14 27L21 20H29L35 26V38L29 44H21L14 37ZM22 25L19 28V36L22 39H28L30 37V27L28 25Z", 1],
    ["s2", "M50 27L43 20H35L29 26V38L35 44H43L50 37ZM42 25L45 28V36L42 39H36L34 37V27L36 25Z", 1],
    ["r1", "M28 28H36V36H28Z"],
  ],

  // 10. Repair: mended cleaved iron monolith fused by a glowing jagged arterial weld!
  repair: [
    ["s1", "M20 20H34L27 31L31 36L23 44H19V25Z"],
    ["s3", "M40 20H45V44H30L37 35L33 30Z"],
    ["r1", "M36 19L40 21L32 31L36 36L27 45L23 43L31 35L27 30Z"],
  ],
}

// ============================================================================
// 10 CROWNS (y = 4..24 — unified sculpted forms, zero flying loose petals!)
// ============================================================================

const RELIC_CROWNS: Record<RelicCrown, readonly Shape[]> = {
  // 1. Horns: sweeping forged silver blade-horns + center needle (brand DNA)
  horns: [
    ["s1", "M13 8C11 16 15 22 25 24L27 20C20 18 17 13 18 7Z M32 4L29 14H35Z"],
    ["s2", "M51 8C53 16 49 22 39 24L37 20C44 18 47 13 46 7Z"],
    ["s3", "M51 8C52 14 49 19 43 22L41 20C46 17 48 13 47 8Z"],
  ],

  // 2. Halo: crisp sculpted chevron arch framing the top
  halo: [
    ["s1", "M32 5L14 16L18 20L32 11L46 20L50 16Z"],
    ["s3", "M32 11L46 20L50 16L32 8Z"],
  ],

  // 3. Spire: three-pronged gothic cathedral finial
  spire: [
    ["s1", "M16 11L21 21H43L48 11L41 15L32 4L23 15Z"],
    ["s3", "M32 4L41 15L48 11L43 21H32Z"],
  ],

  // 4. Wreath (NEW — unified forged open-top laurel crescent with 3 sculpted blade-leaves per side)
  wreath: [
    ["s1", "M10 11L17 8L19 14L24 17L26 21L17 20L11 16Z M18 6L25 5L26 12L20 12Z"],
    ["s2", "M54 11L47 8L45 14L40 17L38 21L47 20L53 16Z M46 6L39 5L38 12L44 12Z"],
    ["s3", "M45 14L53 16L47 20L38 21L40 17Z"],
  ],

  // 5. Crown: five-point jagged sovereign iron diadem
  crown: [
    ["s1", "M14 9L21 15L26 7L32 13L38 7L43 15L50 9L46 21H18Z"],
    ["s3", "M18 18H46L45 21H19Z M38 7L43 15L50 9L46 21H36Z"],
  ],

  // 6. Crest: tall twin-edged forged spear-plume
  crest: [
    ["s1", "M32 3L24 15L28 21H36L40 15Z"],
    ["s2", "M18 13L25 18L23 22L15 17Z M46 13L39 18L41 22L49 17Z"],
    ["s3", "M32 3L40 15L36 21H32Z"],
  ],

  // 7. Wings: wide outstretched forged falcon-wings
  wings: [
    ["s1", "M6 12L17 9L26 17L23 22L10 18Z M16 7L24 8L28 16L22 16Z"],
    ["s2", "M58 12L47 9L38 17L41 22L54 18Z M48 7L40 8L36 16L42 16Z"],
    ["s3", "M58 12L54 18L41 22L44 17Z"],
  ],

  // 8. Antlers: branched forged stag-blade tines
  antlers: [
    ["s1", "M14 6L18 6L20 12L25 8L27 11L22 16L27 21H22L15 14Z"],
    ["s2", "M50 6L46 6L44 12L39 8L37 11L42 16L37 21H42L49 14Z"],
    ["s3", "M49 14L42 21H39L44 15Z"],
  ],

  // 9. Eclipse: forged crescent-blade cradling a dark upper void
  eclipse: [
    ["s1", "M17 11C17 17 24 21 32 21C40 21 47 17 47 11C43 15 38 17 32 17C26 17 21 15 17 11Z"],
    ["s2", "M24 8L32 4L40 8L32 12Z"],
    ["s3", "M32 17C38 17 43 15 47 11C47 17 40 21 32 21Z"],
  ],

  // 10. Aegis: hooded armored brow-canopy arch
  aegis: [
    ["s1", "M14 14L24 6H40L50 14L45 19L38 13H26L19 19Z"],
    ["s3", "M26 13H38L45 19L41 21L35 16H29L23 21L19 19Z"],
  ],
}

export const RELIC_BASES_LIST = Object.keys(RELIC_BASES) as RelicBase[]
export const RELIC_CORES_LIST = Object.keys(RELIC_CORES) as RelicCore[]
export const RELIC_CROWNS_LIST = Object.keys(RELIC_CROWNS) as RelicCrown[]

/** Ten showcase relics—one per kind of work—demonstrating composable parts. */
export const RELIC_SHOWCASE: Record<RelicCore, RelicSpec> = {
  pages:    { base: "plinth",  core: "pages",    crown: "aegis" },
  engine:   { base: "anvil",   core: "engine",   crown: "horns" },
  speed:    { base: "keel",    core: "speed",    crown: "wings" },
  safety:   { base: "bastion", core: "safety",   crown: "crown" },
  words:    { base: "pillar",  core: "words",    crown: "wreath" },
  pictures: { base: "claw",    core: "pictures", crown: "eclipse" },
  sound:    { base: "tripod",  core: "sound",    crown: "spire" },
  data:     { base: "plinth",  core: "data",     crown: "halo" },
  people:   { base: "altar",   core: "people",   crown: "antlers" },
  repair:   { base: "anvil",   core: "repair",   crown: "crest" },
}

/** Composes any Trophy Hall relic from 1 of 8 bases × 1 of 10 cores × 1 of 10 crowns (64x64). */
export function relic(spec: RelicSpec, opts?: SigilOpts): string {
  const shapes: Shape[] = [
    ...RELIC_BASES[spec.base],
    ...RELIC_CROWNS[spec.crown],
    ...RELIC_CORES[spec.core],
  ]
  return renderSvg("0 0 64 64", shapes, opts)
}
