/**
 * 48 hand-forged Quest Subjects on a 64x64 grid (expanded mass inside 12..52, 3-6 faceted paths each).
 * Hard upper-left light (-45 deg), zero gradients, zero tiny drops, dark forged Ichor character.
 * Each subject declares its structural `form` and `sockets` so Acts physically transform it rather than stamping a badge.
 */

export type SubjectId =
  // Round 1 (16, upgraded to larger scale + Ichor world character)
  | "map" | "voice" | "key" | "lens"
  | "scroll" | "gate" | "bell" | "mirror"
  | "crown" | "anvil" | "slate" | "eye"
  | "chain" | "vault" | "hourglass" | "blade"
  // Round 2a: 13 subjects missed by the 32 real quests
  | "server" | "mask" | "chronicle" | "banner"
  | "wheel" | "quill" | "tray" | "canvas"
  | "thread" | "dial" | "crucible" | "tally" | "seal"
  // Round 2b: 19 subjects completing 48 across all 15 software & life fields
  | "grid" | "window" | "book" | "tag"
  | "chime" | "prism" | "film" | "lock"
  | "wall" | "beacon" | "anchor" | "bolt"
  | "wing" | "bridge" | "dock" | "scale"
  | "hand" | "coin" | "heart"

export type SubjectForm = "flat" | "standing" | "round" | "open" | "long"

export type Tone = "hi" | "mid" | "lo" | "void" | "aHi" | "aMid" | "aLo"

export interface Facet {
  d: string
  t: Tone
  rule?: "evenodd"
}

export interface SubjectSockets {
  /** Optical mass center for mend, sever, seek, wake. */
  heart: readonly [number, number]
  /** Top crest where forge/wake/split meet the subject. */
  crown: readonly [number, number]
  /** Left outer silhouette edge for surge, bind, ward, merge. */
  flankL: readonly [number, number]
  /** Right outer silhouette edge for bind, ward, merge. */
  flankR: readonly [number, number]
  /** Bottom keel anchor where ward cradles standing/flat/long forms. */
  base: readonly [number, number]
  /** Tight half-extents [rx, ry] of the subject mass. */
  span: readonly [number, number]
  /** Preferred break angle in degrees for mend (perpendicular to subject grain). */
  cutAngle?: number
  /** Optional bespoke red-metal growing piece for `forge` (when a specific missing part beats the form default). */
  forgePart?: readonly [string, string]
}

export interface SubjectPiece<Id extends string = SubjectId> {
  id: Id
  form: SubjectForm
  facets: readonly Facet[]
  sockets: SubjectSockets
}

export const SUBJECTS: Record<SubjectId, SubjectPiece> = {
  // ── ROUND 1 (16, expanded to 12..52 + dark forged Ichor character) ──────────
  map: {
    id: "map",
    form: "flat",
    facets: [
      { d: "M13 19L25.5 13.5V45.5L13 51Z", t: "hi" },
      { d: "M25.5 13.5L38.5 19V51L25.5 45.5Z", t: "lo" },
      { d: "M38.5 19L51 13.5V45.5L38.5 51Z", t: "mid" },
      { d: "M32 25.5L36.5 32L32 38.5L27.5 32Z", t: "void" },
    ],
    sockets: {
      heart: [32, 32], crown: [32, 16], flankL: [13, 34], flankR: [51, 30], base: [32, 48.5], span: [19, 18.5], cutAngle: -34,
      forgePart: ["M38.5 19L51 13.5V31L38.5 34Z", "M44 16.5L51 13.5V31L44 32.5Z"],
    },
  },
  voice: {
    id: "voice",
    form: "open",
    facets: [
      { d: "M12 26H20L34 14V32H12Z", t: "hi" },
      { d: "M12 32H34V50L20 38H12Z", t: "mid" },
      { d: "M38 21.5L45 28V36L38 42.5L35.5 39.5L40.5 34.5V29.5L35.5 24.5Z", t: "hi" },
      { d: "M44.5 15.5L52.5 24V40L44.5 48.5L42 45.5L48 38.5V25.5L42 18.5Z", t: "mid" },
    ],
    sockets: {
      heart: [26, 32], crown: [33, 14.5], flankL: [12, 32], flankR: [52, 32], base: [33, 49.5], span: [20, 17.5], cutAngle: -32,
      forgePart: ["M44.5 15.5L52.5 24V32H48V25.5L42 18.5Z", "M48 32H52.5V40L44.5 48.5L42 45.5L48 38.5Z"],
    },
  },
  key: {
    id: "key",
    form: "long",
    facets: [
      { d: "M32 11L18.5 22L27.5 31.5V50L32 53V11Z", t: "hi" },
      { d: "M32 11L45.5 22L36.5 31.5V50L32 53V11Z", t: "mid" },
      { d: "M32 16.5L38 22L32 27.5L26 22Z", t: "void" },
      { d: "M36.5 35H49L46 40H36.5Z", t: "hi" },
      { d: "M36.5 43H45.5L42.5 48H36.5Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 35], crown: [32, 11], flankL: [27.5, 34], flankR: [36.5, 34], base: [32, 53], span: [16, 21], cutAngle: -28,
      forgePart: ["M36.5 35H49L46 40H36.5Z", "M36.5 43H45.5L42.5 48H36.5Z"],
    },
  },
  lens: {
    // Forged blood-glass oculus loupe with sighting teeth & dagger-hilt handle
    id: "lens",
    form: "round",
    facets: [
      { d: "M22 13H34L42 21L36 24.5L31.5 20H24.5L20 24.5V31.5L24.5 36L22 42L14 34V21Z", t: "hi" },
      { d: "M42 21V34L34 42H22L24.5 36H31.5L36 31.5V24.5Z", t: "mid" },
      { d: "M28 11L30.5 13H25.5ZM11.5 27.5L14 25V30Z", t: "hi" },
      { d: "M39 35.5L51.5 48L49 50.5L36.5 38Z", t: "hi" },
      { d: "M36.5 38L49 50.5L46.5 53L34 40.5Z", t: "lo" },
    ],
    sockets: {
      heart: [28, 28], crown: [28, 12], flankL: [14, 28], flankR: [42, 31], base: [33, 47], span: [18.5, 19.5], cutAngle: -45,
      forgePart: ["M28 13H34L42 21L36 24.5L31.5 20H28Z", "M42 21V28H36V24.5Z"],
    },
  },
  scroll: {
    // Forged wax-bound decree: spiked iron scroll-rods top & bottom, tapered vellum, engraved rune-cuts
    id: "scroll",
    form: "flat",
    facets: [
      { d: "M15 13H49L53 17L49 21H15L11 17Z", t: "hi" },
      { d: "M19 21H32V43H19L21.5 32Z", t: "mid" },
      { d: "M32 21H45L42.5 32L45 43H32Z", t: "lo" },
      { d: "M24.5 26H39.5V29.5H24.5ZM24.5 34H36.5V37.5H24.5Z", t: "void" },
      { d: "M15 43H49L53 47L49 51H15L11 47Z", t: "mid" },
      { d: "M15 43H32V51H15L11 47Z", t: "hi" },
    ],
    sockets: {
      heart: [32, 32], crown: [32, 13], flankL: [20, 32], flankR: [44, 32], base: [32, 51], span: [20, 19], cutAngle: -32,
      forgePart: ["M32 13H49L53 17H32Z", "M32 17H53L49 21H32Z"],
    },
  },
  gate: {
    // Spiked gothic citadel archway with horned keystone
    id: "gate",
    form: "open",
    facets: [
      { d: "M32 11L14 23V51H24.5V31.5L32 25.5Z", t: "hi" },
      { d: "M32 11L50 23V51H39.5V31.5L32 25.5Z", t: "mid" },
      { d: "M39.5 31.5L32 25.5V30L36.5 33.5V51H39.5Z", t: "lo" },
      { d: "M12 46H25V51H12ZM39 46H52V51H39Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 22], crown: [32, 11], flankL: [14, 34], flankR: [50, 34], base: [32, 51], span: [20, 20], cutAngle: -22,
      forgePart: ["M32 11L22 18V24L32 18.5Z", "M32 11L42 18V24L32 18.5Z"],
    },
  },
  bell: {
    // Heavy horned iron war-bell with spear-point clapper
    id: "bell",
    form: "standing",
    facets: [
      { d: "M32 11L27.5 15V18.5L18.5 23L16 37L12.5 42.5V45.5H32V11Z", t: "hi" },
      { d: "M32 11L36.5 15V18.5L45.5 23L48 37L51.5 42.5V45.5H32V11Z", t: "mid" },
      { d: "M32 18.5L40.5 23.5L43 37L46 42.5H32Z", t: "lo" },
      { d: "M32 45.5L26.5 49.5L32 53.5V45.5Z", t: "hi" },
      { d: "M32 45.5L37.5 49.5L32 53.5V45.5Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 32], crown: [32, 11], flankL: [16, 35], flankR: [48, 35], base: [32, 53.5], span: [19.5, 21], cutAngle: -32,
      forgePart: ["M32 11L27.5 15V19H32Z", "M32 11L36.5 15V19H32Z"],
    },
  },
  mirror: {
    // Forged obsidian scrying blood-glass: gothic horned arch frame, dark glass, twin razor light-shards, horned altar base
    id: "mirror",
    form: "standing",
    facets: [
      { d: "M32 11L22 17L17.5 13.5L19 22V38L26.5 44.5H32V11Z", t: "hi" },
      { d: "M32 11L42 17L46.5 13.5L45 22V38L37.5 44.5H32V11Z", t: "mid" },
      { d: "M32 16.5L23.5 22V36L29 40.5H35L40.5 36V22Z", t: "void" },
      { d: "M25.5 29.5L35 20L37.5 22.5L28 32ZM28.5 36.5L37 28L39 30L30.5 38.5Z", t: "hi" },
      { d: "M28.5 44.5H35.5V47.5L44 52.5H20L28.5 47.5Z", t: "mid" },
      { d: "M28.5 44.5H32V52.5H20L28.5 47.5Z", t: "hi" },
    ],
    sockets: {
      heart: [32, 29], crown: [32, 11], flankL: [19, 29], flankR: [45, 29], base: [32, 52.5], span: [15, 20.5], cutAngle: -34,
      forgePart: ["M32 11L24 16L32 21Z", "M32 11L40 16L32 21Z"],
    },
  },
  crown: {
    // Razor 3-spire iron sovereign crown with horned outer prongs
    id: "crown",
    form: "standing",
    facets: [
      { d: "M12 20L22.5 30.5L32 14V47H16.5Z", t: "hi" },
      { d: "M52 20L41.5 30.5L32 14V47H47.5Z", t: "mid" },
      { d: "M16.5 39.5H47.5V42.5H16.5Z", t: "void" },
      { d: "M32 42.5H47.5L46.5 47H32Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 34], crown: [32, 14], flankL: [14, 33], flankR: [50, 33], base: [32, 47], span: [20, 16.5], cutAngle: -28,
      forgePart: ["M32 14L26.5 24.5L32 28.5Z", "M32 14L37.5 24.5L32 28.5Z"],
    },
  },
  anvil: {
    // Horned ritual forge-anvil: spear-pointed horn, notched hardy-hole, steep concave waist, horned altar feet
    id: "anvil",
    form: "standing",
    facets: [
      { d: "M11 23L22.5 18.5H51V27.5H22.5Z", t: "hi" },
      { d: "M38 18.5H43V22H38Z", t: "void" },
      { d: "M22.5 27.5H47L42 38.5H26Z", t: "mid" },
      { d: "M34 27.5H47L42 38.5H34Z", t: "lo" },
      { d: "M23 38.5H34V48H17.5L21 43Z", t: "mid" },
      { d: "M34 38.5H45L49 48H34Z", t: "lo" },
    ],
    sockets: {
      heart: [33, 31], crown: [34, 18.5], flankL: [13, 24], flankR: [51, 24], base: [33, 48], span: [20, 15], cutAngle: -30,
      forgePart: ["M11 23L22.5 18.5V27.5Z", "M22.5 18.5H31V24H22.5Z"],
    },
  },
  slate: {
    // Forged obsidian scrying-slate (phone): chamfered blade corners, recessed glass, diagonal glint, steel bar
    id: "slate",
    form: "flat",
    facets: [
      { d: "M22 12H32V52H22L18.5 48.5V15.5Z", t: "hi" },
      { d: "M32 12H42L45.5 15.5V48.5L42 52H32Z", t: "mid" },
      { d: "M23 17H41V43H23Z", t: "void" },
      { d: "M23 17H36L23 32Z", t: "lo" },
      { d: "M27 46H37V49H27Z", t: "hi" },
    ],
    sockets: {
      heart: [32, 31], crown: [32, 12], flankL: [18.5, 32], flankR: [45.5, 32], base: [32, 52], span: [14, 20], cutAngle: -34,
      forgePart: ["M32 12H42L45.5 15.5V25H41V17H32Z", "M41 17H45.5V25H41Z"],
    },
  },
  eye: {
    // Razor winged heraldic eye with vertical slit diamond iris
    id: "eye",
    form: "round",
    facets: [
      { d: "M11 32L22 19.5H42L53 32H44L38.5 25H25.5L20 32Z", t: "hi" },
      { d: "M11 32H20L25.5 39H38.5L44 32H53L42 44.5H22Z", t: "mid" },
      { d: "M19 32L25.5 25H38.5L45 32L38.5 39H25.5Z", t: "void" },
      { d: "M32 24.5L26.5 32L32 39.5V24.5Z", t: "hi" },
      { d: "M32 24.5L37.5 32L32 39.5V24.5Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 32], crown: [32, 19.5], flankL: [11, 32], flankR: [53, 32], base: [32, 44.5], span: [21, 13], cutAngle: -28,
      forgePart: ["M32 24.5L26.5 32L32 39.5V24.5Z", "M32 24.5L37.5 32L32 39.5V24.5Z"],
    },
  },
  chain: {
    // Two heavy beveled iron shackle-links interlocked at 45 deg
    id: "chain",
    form: "open",
    facets: [
      { d: "M40 12L52 24L36 40L24 28ZM40 20.5L32.5 28L36 31.5L43.5 24Z", t: "hi", rule: "evenodd" },
      { d: "M28 24L40 36L24 52L12 40ZM28 32.5L20.5 40L24 43.5L31.5 36Z", t: "mid", rule: "evenodd" },
      { d: "M27.5 24.5L33 30L30 33L24.5 27.5Z", t: "void" },
      { d: "M34 34L39.5 39.5L36.5 42.5L31 37Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 32], crown: [40, 12], flankL: [20, 32], flankR: [44, 32], base: [24, 52], span: [20, 20], cutAngle: 45,
    },
  },
  vault: {
    // Bound iron reliquary coffer: gabled cathedral lid, heavy strapping, pierced diamond blood-lock
    id: "vault",
    form: "standing",
    facets: [
      { d: "M19 16H32V29H13.5V21.5Z", t: "hi" },
      { d: "M32 16H45L50.5 21.5V29H32Z", t: "mid" },
      { d: "M13.5 32.5H32V48.5H17L13.5 45Z", t: "mid" },
      { d: "M32 32.5H50.5V45L47 48.5H32Z", t: "lo" },
      { d: "M32 25.5L38 31.5L32 38L26 31.5Z", t: "hi" },
      { d: "M32 29L34.5 31.5L32 34.5L29.5 31.5Z", t: "void" },
    ],
    sockets: {
      heart: [32, 32], crown: [32, 16], flankL: [13.5, 32], flankR: [50.5, 32], base: [32, 48.5], span: [18.5, 16.5], cutAngle: -32,
      forgePart: ["M32 25.5L26 31.5L32 38V25.5Z", "M32 25.5L38 31.5L32 38V25.5Z"],
    },
  },
  hourglass: {
    // Spiked iron sandglass with horned end-plates
    id: "hourglass",
    form: "long",
    facets: [
      { d: "M15 12H49L51.5 14.5L49 17.5H15L12.5 14.5Z", t: "hi" },
      { d: "M15 46.5H49L51.5 49.5L49 52H15L12.5 49.5Z", t: "lo" },
      { d: "M18.5 17.5H32V32L18.5 46.5H32V32Z", t: "hi" },
      { d: "M32 17.5H45.5L32 32L45.5 46.5H32Z", t: "mid" },
      { d: "M24.5 20H39.5L35 25.5H29ZM24.5 44L32 36.5L39.5 44H35L32 40.5L29 44Z", t: "void" },
    ],
    sockets: {
      heart: [32, 32], crown: [32, 12], flankL: [24, 32], flankR: [40, 32], base: [32, 52], span: [18, 20], cutAngle: -32,
    },
  },
  blade: {
    // Forged double-edged trial sword with flared horned crossguard & diamond pommel
    id: "blade",
    form: "long",
    facets: [
      { d: "M32 10L26.5 19L27.5 36.5H32V10Z", t: "hi" },
      { d: "M32 10L37.5 19L36.5 36.5H32V10Z", t: "mid" },
      { d: "M16 35L21 36.5H32V41H20Z", t: "hi" },
      { d: "M48 35L43 36.5H32V41H44Z", t: "lo" },
      { d: "M29 41H35V47.5L32 53L29 47.5Z", t: "mid" },
    ],
    sockets: {
      heart: [32, 28], crown: [32, 10], flankL: [26.5, 29], flankR: [37.5, 29], base: [32, 53], span: [16, 21.5], cutAngle: -30,
      forgePart: ["M32 10L26.5 19L27 25H32V10Z", "M32 10L37.5 19L37 25H32V10Z"],
    },
  },

  // ── ROUND 2a: 13 REAL-QUEST SUBJECTS ────────────────────────────────────────
  server: {
    // Three-tier armored monolith rack with recessed dark vent slits
    id: "server",
    form: "standing",
    facets: [
      { d: "M16 14H32V24H14V16.5Z", t: "hi" },
      { d: "M32 14H48L50 16.5V24H32Z", t: "mid" },
      { d: "M14 27H32V37H14Z", t: "hi" },
      { d: "M32 27H50V37H32Z", t: "lo" },
      { d: "M14 40H32V50H16L14 47.5Z", t: "mid" },
      { d: "M32 40H50V47.5L48 50H32Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 32], crown: [32, 14], flankL: [14, 32], flankR: [50, 32], base: [32, 50], span: [18, 18], cutAngle: -30,
      forgePart: ["M16 14H32V24H14V16.5Z", "M32 14H48L50 16.5V24H32Z"],
    },
  },
  mask: {
    // Forged gothic iron visor-mask (avatar / persona)
    id: "mask",
    form: "round",
    facets: [
      { d: "M32 12L17 17.5L15 33L23 46.5L32 52V12Z", t: "hi" },
      { d: "M32 12L47 17.5L49 33L41 46.5L32 52V12Z", t: "mid" },
      { d: "M19.5 27L29 29.5L26 34.5L20 31.5ZM44.5 27L35 29.5L38 34.5L44 31.5Z", t: "void" },
      { d: "M29 40L32 37.5L35 40L32 44.5Z", t: "void" },
    ],
    sockets: {
      heart: [32, 33], crown: [32, 12], flankL: [15.5, 32], flankR: [48.5, 32], base: [32, 52], span: [17, 20], cutAngle: -34,
      forgePart: ["M32 12L21 16L32 22Z", "M32 12L43 16L32 22Z"],
    },
  },
  chronicle: {
    // Three upright forged archive tomes — two tall vertical spines + one leaning right (distinct from horizontal `server`!)
    id: "chronicle",
    form: "standing",
    facets: [
      { d: "M12 13H22.5V51H12Z", t: "hi" },
      { d: "M14.5 18H20V22H14.5ZM14.5 42H20V46H14.5Z", t: "void" },
      { d: "M25.5 18H35.5V51H25.5Z", t: "mid" },
      { d: "M28 23H33V27H28Z", t: "void" },
      { d: "M37.5 19L46.5 16L53 49L44 51Z", t: "hi" },
      { d: "M42 17.5L46.5 16L53 49L48.5 50Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 34], crown: [32, 14], flankL: [12, 33], flankR: [51, 33], base: [32, 51], span: [20, 19], cutAngle: -32,
    },
  },
  banner: {
    // Swallowtail forged heraldic war-standard on horned iron bar (logo / brand)
    id: "banner",
    form: "flat",
    facets: [
      { d: "M12 13H52L49 17.5H15Z", t: "hi" },
      { d: "M17 17.5H32V42L17 52Z", t: "hi" },
      { d: "M32 17.5H47V52L32 42Z", t: "mid" },
      { d: "M32 23.5L38 30.5L32 37.5L26 30.5Z", t: "void" },
    ],
    sockets: {
      heart: [32, 30.5], crown: [32, 13], flankL: [17, 32], flankR: [47, 32], base: [32, 46], span: [19, 19.5], cutAngle: -32,
      forgePart: ["M32 23.5L26 30.5L32 37.5V23.5Z", "M32 23.5L38 30.5L32 37.5V23.5Z"],
    },
  },
  wheel: {
    // Eight-tooth forged iron gear-wheel with diamond axle (rounds / cycles)
    id: "wheel",
    form: "round",
    facets: [
      { d: "M28.5 11H35.5L36.5 16.5L41 18.5L46 15.5L49 18.5L46 23.5L47.5 28L53 29V35L47.5 36L46 40.5L49 45.5L46 48.5L41 45.5L36.5 47.5L35.5 53H28.5L27.5 47.5L23 45.5L18 48.5L15 45.5L18 40.5L16.5 36L11 35V29L16.5 28L18 23.5L15 18.5L18 15.5L23 18.5L27.5 16.5Z", t: "hi" },
      { d: "M32 11H35.5L36.5 16.5L41 18.5L46 15.5L49 18.5L46 23.5L47.5 28L53 29V35L47.5 36L46 40.5L49 45.5L46 48.5L41 45.5L36.5 47.5L35.5 53H32Z", t: "mid" },
      { d: "M32 23.5L40.5 32L32 40.5L23.5 32Z", t: "void" },
    ],
    sockets: {
      heart: [32, 32], crown: [32, 11], flankL: [11, 32], flankR: [53, 32], base: [32, 53], span: [21, 21], cutAngle: -40,
    },
  },
  quill: {
    // Razor forged steel-feather quill angled NE->SW with twin plume notches & sharp nib (writing / questions)
    id: "quill",
    form: "long",
    facets: [
      { d: "M51 11C40 12 27 20 19 35L13 52L23 42L45 20Z", t: "hi" },
      { d: "M51 11L45 20L23 42L13 52L29 44C43 36 50 24 51 11Z", t: "mid" },
      { d: "M29 24L35 18L35 25ZM38 31L43 26L38 36ZM22 33L27 28L27 34Z", t: "void" },
      { d: "M13 52L21 43L23.5 45.5Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 32], crown: [48, 14], flankL: [20, 35], flankR: [44, 29], base: [15, 50], span: [19, 20.5], cutAngle: 45,
      forgePart: ["M13 52L22 41L24.5 43.5Z", "M13 52L24.5 43.5L26 45Z"],
    },
  },
  tray: {
    // Heavy beveled iron inbox-basin with flared side horns & central offering notch
    id: "tray",
    form: "standing",
    facets: [
      { d: "M12 29L18 17H24L20.5 29H26L29.5 34.5H34.5L38 29H43.5L40 17H46L52 29V48H12Z", t: "hi" },
      { d: "M32 34.5H34.5L38 29H43.5L40 17H46L52 29V48H32Z", t: "mid" },
      { d: "M18 39H46V43.5H18Z", t: "lo" },
      { d: "M32 14L37.5 21H34V27H30V21H26.5Z", t: "hi" },
    ],
    sockets: {
      heart: [32, 35], crown: [32, 14], flankL: [12, 36], flankR: [52, 36], base: [32, 48], span: [20, 17], cutAngle: -28,
      forgePart: ["M32 14L26.5 21H30V27H32Z", "M32 14L37.5 21H34V27H32Z"],
    },
  },
  canvas: {
    // Framed forged easel-plate on short legs with bold diagonal brush-slash across its face
    id: "canvas",
    form: "flat",
    facets: [
      { d: "M13 15H51V42H13Z", t: "hi" },
      { d: "M32 15H51V42H32Z", t: "mid" },
      { d: "M18 20H46V37H18Z", t: "void" },
      { d: "M21 34L35 22L43 26L28 35Z", t: "hi" },
      { d: "M21 42H26L22.5 51H17.5ZM38 42H43L46.5 51H41.5Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 28.5], crown: [32, 15], flankL: [13, 29], flankR: [51, 29], base: [32, 51], span: [19, 18], cutAngle: -32,
      forgePart: ["M21 34L35 22L38 24.5L24.5 34.5Z", "M35 22L43 26L28 35L24.5 34.5Z"],
    },
  },
  thread: {
    // Twin offset angular speech-shards with sharp tail fangs (chat / replies)
    id: "thread",
    form: "open",
    facets: [
      { d: "M12 14H41V32H23L15 38.5V32H12Z", t: "hi" },
      { d: "M17 20H35V23.5H17Z", t: "void" },
      { d: "M23 29H52V47H49V53.5L41 47H23Z", t: "mid" },
      { d: "M29 35.5H46V39H29Z", t: "void" },
    ],
    sockets: {
      heart: [32, 32], crown: [27, 14], flankL: [12, 24], flankR: [52, 39], base: [37, 52], span: [20, 19.5], cutAngle: -32,
    },
  },
  dial: {
    // Forged iron selector-wheel with sharp upper-right pointer fang & notched rim
    id: "dial",
    form: "round",
    facets: [
      { d: "M24 14H40L50 24V40L40 50H24L14 40V24Z", t: "mid" },
      { d: "M24 14H40L45 19L32 32L19 45L14 40V24Z", t: "hi" },
      { d: "M27 20H37L44 27V37L37 44H27L20 37V27Z", t: "void" },
      { d: "M32 25L39 32L32 39L25 32Z", t: "mid" },
      { d: "M32 30L46 16L48 18L34 32Z", t: "hi" },
    ],
    sockets: {
      heart: [32, 32], crown: [32, 14], flankL: [14, 32], flankR: [50, 32], base: [32, 50], span: [18, 18], cutAngle: -40,
      forgePart: ["M32 30L46 16L48 18L34 32Z", "M32 25L39 32L32 39L25 32Z"],
    },
  },
  crucible: {
    // Heavy twin-horned iron smelting cauldron / trial vessel with side lugs & glowing furnace slit
    id: "crucible",
    form: "standing",
    facets: [
      { d: "M11 19H53L50 25H14ZM11 25H15L11 32Z", t: "hi" },
      { d: "M53 25H49L53 32Z", t: "mid" },
      { d: "M16 25H32V49L21 46L16 34Z", t: "hi" },
      { d: "M32 25H48V34L43 46L32 49Z", t: "mid" },
      { d: "M32 30L37.5 36.5L32 43L26.5 36.5Z", t: "void" },
      { d: "M20 49H44L47 52.5H17Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 36.5], crown: [32, 19], flankL: [15, 31], flankR: [49, 31], base: [32, 52.5], span: [21, 17], cutAngle: -30,
      forgePart: ["M32 11.5L26 19H32Z", "M32 11.5L38 19H32Z"],
    },
  },
  tally: {
    // Carved iron oath-tablet with 3 bold tally bars & left check-notches (to-do / checklist)
    id: "tally",
    form: "flat",
    facets: [
      { d: "M16 12H32V52H16L13.5 49.5V14.5Z", t: "hi" },
      { d: "M32 12H48L50.5 14.5V49.5L48 52H32Z", t: "mid" },
      { d: "M20 20H25V25H20ZM28 20.5H45V24.5H28Z", t: "void" },
      { d: "M20 29.5H25V34.5H20ZM28 30H45V34H28Z", t: "void" },
      { d: "M20 39H25V44H20ZM28 39.5H41V43.5H28Z", t: "void" },
    ],
    sockets: {
      heart: [32, 32], crown: [32, 12], flankL: [13.5, 32], flankR: [50.5, 32], base: [32, 52], span: [18.5, 20], cutAngle: -34,
    },
  },
  seal: {
    // Forged octagonal signet stamp with twin notched ribbon tails (standing on tails -> ward cradles underneath!)
    id: "seal",
    form: "standing",
    facets: [
      { d: "M24 12H40L48 20V32L40 40H24L16 32V20Z", t: "hi" },
      { d: "M32 12H40L48 20V32L40 40H32Z", t: "mid" },
      { d: "M32 19L39 26L32 33L25 26Z", t: "void" },
      { d: "M21 38H30V53L25.5 48.5L21 53Z", t: "mid" },
      { d: "M34 38H43V53L38.5 48.5L34 53Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 26], crown: [32, 12], flankL: [16, 26], flankR: [48, 26], base: [32, 52], span: [16, 20.5], cutAngle: -36,
      forgePart: ["M32 19L25 26L32 33V19Z", "M32 19L39 26L32 33V19Z"],
    },
  },

  // ── ROUND 2b: 19 MORE SUBJECTS (TOTAL = 48 ACROSS ALL 15 FIELDS) ───────────
  grid: {
    id: "grid",
    form: "flat",
    facets: [
      { d: "M15 13H29.5V29.5H13V15Z", t: "hi" },
      { d: "M34.5 13H49L51 15V29.5H34.5Z", t: "mid" },
      { d: "M13 34.5H29.5V51H15L13 49Z", t: "mid" },
      { d: "M34.5 34.5H51V49L49 51H34.5Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 32], crown: [32, 13], flankL: [13, 32], flankR: [51, 32], base: [32, 51], span: [19, 19], cutAngle: -35,
      forgePart: ["M34.5 13H49L51 15V29.5H34.5Z", "M42 13H49L51 15V29.5H42Z"],
    },
  },
  window: {
    id: "window",
    form: "flat",
    facets: [
      { d: "M13 14H51V22H13Z", t: "hi" },
      { d: "M13 22H32V50H13Z", t: "mid" },
      { d: "M32 22H51V50H32Z", t: "lo" },
      { d: "M17.5 26H27V45.5H17.5ZM31 26H46.5V45.5H31Z", t: "void" },
    ],
    sockets: {
      heart: [32, 32], crown: [32, 14], flankL: [13, 32], flankR: [51, 32], base: [32, 50], span: [19, 18], cutAngle: -32,
    },
  },
  book: {
    // Heavy clasped iron codex with unmistakable deep stepped lower page-channel silhouette
    id: "book",
    form: "flat",
    facets: [
      { d: "M14 12H23V52H18L14 48Z", t: "lo" },
      { d: "M23 12H49L51 14V43H23Z", t: "hi" },
      { d: "M36 12H49L51 14V43H36Z", t: "mid" },
      { d: "M23 47H50V52H23Z", t: "mid" },
      { d: "M23 43H49V47H23Z", t: "void" },
      { d: "M37 22L42.5 27.5L37 33L31.5 27.5Z", t: "void" },
    ],
    sockets: {
      heart: [34, 30], crown: [32, 12], flankL: [14, 32], flankR: [50, 32], base: [32, 52], span: [18.5, 20], cutAngle: -32,
    },
  },
  tag: {
    id: "tag",
    form: "flat",
    facets: [
      { d: "M14 14H32L51 33L33 51L14 32Z", t: "hi" },
      { d: "M32 14L51 33L33 51L23 41L41 23Z", t: "mid" },
      { d: "M22 20L26 24L22 28L18 24Z", t: "void" },
    ],
    sockets: {
      heart: [32, 32], crown: [23, 14], flankL: [14, 24], flankR: [48, 33], base: [33, 51], span: [18.5, 18.5], cutAngle: 45,
    },
  },
  chime: {
    // Forged angular war-note (beveled diamond note-head + sturdy stem + razor blade-flag): 100% recognized as sound/tone at 20 px
    id: "chime",
    form: "long",
    facets: [
      { d: "M27 12H33V42H27Z", t: "hi" },
      { d: "M33 12L50 18V27L33 22Z", t: "hi" },
      { d: "M33 17L50 22V27L33 22Z", t: "mid" },
      { d: "M24 35L33 41.5L24 51L14 44.5Z", t: "hi" },
      { d: "M24 35L33 41.5L24 51V35Z", t: "mid" },
    ],
    sockets: {
      heart: [29, 34], crown: [30, 12], flankL: [15, 42], flankR: [49, 22], base: [24, 51], span: [18, 19.5], cutAngle: -30,
      forgePart: ["M33 12L50 18V22.5L33 17Z", "M33 17L50 22.5V27L33 22Z"],
    },
  },
  prism: {
    // Iconic refracting crystal prism: incoming left beam -> central faceted triangle -> 3 diverging right spectrum rays
    id: "prism",
    form: "standing",
    facets: [
      { d: "M11 33L22 29.5V34L11 37Z", t: "hi" },
      { d: "M30 14L17 47H30V14Z", t: "hi" },
      { d: "M30 14L43 47H30V14Z", t: "mid" },
      { d: "M37.5 27L53 19V24L39 30.5Z", t: "hi" },
      { d: "M40 33L53 31V36L41 37Z", t: "mid" },
      { d: "M41.5 39L53 43V48L42.5 43Z", t: "lo" },
    ],
    sockets: {
      heart: [30, 34], crown: [30, 14], flankL: [13, 35], flankR: [52, 34], base: [30, 47], span: [21, 17], cutAngle: -32,
      forgePart: ["M37.5 27L53 19V24L39 30.5Z", "M40 33L53 31V36L41 37Z"],
    },
  },
  film: {
    id: "film",
    form: "flat",
    facets: [
      { d: "M12 16H32V48H12Z", t: "hi" },
      { d: "M32 16H52V48H32Z", t: "mid" },
      { d: "M21.5 21H42.5V43H21.5Z", t: "void" },
      { d: "M14.5 19H18.5V23H14.5ZM14.5 30H18.5V34H14.5ZM14.5 41H18.5V45H14.5ZM45.5 19H49.5V23H45.5ZM45.5 30H49.5V34H45.5ZM45.5 41H49.5V45H45.5Z", t: "void" },
    ],
    sockets: {
      heart: [32, 32], crown: [32, 16], flankL: [12, 32], flankR: [52, 32], base: [32, 48], span: [20, 16], cutAngle: -32,
    },
  },
  lock: {
    id: "lock",
    form: "standing",
    facets: [
      { d: "M21 29V20L32 11L43 20V29H37.5V22.5L32 18L26.5 22.5V29Z", t: "hi" },
      { d: "M15 29H32V51H18L15 48Z", t: "hi" },
      { d: "M32 29H49V48L46 51H32Z", t: "mid" },
      { d: "M32 34.5L36 39L33.5 45H30.5L28 39Z", t: "void" },
    ],
    sockets: {
      heart: [32, 40], crown: [32, 11], flankL: [15, 39], flankR: [49, 39], base: [32, 51], span: [17, 20], cutAngle: -30,
    },
  },
  wall: {
    id: "wall",
    form: "standing",
    facets: [
      { d: "M12 16H21V24H27.5V16H36.5V24H43V16H52V32H12Z", t: "hi" },
      { d: "M12 32H32V49H12Z", t: "mid" },
      { d: "M32 32H52V49H32Z", t: "lo" },
      { d: "M12 31H52V34H12ZM25 34H28V49H25ZM38 34H41V49H38Z", t: "void" },
    ],
    sockets: {
      heart: [32, 34], crown: [32, 16], flankL: [12, 35], flankR: [52, 35], base: [32, 49], span: [20, 16.5], cutAngle: -28,
    },
  },
  beacon: {
    id: "beacon",
    form: "standing",
    facets: [
      { d: "M32 10L25 22L32 28Z", t: "hi" },
      { d: "M32 10L39 22L32 28Z", t: "mid" },
      { d: "M17 28H47L43 34H21Z", t: "hi" },
      { d: "M24 34H32V51H20Z", t: "mid" },
      { d: "M32 34H40L44 51H32Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 31], crown: [32, 10], flankL: [19, 31], flankR: [45, 31], base: [32, 51], span: [16, 20.5], cutAngle: -30,
      forgePart: ["M32 10L25 22L32 28Z", "M32 10L39 22L32 28Z"],
    },
  },
  anchor: {
    id: "anchor",
    form: "long",
    facets: [
      { d: "M32 11L38 17L32 23L26 17ZM32 14.5L29.5 17L32 19.5L34.5 17Z", t: "hi", rule: "evenodd" },
      { d: "M21 25H43V29.5H21Z", t: "hi" },
      { d: "M29 22H32V48H29Z", t: "hi" },
      { d: "M32 22H35V48H32Z", t: "mid" },
      { d: "M12 37L18 35L21 44L32 47V52L17 48Z", t: "hi" },
      { d: "M52 37L46 35L43 44L32 47V52L47 48Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 34], crown: [32, 11], flankL: [28, 34], flankR: [36, 34], base: [32, 52], span: [20, 20.5], cutAngle: -30,
    },
  },
  bolt: {
    id: "bolt",
    form: "long",
    facets: [
      { d: "M36 10L16 34H30L26 54L48 28H34Z", t: "hi" },
      { d: "M36 10L34 28H48L26 54L30 34H34Z", t: "mid" },
    ],
    sockets: {
      heart: [32, 32], crown: [36, 10], flankL: [18, 34], flankR: [46, 28], base: [26, 54], span: [16, 22], cutAngle: 35,
    },
  },
  wing: {
    id: "wing",
    form: "open",
    facets: [
      { d: "M12 18L50 13L38 25H17Z", t: "hi" },
      { d: "M17 27H45L35 37H21Z", t: "mid" },
      { d: "M21 39H39L28 50H18Z", t: "lo" },
      { d: "M12 18L17 27L21 39L18 50L12 36Z", t: "hi" },
    ],
    sockets: {
      heart: [29, 31], crown: [38, 14], flankL: [12, 30], flankR: [48, 22], base: [24, 50], span: [19, 18.5], cutAngle: 32,
    },
  },
  bridge: {
    id: "bridge",
    form: "open",
    facets: [
      { d: "M11 22H53V28H11Z", t: "hi" },
      { d: "M12 28H21V48H12Z", t: "hi" },
      { d: "M43 28H52V48H43Z", t: "lo" },
      { d: "M21 28H43V39L32 32L21 39Z", t: "mid" },
      { d: "M17 17L24 22H17ZM47 17L40 22H47Z", t: "hi" },
    ],
    sockets: {
      heart: [32, 26], crown: [32, 21], flankL: [12, 32], flankR: [52, 32], base: [32, 48], span: [21, 15.5], cutAngle: -25,
    },
  },
  dock: {
    // Forged armored cargo container suspended by crane hook & sling cables — instantly recognized as container/Docker/env at 20 px
    id: "dock",
    form: "standing",
    facets: [
      { d: "M29.5 11H34.5V17.5L47 25H42L32 19L22 25H17L29.5 17.5Z", t: "hi" },
      { d: "M12 25H32V50H12Z", t: "hi" },
      { d: "M32 25H52V50H32Z", t: "mid" },
      { d: "M18.5 29H22V46H18.5ZM30.2 29H33.8V46H30.2ZM42 29H45.5V46H42Z", t: "void" },
    ],
    sockets: {
      heart: [32, 37.5], crown: [32, 11], flankL: [12, 37.5], flankR: [52, 37.5], base: [32, 50], span: [20, 19.5], cutAngle: -30,
      forgePart: ["M29.5 11H34.5V17.5L47 25H42L32 19L22 25H17L29.5 17.5Z", "M32 11H34.5V17.5L47 25H42L32 19Z"],
    },
  },
  scale: {
    id: "scale",
    form: "open",
    facets: [
      { d: "M32 12L35 16V46H43L46 51H18L21 46H29V16Z", t: "mid" },
      { d: "M14 21H50V25H14Z", t: "hi" },
      { d: "M12 37L19 25L26 37L19 41Z", t: "hi" },
      { d: "M38 37L45 25L52 37L45 41Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 24], crown: [32, 12], flankL: [14, 34], flankR: [50, 34], base: [32, 51], span: [20, 19.5], cutAngle: -26,
    },
  },
  hand: {
    id: "hand",
    form: "standing",
    facets: [
      { d: "M21 15H25V31H21ZM27.5 11.5H31.5V31H27.5ZM34 13.5H38V31H34ZM40.5 18H44.5V34H40.5Z", t: "hi" },
      { d: "M15 26L20 26L22 36L32 36V51H23L15 39Z", t: "hi" },
      { d: "M22 31H44.5V43L39 51H32V36H22Z", t: "mid" },
      { d: "M32 31H44.5V43L39 51H32Z", t: "lo" },
    ],
    sockets: {
      heart: [31, 36], crown: [30, 12], flankL: [15, 34], flankR: [44.5, 34], base: [31, 51], span: [15.5, 19.5], cutAngle: -30,
    },
  },
  coin: {
    // Forged three-coin stacked bullion column (angled octagonal-oval top face + 3 stepped rim tiers) — unmistakable coins/money at 20 px
    id: "coin",
    form: "standing",
    facets: [
      { d: "M21 13H43L51 19.5L43 26H21L13 19.5Z", t: "hi" },
      { d: "M13 19.5L21 26H32V32H21L13 25.5Z", t: "mid" },
      { d: "M32 26H43L51 19.5V25.5L43 32H32Z", t: "lo" },
      { d: "M13 29.5L21 35H32V41H21L13 35.5Z", t: "hi" },
      { d: "M32 35H43L51 29.5V35.5L43 41H32Z", t: "mid" },
      { d: "M13 39.5L21 45H43L51 39.5V45.5L43 51H21L13 45.5Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 33], crown: [32, 13], flankL: [13, 32], flankR: [51, 32], base: [32, 51], span: [19, 19], cutAngle: -28,
      forgePart: ["M21 13H43L51 19.5L43 26H21L13 19.5Z", "M32 13H43L51 19.5L43 26H32Z"],
    },
  },
  heart: {
    id: "heart",
    form: "standing",
    facets: [
      { d: "M32 22L23 13L12 22L14 35L32 52V22Z", t: "hi" },
      { d: "M32 22L41 13L52 22L50 35L32 52V22Z", t: "mid" },
      { d: "M32 22L43 22L45 34L32 47Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 32], crown: [32, 20], flankL: [13, 29], flankR: [51, 29], base: [32, 52], span: [20, 19.5], cutAngle: -32,
      forgePart: ["M32 22L23 13L17 18L32 32Z", "M32 22L41 13L47 18L32 32Z"],
    },
  },
}

export const SUBJECT_IDS = Object.keys(SUBJECTS) as readonly SubjectId[]
