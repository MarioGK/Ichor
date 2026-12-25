/**
 * Ichor world assets: Citadel (3 of 8 stages, whole & cracked), the Judge (3 states),
 * composable Trophy Hall Relics (base + core + crown), 5 Map Pieces, and 3 Empty Place scenes.
 * Pure functions returning minimal SVG strings. Lazy-loadable independently of initial shell.
 */

import { renderSvg, type Shape, type SigilOpts } from "./icons.ts"

export type { SigilOpts, SigilTone } from "./icons.ts"

// ============================================================================
// 1. CITADEL (160x112 architectural landmark: stages 1, 4, 8 × whole / cracked)
//    Shares the horned-blade DNA of src/web/brand/icon.svg. Zero gold, zero text.
// ============================================================================

export type CitadelStage = 1 | 4 | 8
export type CitadelHealth = "whole" | "cracked"

const CITADEL_SHAPES: Record<`${CitadelStage}:${CitadelHealth}`, readonly Shape[]> = {
  // Stage 1 — Outpost Keep (Whole): forged basalt plinth, sloped keep, central needle spire
  "1:whole": [
    // Stepped bedrock plinth
    ["s3", "M28 98L42 90H118L132 98L124 104H36Z"],
    ["s2", "M38 92H80V98H32Z"],
    // Low flanking curtain walls
    ["s2", "M40 90V72L52 64V90Z"],
    ["s3", "M120 90V72L108 64V90Z"],
    // Main fortified keep body (left lit, right shadow)
    ["s1", "M52 90V48L62 40H80V90Z"],
    ["s3", "M80 40H98L108 48V90H80Z"],
    // Central lantern spire (left lit, right shadow)
    ["s1", "M68 40V26L80 12V40Z"],
    ["s3", "M80 12L92 26V40H80Z"],
    // Arterial heart-gate & spire beacon slit
    ["r1", "M80 24L75 31L80 38Z M80 68L72 78V90H80Z"],
    ["r2", "M80 24L85 31L80 38Z M80 68L88 78V90H80Z"],
  ],

  // Stage 1 — Outpost Keep (Cracked): right keep sheared open, jagged arterial fault
  "1:cracked": [
    ["s3", "M28 98L42 90H118L132 98L124 104H36Z"],
    ["s2", "M38 92H80V98H32Z M40 90V72L52 64V90Z"],
    // Intact left keep & sheared spire
    ["s1", "M52 90V48L62 40H80V90Z M68 40V26L80 12V40Z"],
    ["s3", "M80 12L90 24L84 40H80Z"],
    // Sheared right keep collapsing outward
    ["s3", "M95 45L109 53L114 90H89L95 72L88 61Z"],
    ["s2", "M115 74L125 78L122 90H113Z"],
    // Arterial fracture chasm splitting right wall & spire
    ["r1", "M92 36L82 54L91 65L83 90L89 90L96 64L87 53L97 39Z"],
    ["r2", "M80 68L72 78V90H80Z M80 24L75 31L80 38Z"],
  ],

  // Stage 4 — Rising Bastion (Whole): each tower faceted individually (lit left, shaded right!) + horned blade-wings
  "4:whole": [
    // Stepped bedrock plinth
    ["s3", "M16 98L32 90H128L144 98L134 105H26Z"],
    ["s2", "M28 92H80V98H22Z"],
    // Left bastion tower (lit left facet + shaded right facet!)
    ["s1", "M32 90V44L42 28V90Z"],
    ["s2", "M42 28L52 44V90H42Z"],
    // Right bastion tower (mid left facet + dark right facet!)
    ["s2", "M108 90V44L118 28V90Z"],
    ["s3", "M118 28L128 44V90H118Z"],
    // Recessed curtain walls linking bastions to keep
    ["s3", "M52 90V58L61 52V90Z M99 90V52L108 58V90Z"],
    // Central grand keep & tall spire (lit left, dark right)
    ["s1", "M60 90V44L70 36V22L80 8V90Z"],
    ["s3", "M80 8L90 22V36L100 44V90H80Z"],
    // Emerging horned forged-silver blade wings (brand DNA!)
    ["s1", "M66 42C54 36 49 25 55 15C58 24 63 31 70 35Z"],
    ["s2", "M94 42C106 36 111 25 105 15C102 24 97 31 90 35Z"],
    // Arterial heart-gate, spire jewel & lit bastion lancets
    ["r1", "M80 21L75 29L80 37Z M80 64L71 76V90H80Z M40 50H44V64H40Z"],
    ["r2", "M80 21L85 29L80 37Z M80 64L89 76V90H80Z M116 50H120V64H116Z"],
  ],

  // Stage 4 — Rising Bastion (Cracked): individual tower facets + right bastion cleaved, right horn snapped
  "4:cracked": [
    ["s3", "M16 98L32 90H128L144 98L134 105H26Z"],
    ["s2", "M28 92H80V98H22Z M42 28L52 44V90H42Z"],
    ["s3", "M52 90V58L61 52V90Z"],
    // Intact left bastion lit face, central keep & left horn
    ["s1", "M32 90V44L42 28V90Z M60 90V44L70 36V22L80 8V90Z"],
    ["s1", "M66 42C54 36 49 25 55 15C58 24 63 31 70 35Z"],
    ["s3", "M80 8L90 22V36L98 44V90H80Z"],
    // Broken right horn stub
    ["s2", "M94 42C100 39 103 34 104 28L98 31C96 34 93 36 90 36Z"],
    // Cleaved right bastion tower split into displaced lower & tilted upper block
    ["s3", "M108 90V60L117 66L128 56V90Z"],
    ["s2", "M114 40L124 27L134 45L125 54L113 48Z"],
    // Jagged arterial chasm tearing through right wing
    ["r1", "M110 42L99 61L109 70L98 92H105L115 69L105 60L115 46Z"],
    ["r2", "M80 21L75 29L80 37L85 29Z M80 64L71 76V90H89V76Z M40 50H44V64H40Z"],
  ],

  // Stage 8 — Sovereign Citadel (Whole): monumental cathedral with every tower individually faceted!
  "8:whole": [
    // Wide stepped obsidian-iron bedrock terrace
    ["s3", "M4 99L20 90H140L156 99L144 106H16Z"],
    ["s2", "M18 92H80V99H12Z"],
    // Outer left spire (lit left + shaded right!) & outer right spire
    ["s1", "M14 90V52L23 34V90Z"],
    ["s2", "M23 34L32 52V90H23Z M128 90V52L137 34V90Z"],
    ["s3", "M137 34L146 52V90H137Z"],
    // Recessed flying buttress arches linking outer to inner bastions
    ["s3", "M32 90V66L44 54V90Z M32 62L45 47V53L32 68Z M128 90V66L116 54V90Z M128 62L115 47V53L128 68Z"],
    // Inner bell-bastions (each individually faceted!)
    ["s1", "M44 90V38L52 22V90Z"],
    ["s2", "M52 22L60 38V90H52Z M100 90V38L108 22V90Z"],
    ["s3", "M108 22L116 38V90H108Z"],
    // Grand central cathedral keep & sovereign needle spire
    ["s1", "M60 90V40L70 30V18L80 4V90Z"],
    ["s3", "M80 4L90 18V30L100 40V90H80Z"],
    // Monumental sweeping forged-silver horned wings (signature Ichor silhouette!)
    ["s1", "M64 46C46 37 39 20 47 7C51 19 58 29 69 35Z"],
    ["s2", "M96 46C114 37 121 20 113 7C109 19 102 29 91 35Z"],
    // Arterial sovereign heart-crystal, grand portal gate & lit lancet windows
    ["r1", "M80 20L73 32L80 44Z M80 60L70 74V90H80Z M50 48H54V66H50Z M21 58H25V72H21Z"],
    ["r2", "M80 20L87 32L80 44Z M80 60L90 74V90H80Z M106 48H110V66H106Z M135 58H139V72H135Z"],
  ],

  // Stage 8 — Sovereign Citadel (Cracked): individually faceted left skyline + cleaved right wing
  "8:cracked": [
    ["s3", "M4 99L20 90H140L156 99L144 106H16Z"],
    ["s2", "M18 92H80V99H12Z M23 34L32 52V90H23Z M52 22L60 38V90H52Z"],
    ["s3", "M32 90V66L44 54V90Z M32 62L45 47V53L32 68Z"],
    // Intact left outer spire, inner bastion, central cathedral & left sovereign horn
    ["s1", "M14 90V52L23 34V90Z M44 90V38L52 22V90Z M60 90V40L70 30V18L80 4V90Z"],
    ["s1", "M64 46C46 37 39 20 47 7C51 19 58 29 69 35Z"],
    ["s3", "M80 4L90 18V30L98 38V90H80Z"],
    // Shattered right sovereign horn (broken mid-arc)
    ["s2", "M96 46C104 42 110 35 112 26L104 30C101 34 96 36 91 36Z"],
    // Fractured right inner & outer bastions displaced across the chasm
    ["s3", "M104 90V58L114 66L122 54V90Z M128 90V60L138 44L148 62V90Z"],
    ["s2", "M108 35L117 21L127 40L117 50L106 44Z"],
    // Burning arterial rift splitting right citadel down into the bedrock
    ["r1", "M104 38L94 59L104 69L94 94H101L111 68L101 58L111 41Z"],
    ["r2", "M80 20L73 32L80 44L87 32Z M80 60L70 74V90H90V74Z M50 48H54V66H50Z M21 58H25V72H21Z"],
  ],
}

/** Renders the Ichor Citadel at stage 1, 4, or 8, whole or cracked (viewBox 0 0 160 112). */
export function citadel(stage: CitadelStage, health: CitadelHealth = "whole", opts?: SigilOpts): string {
  return renderSvg("0 0 160 112", CITADEL_SHAPES[`${stage}:${health}`], opts)
}

// ============================================================================
// 2. THE JUDGE — Being of Scales and Blades (64x64: waiting, fighting, beaten)
// ============================================================================

export type JudgeState = "waiting" | "fighting" | "beaten"

const JUDGE_SHAPES: Record<JudgeState, readonly Shape[]> = {
  // Waiting: symmetrical impassive blade-helm, level balance yoke, upright greatsword spine
  waiting: [
    // Hooded horned blade-helm
    ["s1", "M32 4L21 15L25 24L32 21Z"],
    ["s3", "M32 4L43 15L39 24L32 21Z"],
    // Level horizontal balance-blade yoke
    ["s1", "M7 22L12 19H52L57 22L52 25H12Z"],
    // Symmetrical hanging blade-pans (clean open cutouts!)
    ["s2", "M13 26L5 39L13 45L21 39ZM13 31L9 38H17Z", 1],
    ["s3", "M51 26L43 39L51 45L59 39ZM51 31L47 38H55Z", 1],
    // Central upright greatsword body
    ["s1", "M27 27H32V60L27 49Z"],
    ["s3", "M32 27H37V49L32 60Z"],
    // Calm narrow arterial judgment heart
    ["r1", "M32 10L29.5 16L32 20L34.5 16Z M32 30L28.5 39L32 48L35.5 39Z"],
  ],

  // Fighting: fierce tilted scales-yoke with clean neck separation, flared executioner wing-blades, blazing core
  fighting: [
    // Horned crown-helm poised clearly above the tilted yoke
    ["s1", "M32 3L19 13L24 19L32 16Z"],
    ["s3", "M32 3L45 13L40 19L32 16Z"],
    // Steeply tilted forged balance-sword yoke
    ["s1", "M6 27L58 15L56 21L8 32Z"],
    // Unevenly weighted barbed scale-blades (clear of body!)
    ["s2", "M11 32L4 44L11 50L18 44Z"],
    ["s3", "M53 21L46 32L53 38L60 32Z"],
    // Flared twin executioner wing-blades descending cleanly either side of spine
    ["s1", "M24 32L10 56L19 58L27 42Z"],
    ["s3", "M40 32L54 56L45 58L37 42Z"],
    // Blazing arterial eye-slit & central executioner greatsword core
    ["r1", "M32 7L28.5 13L32 17Z M32 25L26 39L32 60Z"],
    ["r2", "M32 7L35.5 13L32 17Z M32 25L38 39L32 60Z"],
  ],

  // Beaten: snapped drooping scale-beam, fallen pan, sheared short central blade, dim heart
  beaten: [
    // Tilted, cracked helm crown
    ["s2", "M30 8L20 18L24 25L30 22Z"],
    ["s3", "M33 9L43 18L39 25L33 22Z"],
    // Snapped left beam drooping downward + low tumbled pan
    ["s1", "M28 24L8 35L11 40L29 30Z"],
    ["s2", "M12 42L6 53L13 57L19 52Z"],
    // Snapped right beam drooping downward + tumbled pan
    ["s3", "M36 24L56 35L53 40L35 30Z"],
    ["s3", "M52 42L45 52L51 57L58 53Z"],
    // Central blade sheared cleanly in two (upper stub + fallen lower tip)
    ["s1", "M27 31H37V44L27 49Z"],
    ["s3", "M28 53L37 48V55L32 60Z"],
    // Dying arterial ember fractured in the stub
    ["r3", "M32 34L29 39L32 43L35 39Z"],
  ],
}

export const JUDGE_STATES: readonly JudgeState[] = ["waiting", "fighting", "beaten"]

/** Renders the Judge in waiting, fighting, or beaten state (64x64). */
export function judge(state: JudgeState, opts?: SigilOpts): string {
  return renderSvg("0 0 64 64", JUDGE_SHAPES[state], opts)
}

// ============================================================================
// 3. TROPHY HALL RELICS — Composable Base × Core × Crown system (64x64)
//    All 4×4×4 = 64 combinations join cleanly at y=20 (crown) and y=44 (base).
// ============================================================================

export type RelicBase = "plinth" | "claw" | "anvil" | "pillar"
export type RelicCore = "prism" | "chalice" | "orb" | "blade"
export type RelicCrown = "horns" | "halo" | "spire" | "laurel"
export type RelicSpec = { base: RelicBase; core: RelicCore; crown: RelicCrown }
export type RelicPresetName = "sovereign" | "warden" | "forge" | "triumph"

const RELIC_BASES: Record<RelicBase, readonly Shape[]> = {
  // Stepped obsidian-steel architectural dais
  plinth: [
    ["s1", "M19 45H32V51H13L16 47H19Z M11 52H32V58H9Z"],
    ["s3", "M32 45H45V47H48L51 51H32Z M32 52H53L55 58H32Z"],
  ],
  // Twin forged talon-brackets gripping the base of the core
  claw: [
    ["s1", "M13 42L19 49H32V57H15L10 47Z"],
    ["s3", "M51 42L45 49H32V57H49L54 47Z"],
  ],
  // Solid horned forge-foot pedestal (clean flared waist)
  anvil: [
    ["s1", "M9 46H32V58H12L17 51L9 49Z"],
    ["s3", "M32 46H55L47 51L52 58H32Z"],
  ],
  // Fluted gothic column pedestal
  pillar: [
    ["s1", "M22 45H32V53H16L22 49Z M15 54H32V58H13Z"],
    ["s3", "M32 45H42L48 53H32Z M32 54H49L51 58H32Z"],
  ],
}

const RELIC_CORES: Record<RelicCore, readonly Shape[]> = {
  // Faceted arterial blood-crystal prism
  prism: [
    ["r1", "M32 18L20 32L32 46Z"],
    ["r2", "M32 18L44 32L32 46Z"],
  ],
  // Forged angular goblet holding an arterial core gem
  chalice: [
    ["s1", "M18 22H32V45H27L25 38L18 32Z"],
    ["s3", "M32 22H46V32L39 38L37 45H32Z"],
    ["r1", "M32 23L26 30L32 37Z"],
    ["r2", "M32 23L38 30L32 37Z"],
  ],
  // Octagonal forged steel cage cradling an arterial orb-diamond
  orb: [
    ["s1", "M24 20H32V25H26L22 29V35L26 39H32V44H24L17 37V27Z"],
    ["s3", "M32 20H40L47 27V37L40 44H32V39H38L42 35V29L38 25H32Z"],
    ["r1", "M32 26L26 32L32 38Z"],
    ["r2", "M32 26L38 32L32 38Z"],
  ],
  // Upright forged relic greatsword blade with arterial fuller core
  blade: [
    ["s1", "M27 21L32 17V45H26L25 32Z"],
    ["s3", "M32 17L37 21L39 32L38 45H32Z"],
    ["r1", "M32 23L28.5 32L32 41L35.5 32Z"],
  ],
}

const RELIC_CROWNS: Record<RelicCrown, readonly Shape[]> = {
  // Twin swept forged-silver blade-horns + needle crest (brand DNA!)
  horns: [
    ["s1", "M13 8C11 16 15 23 24 26L27 21C21 19 18 14 18 7Z M32 5L29 15H32Z"],
    ["s3", "M51 8C53 16 49 23 40 26L37 21C43 19 46 14 46 7Z M32 5L35 15H32Z"],
  ],
  // Angular split halo-diamond crest arching overhead
  halo: [
    ["s1", "M32 5L14 17L19 21L32 12Z"],
    ["s3", "M32 5L50 17L45 21L32 12Z"],
  ],
  // Three-pronged gothic cathedral finial crown
  spire: [
    ["s1", "M16 12L21 22H32V5L27 16L22 14Z"],
    ["s3", "M48 12L43 22H32V5L37 16L42 14Z"],
  ],
  // Swept twin forged laurel-chevron wings
  laurel: [
    ["s1", "M10 13L18 10L25 18L22 23L12 19Z M20 6L26 7L29 15L24 16Z"],
    ["s3", "M54 13L46 10L39 18L42 23L52 19Z M44 6L38 7L35 15L40 16Z"],
  ],
}

export const RELIC_PRESETS: Record<RelicPresetName, RelicSpec> = {
  sovereign: { base: "plinth", core: "prism", crown: "horns" },
  warden:    { base: "claw",   core: "orb",   crown: "halo" },
  forge:     { base: "anvil",  core: "blade", crown: "spire" },
  triumph:   { base: "pillar", core: "chalice", crown: "laurel" },
}

export const RELIC_BASES_LIST: readonly RelicBase[] = ["plinth", "claw", "anvil", "pillar"]
export const RELIC_CORES_LIST: readonly RelicCore[] = ["prism", "chalice", "orb", "blade"]
export const RELIC_CROWNS_LIST: readonly RelicCrown[] = ["horns", "halo", "spire", "laurel"]
export const RELIC_PRESET_NAMES = Object.keys(RELIC_PRESETS) as RelicPresetName[]

/** Composes any Trophy Hall relic from a base, core, and crown (64x64). */
export function relic(spec: RelicSpec, opts?: SigilOpts): string {
  const shapes: Shape[] = [
    ...RELIC_BASES[spec.base],
    ...RELIC_CROWNS[spec.crown],
    ...RELIC_CORES[spec.core],
  ]
  return renderSvg("0 0 64 64", shapes, opts)
}

/** Renders one of the 4 flagship Trophy Hall relics by preset name (64x64). */
export function relicPreset(name: RelicPresetName, opts?: SigilOpts): string {
  return relic(RELIC_PRESETS[name], opts)
}

// ============================================================================
// 4. MAP PIECES (64x64: place, gate, bridge, shrine, rift)
// ============================================================================

export type MapPieceName = "place" | "gate" | "bridge" | "shrine" | "rift"

const MAP_PIECE_SHAPES: Record<MapPieceName, readonly Shape[]> = {
  // Place: Symmetric forged octagonal bastion waypoint ring with 4 cardinal lugs + arterial heart
  place: [
    ["s1", "M28 5H36L38 11H44L53 20V26L59 28V32H49V24L40 15H24L15 24V40L24 49H26V53H20L11 44V38L5 36V28L11 26V20L20 11H26Z"],
    ["s3", "M59 32V36L53 38V44L44 53H38L36 59H28L26 53V49H40L49 40V32Z"],
    ["r1", "M32 21L21 32L32 43Z"],
    ["r2", "M32 21L43 32L32 43Z"],
  ],

  // Gate: Monolithic horned fortress archway + arterial threshold diamond (refined Jury #10!)
  gate: [
    ["s1", "M8 10L15 6H32V19L23 27V58H9V17L6 14Z"],
    ["s3", "M32 6H49L56 10L58 14L55 17V58H41V27L32 19Z"],
    ["s2", "M6 53H23V58H6Z M41 53H58V58H41Z M14 13H32V19L23 27V18H14Z"],
    ["r1", "M32 28L25 40L32 52Z"],
    ["r2", "M32 28L39 40L32 52Z"],
  ],

  // Bridge: Sweeping forged span viaduct with heavy abutments + arterial arch keystone
  bridge: [
    // Left deck, abutment & half-arch (lit)
    ["s1", "M4 20H32V30L22 33L16 42V54H4V34L8 30H4Z"],
    // Right deck, abutment & half-arch (shadow)
    ["s3", "M32 20H60V30H56L60 34V54H48V42L42 33L32 30Z"],
    // Parapet bevel top rail
    ["s2", "M4 15H25V19H4Z M39 15H60V19H39Z"],
    // Arterial arch keystone diamond locked at center crown
    ["r1", "M32 12L25 22L32 32Z"],
    ["r2", "M32 12L39 22L32 32Z"],
  ],

  // Shrine: Stepped sanctuary dais, twin slender obelisk needles, floating canopy + arterial flame
  shrine: [
    // Floating pointed sanctuary canopy
    ["s1", "M32 5L10 19L16 23L32 13Z"],
    ["s3", "M32 5L54 19L48 23L32 13Z"],
    // Flanking obelisk pillars
    ["s1", "M12 27L15 22L18 27V49H12Z"],
    ["s3", "M46 27L49 22L52 27V49H46Z"],
    // Stepped sanctuary altar plinth
    ["s1", "M8 50H32V58H6Z"],
    ["s3", "M32 50H56L58 58H32Z"],
    // Levitating arterial sanctuary flame-diamond
    ["r1", "M32 20L24 34L32 47Z"],
    ["r2", "M32 20L40 34L32 47Z"],
  ],

  // Rift: Asymmetric shattered tectonic iron crust split by a razor arterial chasm (refined Jury #18!)
  rift: [
    // Left jagged fractured plate (angled fault edge)
    ["s1", "M6 16L29 6L22 22L30 33L16 49L21 58L6 45Z"],
    ["s2", "M11 20L24 13L18 23L25 33L13 46L11 43Z"],
    // Right jagged fractured plate (displaced downward)
    ["s2", "M45 6L58 19V48L36 58L43 41L35 30L48 16Z"],
    ["s3", "M47 12L54 21V45L41 52L47 40L39 30L51 17Z"],
    // Razor arterial dimensional tear burning down the center chasm
    ["r1", "M39 7L27 25L34 34L24 57L32 40L26 32L37 16Z"],
    ["r2", "M39 7L42 15L33 32L39 40L24 57L34 42L29 33Z"],
  ],
}

export const MAP_PIECE_NAMES = Object.keys(MAP_PIECE_SHAPES) as MapPieceName[]

/** Renders one of the 5 Map Pieces on a 64x64 grid. */
export function mapPiece(kind: MapPieceName, opts?: SigilOpts): string {
  return renderSvg("0 0 64 64", MAP_PIECE_SHAPES[kind], opts)
}

// ============================================================================
// 5. EMPTY PLACES (160x96 small scenes — "nothing here yet" + clear next move)
// ============================================================================

export type EmptySceneName = "quests" | "heroes" | "trophies"

const EMPTY_SCENE_SHAPES: Record<EmptySceneName, readonly Shape[]> = {
  // Quests empty: open engraved atlas plate with central waiting socket & descending wish-spark (reads even in silhouette!)
  quests: [
    // Wide dormant perspective atlas frame with open inner cutout around the waiting socket
    ["s3", "M10 66L34 50H126L150 66L126 84H34ZM36 56L22 66L36 78H124L138 66L124 56Z", 1],
    // Dormant vein bars reaching inward toward the socket
    ["s2", "M24 64H54V68H24Z M106 64H136V68H106Z"],
    // Waiting central forged socket ring (evenodd hollow!)
    ["s1", "M80 54L62 66L80 78L98 66ZM80 59L70 66L80 73L90 66Z", 1],
    // Descending wish-spark guide arrow + arterial wish diamond (says: drop a wish here!)
    ["s1", "M76 8H84V21L80 26L76 21Z M69 18L73 14L80 21L87 14L91 18L80 29Z"],
    ["r1", "M80 31L71 43L80 55Z"],
    ["r2", "M80 31L89 43L80 55Z"],
  ],

  // Heroes empty: three forged hall alcoves — two silent flanks, central throne waiting with upright summon-blade
  heroes: [
    // Stepped hall floor plinth
    ["s3", "M16 82L28 76H132L144 82V88H16Z"],
    // Left dormant shield alcove (hollow frame)
    ["s3", "M26 28H50V52C50 61 44 67 38 70C32 67 26 61 26 52ZM31 33V51C31 57 34 61 38 64C42 61 45 57 45 51V33Z", 1],
    // Right dormant shield alcove (hollow frame)
    ["s3", "M110 28H134V52C134 61 128 67 122 70C116 67 110 61 110 52ZM115 33V51C115 57 118 61 122 64C126 61 129 57 129 51V33Z", 1],
    // Central grand Leader shield frame (lit upper-left)
    ["s1", "M60 16H80V22H66V50C66 59 72 65 80 69V75C68 70 60 62 60 51Z"],
    ["s2", "M80 16H100V51C100 62 92 70 80 75V69C88 65 94 59 94 50V22H80Z"],
    // Upright summon-spear & arterial call-diamond inside the waiting center alcove
    ["s1", "M77 45H83V64L80 68L77 64Z"],
    ["r1", "M80 27L72 37L80 47Z"],
    ["r2", "M80 27L88 37L80 47Z"],
  ],

  // Trophies empty: three dark pedestals — bare flanks, hollow relic outline & rising spark over center dais
  trophies: [
    // Hall floor seam
    ["s3", "M14 84H146V89H14Z"],
    // Left & right empty bare pedestals
    ["s3", "M22 72H52L56 84H18Z M26 67H48V71H26Z"],
    ["s3", "M108 72H138L142 84H104Z M112 67H134V71H112Z"],
    // Center tall grand dais (lit left, shadow right)
    ["s1", "M64 60H80V84H58Z M62 55H80V59H62Z"],
    ["s3", "M80 60H96L102 84H80Z M80 55H98V59H80Z"],
    // Hollow horned-crown silhouette awaiting the first earned relic
    ["s2", "M64 16C62 24 66 31 74 34L76 30C71 28 68 23 68 16Z M96 16C98 24 94 31 86 34L84 30C89 28 92 23 92 16Z"],
    ["s2", "M80 22L68 37L80 51L92 37ZM80 28L73 37L80 45L87 37Z", 1],
    // Small rising arterial spark waiting in the center of the empty relic silhouette
    ["r1", "M80 31L75 37L80 43Z"],
    ["r2", "M80 31L85 37L80 43Z"],
  ],
}

export const EMPTY_SCENE_NAMES = Object.keys(EMPTY_SCENE_SHAPES) as EmptySceneName[]

/** Renders one of the 3 Empty Place vignettes (viewBox 0 0 160 96). */
export function emptyScene(kind: EmptySceneName, opts?: SigilOpts): string {
  return renderSvg("0 0 160 96", EMPTY_SCENE_SHAPES[kind], opts)
}
