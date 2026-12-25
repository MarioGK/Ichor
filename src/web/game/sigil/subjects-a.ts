/**
 * Artist A pack: 36 hand-forged Quest Subjects (loaded lazily by `ensureSubjects()` so the first page stays light).
 * Follows docs/sigils/grammar.md strictly: 64x64 grid, 12..52 mass, <= 6 paths, <= 0.6 KB, hard upper-left light.
 */
import type { SubjectPiece } from "./subjects.ts"

export type SubjectAId =
  | "panel" | "tab" | "card" | "cursor"
  | "sign"
  | "ear" | "horn" | "drum" | "mute" | "wave"
  | "frame"
  | "helm" | "cloak"
  | "pendulum" | "calendar" | "relay"
  | "arrow" | "turbine" | "comet" | "spark"
  | "jar" | "shelf" | "crate" | "crystal" | "ledger" | "bucket" | "flask"
  | "tower" | "pipe" | "antenna"
  | "compass" | "road" | "port"

export const SUBJECTS_A: Record<SubjectAId, SubjectPiece<SubjectAId>> = {
  // ── Pages & Layout (4) ─────────────────────────────────────────────────────
  panel: {
    id: "panel",
    form: "flat",
    facets: [
      { d: "M12 14H26V50H14L12 48Z", t: "hi" },
      { d: "M26 14H50L52 16V50H26Z", t: "mid" },
      { d: "M29.5 18.5H47.5V25H29.5ZM29.5 28.5H47.5V45.5H29.5Z", t: "void" },
      { d: "M16 20H22V24H16ZM16 28H22V32H16ZM16 36H22V40H16Z", t: "void" },
    ],
    sockets: { heart: [32, 32], crown: [32, 14], flankL: [12, 32], flankR: [52, 32], base: [32, 50], span: [20, 18], cutAngle: -32 },
  },
  tab: {
    id: "tab",
    form: "flat",
    facets: [
      { d: "M12 15H31L35 23H12Z", t: "hi" },
      { d: "M35.5 19H50L52 23H35.5Z", t: "lo" },
      { d: "M12 23H32V50H14L12 48Z", t: "hi" },
      { d: "M32 23H52V48L50 50H32Z", t: "mid" },
      { d: "M17 29H47V44.5H17Z", t: "void" },
    ],
    sockets: { heart: [32, 35], crown: [23, 15], flankL: [12, 36], flankR: [52, 36], base: [32, 50], span: [20, 17.5], cutAngle: -30 },
  },
  card: {
    id: "card",
    form: "flat",
    facets: [
      { d: "M15 17H32V47H15L12 44V20Z", t: "hi" },
      { d: "M32 17H49L52 20V44L49 47H32Z", t: "mid" },
      { d: "M22 25L27.5 32L22 39L16.5 32Z", t: "void" },
      { d: "M31 25H47V29H31ZM31 33H44V37H31Z", t: "void" },
    ],
    sockets: { heart: [32, 32], crown: [32, 17], flankL: [12, 32], flankR: [52, 32], base: [32, 47], span: [20, 15], cutAngle: -30 },
  },
  cursor: {
    id: "cursor",
    form: "long",
    facets: [
      { d: "M17 11L49 30L34 34L17 47Z", t: "hi" },
      { d: "M17 11L49 30L34 34L44 49L38 53L28 38L17 47L32 31Z", t: "mid" },
      { d: "M29 36L34 34L44 49L38 53Z", t: "lo" },
    ],
    sockets: {
      heart: [30, 31], crown: [17, 11], flankL: [17, 30], flankR: [46, 30], base: [38, 53], span: [16, 21], cutAngle: -40,
      forgePart: ["M17 11L35 22L24 27Z", "M17 11L24 27L17 31Z"],
    },
  },

  // ── Words & Knowledge (1) ──────────────────────────────────────────────────
  sign: {
    id: "sign",
    form: "standing",
    facets: [
      { d: "M28.5 11H35.5V52H28.5Z", t: "lo" },
      { d: "M16 16H45L52 21.5L45 27H16Z", t: "hi" },
      { d: "M48 31H19L12 36.5L19 42H48Z", t: "mid" },
      { d: "M19 31H32V42H19L12 36.5Z", t: "hi" },
      { d: "M23 48H41V52H23Z", t: "mid" },
    ],
    sockets: { heart: [32, 29], crown: [32, 11], flankL: [14, 36], flankR: [50, 22], base: [32, 52], span: [20, 20.5], cutAngle: -28 },
  },

  // ── Sound & Voice (5) ──────────────────────────────────────────────────────
  ear: {
    id: "ear",
    form: "round",
    facets: [
      { d: "M21 15L33 11L45 17L48 31L39 45L29 52L20 49L22 43L31 45L39 36L40 23L31 18L22 23V30H16V21Z", t: "hi" },
      { d: "M33 11L45 17L48 31L39 45L29 52V45L37 37L40 23L31 18Z", t: "mid" },
      { d: "M26 24L34 22L36 31L29 39L24 36L30 30L29 27Z", t: "lo" },
    ],
    sockets: { heart: [32, 31], crown: [33, 11], flankL: [16, 28], flankR: [48, 30], base: [29, 52], span: [16, 20.5], cutAngle: -35 },
  },
  horn: {
    // Coiled gothic bugle / war-trumpet: left mouthpiece, straight conical tube, dramatic flared right bell, lower forged coil loop
    id: "horn",
    form: "open",
    facets: [
      { d: "M11 22H16V30H11ZM16 24H39L52 14V26H16Z", t: "hi" },
      { d: "M16 26H52V38L39 28H16Z", t: "mid" },
      { d: "M21 28H25V39L32 43L39 39V28H43V41L32 48L21 41Z", t: "lo" },
    ],
    sockets: { heart: [33, 28], crown: [49, 15], flankL: [11, 26], flankR: [52, 26], base: [32, 48], span: [20.5, 17], cutAngle: -32 },
  },
  drum: {
    id: "drum",
    form: "standing",
    facets: [
      { d: "M20 14H44L52 20L44 26H20L12 20Z", t: "hi" },
      { d: "M13 21L20 26H32V50H19L13 44Z", t: "mid" },
      { d: "M32 26H44L51 21V44L45 50H32Z", t: "lo" },
      { d: "M19 26L25.5 46L32 26L38.5 46L45 26H42L38.5 39L34 26H30L25.5 39L22 26Z", t: "void" },
    ],
    sockets: { heart: [32, 34], crown: [32, 14], flankL: [13, 33], flankR: [51, 33], base: [32, 50], span: [20, 18], cutAngle: -28 },
  },
  mute: {
    // Forged speaker-horn + bold crisp X beside its mouth (never a slash over the cone, so distinct from `sever`)
    id: "mute",
    form: "open",
    facets: [
      { d: "M12 26H19L31 15V32H12Z", t: "hi" },
      { d: "M12 32H31V49L19 38H12Z", t: "mid" },
      { d: "M37 22L43.5 28.5L50 22L53 25L46.5 31.5L53 38L50 41L43.5 34.5L37 41L34 38L40.5 31.5L34 25Z", t: "hi" },
    ],
    sockets: { heart: [26, 32], crown: [30, 15], flankL: [12, 32], flankR: [52, 32], base: [30, 49], span: [20.5, 17], cutAngle: -30 },
  },
  wave: {
    // Five sharp diamond-tipped vertical audio waveform bars
    id: "wave",
    form: "open",
    facets: [
      { d: "M13.5 24L16 26.5V37.5L13.5 40L11 37.5V26.5Z", t: "hi" },
      { d: "M22.5 17L25 19.5V44.5L22.5 47L20 44.5V19.5Z", t: "hi" },
      { d: "M32 11L35 14V50L32 53L29 50V14Z", t: "hi" },
      { d: "M41.5 17L44 19.5V44.5L41.5 47L39 44.5V19.5Z", t: "mid" },
      { d: "M50.5 24L53 26.5V37.5L50.5 40L48 37.5V26.5Z", t: "lo" },
    ],
    sockets: { heart: [32, 32], crown: [32, 11], flankL: [11, 32], flankR: [53, 32], base: [32, 53], span: [21, 21], cutAngle: -32 },
  },

  // ── Pictures & Visual Craft (1) ────────────────────────────────────────────
  frame: {
    id: "frame",
    form: "flat",
    facets: [
      { d: "M12 14H28V19.5H17.5V28H12Z", t: "hi" },
      { d: "M52 14H36V19.5H46.5V28H52Z", t: "mid" },
      { d: "M12 50H28V44.5H17.5V36H12Z", t: "mid" },
      { d: "M52 50H36V44.5H46.5V36H52Z", t: "lo" },
      { d: "M23 24H41V40H23ZM27 28V36H37V28Z", t: "hi", rule: "evenodd" },
    ],
    sockets: { heart: [32, 32], crown: [32, 14], flankL: [12, 32], flankR: [52, 32], base: [32, 50], span: [20, 18], cutAngle: -32 },
  },

  // ── Safety & Access (2) ────────────────────────────────────────────────────
  helm: {
    // Gothic knight great-helm with pointed ridge, visor brow-slit, and vertical breathing cross
    id: "helm",
    form: "standing",
    facets: [
      { d: "M32 11L17 19L15 39L26 52H32V11Z", t: "hi" },
      { d: "M32 11L47 19L49 39L38 52H32V11Z", t: "mid" },
      { d: "M19 27H45V32H34V47H30V32H19Z", t: "void" },
      { d: "M32 11L35.5 18V27H32Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 31], crown: [32, 11], flankL: [15, 33], flankR: [49, 33], base: [32, 52], span: [17, 20.5], cutAngle: -32,
      forgePart: ["M32 11L25 18V24H32Z", "M32 11L39 18V24H32Z"],
    },
  },
  cloak: {
    // Pointed gothic hooded mantle with shadowed face-void & split draped cape hem (100% distinct from `bell`)
    id: "cloak",
    form: "standing",
    facets: [
      { d: "M32 11L20 20L18 32L11 50L22 52L28 43H32V11Z", t: "hi" },
      { d: "M32 11L44 20L46 32L53 50L42 52L36 43H32V11Z", t: "mid" },
      { d: "M32 17L24.5 24L26 35L32 39L38 35L39.5 24Z", t: "void" },
      { d: "M28 43H36L32 49Z", t: "void" },
    ],
    sockets: { heart: [32, 33], crown: [32, 11], flankL: [13, 44], flankR: [51, 44], base: [32, 52], span: [21, 20.5], cutAngle: -32 },
  },

  // ── Time & Flow (3 shipped; `sundial` omitted — read as sailboat at 20 px) ─
  pendulum: {
    id: "pendulum",
    form: "long",
    facets: [
      { d: "M15 12H49V17.5H15Z", t: "hi" },
      { d: "M29 17.5H34L42.5 38L37.5 39.5Z", t: "mid" },
      { d: "M41 34.5L49.5 43L41 52.5L32.5 43Z", t: "hi" },
      { d: "M41 34.5L49.5 43L41 52.5V34.5Z", t: "lo" },
      { d: "M14 41L21 47L29 49V44.5L22.5 42.5L17.5 38Z", t: "lo" },
    ],
    sockets: {
      heart: [37, 36], crown: [32, 12], flankL: [18, 42], flankR: [49.5, 43], base: [41, 52.5], span: [18, 20], cutAngle: -35,
      forgePart: ["M41 34.5L32.5 43L41 52.5V34.5Z", "M41 34.5L49.5 43L41 52.5V34.5Z"],
    },
  },
  calendar: {
    id: "calendar",
    form: "flat",
    facets: [
      { d: "M19 11H24V19H19ZM40 11H45V19H40Z", t: "hi" },
      { d: "M13 16H51V26H13Z", t: "hi" },
      { d: "M13 26H32V51H15L13 49Z", t: "mid" },
      { d: "M32 26H51V49L49 51H32Z", t: "lo" },
      { d: "M18 31H24V37H18ZM29 31H35V37H29ZM40 31H46V37H40ZM18 41H24V47H18ZM29 41H35V47H29Z", t: "void" },
    ],
    sockets: { heart: [32, 36], crown: [32, 13], flankL: [13, 35], flankR: [51, 35], base: [32, 51], span: [19, 20], cutAngle: -32 },
  },
  relay: {
    // Angled forged handoff baton with opposing twin chevron arrows (will be strictly juried at 20 px!)
    id: "relay",
    form: "open",
    facets: [
      { d: "M14 23H36V17L48 26.5L36 36V30H14Z", t: "hi" },
      { d: "M50 41H28V47L16 37.5L28 28V34H50Z", t: "mid" },
      { d: "M28 34H50V41H28Z", t: "lo" },
    ],
    sockets: { heart: [32, 32], crown: [38, 17], flankL: [14, 32], flankR: [50, 32], base: [26, 47], span: [18, 15], cutAngle: -30 },
  },

  // ── Speed & Power (4 shipped; `spur` and `bellows` omitted — failed 20 px stranger test) ─
  arrow: {
    id: "arrow",
    form: "long",
    facets: [
      { d: "M51 13L31 15L36 22L16 42L22 48L42 28L49 33Z", t: "hi" },
      { d: "M51 13L42 28L49 33ZM22 48L42 28L39 25L19 45Z", t: "mid" },
      { d: "M12 40L21 41L16 46L11 49ZM24 52L23 43L18 48L15 53Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 32], crown: [50, 14], flankL: [16, 44], flankR: [48, 28], base: [16, 48], span: [20, 20], cutAngle: 45,
      forgePart: ["M51 13L31 15L39 25Z", "M51 13L39 25L49 33Z"],
    },
  },
  turbine: {
    // Four swept rotor blades spinning around a pierced hub
    id: "turbine",
    form: "round",
    facets: [
      { d: "M29 11H39L36 26H27Z", t: "hi" },
      { d: "M53 29V39L38 36V27Z", t: "mid" },
      { d: "M35 53H25L28 38H37Z", t: "lo" },
      { d: "M11 35V25L26 28V37Z", t: "hi" },
      { d: "M32 25L39 32L32 39L25 32ZM32 29L29 32L32 35L35 32Z", t: "hi", rule: "evenodd" },
    ],
    sockets: { heart: [32, 32], crown: [32, 11], flankL: [11, 32], flankR: [53, 32], base: [32, 53], span: [21, 21], cutAngle: -36 },
  },
  comet: {
    // Blazing diamond head lower-left + 3 swept velocity tail-streaks shooting upper-right
    id: "comet",
    form: "open",
    facets: [
      { d: "M21 31L33 43L21 53L11 43Z", t: "hi" },
      { d: "M21 31L33 43L21 53V31Z", t: "mid" },
      { d: "M23 28L46 11L41 21L27 32Z", t: "hi" },
      { d: "M29 34L52 17L47 28L33 38Z", t: "mid" },
      { d: "M34 40L52 29L48 37L36 44Z", t: "lo" },
    ],
    sockets: {
      heart: [22, 42], crown: [46, 12], flankL: [11, 43], flankR: [51, 24], base: [21, 53], span: [20.5, 21], cutAngle: 45,
      forgePart: ["M21 31L11 43L21 53V31Z", "M21 31L33 43L21 53V31Z"],
    },
  },
  spark: {
    // Forged multi-point ember burst: bold tall 4-point star + 2 crisp satellite diamonds
    id: "spark",
    form: "standing",
    facets: [
      { d: "M29 11L23 27L11 33L23 39L29 53V11Z", t: "hi" },
      { d: "M29 11L35 27L47 33L35 39L29 53V11Z", t: "mid" },
      { d: "M46 12L49 18L53 20L49 22L46 28L43 22L39 20L43 18Z", t: "hi" },
      { d: "M45 41L48 45L45 49L42 45Z", t: "lo" },
    ],
    sockets: { heart: [29, 33], crown: [29, 11], flankL: [11, 33], flankR: [51, 22], base: [29, 53], span: [21, 21], cutAngle: -32 },
  },

  // ── Data & Storage (7) ─────────────────────────────────────────────────────
  jar: {
    id: "jar",
    form: "standing",
    facets: [
      { d: "M21 12H43V18H21Z", t: "hi" },
      { d: "M24 18H40V23H24Z", t: "lo" },
      { d: "M20 23H32V51H18L14 46V28Z", t: "hi" },
      { d: "M32 23H44L50 28V46L46 51H32Z", t: "mid" },
      { d: "M20 31H44V43H20Z", t: "void" },
      { d: "M24 35H40V39H24Z", t: "hi" },
    ],
    sockets: { heart: [32, 37], crown: [32, 12], flankL: [14, 37], flankR: [50, 37], base: [32, 51], span: [18, 19.5], cutAngle: -30 },
  },
  shelf: {
    id: "shelf",
    form: "open",
    facets: [
      { d: "M12 27H52V32H12ZM12 46H52V51H12Z", t: "hi" },
      { d: "M16 14H23V27H16ZM26 17H33V27H26ZM37 13H45V27H37Z", t: "mid" },
      { d: "M17 35H27V46H17ZM31 33H39V46H31ZM42 37H48V46H42Z", t: "lo" },
    ],
    sockets: { heart: [32, 32], crown: [32, 13], flankL: [12, 32], flankR: [52, 32], base: [32, 51], span: [20, 19], cutAngle: -28 },
  },
  crate: {
    id: "crate",
    form: "standing",
    facets: [
      { d: "M13 13H51V51H13ZM19 19V45H45V19Z", t: "hi", rule: "evenodd" },
      { d: "M32 13H51V51H32V45H45V19H32Z", t: "mid" },
      { d: "M18 22L22 18L46 42L42 46Z", t: "hi" },
      { d: "M20 20L46 42L42 46L18 22Z", t: "mid" },
    ],
    sockets: { heart: [32, 32], crown: [32, 13], flankL: [13, 32], flankR: [51, 32], base: [32, 51], span: [19, 19], cutAngle: 45 },
  },
  crystal: {
    // Cluster of 3 sharp hexagonal quartz spires
    id: "crystal",
    form: "standing",
    facets: [
      { d: "M32 10L24 20L25 51H32V10Z", t: "hi" },
      { d: "M32 10L40 20L39 51H32V10Z", t: "mid" },
      { d: "M15 24L11 32L17 51H24L21 28Z", t: "hi" },
      { d: "M49 27L53 35L47 51H40L43 31Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 34], crown: [32, 10], flankL: [12, 36], flankR: [52, 37], base: [32, 51], span: [20.5, 20.5], cutAngle: -32,
      forgePart: ["M32 10L24 20L24.5 28H32V10Z", "M32 10L40 20L39.5 28H32V10Z"],
    },
  },
  ledger: {
    // Wide open two-page folio book with central spine and ruled column cuts
    id: "ledger",
    form: "flat",
    facets: [
      { d: "M11 16L30 19V50L11 46Z", t: "hi" },
      { d: "M53 16L34 19V50L53 46Z", t: "mid" },
      { d: "M15 23L26 25V28.5L15 26.5ZM15 32L26 34V37.5L15 35.5Z", t: "void" },
      { d: "M49 23L38 25V28.5L49 26.5ZM49 32L38 34V37.5L49 35.5Z", t: "void" },
    ],
    sockets: { heart: [32, 33], crown: [32, 18], flankL: [11, 32], flankR: [53, 32], base: [32, 50], span: [21, 17], cutAngle: -30 },
  },
  bucket: {
    id: "bucket",
    form: "standing",
    facets: [
      { d: "M19 24V18L26 11H38L45 18V24H41V19.5L36 15H28L23 19.5V24Z", t: "hi" },
      { d: "M13 22H51L49 27H15Z", t: "hi" },
      { d: "M16 27H32V51H21Z", t: "mid" },
      { d: "M32 27H48L43 51H32Z", t: "lo" },
    ],
    sockets: { heart: [32, 38], crown: [32, 11], flankL: [15, 34], flankR: [49, 34], base: [32, 51], span: [19, 20], cutAngle: -30 },
  },
  flask: {
    // Iconic Erlenmeyer / alembic alchemy flask with crisp liquid level void
    id: "flask",
    form: "standing",
    facets: [
      { d: "M23 12H41V16.5H23Z", t: "hi" },
      { d: "M26 16.5H32V25L13 46L17 51H32V16.5Z", t: "hi" },
      { d: "M32 16.5H38V25L51 46L47 51H32V16.5Z", t: "mid" },
      { d: "M29 24H35L41 34H23Z", t: "void" },
    ],
    sockets: {
      heart: [32, 38], crown: [32, 12], flankL: [15, 44], flankR: [49, 44], base: [32, 51], span: [19, 19.5], cutAngle: -30,
      forgePart: ["M21 37H32V49H17L15 46Z", "M32 37H43L49 46L47 49H32Z"],
    },
  },

  // ── Servers & Infrastructure (3) ───────────────────────────────────────────
  tower: {
    id: "tower",
    form: "standing",
    facets: [
      { d: "M18 11H24V16H29V11H35V16H40V11H46V21H18Z", t: "hi" },
      { d: "M21 21H32V51H17L19 44Z", t: "hi" },
      { d: "M32 21H43L45 44L47 51H32Z", t: "mid" },
      { d: "M30 27H34V37H30ZM28 43H36V51H28Z", t: "void" },
    ],
    sockets: { heart: [32, 33], crown: [32, 11], flankL: [20, 34], flankR: [44, 34], base: [32, 51], span: [15, 20], cutAngle: -30 },
  },
  pipe: {
    // Flanged 90-deg industrial elbow conduit
    id: "pipe",
    form: "open",
    facets: [
      { d: "M13 12H31V17.5H13Z", t: "hi" },
      { d: "M16 17.5H28V33H46V45H16Z", t: "hi" },
      { d: "M22 17.5H28V33H46V39H22Z", t: "mid" },
      { d: "M46 30H52V48H46Z", t: "lo" },
    ],
    sockets: { heart: [26, 36], crown: [22, 12], flankL: [16, 32], flankR: [52, 39], base: [32, 46], span: [19.5, 18], cutAngle: -35 },
  },
  antenna: {
    id: "antenna",
    form: "open",
    facets: [
      { d: "M32 16L37 21L32 26L27 21Z", t: "hi" },
      { d: "M29.5 25H34.5L40 51H35L32 37L29 51H24Z", t: "mid" },
      { d: "M22 13L16 19V25L22 31L25 28L20 23.5V20.5L25 16Z", t: "hi" },
      { d: "M42 13L48 19V25L42 31L39 28L44 23.5V20.5L39 16Z", t: "mid" },
      { d: "M15 11L10 16.5V27.5L15 33L18 30L13.5 26V18L18 14Z", t: "hi" },
      { d: "M49 11L54 16.5V27.5L49 33L46 30L50.5 26V18L46 14Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 21], crown: [32, 15], flankL: [11, 22], flankR: [53, 22], base: [32, 51], span: [21.5, 20], cutAngle: -30,
      forgePart: ["M32 16L27 21L32 26V16Z", "M32 16L37 21L32 26V16Z"],
    },
  },

  // ── Routing & Boundaries (3) ───────────────────────────────────────────────
  compass: {
    id: "compass",
    form: "round",
    facets: [
      { d: "M23 12H41L52 23V41L41 52H23L12 41V23ZM25.5 17.5L17.5 25.5V38.5L25.5 46.5H38.5L46.5 38.5V25.5L38.5 17.5Z", t: "mid", rule: "evenodd" },
      { d: "M23 12H41L46 17L17 46L12 41V23ZM25.5 17.5L17.5 25.5V38.5L20 41L41 20L38.5 17.5Z", t: "hi", rule: "evenodd" },
      { d: "M42 22L28 28L36 36Z", t: "hi" },
      { d: "M22 42L28 28L36 36Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 32], crown: [32, 12], flankL: [12, 32], flankR: [52, 32], base: [32, 52], span: [20, 20], cutAngle: -45,
      forgePart: ["M42 22L28 28L32 32Z", "M42 22L36 36L32 32Z"],
    },
  },
  road: {
    id: "road",
    form: "flat",
    facets: [
      { d: "M24 13H32V51H11Z", t: "hi" },
      { d: "M32 13H40L53 51H32Z", t: "mid" },
      { d: "M30.5 16H33.5V22H30.5ZM30 26H34V34H30ZM29.5 39H34.5V48H29.5Z", t: "void" },
    ],
    sockets: { heart: [32, 34], crown: [32, 13], flankL: [14, 40], flankR: [50, 40], base: [32, 51], span: [21, 19], cutAngle: -32 },
  },
  port: {
    // Forged two-prong plugin connector — instantly recognized as plugin / port / connector at 20 px
    id: "port",
    form: "long",
    facets: [
      { d: "M22 11H27.5V24H22ZM36.5 11H42V24H36.5Z", t: "hi" },
      { d: "M16 24H32V38L27 43V52H32V24Z", t: "hi" },
      { d: "M32 24H48V38L37 43V52H32V24Z", t: "mid" },
      { d: "M27 43H37V52H27Z", t: "lo" },
    ],
    sockets: {
      heart: [32, 32], crown: [32, 11], flankL: [16, 31], flankR: [48, 31], base: [32, 52], span: [16, 20.5], cutAngle: -30,
      forgePart: ["M22 11H27.5V24H22Z", "M36.5 11H42V24H36.5Z"],
    },
  },
}

export const SUBJECT_A_IDS = Object.keys(SUBJECTS_A) as readonly SubjectAId[]
