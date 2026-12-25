/**
 * Artist B Quest Subjects: 30 hard-9+/10 forged pieces across Fields 10b–15.
 * Culled 6 below 9/10 at 20 px silhouette: clasp, mint, sieve, astrolabe, hearth, abacus.
 * Same hand, 64x64 grid (11..53), hard upper-left light (-45 deg), 3–7 facets, <= 0.55 KB each.
 */
import type { Facet, SubjectForm, SubjectSockets } from "./subjects.ts"

export type SubjectBId =
  // Batch 1 kept (9): Routing, Search & Decisions, People & Authority
  | "funnel" | "rail"
  | "target" | "plumb" | "lantern" | "oracle"
  | "ring" | "flag" | "podium"
  // Batch 2 kept (9): Authority, Money & Value, Learning & Play
  | "badge"
  | "purse" | "receipt" | "gem" | "deed" | "bar"
  | "dice" | "pawn" | "trophy"
  // Batch 3 kept (12): Learning & Play (cont.), Home & Life
  | "owl" | "maze" | "kite" | "harp" | "deck"
  | "roof" | "bed" | "bowl" | "leaf" | "drop" | "sun" | "pill"

export interface SubjectBPiece {
  id: SubjectBId
  form: SubjectForm
  facets: readonly Facet[]
  sockets: SubjectSockets
}

export const SUBJECTS_B: Record<SubjectBId, SubjectBPiece> = {
  // ── BATCH 1 KEPT (9) ───────────────────────────────────────────────────────
  funnel: {
    // Tapered wide-mouth forged iron hopper with dark intake throat & diagonal-cut spout
    id: "funnel",
    form: "standing",
    facets: [
      { d: "M11 13H32V49.5L27.5 52.5V35.5L13.5 20L11 16.5Z", t: "hi" },
      { d: "M32 13H53V16.5L50.5 20L36.5 35.5V46.5L32 49.5Z", t: "mid" },
      { d: "M17 16.5H47L44.5 20H19.5Z", t: "void" },
      { d: "M32 23.5H45.5L36.5 35.5V46.5L32 49.5Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 28], crown: [32, 13], flankL: [14, 21], flankR: [50, 21], base: [32, 51], span: [21, 19.5], cutAngle: -30,
      forgePart: ["M11 13H32V17.5H13.5L11 16.5Z", "M32 13H53V16.5L50.5 17.5H32Z"],
    },
  },
  rail: {
    // Parallel twin forged steel tracks locked across 3 protruding beveled iron sleepers
    id: "rail",
    form: "open",
    facets: [
      { d: "M11 17.5H32V22.5H12.5ZM11 29.5H32V34.5H12.5ZM11 41.5H32V46.5H12.5Z", t: "mid" },
      { d: "M32 17.5H53L51.5 22.5H32ZM32 29.5H53L51.5 34.5H32ZM32 41.5H53L51.5 46.5H32Z", t: "lo" },
      { d: "M21.5 11L25 14V50L21.5 53L18 50V14Z", t: "hi" },
      { d: "M42.5 11L39 14V50L42.5 53Z", t: "hi" },
      { d: "M42.5 11L46 14V50L42.5 53Z", t: "mid" },
    ],
    sockets: {
      heart: [32, 32], crown: [32, 12], flankL: [12, 32], flankR: [52, 32], base: [32, 52], span: [21, 21], cutAngle: -28,
    },
  },
  target: {
    // Pierced concentric octagonal rings with 4 protruding cardinal sight-fins & bullseye diamond
    id: "target",
    form: "round",
    facets: [
      { d: "M24.5 14H39.5L45 19.5L40.5 24L37.5 20H26.5L20 26.5V37.5L24 40.5L19.5 45L14 39.5V24.5Z", t: "hi" },
      { d: "M45 19.5L50 24.5V39.5L39.5 50H24.5L19.5 45L24 40.5L26.5 44H37.5L44 37.5V26.5L40.5 24Z", t: "mid" },
      { d: "M29.5 10H34.5V19H29.5ZM10 29.5H19V34.5H10Z", t: "hi" },
      { d: "M29.5 45H34.5V54H29.5ZM45 29.5H54V34.5H45Z", t: "lo" },
      { d: "M32 24.5L24.5 32L32 39.5V24.5Z", t: "hi" },
      { d: "M32 24.5L39.5 32L32 39.5V24.5Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 32], crown: [32, 10], flankL: [10, 32], flankR: [54, 32], base: [32, 54], span: [21, 21], cutAngle: -40,
      forgePart: ["M32 24.5L24.5 32L32 39.5V24.5Z", "M32 24.5L39.5 32L32 39.5V24.5Z"],
    },
  },
  plumb: {
    // Hanging forged diamond plumb-bob suspended from beveled ceiling crossbar
    id: "plumb",
    form: "long",
    facets: [
      { d: "M15 11H32V16H13Z", t: "hi" },
      { d: "M32 11H49L51 16H32Z", t: "mid" },
      { d: "M30 16H34V26H30Z", t: "mid" },
      { d: "M32 23.5L19.5 35.5L32 53.5V23.5Z", t: "hi" },
      { d: "M32 23.5L44.5 35.5L32 53.5V23.5Z", t: "mid" },
      { d: "M32 35.5H44.5L32 53.5Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 36], crown: [32, 11], flankL: [20, 35.5], flankR: [44, 35.5], base: [32, 53.5], span: [18, 21.5], cutAngle: -30,
      forgePart: ["M32 23.5L19.5 35.5H32Z", "M32 23.5L44.5 35.5H32Z"],
    },
  },
  lantern: {
    // Caged forged hand-lamp with peaked bail, overhanging hood, twin pillars & inner flame
    id: "lantern",
    form: "standing",
    facets: [
      { d: "M32 10L39.5 16L37 19H27L24.5 16ZM32 13.5L28.5 16.5H35.5Z", t: "hi", rule: "evenodd" },
      { d: "M13.5 23.5L22 17.5H32V23.5Z", t: "hi" },
      { d: "M32 17.5H42L50.5 23.5H32Z", t: "mid" },
      { d: "M18.5 23.5H23.5V44.5H18.5ZM32 26L27 34.5L32 41.5V26Z", t: "hi" },
      { d: "M40.5 23.5H45.5V44.5H40.5ZM32 26L37 34.5L32 41.5V26Z", t: "mid" },
      { d: "M16 44.5H48L51 51.5H13Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 34], crown: [32, 10], flankL: [18.5, 34], flankR: [45.5, 34], base: [32, 51.5], span: [19, 21], cutAngle: -32,
      forgePart: ["M32 26L27 34.5L32 41.5V26Z", "M32 26L37 34.5L32 41.5V26Z"],
    },
  },
  oracle: {
    // Faceted crystal sphere seated in a forged crescent chalice-stand on a wide altar base
    id: "oracle",
    form: "standing",
    facets: [
      { d: "M25.5 11H32V38H25.5L18 30.5V18.5Z", t: "hi" },
      { d: "M32 11H38.5L46 18.5V30.5L38.5 38H32Z", t: "mid" },
      { d: "M32 17L38 24.5L32 32L26 24.5Z", t: "void" },
      { d: "M32 20L29 24.5L32 29L35 24.5Z", t: "hi" },
      { d: "M14.5 33.5L22 40.5H32V46.5H18L13 52H32V46.5H26L21 43L13 36Z", t: "hi" },
      { d: "M49.5 33.5L42 40.5H32V46.5H46L51 52H32V46.5H38L43 43L51 36Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 24.5], crown: [32, 11], flankL: [17, 26], flankR: [47, 26], base: [32, 52], span: [19, 20.5], cutAngle: -34,
      forgePart: ["M32 17L26 24.5L32 32V17Z", "M32 17L38 24.5L32 32V17Z"],
    },
  },
  ring: {
    // Heavy forged signet ring crowned by a faceted emerald-cut gem bezel & wide bevel shoulders
    id: "ring",
    form: "round",
    facets: [
      { d: "M24 10H32V21H23L17.5 16Z", t: "hi" },
      { d: "M32 10H40L46.5 16L41 21H32Z", t: "mid" },
      { d: "M27 13H37L40 16H24Z", t: "void" },
      { d: "M32 20H24L15 29V43.5L24 52.5H32V46H26.5L21.5 41V31.5L26.5 26.5H32Z", t: "hi" },
      { d: "M32 20H40L49 29V43.5L40 52.5H32V46H37.5L42.5 41V31.5L37.5 26.5H32Z", t: "mid" },
      { d: "M32 46H37.5L42.5 41L46 43.5L40 52.5H32Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 36.5], crown: [32, 10], flankL: [15, 36.5], flankR: [49, 36.5], base: [32, 52.5], span: [17, 21], cutAngle: -38,
      forgePart: ["M24 10H32V19.5H23L17.5 16Z", "M32 10H40L46.5 16L41 19.5H32Z"],
    },
  },
  flag: {
    // Forked swallowtail war-pennant streaming right from a spear-tipped forged lance
    id: "flag",
    form: "long",
    facets: [
      { d: "M16.5 10L13.5 14.5V53H16.5V10Z", t: "hi" },
      { d: "M16.5 10L19.5 14.5V53H16.5V10Z", t: "lo" },
      { d: "M19.5 15L36 13.5L53 16.5L42 25.5H19.5Z", t: "hi" },
      { d: "M19.5 25.5H42L53 35.5L36 37L19.5 35.5Z", t: "mid" },
      { d: "M34 25.5H42L53 35.5L36 37Z", t: "lo" },
    ],
    sockets: {
      heart: [30, 26], crown: [16.5, 10], flankL: [14, 30], flankR: [48, 25], base: [16.5, 53], span: [19.5, 21.5], cutAngle: -32,
      forgePart: ["M36 13.5L53 16.5L42 25.5H34Z", "M34 25.5H42L53 35.5L36 37Z"],
    },
  },
  podium: {
    // Stepped three-tier architectural victory dais (#1 center tall, #2 left, #3 right) with center diamond
    id: "podium",
    form: "standing",
    facets: [
      { d: "M24 13H32V51H24Z", t: "hi" },
      { d: "M32 13H40V51H32Z", t: "mid" },
      { d: "M11 26H24V30.5H11Z", t: "hi" },
      { d: "M11 30.5H24V51H11Z", t: "mid" },
      { d: "M40 35H53V39.5H40Z", t: "mid" },
      { d: "M40 39.5H53V51H40Z", t: "lo" },
      { d: "M32 18.5L36.5 23.5L32 28.5L27.5 23.5Z", t: "void" },
    ],
    sockets: {
      heart: [32, 34], crown: [32, 13], flankL: [11, 38], flankR: [53, 42], base: [32, 51], span: [21, 19], cutAngle: -28,
      forgePart: ["M24 13H32V23.5H24Z", "M32 13H40V23.5H32Z"],
    },
  },

  // ── BATCH 2 KEPT (9) ───────────────────────────────────────────────────────
  badge: {
    // Peaked pentagonal rank insignia with bold carved upward chevron & top diamond pip
    id: "badge",
    form: "flat",
    facets: [
      { d: "M32 11L13.5 18L16.5 41.5L32 53V11Z", t: "hi" },
      { d: "M32 11L50.5 18L47.5 41.5L32 53V11Z", t: "mid" },
      { d: "M32 17L36.5 21.5L32 26L27.5 21.5Z", t: "void" },
      { d: "M32 27.5L44 36.5L42.5 43L32 34.5L21.5 43L20 36.5Z", t: "void" },
      { d: "M32 40L41 46.5L32 53V40Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 32], crown: [32, 11], flankL: [15, 31], flankR: [49, 31], base: [32, 53], span: [18.5, 21], cutAngle: -32,
      forgePart: ["M32 11L21.5 15L32 19.5Z", "M32 11L42.5 15L32 19.5Z"],
    },
  },
  purse: {
    // Cinched medieval hexagonal iron-bound coin pouch with flared drawstring ears & belly diamond
    id: "purse",
    form: "standing",
    facets: [
      { d: "M19 11L27 14.5L32 12V20.5H23Z", t: "hi" },
      { d: "M45 11L37 14.5L32 12V20.5H41Z", t: "mid" },
      { d: "M21 20.5H43V24.5H21Z", t: "lo" },
      { d: "M23 24.5H32V52H22L13 44V34Z", t: "hi" },
      { d: "M32 24.5H41L51 34V44L42 52H32Z", t: "mid" },
      { d: "M32 31.5L37 37.5L32 43.5L27 37.5Z", t: "void" },
    ],
    sockets: {
      heart: [32, 37.5], crown: [32, 12], flankL: [13, 38], flankR: [51, 38], base: [32, 52], span: [19, 20.5], cutAngle: -32,
      forgePart: ["M19 11L27 14.5L32 12V20.5H23Z", "M45 11L37 14.5L32 12V20.5H41Z"],
    },
  },
  receipt: {
    // Sawtooth zig-zag edged invoice slip with bold line-item grooves & short total bar
    id: "receipt",
    form: "flat",
    facets: [
      { d: "M15 15L20.5 11L26 15L32 11V53L26 49L20.5 53L15 49Z", t: "hi" },
      { d: "M32 11L38 15L43.5 11L49 15V49L43.5 53L38 49L32 53Z", t: "mid" },
      { d: "M21 20.5H43V24H21ZM21 28.5H43V32H21ZM30 37.5H43V41H30Z", t: "void" },
    ],
    sockets: {
      heart: [32, 32], crown: [32, 11], flankL: [15, 32], flankR: [49, 32], base: [32, 53], span: [17, 21], cutAngle: -34,
    },
  },
  gem: {
    // Emerald-cut brilliant forged gemstone with faceted crown, flat table & deep pointed pavilion
    id: "gem",
    form: "standing",
    facets: [
      { d: "M21 15H32V26.5H11Z", t: "hi" },
      { d: "M32 15H43L53 26.5H32Z", t: "mid" },
      { d: "M11 26.5H24L32 51.5Z", t: "hi" },
      { d: "M24 26.5H40L32 51.5Z", t: "mid" },
      { d: "M40 26.5H53L32 51.5Z", t: "lo" },
      { d: "M23 18.5H41L44 23H20Z", t: "hi" },
    ],
    sockets: {
      heart: [32, 30], crown: [32, 15], flankL: [11, 26.5], flankR: [53, 26.5], base: [32, 51.5], span: [21, 18.5], cutAngle: -32,
      forgePart: ["M21 15H32V26.5H11Z", "M32 15H43L53 26.5H32Z"],
    },
  },
  deed: {
    // Upright iron charter sheet stamped with a corner signet & twin notched ribbon tails
    id: "deed",
    form: "flat",
    facets: [
      { d: "M13 11H32V47H13Z", t: "hi" },
      { d: "M32 11H49V47H32Z", t: "mid" },
      { d: "M19 18H43V21.5H19ZM19 25.5H40V29H19ZM19 33H31V36.5H19Z", t: "void" },
      { d: "M36 42H46V54L41 49.5L36 54Z", t: "lo" },
      { d: "M41 31L49 39L41 47L33 39Z", t: "hi" },
      { d: "M41 35L45 39L41 43L37 39Z", t: "void" },
    ],
    sockets: {
      heart: [30, 29], crown: [31, 11], flankL: [13, 29], flankR: [49, 29], base: [31, 49], span: [18.5, 21.5], cutAngle: -34,
      forgePart: ["M41 31L33 39L41 47V31Z", "M41 31L49 39L41 47V31Z"],
    },
  },
  bar: {
    // Stacked pyramid of three forged trapezoidal bullion ingots (1 over 2) with crisp dark air gaps
    id: "bar",
    form: "standing",
    facets: [
      { d: "M24 14.5H32V29.5H19.5Z", t: "hi" },
      { d: "M32 14.5H40L44.5 29.5H32Z", t: "mid" },
      { d: "M15 34H26.5L30.5 49.5H11Z", t: "hi" },
      { d: "M21 34H26.5L30.5 49.5H21Z", t: "mid" },
      { d: "M37.5 34H49L53 49.5H33.5Z", t: "mid" },
      { d: "M43.5 34H49L53 49.5H43.5Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 34], crown: [32, 14.5], flankL: [12, 40], flankR: [52, 40], base: [32, 49.5], span: [21, 17.5], cutAngle: -28,
      forgePart: ["M24 14.5H32V29.5H19.5Z", "M32 14.5H40L44.5 29.5H32Z"],
    },
  },
  dice: {
    // Isometric beveled six-sided die with bold readable 1-2-3 diamond pips
    id: "dice",
    form: "standing",
    facets: [
      { d: "M32 11L51 21.5L32 32L13 21.5Z", t: "hi" },
      { d: "M13 21.5L32 32V53L13 42.5Z", t: "mid" },
      { d: "M32 32L51 21.5V42.5L32 53Z", t: "lo" },
      { d: "M32 17.5L36.5 21.5L32 25.5L27.5 21.5Z", t: "void" },
      { d: "M18.5 28L22 31.5L18.5 35L15 31.5ZM26 38.5L29.5 42L26 45.5L22.5 42Z", t: "void" },
      { d: "M46 26.5L49 29.5L46 32.5L43 29.5ZM41.5 34.5L44.5 37.5L41.5 40.5L38.5 37.5ZM37 42.5L40 45.5L37 48.5L34 45.5Z", t: "void" },
    ],
    sockets: {
      heart: [32, 32], crown: [32, 11], flankL: [13, 32], flankR: [51, 32], base: [32, 53], span: [19, 21], cutAngle: -32,
      forgePart: ["M32 11L13 21.5L32 32V11Z", "M32 11L51 21.5L32 32V11Z"],
    },
  },
  pawn: {
    // Classic faceted forged iron chess pawn with octagonal crown, neck collar & stepped plinth
    id: "pawn",
    form: "standing",
    facets: [
      { d: "M28 11H32V25.5H27L23.5 21V15.5Z", t: "hi" },
      { d: "M32 11H36L40.5 15.5V21L37 25.5H32Z", t: "mid" },
      { d: "M21 25.5H32V29.5H24.5L20 44H15L14 52.5H32V25.5Z", t: "hi" },
      { d: "M32 25.5H43V29.5H39.5L44 44H49L50 52.5H32V25.5Z", t: "mid" },
      { d: "M32 44H49L50 52.5H32Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 35], crown: [32, 11], flankL: [20, 38], flankR: [44, 38], base: [32, 52.5], span: [18, 21], cutAngle: -30,
      forgePart: ["M28 11H32V25.5H27L23.5 21V15.5Z", "M32 11H36L40.5 15.5V21L37 25.5H32Z"],
    },
  },
  trophy: {
    // Two-handled forged iron chalice with bold hollow ear-handles, breast diamond & stepped foot
    id: "trophy",
    form: "standing",
    facets: [
      { d: "M19 12H32V38L23 32L19 19Z", t: "hi" },
      { d: "M32 12H45V19L41 32L32 38Z", t: "mid" },
      { d: "M19 15H11V25.5L21 31.5L22.5 28L15 23.5V19H19Z", t: "hi" },
      { d: "M45 15H53V25.5L43 31.5L41.5 28L49 23.5V19H45Z", t: "mid" },
      { d: "M29 36.5H35V46L44.5 48L46 52.5H18L19.5 48L29 46Z", t: "lo" },
      { d: "M32 18L36.5 23.5L32 29L27.5 23.5Z", t: "void" },
    ],
    sockets: {
      heart: [32, 26], crown: [32, 12], flankL: [13, 22], flankR: [51, 22], base: [32, 52.5], span: [21, 20.5], cutAngle: -30,
      forgePart: ["M32 18L27.5 23.5L32 29V18Z", "M32 18L36.5 23.5L32 29V18Z"],
    },
  },

  // ── BATCH 3 KEPT (12) ──────────────────────────────────────────────────────
  owl: {
    // Horned geometric owl brow with wide octagonal eyes, bright pupil diamonds & hooked beak
    id: "owl",
    form: "round",
    facets: [
      { d: "M14 11L25 18L32 16V52L20 45L13 31Z", t: "hi" },
      { d: "M50 11L39 18L32 16V52L44 45L51 31Z", t: "mid" },
      { d: "M17 27L22.5 22L29 27V34L22.5 38.5L17 34ZM47 27L41.5 22L35 27V34L41.5 38.5L47 34Z", t: "void" },
      { d: "M22.5 26.5L26 30.5L22.5 34.5L19 30.5ZM41.5 26.5L45 30.5L41.5 34.5L38 30.5Z", t: "hi" },
      { d: "M32 34L36.5 40L32 47.5L27.5 40Z", t: "void" },
      { d: "M32 36L34.5 40L32 45V36Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 33], crown: [32, 14], flankL: [13, 31], flankR: [51, 31], base: [32, 52], span: [19, 20.5], cutAngle: -34,
      forgePart: ["M14 11L25 18L21 21L13.5 19Z", "M50 11L39 18L43 21L50.5 19Z"],
    },
  },
  maze: {
    // Classical square forged labyrinth with symmetrical outer walls, top/bottom gates & winding 4u corridors
    id: "maze",
    form: "flat",
    facets: [
      { d: "M12 12H28V16H16V48H28V52H12Z", t: "hi" },
      { d: "M36 12H52V52H36V48H48V16H36Z", t: "mid" },
      { d: "M20 20H44V34H40V24H24V34H20Z", t: "hi" },
      { d: "M20 40H44V44H20ZM28 28H36V36H32V32H28Z", t: "lo" },
      { d: "M16 30H24V34H16ZM40 30H48V34H40Z", t: "mid" },
    ],
    sockets: {
      heart: [32, 32], crown: [32, 12], flankL: [12, 32], flankR: [52, 32], base: [32, 52], span: [20, 20], cutAngle: -35,
      forgePart: ["M28 28H36V32H28Z", "M32 32H36V36H32Z"],
    },
  },
  kite: {
    // Broad forged diamond kite glider with bold cross-spar & sweeping ribbon tail with diamond bow
    id: "kite",
    form: "flat",
    facets: [
      { d: "M32 10L13 24H32V10Z", t: "hi" },
      { d: "M32 10L51 24H32V10Z", t: "mid" },
      { d: "M13 24H32V42Z", t: "mid" },
      { d: "M32 24H51L32 42Z", t: "lo" },
      { d: "M30.5 15.5H33.5V36.5H30.5ZM19 22.5H45V25.5H19Z", t: "void" },
      { d: "M32 41L36 46.5L47 49.5L43 53.5L32 49.5L26.5 46.5ZM25 46L30 48.5L26 52.5L22 49.5Z", t: "hi" },
    ],
    sockets: {
      heart: [32, 25], crown: [32, 10], flankL: [13, 24], flankR: [51, 24], base: [32, 52], span: [19, 21.5], cutAngle: -34,
      forgePart: ["M32 10L13 24H32V10Z", "M32 10L51 24H32V10Z"],
    },
  },
  harp: {
    // Arched triangular forged harp frame with sweeping neck, broad soundbox & 3 bold vertical strings
    id: "harp",
    form: "open",
    facets: [
      { d: "M13 11H20V52H13Z", t: "hi" },
      { d: "M13 11L35 12.5L52 19L48.5 25L33 18.5L20 18.5Z", t: "hi" },
      { d: "M20 46H29L45 21L52 19L35 52H20Z", t: "mid" },
      { d: "M32 41L45 21L52 19L35 52H28Z", t: "lo" },
      { d: "M23.5 18.5H26.5V46H23.5ZM30.5 18.5H33.5V40H30.5ZM37.5 20.5H40.5V31H37.5Z", t: "hi" },
    ],
    sockets: {
      heart: [30, 32], crown: [28, 12], flankL: [13, 32], flankR: [48, 25], base: [26, 52], span: [19.5, 20.5], cutAngle: -32,
    },
  },
  deck: {
    // Wide-fanned triple forged cards with deep separated silhouettes & center diamond pip
    id: "deck",
    form: "flat",
    facets: [
      { d: "M10 23.5L21 17.5V48L17.5 49.5Z", t: "mid" },
      { d: "M54 23.5L43 17.5V48L46.5 49.5Z", t: "lo" },
      { d: "M24 11.5H32V51.5H24Z", t: "hi" },
      { d: "M32 11.5H40V51.5H32Z", t: "mid" },
      { d: "M32 23L37.5 31.5L32 40L26.5 31.5Z", t: "void" },
    ],
    sockets: {
      heart: [32, 31.5], crown: [32, 11.5], flankL: [11, 32], flankR: [53, 32], base: [32, 51.5], span: [22, 20], cutAngle: -34,
      forgePart: ["M32 23L26.5 31.5L32 40V23Z", "M32 23L37.5 31.5L32 40V23Z"],
    },
  },
  roof: {
    // Sharp gabled house peak with overhanging eaves, chimney & pointed doorway cutout
    id: "roof",
    form: "standing",
    facets: [
      { d: "M41 13.5H47.5V25H41Z", t: "mid" },
      { d: "M32 11.5L10 31L14.5 34.5L32 19.5V11.5Z", t: "hi" },
      { d: "M32 11.5L54 31L49.5 34.5L32 19.5V11.5Z", t: "mid" },
      { d: "M18 32L32 20V51H18Z", t: "hi" },
      { d: "M32 20L46 32V51H32Z", t: "lo" },
      { d: "M32 33L37.5 38V51H26.5V38Z", t: "void" },
    ],
    sockets: {
      heart: [32, 35], crown: [32, 11.5], flankL: [14, 32], flankR: [50, 32], base: [32, 51], span: [22, 20], cutAngle: -30,
      forgePart: ["M32 11.5L10 31L14.5 34.5L32 19.5V11.5Z", "M32 11.5L54 31L49.5 34.5L32 19.5V11.5Z"],
    },
  },
  bed: {
    // Side-profile forged iron bedstead with tall headboard, pillow, blanket & footed frame
    id: "bed",
    form: "flat",
    facets: [
      { d: "M11 15H17V50H11Z", t: "hi" },
      { d: "M47 26H53V50H47Z", t: "lo" },
      { d: "M17 33H32V42H17Z", t: "hi" },
      { d: "M32 33H47V42H32Z", t: "mid" },
      { d: "M19.5 23.5H28.5L30.5 31H19.5Z", t: "hi" },
      { d: "M33 24.5H45.5L47 31H33Z", t: "mid" },
    ],
    sockets: {
      heart: [32, 34], crown: [32, 23], flankL: [11, 34], flankR: [53, 36], base: [32, 50], span: [21, 17.5], cutAngle: -28,
      forgePart: ["M19.5 23.5H28.5L30.5 31H19.5Z", "M33 24.5H45.5L47 31H33Z"],
    },
  },
  bowl: {
    // Wide tapered forged nourishment vessel on stepped foot with angled ladle resting inside
    id: "bowl",
    form: "standing",
    facets: [
      { d: "M33 28L46.5 11.5L50.5 14.5L39 28Z", t: "hi" },
      { d: "M11 27.5H32V52H22L23.5 47.5L14 40.5Z", t: "hi" },
      { d: "M32 27.5H53L50 40.5L40.5 47.5L42 52H32Z", t: "mid" },
      { d: "M32 34H51.5L50 40.5L40.5 47.5L42 52H32Z", t: "lo" },
      { d: "M17 31H47V34H17Z", t: "void" },
    ],
    sockets: {
      heart: [32, 38], crown: [32, 26], flankL: [11, 35], flankR: [53, 35], base: [32, 52], span: [21, 20], cutAngle: -28,
      forgePart: ["M33 28L46.5 11.5L50.5 14.5L39 28Z", "M37 23L46.5 11.5L50.5 14.5L41 25Z"],
    },
  },
  leaf: {
    // Upright razor-faceted gothic blade-leaf with bold carved midrib, chevron vein & sturdy stem
    id: "leaf",
    form: "long",
    facets: [
      { d: "M32 10L15 26L19 41L30 46.5V53H32V10Z", t: "hi" },
      { d: "M32 10L49 26L45 41L34 46.5V53H32V10Z", t: "mid" },
      { d: "M32 25L49 26L45 41L34 46.5H32Z", t: "lo" },
      { d: "M30.5 19H33.5V43H30.5ZM23 29L32 36L41 29L41 33L32 40L23 33Z", t: "void" },
    ],
    sockets: {
      heart: [32, 30], crown: [32, 10], flankL: [16, 30], flankR: [48, 30], base: [32, 53], span: [17, 21.5], cutAngle: -32,
      forgePart: ["M32 10L22 20L32 26V10Z", "M32 10L42 20L32 26V10Z"],
    },
  },
  drop: {
    // Sharp faceted single teardrop with needle apex & glossy specular left-belly crescent cutout
    id: "drop",
    form: "standing",
    facets: [
      { d: "M32 10L16 33.5L19.5 46L32 53V10Z", t: "hi" },
      { d: "M32 10L48 33.5L44.5 46L32 53V10Z", t: "mid" },
      { d: "M32 28L48 33.5L44.5 46L32 53Z", t: "lo" },
      { d: "M24 31L21 37.5L25 44.5L28 43L24.5 37.5L26.5 33Z", t: "void" },
    ],
    sockets: {
      heart: [32, 36], crown: [32, 10], flankL: [16, 36], flankR: [48, 36], base: [32, 53], span: [16, 21.5], cutAngle: -32,
      forgePart: ["M32 10L24 23L32 29V10Z", "M32 10L40 23L32 29V10Z"],
    },
  },
  sun: {
    // Eight-ray sharp forged heraldic starburst with clean void halo & faceted octagonal solar core
    id: "sun",
    form: "round",
    facets: [
      { d: "M32 10L35.5 19.5H28.5ZM10 32L19.5 28.5V35.5ZM15.5 15.5L24.5 20L20 24.5ZM48.5 15.5L44 24.5L39.5 20Z", t: "hi" },
      { d: "M32 54L35.5 44.5H28.5ZM54 32L44.5 28.5V35.5ZM15.5 48.5L20 39.5L24.5 44ZM48.5 48.5L39.5 44L44 39.5Z", t: "mid" },
      { d: "M28 22.5H36L41.5 28V36L36 41.5H28L22.5 36V28Z", t: "mid" },
      { d: "M28 22.5H36L39 25.5L25.5 39L22.5 36V28Z", t: "hi" },
    ],
    sockets: {
      heart: [32, 32], crown: [32, 10], flankL: [10, 32], flankR: [54, 32], base: [32, 54], span: [22, 22], cutAngle: -40,
      forgePart: ["M28 22.5H36L39 25.5L25.5 39L22.5 36V28Z", "M39 25.5L41.5 28V36L36 41.5H28L25.5 39Z"],
    },
  },
  pill: {
    // 45-deg angled split medicine capsule: solid forged upper-right cap & hollowed lower-left shell
    id: "pill",
    form: "long",
    facets: [
      { d: "M30.5 21.5L40 12H47L52 17V24L42.5 33.5Z", t: "hi" },
      { d: "M36.5 27.5L47 17L52 17V24L42.5 33.5Z", t: "mid" },
      { d: "M28 24L40 36L24 52H17L12 47V40ZM28 30.5L17.5 41V45L19 46.5H23L33.5 36Z", t: "mid", rule: "evenodd" },
      { d: "M34 30L40 36L24 52H17L19 46.5H23L33.5 36Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 32], crown: [45, 14], flankL: [15, 42], flankR: [49, 22], base: [19, 50], span: [20, 20], cutAngle: 45,
      forgePart: ["M30.5 21.5L40 12H47L52 17L36.5 27.5Z", "M36.5 27.5L52 17V24L42.5 33.5Z"],
    },
  },
}

export const SUBJECT_B_IDS = Object.keys(SUBJECTS_B) as readonly SubjectBId[]

export interface SubjectBEntry {
  name: SubjectBId
  meaning: string
  useWhen: string
  avoidWhen: string
  near: readonly string[]
}

export const SUBJECT_CATALOGUE_B: Record<SubjectBId, SubjectBEntry> = {
  funnel: {
    name: "funnel",
    meaning: "A tapered wide-mouth iron hopper for filtering, intake triage, and narrowing noise.",
    useWhen: "The quest filters lists, narrows noisy streams, builds intake forms, or triages pipelines.",
    avoidWhen: "The quest shows an inbox basin (use tray) or enforces a hard rate limit (use wall).",
    near: ["funnel", "filter", "filtering", "intake", "narrow", "triage", "pipeline", "funil", "filtrar", "filtro", "triagem", "trichter", "filtern", "vorauswahl"],
  },
  rail: {
    name: "rail",
    meaning: "Parallel twin steel tracks on heavy sleepers for guardrails, strict workflows, and guided sequences.",
    useWhen: "The quest enforces guided step sequences, workflow guardrails, or fixed execution rails.",
    avoidWhen: "The quest shapes free-form navigation maps (use map) or hard firewalls (use wall).",
    near: ["rail", "rails", "guardrail", "guardrails", "track", "workflow", "guided", "trilho", "trilhos", "fluxo guiado", "schiene", "leitplanke", "arbeitsablauf"],
  },
  target: {
    name: "target",
    meaning: "Concentric pierced rings with cardinal fins for goals, done-means criteria, and KPIs.",
    useWhen: "The quest defines goals, success criteria, done-means checks, or measurable targets.",
    avoidWhen: "The quest is a diagnostic search tool (use lens) or an individual unit test (use blade).",
    near: ["target", "goal", "goals", "done means", "kpi", "objective", "milestone", "alvo", "meta", "metas", "objetivo", "ziel", "ziele", "vorgabe"],
  },
  plumb: {
    name: "plumb",
    meaning: "A hanging forged diamond plumb-bob for alignment, precision calibration, and strict layout checks.",
    useWhen: "The quest aligns layout grids, calibrates thresholds, or enforces pixel-level precision.",
    avoidWhen: "The quest compares two broad trade-offs (use scale) or builds a full grid (use grid).",
    near: ["plumb", "align", "alignment", "calibrate", "calibration", "precision", "prumo", "alinhar", "alinhamento", "calibrar", "lot", "ausrichten", "kalibrieren", "genauigkeit"],
  },
  lantern: {
    name: "lantern",
    meaning: "A caged forged hand-lamp for explainability, clear summaries, and illuminating hidden bugs.",
    useWhen: "The quest explains opaque behavior, summarizes logs clearly, or sheds light on root causes.",
    avoidWhen: "The quest is a production uptime monitor (use beacon) or raw search box (use lens).",
    near: ["lantern", "explain", "explainability", "illuminate", "clarify", "summary", "root cause", "lanterna", "explicar", "resumo", "esclarecer", "laterne", "erklaren", "zusammenfassung"],
  },
  oracle: {
    name: "oracle",
    meaning: "A faceted crystal sphere on an altar stand for predictions, estimates, suggestions, and smart routing.",
    useWhen: "The quest adds predictions, smart suggestions, effort estimates, or automatic routing.",
    avoidWhen: "The quest inspects verified live state truth (use mirror) or past history (use chronicle).",
    near: ["oracle", "predict", "prediction", "estimate", "suggest", "suggestion", "forecast", "oraculo", "prever", "estimativa", "sugestao", "orakel", "vorhersage", "schatzung", "vorschlag"],
  },
  ring: {
    name: "ring",
    meaning: "A heavy beveled signet band for membership, roles, user accounts, and profiles.",
    useWhen: "The quest manages memberships, user profiles, account settings, or team roles.",
    avoidWhen: "The quest changes login secrets/keys (use key) or visual avatars (use mask).",
    near: ["ring", "member", "membership", "role", "roles", "account", "profile", "anel", "membro", "conta", "perfil", "papel", "mitglied", "konto", "profil", "rolle"],
  },
  flag: {
    name: "flag",
    meaning: "A forked war-pennant on a lance for feature flags, ownership claims, and rollout toggles.",
    useWhen: "The quest adds feature flags, beta toggles, claim markers, or staged rollout switches.",
    avoidWhen: "The quest displays repository brand logos (use banner) or model selectors (use dial).",
    near: ["flag", "feature flag", "toggle", "rollout", "claim", "beta", "bandeira", "sinalizador", "alternar", "fahne", "schalter", "freischaltung"],
  },
  podium: {
    name: "podium",
    meaning: "A stepped three-tier stone-steel dais for leaderboards, Hero levels, and priority ranking.",
    useWhen: "The quest ranks heroes, builds leaderboards, sorts priority tiers, or tracks levels.",
    avoidWhen: "The quest compares two equal options fairly (use scale) or awards a single milestone (use trophy).",
    near: ["podium", "leaderboard", "rank", "ranking", "hero level", "levels", "priority", "podio", "classificacao", "nivel", "niveis", "prioridade", "rangliste", "stufe", "prioritat"],
  },
  badge: {
    name: "badge",
    meaning: "A peaked pentagonal chevron insignia for verified roles, permissions, and status badges.",
    useWhen: "The quest displays verified badges, role insignia, capability pills, or permission tiers.",
    avoidWhen: "The quest is a workspace brand logo (use banner) or user profile account (use ring).",
    near: ["badge", "insignia", "verified", "permission", "permissions", "status badge", "distintivo", "insignia", "permissao", "verificado", "abzeichen", "berechtigung", "status"],
  },
  purse: {
    name: "purse",
    meaning: "A cinched hexagonal iron-bound coin pouch for budgets, spending caps, and cost cleanup.",
    useWhen: "The quest sets budgets, enforces spend caps, trims cloud bills, or cleans up costly resources.",
    avoidWhen: "The quest generates itemized invoices (use receipt) or tracks banked reserves (use bar).",
    near: ["purse", "budget", "spending cap", "spend limit", "cost cleanup", "wallet", "bolsa", "orcamento", "limite de gasto", "beutel", "budget", "ausgabenlimit"],
  },
  receipt: {
    name: "receipt",
    meaning: "A sawtooth-edged forged invoice slip for receipts, usage breakdowns, and token cost reports.",
    useWhen: "The quest prints itemized invoices, token usage breakdowns, or billing statements.",
    avoidWhen: "The quest sets a budget cap (use purse) or writes legal terms (use deed).",
    near: ["receipt", "invoice", "statement", "usage report", "token breakdown", "bill", "recibo", "fatura", "extrato", "quittung", "rechnung", "beleg", "abrechnung"],
  },
  gem: {
    name: "gem",
    meaning: "A brilliant emerald-cut gemstone for high-value assets, rare rewards, and flagship polish.",
    useWhen: "The quest crafts premium assets, rare rewards, jewel-grade finishes, or high-value craft.",
    avoidWhen: "The quest tracks routine billing coins (use coin) or achievements trophies (use trophy).",
    near: ["gem", "jewel", "precious", "rare", "premium", "reward", "treasure", "gema", "joia", "raro", "recompensa", "edelstein", "juwel", "selten", "belohnung"],
  },
  deed: {
    name: "deed",
    meaning: "A ribbon-sealed charter sheet for terms, licenses, contracts, and formal billing rules.",
    useWhen: "The quest updates licenses, terms of service, contracts, SLAs, or formal agreements.",
    avoidWhen: "The quest renames short UI copy (use scroll) or writes technical docs (use book).",
    near: ["deed", "license", "contract", "terms", "charter", "agreement", "sla", "escritura", "licenca", "contrato", "termos", "urkunde", "lizenz", "vertrag", "bedingungen"],
  },
  bar: {
    name: "bar",
    meaning: "A stacked pyramid of three forged bullion ingots for reserves, savings, and cost reductions.",
    useWhen: "The quest saves money, builds resource reserves, optimizes infra spend, or banks credits.",
    avoidWhen: "The quest prints an invoice (use receipt) or sets a spend cap (use purse).",
    near: ["bullion", "ingot", "gold bar", "silver bar", "reserve", "reserves", "savings", "save money", "barra", "lingote", "reserva", "economia", "barren", "rucklage", "ersparnis"],
  },
  dice: {
    name: "dice",
    meaning: "An isometric beveled six-sided die for experiments, randomness, A/B tests, and game mechanics.",
    useWhen: "The quest adds game randomness, A/B experiments, dice rolls, or playful mechanics.",
    avoidWhen: "The quest runs deterministic CI trials (use crucible) or strict checks (use blade).",
    near: ["dice", "die", "random", "experiment", "ab test", "chance", "roll", "dado", "dados", "aleatorio", "experimento", "wurfel", "zufall", "experiment"],
  },
  pawn: {
    name: "pawn",
    meaning: "A classic faceted chess piece for strategy agents, tactical moves, and board units.",
    useWhen: "The quest shapes worker units, board pieces, tactical moves, or chess-like agent strategy.",
    avoidWhen: "The quest changes the sovereign God or Leader (use crown) or avatars (use mask).",
    near: ["pawn", "chess", "unit", "worker", "strategy", "tactic", "piece", "peao", "xadrez", "unidade", "estrategia", "bauer", "schach", "einheit", "strategie"],
  },
  trophy: {
    name: "trophy",
    meaning: "A two-handled forged chalice for achievements, shipped milestones, and the Hall of Trophies.",
    useWhen: "The quest celebrates shipped milestones, builds achievements, or updates the Hall of Trophies.",
    avoidWhen: "The quest ranks ongoing hero levels (use podium) or rare visual gems (use gem).",
    near: ["trophy", "trophies", "achievement", "award", "win", "victory", "hall of", "trofeu", "trofeus", "conquista", "vitoria", "pokal", "trophae", "erfolg", "sieg"],
  },
  owl: {
    name: "owl",
    meaning: "A horned geometric owl brow for learning from history, skills, and persistent memory.",
    useWhen: "The quest teaches skills, builds persistent agent memory, or learns lessons from past runs.",
    avoidWhen: "The quest only archives raw history logs (use chronicle) or draws user avatars (use mask).",
    near: ["owl", "learn", "learning", "skill", "skills", "memory", "wisdom", "knowledge", "coruja", "aprender", "aprendizado", "memoria", "habilidade", "eule", "lernen", "wissen", "gedachtnis"],
  },
  maze: {
    name: "maze",
    meaning: "Forged square labyrinth channels for complex problem-solving, puzzles, and deep exploration.",
    useWhen: "The quest solves tricky multi-branch problems, puzzles, search spaces, or pathfinding.",
    avoidWhen: "The quest shapes a top-level UI map (use map) or linear workflow rails (use rail).",
    near: ["maze", "labyrinth", "puzzle", "complex", "explore", "pathfinding", "labirinto", "quebra-cabeca", "explorar", "labyrinth", "ratsel", "erkunden"],
  },
  kite: {
    name: "kite",
    meaning: "A forged diamond glider with ribbon bow-tail for playful experiments and quick prototypes.",
    useWhen: "The quest builds quick prototypes, playful spikes, light demos, or exploratory drafts.",
    avoidWhen: "The quest ships hardened production infra (use anvil) or runs formal trials (use crucible).",
    near: ["kite", "prototype", "playground", "playful", "demo", "spike", "pipa", "prototipo", "rascunho", "drachen", "prototyp", "spielerei"],
  },
  harp: {
    name: "harp",
    meaning: "A triangular stringed forged frame for music, ambience, soundscapes, and creative craft.",
    useWhen: "The quest composes music, ambient audio, soundtracks, or creative harmony features.",
    avoidWhen: "The quest is short UI click feedback (use chime) or voice dictation (use voice).",
    near: ["harp", "music", "ambience", "melody", "soundtrack", "harmony", "creative", "harpa", "musica", "ambiente", "harmonia", "harfe", "musik", "klangwelt"],
  },
  deck: {
    name: "deck",
    meaning: "Three wide-fanned forged cards for collections, skill packs, prompt templates, and card decks.",
    useWhen: "The quest organizes skill packs, template collections, prompt libraries, or card decks.",
    avoidWhen: "The quest edits one single prompt (use scroll) or a documentation manual (use book).",
    near: ["deck", "cards", "pack", "packs", "template", "templates", "collection", "baralho", "pacote", "modelos", "colecao", "kartenspiel", "paket", "vorlagen", "sammlung"],
  },
  roof: {
    name: "roof",
    meaning: "A sharp gabled house peak with chimney for personal home projects, local setup, and shelter.",
    useWhen: "The quest serves home automation, local machine setup, household tasks, or personal shelter.",
    avoidWhen: "The quest manages remote cloud fleet servers (use server) or private locks (use lock).",
    near: ["roof", "home", "house", "local", "household", "shelter", "domestic", "telhado", "casa", "lar", "domestico", "dach", "zuhause", "haus", "haushalt"],
  },
  bed: {
    name: "bed",
    meaning: "A geometric forged bedstead for sleep, overnight autonomous runs, and rest schedules.",
    useWhen: "The quest schedules overnight autonomous work, sleep tracking, quiet hours, or rest routines.",
    avoidWhen: "The quest tunes short notification alerts (use bell) or fast timers (use hourglass).",
    near: ["bed", "sleep", "overnight", "rest", "night", "nap", "cama", "dormir", "sono", "descanso", "noite", "bett", "schlaf", "uber nacht", "ruhe"],
  },
  bowl: {
    name: "bowl",
    meaning: "A wide tapered forged vessel with resting ladle for food, cooking, groceries, and meals.",
    useWhen: "The quest tracks meals, recipes, groceries, nutrition, or cooking plans.",
    avoidWhen: "The quest runs code sandboxes/trials (use crucible) or manages hydration (use drop).",
    near: ["bowl", "food", "cook", "cooking", "meal", "meals", "groceries", "recipe", "tigela", "comida", "cozinhar", "refeicao", "receita", "mercado", "schussel", "essen", "kochen", "rezept", "einkauf"],
  },
  leaf: {
    name: "leaf",
    meaning: "An upright faceted blade-leaf for habits, steady growth, sustainability, and calm routines.",
    useWhen: "The quest builds daily habits, personal growth trackers, eco savings, or calm routines.",
    avoidWhen: "The quest tracks acute health emergencies (use heart) or medicine doses (use pill).",
    near: ["leaf", "habit", "habits", "growth", "routine", "calm", "nature", "green", "folha", "habito", "habitos", "rotina", "crescimento", "blatt", "gewohnheit", "wachstum", "routine"],
  },
  drop: {
    name: "drop",
    meaning: "A sharp faceted single drop for hydration, blood veins, liquids, and elemental life.",
    useWhen: "The quest tracks hydration, water intake, liquid flows, or blood-vein visuals.",
    avoidWhen: "The quest tracks full meals (use bowl) or medicine schedules (use pill).",
    near: ["drop", "water", "hydration", "drink", "liquid", "vein", "blood", "gota", "agua", "hidratacao", "liquido", "tropfen", "wasser", "flussigkeit"],
  },
  sun: {
    name: "sun",
    meaning: "An eight-ray sharp starburst for morning briefings, daily resets, daylight, and light mode.",
    useWhen: "The quest builds morning digests, daily resets, light-mode polish, or sunrise schedules.",
    avoidWhen: "The quest schedules overnight sleep runs (use bed) or general color tokens (use prism).",
    near: ["sun", "morning", "daily", "daylight", "briefing", "sunrise", "bright", "sol", "manha", "diario", "resumo diario", "sonne", "morgen", "taglich", "tageslicht"],
  },
  pill: {
    name: "pill",
    meaning: "A split angled medicine capsule for medicine, recovery, self-care, and stability remedies.",
    useWhen: "The quest tracks medication, recovery protocols, health remedies, or stability patches.",
    avoidWhen: "The quest fixes a broken code feature (prefer that feature + mend).",
    near: ["pill", "medicine", "medication", "dose", "recovery", "remedy", "self-care", "pilula", "remedio", "medicamento", "dose", "recuperacao", "pille", "medizin", "medikament", "erholung"],
  },
}

export const LEADER_SUBJECTS_B = [
  "Decisions & Roles: funnel(filter) rail(guardrails) target(goals) plumb(align) lantern(explain) oracle(predict) ring(member) flag(toggle) podium(rank) badge(perm)",
  "Value & Play: purse(budget) receipt(invoice) gem(rare) deed(license) bar(savings) dice(random) pawn(unit) trophy(win) owl(skills) maze(puzzle) kite(proto) harp(music) deck(packs)",
  "Life: roof(home/local) bed(sleep/night) bowl(food/meals) leaf(habits) drop(water/vein) sun(morning) pill(medicine)",
].join("\n")
