/**
 * Pure compositional quest sigil engine: (subject, act, ground, state) -> SVG string.
 * Every piece sits on a 64x64 grid, half/whole units, hard upper-left light, faceted steel & arterial red.
 * Acts physically modify the subject through declared sockets and masks rather than corner badges.
 */

export type SubjectId =
  | "map" | "voice" | "key" | "lens"
  | "scroll" | "gate" | "bell" | "mirror"
  | "crown" | "anvil" | "slate" | "eye"
  | "chain" | "vault" | "hourglass" | "blade"

export type ActId =
  | "forge" | "mend" | "surge" | "ward"
  | "bind" | "sever" | "seek" | "shift"

export type GroundId = "tile" | "hex" | "shield" | "crest"

export type QuestState = "planned" | "building" | "judge" | "live"

export type SigilTheme = "dark" | "light" | "silhouette"

export interface SigilOptions {
  theme?: SigilTheme
  size?: number
  /** Optional prefix if identical sigils need distinct mask IDs in rare custom contexts. */
  idPrefix?: string
  /** Optional accessible title; omitted by default to keep SVG tiny. */
  title?: string
}

type Tone = "hi" | "mid" | "lo" | "void" | "aHi" | "aMid" | "aLo"

interface Facet {
  d: string
  t: Tone
  rule?: "evenodd"
}

export interface SubjectSockets {
  /** Optical mass center where sutures, slashes, and focal pips seat. */
  heart: readonly [number, number]
  /** Top emergence point where `forge` erupts from the subject. */
  crown: readonly [number, number]
  /** Left flank grip point for `surge`, `bind`, `ward`. */
  flankL: readonly [number, number]
  /** Right flank grip point for `bind`, `ward`. */
  flankR: readonly [number, number]
  /** Bottom keel anchor where `ward` cradles the subject. */
  base: readonly [number, number]
  /** Half-extents [rx, ry] of tight subject bounding mass. */
  span: readonly [number, number]
  /** Preferred cleavage angle in degrees for `mend` (crosses the subject's grain). */
  cutAngle?: number
  /** Distance from heart for the twin `mend` staples so both bridge real metal (default 5.2). */
  mendOffset?: number
}

export interface SubjectPiece {
  id: SubjectId
  facets: readonly Facet[]
  sockets: SubjectSockets
}

interface GroundPiece {
  id: GroundId
  outer: string
  bevelHi: string
  bevelLo: string
  inner: string
  /** State overlay paths tailored to this Ground's exact contour. */
  buildingTicks: string
  judgeNotches: string
  /** Optical center & scale for the Subject+Act assembly inside this plate. */
  seat: readonly [number, number]
  scale: number
  /** Horizontal inner walls [leftX, rightX] where `bind` conduit bars terminate. */
  walls: readonly [number, number]
  /** Optional lower-jaw inward taper for `ward` on pointed plates like `shield`. */
  wardPinch?: number
}

interface Palette {
  hi: string
  mid: string
  lo: string
  void: string
  aHi: string
  aMid: string
  aLo: string
  plate: string
  plateLive: string
  rimHi: string
  rimLo: string
  rimActive: string
}

const PALETTES: Record<Exclude<SigilTheme, "silhouette">, Record<QuestState, Palette>> = {
  dark: {
    planned: {
      hi: "#9aa3b2", mid: "#6c7484", lo: "#424854", void: "#08090c",
      aHi: "#7d8696", aMid: "#565d6b", aLo: "#323742",
      plate: "#08090c", plateLive: "#08090c",
      rimHi: "#6c7484", rimLo: "#3c424e", rimActive: "#6c7484",
    },
    building: {
      hi: "#e9edf5", mid: "#9aa3b2", lo: "#565d6b", void: "#08090c",
      aHi: "#f0203a", aMid: "#b3122a", aLo: "#5c0a16",
      plate: "#08090c", plateLive: "#08090c",
      rimHi: "#c2cad6", rimLo: "#565d6b", rimActive: "#f0203a",
    },
    judge: {
      hi: "#e9edf5", mid: "#9aa3b2", lo: "#565d6b", void: "#08090c",
      aHi: "#f0203a", aMid: "#b3122a", aLo: "#5c0a16",
      plate: "#08090c", plateLive: "#160609",
      rimHi: "#e9edf5", rimLo: "#b7c0cf", rimActive: "#f0203a",
    },
    live: {
      hi: "#f2f5fa", mid: "#aab3c2", lo: "#5c6473", void: "#08090c",
      aHi: "#f0203a", aMid: "#b3122a", aLo: "#5c0a16",
      plate: "#140508", plateLive: "#26070d",
      rimHi: "#f0203a", rimLo: "#8a0e20", rimActive: "#f0203a",
    },
  },
  light: {
    planned: {
      hi: "#a8b0be", mid: "#737b8a", lo: "#484f5c", void: "#12151c",
      aHi: "#868f9e", aMid: "#5c6372", aLo: "#363c47",
      plate: "#12151c", plateLive: "#12151c",
      rimHi: "#565d6b", rimLo: "#2a2f3a", rimActive: "#565d6b",
    },
    building: {
      hi: "#e9edf5", mid: "#9aa3b2", lo: "#565d6b", void: "#0d0f14",
      aHi: "#f0203a", aMid: "#b3122a", aLo: "#5c0a16",
      plate: "#0d0f14", plateLive: "#0d0f14",
      rimHi: "#484f5c", rimLo: "#1e222b", rimActive: "#d41328",
    },
    judge: {
      hi: "#e9edf5", mid: "#9aa3b2", lo: "#565d6b", void: "#0d0f14",
      aHi: "#f0203a", aMid: "#b3122a", aLo: "#5c0a16",
      plate: "#0d0f14", plateLive: "#1c060a",
      rimHi: "#1c2029", rimLo: "#08090c", rimActive: "#d41328",
    },
    live: {
      hi: "#f2f5fa", mid: "#aab3c2", lo: "#5c6473", void: "#0d0f14",
      aHi: "#f0203a", aMid: "#b3122a", aLo: "#5c0a16",
      plate: "#180609", plateLive: "#2a080f",
      rimHi: "#d41328", rimLo: "#6e0a19", rimActive: "#d41328",
    },
  },
}

const SILHOUETTE_PALETTE: Palette = {
  hi: "#08090c", mid: "#08090c", lo: "#08090c", void: "#ffffff",
  aHi: "#08090c", aMid: "#08090c", aLo: "#08090c",
  plate: "none", plateLive: "none",
  rimHi: "#08090c", rimLo: "#08090c", rimActive: "#08090c",
}

/** 4 Ground plates — each expresses quest size/kind with distinct silhouette, contour-matched state ticks, and calibrated optical seat. */
export const GROUNDS: Record<GroundId, GroundPiece> = {
  tile: {
    id: "tile",
    outer: "M15 6H49L58 15V49L49 58H15L6 49V15Z",
    bevelHi: "M15 6H49L58 15L55 16.5L47.5 9H16.5L9 16.5V47.5L6 49V15Z",
    bevelLo: "M58 15V49L49 58H15L6 49L9 47.5L16.5 55H47.5L55 47.5V16.5Z",
    inner: "M16.5 9H47.5L55 16.5V47.5L47.5 55H16.5L9 47.5V16.5Z",
    buildingTicks: "M6 23V15L15 6H23M58 41V49L49 58H41",
    judgeNotches: "M6 26.5L11.5 32L6 37.5ZM58 26.5L52.5 32L58 37.5ZM26.5 6L32 11.5L37.5 6ZM26.5 58L32 52.5L37.5 58Z",
    seat: [32, 32],
    scale: 0.94,
    walls: [9, 55],
  },
  hex: {
    id: "hex",
    outer: "M32 3L57 17.5V46.5L32 61L7 46.5V17.5Z",
    bevelHi: "M32 3L57 17.5L54 19.2L32 6.5L10 19.2V44.8L7 46.5V17.5Z",
    bevelLo: "M57 17.5V46.5L32 61L7 46.5L10 44.8L32 57.5L54 44.8V19.2Z",
    inner: "M32 6.5L54 19.2V44.8L32 57.5L10 44.8V19.2Z",
    buildingTicks: "M7 27V17.5L22 8.8M57 37V46.5L42 55.2",
    judgeNotches: "M7 26.5L12.5 32L7 37.5ZM57 26.5L51.5 32L57 37.5ZM32 3L27.5 9H36.5ZM32 61L27.5 55H36.5Z",
    seat: [32, 32],
    scale: 0.93,
    walls: [10, 54],
  },
  shield: {
    id: "shield",
    outer: "M12 5H52L56 9V34L32 61L8 34V9Z",
    bevelHi: "M12 5H52L56 9L53 10.5L50.5 8H13.5L11 10.5V33L8 34V9Z",
    bevelLo: "M56 9V34L32 61L8 34L11 33L32 56.5L53 33V10.5Z",
    inner: "M13.5 8H50.5L53 10.5V33L32 56.5L11 33V10.5Z",
    buildingTicks: "M8 21V9L12 5H24M56 26V34L44 47.5",
    judgeNotches: "M8 21.5L13.5 27L8 32.5ZM56 21.5L50.5 27L56 32.5ZM26.5 5L32 10.5L37.5 5ZM32 61L27.5 54H36.5Z",
    seat: [32, 28.5],
    scale: 0.88,
    walls: [11, 53],
    wardPinch: 2.8,
  },
  crest: {
    id: "crest",
    outer: "M32 2L43 11H53L60 22V42L53 53H43L32 62L21 53H11L4 42V22L11 11H21Z",
    bevelHi: "M32 2L43 11H53L60 22L57 23L51 14H41.5L32 6L22.5 14H13L7 23V41L4 42V22L11 11H21Z",
    bevelLo: "M60 22V42L53 53H43L32 62L21 53H11L4 42L7 41L13 50H22.5L32 58L41.5 50H51L57 41V23Z",
    inner: "M32 6L41.5 14H51L57 23V41L51 50H41.5L32 58L22.5 50H13L7 41V23L13 14H22.5Z",
    buildingTicks: "M4 29V22L11 11H21M60 35V42L53 53H43",
    judgeNotches: "M4 26.5L10 32L4 37.5ZM60 26.5L54 32L60 37.5ZM32 2L27.5 8H36.5ZM32 62L27.5 56H36.5Z",
    seat: [32, 32],
    scale: 0.95,
    walls: [8, 56],
  },
}

/** 16 hand-forged Subjects on a 64x64 grid, normalized mass in 16..48, 4-6 faceted paths each. */
export const SUBJECTS: Record<SubjectId, SubjectPiece> = {
  map: {
    id: "map",
    facets: [
      { d: "M17.5 22L27 18V42L17.5 46Z", t: "hi" },
      { d: "M27 18L37 22V46L27 42Z", t: "lo" },
      { d: "M37 22L46.5 18V42L37 46Z", t: "mid" },
      { d: "M32 28L35 32L32 36L29 32Z", t: "void" },
    ],
    sockets: { heart: [32, 32], crown: [32, 20], flankL: [17.5, 34], flankR: [46.5, 30], base: [32, 44], span: [14.5, 14], cutAngle: -35 },
  },
  voice: {
    id: "voice",
    facets: [
      { d: "M16.5 27.5H23L33.5 18.5V32H16.5Z", t: "hi" },
      { d: "M16.5 32H33.5V45.5L23 36.5H16.5Z", t: "mid" },
      { d: "M36.5 24L42 29V35L36.5 40L34.5 37.5L38.5 33.8V30.2L34.5 26.5Z", t: "hi" },
      { d: "M41.5 19.5L48 26V38L41.5 44.5L39.5 42L44.5 36.8V27.2L39.5 22Z", t: "mid" },
    ],
    sockets: { heart: [27.5, 32], crown: [32, 19], flankL: [16.5, 32], flankR: [47.5, 32], base: [32, 45], span: [15.5, 13.5], cutAngle: -35, mendOffset: 4.6 },
  },
  key: {
    id: "key",
    facets: [
      { d: "M32 15L20.5 23.5L28.5 31.5V47.5L32 49V15Z", t: "hi" },
      { d: "M32 15L43.5 23.5L35.5 31.5V47.5L32 49V15Z", t: "mid" },
      { d: "M32 19.8L37 23.5L32 27.2L27 23.5Z", t: "void" },
      { d: "M35.5 34.5H45.5L43 38.5H35.5Z", t: "hi" },
      { d: "M35.5 41H42.5L40 45H35.5Z", t: "lo" },
    ],
    sockets: { heart: [32, 34], crown: [32, 15], flankL: [27.5, 31], flankR: [36.5, 31], base: [32, 48.5], span: [13.5, 17], cutAngle: -32, mendOffset: 4.2 },
  },
  lens: {
    id: "lens",
    facets: [
      { d: "M24.5 17.5H33.5L40 24L35 26.5L31.5 23H26.5L23 26.5V31.5L26.5 35L24.5 40L18 33.5V24Z", t: "hi" },
      { d: "M40 24V33.5L33.5 40H24.5L26.5 35H31.5L35 31.5V26.5Z", t: "mid" },
      { d: "M37.5 34.5L47.5 44.5L45.5 46.5L35.5 36.5Z", t: "hi" },
      { d: "M35.5 36.5L45.5 46.5L43.5 48.5L33.5 38.5Z", t: "lo" },
    ],
    sockets: { heart: [29, 29], crown: [29, 17.5], flankL: [18, 29], flankR: [40, 32], base: [32, 44], span: [14.5, 15], cutAngle: -45, mendOffset: 6.8 },
  },
  scroll: {
    id: "scroll",
    facets: [
      { d: "M17.5 17H46.5L48.5 20L46.5 23H17.5L15.5 20Z", t: "hi" },
      { d: "M21.5 23H32V41H21.5Z", t: "mid" },
      { d: "M32 23H42.5V41H32Z", t: "lo" },
      { d: "M25 27H39V30H25ZM25 33.5H36V36.5H25Z", t: "void" },
      { d: "M17.5 41H46.5L48.5 44L46.5 47H17.5L15.5 44Z", t: "mid" },
      { d: "M17.5 41H32V47H17.5L15.5 44Z", t: "hi" },
    ],
    sockets: { heart: [32, 32], crown: [32, 17], flankL: [21.5, 32], flankR: [42.5, 32], base: [32, 47], span: [15.5, 15], cutAngle: -35, mendOffset: 5 },
  },
  gate: {
    id: "gate",
    facets: [
      { d: "M32 15.5L17.5 25V46.5H25.5V31.5L32 26.5Z", t: "hi" },
      { d: "M32 15.5L46.5 25V46.5H38.5V31.5L32 26.5Z", t: "mid" },
      { d: "M38.5 31.5L32 26.5V30L36 33V46.5H38.5Z", t: "lo" },
      { d: "M16 42.5H26V46.5H16ZM38 42.5H48V46.5H38Z", t: "lo" },
    ],
    sockets: { heart: [32, 23.5], crown: [32, 15.5], flankL: [17.5, 33], flankR: [46.5, 33], base: [32, 46.5], span: [15.5, 15.5], cutAngle: -24, mendOffset: 4.5 },
  },
  bell: {
    id: "bell",
    facets: [
      { d: "M32 15.5L28.5 18.5V21L21.5 24.5L19.5 35.5L16.5 40V42.5H32V15.5Z", t: "hi" },
      { d: "M32 15.5L35.5 18.5V21L42.5 24.5L44.5 35.5L47.5 40V42.5H32V15.5Z", t: "mid" },
      { d: "M32 21L38.5 25L40.5 35.5L43 40H32Z", t: "lo" },
      { d: "M32 42.5L27.5 45.5L32 48.5V42.5Z", t: "hi" },
      { d: "M32 42.5L36.5 45.5L32 48.5V42.5Z", t: "lo" },
    ],
    sockets: { heart: [32, 32], crown: [32, 15.5], flankL: [19.5, 34], flankR: [44.5, 34], base: [32, 48.5], span: [15.5, 16.5], cutAngle: -35, mendOffset: 5.2 },
  },
  mirror: {
    // Standing forged oracle-mirror: octagonal arched mirror frame + dark glass + twin gleam bars + splayed pedestal foot
    id: "mirror",
    facets: [
      { d: "M32 15.5L21 22V35.5L27.5 41H32V15.5Z", t: "hi" },
      { d: "M32 15.5L43 22V35.5L36.5 41H32V15.5Z", t: "mid" },
      { d: "M32 19.5L24.5 24V34L29 37.5H35L39.5 34V24Z", t: "void" },
      { d: "M26.5 29.5L34.5 21.5L36.5 23.5L28.5 31.5ZM29 34.5L36.5 27L38 28.5L30.5 36Z", t: "hi" },
      { d: "M29.5 41H34.5V43.5L41 47.5H23L29.5 43.5Z", t: "mid" },
      { d: "M29.5 41H32V47.5H23L29.5 43.5Z", t: "hi" },
    ],
    sockets: { heart: [32, 29], crown: [32, 15.5], flankL: [21, 29], flankR: [43, 29], base: [32, 47.5], span: [12, 16], cutAngle: -35, mendOffset: 5.2 },
  },
  crown: {
    id: "crown",
    facets: [
      { d: "M16.5 23L24.5 31L32 18V43.5H19.5Z", t: "hi" },
      { d: "M47.5 23L39.5 31L32 18V43.5H44.5Z", t: "mid" },
      { d: "M19.5 37.5H44.5V39.8H19.5Z", t: "void" },
      { d: "M32 39.8H44.5L44 43.5H32Z", t: "lo" },
    ],
    sockets: { heart: [32, 33.5], crown: [32, 18], flankL: [18, 32], flankR: [46, 32], base: [32, 43.5], span: [15.5, 13], cutAngle: -28, mendOffset: 5.2 },
  },
  anvil: {
    id: "anvil",
    facets: [
      { d: "M15.5 25L24 22H46.5V29H24Z", t: "hi" },
      { d: "M24 29H43.5L40.5 37H27Z", t: "mid" },
      { d: "M34 29H43.5L40.5 37H34Z", t: "lo" },
      { d: "M24 37H34V44.5H20.5Z", t: "mid" },
      { d: "M34 37H42.5L45.5 44.5H34Z", t: "lo" },
    ],
    sockets: { heart: [33, 31], crown: [34, 22], flankL: [17, 25.5], flankR: [46.5, 26], base: [33, 44.5], span: [15.5, 12], cutAngle: -32, mendOffset: 5 },
  },
  slate: {
    id: "slate",
    facets: [
      { d: "M23.5 16.5H32V47.5H23.5L21.5 45.5V18.5Z", t: "hi" },
      { d: "M32 16.5H40.5L42.5 18.5V45.5L40.5 47.5H32Z", t: "mid" },
      { d: "M25 20.5H39V40.5H25Z", t: "void" },
      { d: "M25 20.5H34L25 31.5Z", t: "lo" },
      { d: "M28.5 43H35.5V45H28.5Z", t: "hi" },
    ],
    sockets: { heart: [32, 31], crown: [32, 16.5], flankL: [21.5, 32], flankR: [42.5, 32], base: [32, 47.5], span: [11, 15.5], cutAngle: -35, mendOffset: 4.5 },
  },
  eye: {
    id: "eye",
    facets: [
      { d: "M15.5 32L24 22.5H40L48.5 32H41.5L37 26.5H27L22.5 32Z", t: "hi" },
      { d: "M15.5 32H22.5L27 37.5H37L41.5 32H48.5L40 41.5H24Z", t: "mid" },
      { d: "M22 32L27 26.5H37L42 32L37 37.5H27Z", t: "void" },
      { d: "M32 26.5L28 32L32 37.5V26.5Z", t: "hi" },
      { d: "M32 26.5L36 32L32 37.5V26.5Z", t: "lo" },
    ],
    sockets: { heart: [32, 32], crown: [32, 22.5], flankL: [15.5, 32], flankR: [48.5, 32], base: [32, 41.5], span: [16.5, 10], cutAngle: -30, mendOffset: 5.5 },
  },
  chain: {
    id: "chain",
    facets: [
      { d: "M38.5 16L48 25.5L35 38.5L25.5 29ZM38.5 22.8L32.3 29L35 31.7L41.2 25.5Z", t: "hi", rule: "evenodd" },
      { d: "M29 25.5L38.5 35L25.5 48L16 38.5ZM29 32.3L22.8 38.5L25.5 41.2L31.7 35Z", t: "mid", rule: "evenodd" },
      { d: "M28.2 26.2L32.8 30.8L30.5 33.1L25.9 28.5Z", t: "void" },
      { d: "M33.5 33.5L37.8 37.8L35.5 40.1L31.2 35.8Z", t: "lo" },
    ],
    sockets: { heart: [32, 32], crown: [38.5, 16.5], flankL: [22.5, 32], flankR: [41.5, 32], base: [25.5, 47.5], span: [15.5, 15.5], cutAngle: 45, mendOffset: 5 },
  },
  vault: {
    id: "vault",
    facets: [
      { d: "M21 20.5H32V30H17.5V24Z", t: "hi" },
      { d: "M32 20.5H43L46.5 24V30H32Z", t: "mid" },
      { d: "M17.5 32.5H32V44.5H20L17.5 42Z", t: "mid" },
      { d: "M32 32.5H46.5V42L44 44.5H32Z", t: "lo" },
      { d: "M32 27.5L36.5 32L32 37L27.5 32Z", t: "hi" },
      { d: "M32 30L33.8 32L32 34.5L30.2 32Z", t: "void" },
    ],
    sockets: { heart: [32, 32], crown: [32, 20.5], flankL: [17.5, 32], flankR: [46.5, 32], base: [32, 44.5], span: [14.5, 12.5], cutAngle: -35, mendOffset: 5.4 },
  },
  hourglass: {
    id: "hourglass",
    facets: [
      { d: "M19.5 16.5H44.5V20.5H19.5Z", t: "hi" },
      { d: "M19.5 43.5H44.5V47.5H19.5Z", t: "lo" },
      { d: "M21.5 20.5H32V32L21.5 43.5H32V32Z", t: "hi" },
      { d: "M32 20.5H42.5L32 32L42.5 43.5H32Z", t: "mid" },
      { d: "M26 22.5H38L34.5 26.5H29.5ZM26 41.5L32 35.5L38 41.5H34.5L32 38.5L29.5 41.5Z", t: "void" },
    ],
    sockets: { heart: [32, 32], crown: [32, 16.5], flankL: [22, 32], flankR: [42, 32], base: [32, 47.5], span: [12.5, 15.5], cutAngle: -35, mendOffset: 4.8 },
  },
  blade: {
    id: "blade",
    facets: [
      { d: "M32 14.5L27.5 22L28.5 36H32V14.5Z", t: "hi" },
      { d: "M32 14.5L36.5 22L35.5 36H32V14.5Z", t: "mid" },
      { d: "M20.5 36H32V39.8H22.5Z", t: "hi" },
      { d: "M32 36H43.5L41.5 39.8H32Z", t: "lo" },
      { d: "M29.8 39.8H34.2V44.5L32 48.5L29.8 44.5Z", t: "mid" },
    ],
    sockets: { heart: [32, 29], crown: [32, 14.5], flankL: [27.5, 29], flankR: [36.5, 29], base: [32, 48.5], span: [11.5, 17], cutAngle: -32, mendOffset: 3.6 },
  },
}

const r1 = (n: number) => Math.round(n * 10) / 10
const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v)

interface ActBuild {
  subjectTransform: string
  maskCut: string
  back: string
  front: string
}

function buildAct(act: ActId, s: SubjectSockets, g: GroundPiece, p: Palette): ActBuild {
  const [hx, hy] = s.heart
  const [cx, cy] = s.crown
  const [lx, ly] = s.flankL
  const [rx, ry] = s.flankR
  const [bx, by] = s.base
  const [sx, sy] = s.span
  const cut = s.cutAngle ?? -35
  const mendOff = s.mendOffset ?? 5.2

  switch (act) {
    case "forge": {
      // Subject scales cleanly (0.84) and settles +4u down so a bold 4-point crimson star erupts out of its crown notch with full headroom on all 4 grounds.
      const k = 0.84
      const dy = 4.2
      const scx = r1(32 + (cx - 32) * k)
      const scy = clamp(r1(32 + (cy - 32) * k + dy - 2), 16.5, 25.5)
      const maskCut = `<path d="M${scx} ${r1(scy - 8)}L${r1(scx + 5.6)} ${r1(scy + 1)}L${scx} ${r1(scy + 6.8)}L${r1(scx - 5.6)} ${r1(scy + 1)}Z" fill="#000"/>`
      const front =
        `<path d="M${scx} ${r1(scy - 7.8)}L${r1(scx - 2.6)} ${r1(scy - 2)}L${r1(scx - 7.8)} ${scy}L${r1(scx - 2.6)} ${r1(scy + 2)}L${scx} ${r1(scy + 5.5)}Z" fill="${p.aHi}"/>` +
        `<path d="M${scx} ${r1(scy - 7.8)}L${r1(scx + 2.6)} ${r1(scy - 2)}L${r1(scx + 7.8)} ${scy}L${r1(scx + 2.6)} ${r1(scy + 2)}L${scx} ${r1(scy + 5.5)}Z" fill="${p.aMid}"/>`
      return { subjectTransform: `translate(32 ${r1(32 + dy)}) scale(${k}) translate(-32 -32)`, maskCut, back: "", front }
    }

    case "mend": {
      // Diagonal dark cleavage slices the Subject through its heart; two forged crimson staples clamp it back together.
      const maskCut = `<rect x="${r1(hx - 24)}" y="${r1(hy - 1.9)}" width="48" height="3.8" transform="rotate(${cut} ${hx} ${hy})" fill="#000"/>`
      const staple = (ox: number) =>
        `<path d="M${r1(hx + ox - 1.7)} ${r1(hy - 5.4)}H${r1(hx + ox + 1.7)}V${r1(hy)}H${r1(hx + ox - 1.7)}Z" fill="${p.aHi}"/>` +
        `<path d="M${r1(hx + ox - 1.7)} ${r1(hy)}H${r1(hx + ox + 1.7)}V${r1(hy + 5.4)}H${r1(hx + ox - 1.7)}Z" fill="${p.aMid}"/>`
      const front = `<g transform="rotate(${cut} ${hx} ${hy})">${staple(-mendOff)}${staple(mendOff)}</g>`
      return { subjectTransform: "", maskCut, back: "", front }
    }

    case "surge": {
      // Subject scales (0.85) and drives forward (+4.5 right); twin swept crimson thrust-blades bite into its trailing left flank, staying clear of every Ground wall.
      const k = 0.85
      const dx = 4.6
      const slx = r1(32 + (lx - 32) * k + dx)
      const sly = r1(32 + (ly - 32) * k)
      const tipX = clamp(slx + 2.2, 20.5, 31)
      const tailX = clamp(g.walls[0] + 3.2, 12.2, 15)
      const y1 = clamp(sly - 4.8, 21, 30)
      const y2 = clamp(sly + 4.8, 34, 43)
      const maskCut =
        `<path d="M${r1(tipX - 5)} ${r1(y1 - 3.6)}H${r1(tipX + 2)}L${r1(tipX - 1.2)} ${r1(y1 + 3.6)}H${r1(tipX - 5)}Z" fill="#000"/>` +
        `<path d="M${r1(tipX - 5)} ${r1(y2 - 3.4)}H${r1(tipX + 0.8)}L${r1(tipX - 2.2)} ${r1(y2 + 3.4)}H${r1(tipX - 5)}Z" fill="#000"/>`
      const front =
        `<path d="M${r1(tailX)} ${r1(y1 - 2.8)}H${r1(tipX + 1.4)}L${r1(tipX - 0.8)} ${r1(y1 + 0.6)}H${r1(tailX + 3.4)}Z" fill="${p.aHi}"/>` +
        `<path d="M${r1(tailX + 3.4)} ${r1(y1 + 0.6)}H${r1(tipX - 0.8)}L${r1(tipX - 2.4)} ${r1(y1 + 2.8)}H${r1(tailX + 1.4)}Z" fill="${p.aMid}"/>` +
        `<path d="M${r1(tailX + 2.2)} ${r1(y2 - 2.6)}H${r1(tipX)}L${r1(tipX - 1.8)} ${r1(y2 + 0.6)}H${r1(tailX + 5.2)}Z" fill="${p.aHi}"/>` +
        `<path d="M${r1(tailX + 5.2)} ${r1(y2 + 0.6)}H${r1(tipX - 1.8)}L${r1(tipX - 3.4)} ${r1(y2 + 2.8)}H${r1(tailX + 3.4)}Z" fill="${p.aMid}"/>`
      return { subjectTransform: `translate(${r1(32 + dx)} 32) scale(${k}) translate(-32 -32)`, maskCut, back: "", front }
    }

    case "ward": {
      // Subject scales cleanly (0.78) and lifts (-4.2) so its ENTIRE silhouette sits intact inside twin forged crimson bastion jaws (zero amputations!).
      const k = 0.78
      const dy = -4.2
      const sby = r1(32 + (by - 32) * k + dy)
      const keelY = clamp(sby + 8.5, 47.5, 52)
      const slx = r1(32 + (lx - 32) * k)
      const srx = r1(32 + (rx - 32) * k)
      const pinch = g.wardPinch ?? 0
      const jawL = clamp(Math.min(slx - 5.5, 16) + pinch * 0.4, 12.5, 18.5)
      const jawR = clamp(Math.max(srx + 5.5, 48) - pinch * 0.4, 45.5, 51.5)
      const kneeL = r1(jawL + 1.5 + pinch)
      const kneeR = r1(jawR - 1.5 - pinch)
      const jawTop = clamp(Math.min(ly, ry) * k + 32 * (1 - k) + dy - 1, 24, 30)
      // Thin halo mask along the crimson cradle blade ONLY (never fills the lower half!)
      const maskCut =
        `<path d="M${r1(jawL - 1)} ${r1(jawTop - 1.5)}L${r1(jawL + 6)} ${r1(jawTop + 2.5)}L${r1(kneeL + 5.5)} ${r1(keelY - 10.5)}L32 ${r1(keelY - 6.2)}L${r1(kneeR - 5.5)} ${r1(keelY - 10.5)}L${r1(jawR - 6)} ${r1(jawTop + 2.5)}L${r1(jawR + 1)} ${r1(jawTop - 1.5)}L${r1(kneeR + 0.5)} ${r1(keelY - 5)}L32 ${r1(keelY + 2.5)}L${r1(kneeL - 0.5)} ${r1(keelY - 5)}Z" fill="#000"/>`
      const front =
        `<path d="M${r1(jawL)} ${r1(jawTop)}L${r1(jawL + 4.2)} ${r1(jawTop + 3.2)}L${r1(kneeL + 3.7)} ${r1(keelY - 9.5)}L32 ${r1(keelY - 4.2)}V${r1(keelY + 1.2)}L${kneeL} ${r1(keelY - 6.2)}Z" fill="${p.aHi}"/>` +
        `<path d="M${r1(jawR)} ${r1(jawTop)}L${r1(jawR - 4.2)} ${r1(jawTop + 3.2)}L${r1(kneeR - 3.7)} ${r1(keelY - 9.5)}L32 ${r1(keelY - 4.2)}V${r1(keelY + 1.2)}L${kneeR} ${r1(keelY - 6.2)}Z" fill="${p.aMid}"/>`
      return { subjectTransform: `translate(32 ${r1(32 + dy)}) scale(${k}) translate(-32 -32)`, maskCut, back: "", front }
    }

    case "bind": {
      // Subject scales cleanly (0.86); forged crimson clasps grip the outer left & right flank edges cleanly without piercing the interior, bridging directly to the Ground walls.
      const k = 0.86
      const [wL, wR] = g.walls
      const barY = r1(32 + ((ly + ry) / 2 - 32) * k)
      const edgeL = clamp(r1(32 + (lx - 32) * k), 17.5, 28.5)
      const edgeR = clamp(r1(32 + (rx - 32) * k), 35.5, 46.5)
      const maskCut =
        `<path d="M${r1(wL)} ${r1(barY - 4.4)}H${r1(edgeL + 1.8)}V${r1(barY + 4.4)}H${r1(wL)}Z" fill="#000"/>` +
        `<path d="M${r1(edgeR - 1.8)} ${r1(barY - 4.4)}H${r1(wR)}V${r1(barY + 4.4)}H${r1(edgeR - 1.8)}Z" fill="#000"/>`
      const front =
        `<path d="M${r1(wL)} ${r1(barY - 2.1)}H${r1(edgeL - 3.2)}L${r1(edgeL - 1.4)} ${r1(barY - 4)}L${r1(edgeL + 1.2)} ${r1(barY)}H${r1(wL)}Z" fill="${p.aHi}"/>` +
        `<path d="M${r1(wL)} ${r1(barY)}H${r1(edgeL + 1.2)}L${r1(edgeL - 1.4)} ${r1(barY + 4)}L${r1(edgeL - 3.2)} ${r1(barY + 2.1)}H${r1(wL)}Z" fill="${p.aMid}"/>` +
        `<path d="M${r1(wR)} ${r1(barY - 2.1)}H${r1(edgeR + 3.2)}L${r1(edgeR + 1.4)} ${r1(barY - 4)}L${r1(edgeR - 1.2)} ${r1(barY)}H${r1(wR)}Z" fill="${p.aHi}"/>` +
        `<path d="M${r1(wR)} ${r1(barY)}H${r1(edgeR - 1.2)}L${r1(edgeR + 1.4)} ${r1(barY + 4)}L${r1(edgeR + 3.2)} ${r1(barY + 2.1)}H${r1(wR)}Z" fill="${p.aMid}"/>`
      return { subjectTransform: `translate(32 32) scale(${k}) translate(-32 -32)`, maskCut, back: "", front }
    }

    case "sever": {
      // Razor crimson slash cleaves diagonally UR->LL straight through a crisp 6.4u dark furrow, opposing `mend`'s angle.
      const slashDeg = cut > 0 ? 42 : -42
      const maskCut = `<rect x="${r1(hx - 26)}" y="${r1(hy - 3.2)}" width="52" height="6.4" transform="rotate(${slashDeg} ${hx} ${hy})" fill="#000"/>`
      const front =
        `<g transform="rotate(${slashDeg} ${hx} ${hy})">` +
        `<path d="M${r1(hx - 20.5)} ${r1(hy)}L${r1(hx - 14.5)} ${r1(hy - 2.2)}H${r1(hx + 14.5)}L${r1(hx + 20.5)} ${r1(hy)}Z" fill="${p.aHi}"/>` +
        `<path d="M${r1(hx - 20.5)} ${r1(hy)}H${r1(hx + 20.5)}L${r1(hx + 14.5)} ${r1(hy + 2.2)}H${r1(hx - 14.5)}Z" fill="${p.aMid}"/>` +
        `</g>`
      return { subjectTransform: "", maskCut, back: "", front }
    }

    case "seek": {
      // Four razor crimson reticle corners lock onto the scaled Subject + pierced crimson diamond at heart.
      const k = 0.84
      const x0 = clamp(32 - sx * k - 3, 13.5, 19.5)
      const x1 = clamp(32 + sx * k + 3, 44.5, 50.5)
      const y0 = clamp(32 - sy * k - 3, 13.5, 19.5)
      const y1 = clamp(32 + sy * k + 3, 44.5, 50)
      const arm = 7.2
      const th = 2.6
      const shx = r1(32 + (hx - 32) * k)
      const shy = r1(32 + (hy - 32) * k)
      const maskCut = `<path d="M${shx} ${r1(shy - 4.6)}L${r1(shx + 4.6)} ${shy}L${shx} ${r1(shy + 4.6)}L${r1(shx - 4.6)} ${shy}Z" fill="#000"/>`
      const front =
        `<path d="M${r1(x0)} ${r1(y0)}H${r1(x0 + arm)}V${r1(y0 + th)}H${r1(x0 + th)}V${r1(y0 + arm)}H${r1(x0)}Z" fill="${p.aHi}"/>` +
        `<path d="M${r1(x1)} ${r1(y0)}H${r1(x1 - arm)}V${r1(y0 + th)}H${r1(x1 - th)}V${r1(y0 + arm)}H${r1(x1)}Z" fill="${p.aHi}"/>` +
        `<path d="M${r1(x0)} ${r1(y1)}H${r1(x0 + arm)}V${r1(y1 - th)}H${r1(x0 + th)}V${r1(y1 - arm)}H${r1(x0)}Z" fill="${p.aMid}"/>` +
        `<path d="M${r1(x1)} ${r1(y1)}H${r1(x1 - arm)}V${r1(y1 - th)}H${r1(x1 - th)}V${r1(y1 - arm)}H${r1(x1)}Z" fill="${p.aMid}"/>` +
        `<path d="M${shx} ${r1(shy - 3.2)}L${r1(shx + 3.2)} ${shy}L${shx} ${r1(shy + 3.2)}L${r1(shx - 3.2)} ${shy}Z" fill="${p.aHi}"/>`
      return { subjectTransform: `translate(32 32) scale(${k}) translate(-32 -32)`, maskCut, back: "", front }
    }

    case "shift": {
      // Twin opposing forged crimson orbital transfer blades sweep cleanly around the scaled Subject (0.80) inside all 4 Grounds.
      const k = 0.8
      const rad = clamp(Math.max(sx, sy) * k + 3.4, 15.2, 17.4)
      const rIn = rad - 2.8
      const xL = r1(32 - rad)
      const xR = r1(32 + rad)
      const yT = r1(32 - rad)
      const yB = r1(32 + rad)
      const maskCut =
        `<path d="M${r1(32 + rad - 7.5)} ${r1(32 - rad - 1)}H${r1(32 + rad + 2)}V${r1(32 - rad + 8.5)}H${r1(32 + rad - 7.5)}Z" fill="#000"/>` +
        `<path d="M${r1(32 - rad - 2)} ${r1(32 + rad - 8.5)}H${r1(32 - rad + 7.5)}V${r1(32 + rad + 1)}H${r1(32 - rad - 2)}Z" fill="#000"/>`
      const front =
        `<path d="M${r1(32 - rad * 0.62)} ${r1(yT + 2.5)}L${r1(32 - rad * 0.34)} ${r1(yT)}H${r1(32 + rad * 0.62)}L${r1(xR)} ${r1(32 - rad * 0.34)}V${r1(32 - rad * 0.04)}L${r1(xR + 2.1)} ${r1(32 - rad * 0.04)}L${r1(xR - 1.7)} ${r1(32 + 3.6)}L${r1(xR - 5.3)} ${r1(32 - rad * 0.04)}L${r1(xR - 2.9)} ${r1(32 - rad * 0.04)}V${r1(32 - rIn * 0.3)}L${r1(32 + rIn * 0.54)} ${r1(32 - rIn)}H${r1(32 - rIn * 0.34)}Z" fill="${p.aHi}"/>` +
        `<path d="M${r1(32 + rad * 0.62)} ${r1(yB - 2.5)}L${r1(32 + rad * 0.34)} ${r1(yB)}H${r1(32 - rad * 0.62)}L${r1(xL)} ${r1(32 + rad * 0.34)}V${r1(32 + rad * 0.04)}L${r1(xL - 2.1)} ${r1(32 + rad * 0.04)}L${r1(xL + 1.7)} ${r1(32 - 3.6)}L${r1(xL + 5.3)} ${r1(32 + rad * 0.04)}L${r1(xL + 2.9)} ${r1(32 + rad * 0.04)}V${r1(32 + rIn * 0.3)}L${r1(32 - rIn * 0.54)} ${r1(32 + rIn)}H${r1(32 + rIn * 0.34)}Z" fill="${p.aMid}"/>`
      return { subjectTransform: `translate(32 32) scale(${k}) translate(-32 -32)`, maskCut, back: "", front }
    }
  }
}

function renderStateOverlay(ground: GroundPiece, state: QuestState, p: Palette, silhouette: boolean): string {
  if (silhouette) return ""
  switch (state) {
    case "planned":
      return `<path d="${ground.outer}" fill="none" stroke="${p.rimHi}" stroke-width="2" stroke-dasharray="5 3.5" stroke-linejoin="miter"/>`
    case "building":
      return `<path d="${ground.buildingTicks}" fill="none" stroke="${p.rimActive}" stroke-width="2.6" stroke-linejoin="miter"/>`
    case "judge":
      // High-contrast forged silver trial rim + four arterial-crimson cardinal trial notches biting inward (echoes Blood Atlas Judge node)
      return (
        `<path d="${ground.outer}" fill="none" stroke="${p.rimHi}" stroke-width="2.4" stroke-linejoin="miter"/>` +
        `<path d="${ground.judgeNotches}" fill="${p.rimActive}"/>`
      )
    case "live":
      return `<path d="${ground.outer}" fill="none" stroke="${p.rimActive}" stroke-width="2.4" stroke-linejoin="miter"/>`
  }
}

function renderFacets(facets: readonly Facet[], p: Palette): string {
  let out = ""
  for (let i = 0; i < facets.length; i++) {
    const f = facets[i]!
    const rule = f.rule ? ` fill-rule="${f.rule}"` : ""
    out += `<path d="${f.d}" fill="${p[f.t]}"${rule}/>`
  }
  return out
}

/**
 * Render a standalone solo Subject SVG (no Ground, no Act).
 */
export function subjectSvg(subject: SubjectId, options: SigilOptions = {}): string {
  const theme = options.theme ?? "dark"
  const p = theme === "silhouette" ? SILHOUETTE_PALETTE : PALETTES[theme].building
  const sz = options.size ? ` width="${options.size}" height="${options.size}"` : ""
  const title = options.title ? `<title>${options.title}</title>` : ""
  const sub = SUBJECTS[subject]
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"${sz}>${title}${renderFacets(sub.facets, p)}</svg>`
}

/**
 * Pure function: (subject, act, ground, state) -> compact, fast SVG markup.
 */
export function questSigil(
  subject: SubjectId,
  act: ActId,
  ground: GroundId,
  state: QuestState = "building",
  options: SigilOptions = {},
): string {
  const theme = options.theme ?? "dark"
  const isSil = theme === "silhouette"
  const p = isSil ? SILHOUETTE_PALETTE : PALETTES[theme][state]
  const g = GROUNDS[ground]
  const sub = SUBJECTS[subject]
  const actBuilt = buildAct(act, sub.sockets, g, p)

  const sz = options.size ? ` width="${options.size}" height="${options.size}"` : ""
  const title = options.title ? `<title>${options.title}</title>` : ""

  let groundSvg = ""
  if (!isSil) {
    if (state === "planned") {
      groundSvg = `<path d="${g.inner}" fill="${p.plate}"/>`
    } else {
      const fillPlate = state === "live" ? p.plateLive : p.plate
      groundSvg =
        `<path d="${g.outer}" fill="${p.plate}"/>` +
        `<path d="${g.bevelHi}" fill="${p.rimHi}"/>` +
        `<path d="${g.bevelLo}" fill="${p.rimLo}"/>` +
        `<path d="${g.inner}" fill="${fillPlate}"/>`
    }
  }

  const maskId = `${options.idPrefix ?? "qm"}-${subject}-${act}-${ground}`
  const defs = actBuilt.maskCut
    ? `<defs><mask id="${maskId}" maskUnits="userSpaceOnUse"><rect width="64" height="64" fill="#fff"/>${actBuilt.maskCut}</mask></defs>`
    : ""
  const maskAttr = actBuilt.maskCut ? ` mask="url(#${maskId})"` : ""
  const subTx = actBuilt.subjectTransform ? ` transform="${actBuilt.subjectTransform}"` : ""

  const [seatX, seatY] = g.seat
  const needSeat = !isSil && (seatX !== 32 || seatY !== 32 || g.scale !== 1)
  const seatOpen = needSeat
    ? `<g transform="translate(${seatX} ${seatY}) scale(${g.scale}) translate(-32 -32)">`
    : ""
  const seatClose = needSeat ? "</g>" : ""

  const subjectGroup = `<g${maskAttr}><g${subTx}>${renderFacets(sub.facets, p)}</g></g>`
  const stateSvg = renderStateOverlay(g, state, p, isSil)

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"${sz}>` +
    title + defs + groundSvg + seatOpen + actBuilt.back + subjectGroup + actBuilt.front + seatClose + stateSvg +
    `</svg>`
  )
}

export const SUBJECT_IDS = Object.keys(SUBJECTS) as readonly SubjectId[]
export const ACT_IDS: readonly ActId[] = ["forge", "mend", "surge", "ward", "bind", "sever", "seek", "shift"]
export const GROUND_IDS = Object.keys(GROUNDS) as readonly GroundId[]
export const STATE_IDS: readonly QuestState[] = ["planned", "building", "judge", "live"]
