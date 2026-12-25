/**
 * Pure compositional quest sigil engine: (subject, act, ground, state, options) -> SVG string.
 *
 * Two-tier optical sizing:
 *   - size <= 28 px (micro): thin plate border, oversized subject filling the field, Act distilled to ONE red cut/edge/core.
 *   - size >= 32 px or omitted (full): full faceted plate bevels, morphology-driven Act (by subject.form), full State overlay.
 *
 * 48 Subjects x 12 Acts x 6 Grounds = 3,456 combinations.
 */
import {
  SUBJECT_IDS as BASE_SUBJECT_IDS,
  SUBJECTS as BASE_SUBJECTS,
  type Facet,
  type SubjectForm,
  type SubjectId as BaseSubjectId,
  type SubjectPiece as BaseSubjectPiece,
  type SubjectSockets,
  type Tone,
} from "./subjects.ts"
import { SUBJECTS_B, SUBJECT_B_IDS, type SubjectBId } from "./subjects-b.ts"
import { ACT_B_IDS, buildFullActB, buildMicroActB, type ActBId } from "./acts-b.ts"

export type SubjectId = BaseSubjectId | SubjectBId
export interface SubjectPiece {
  id: SubjectId
  form: SubjectForm
  facets: readonly Facet[]
  sockets: SubjectSockets
}
export const SUBJECTS: Record<SubjectId, SubjectPiece> = { ...BASE_SUBJECTS, ...SUBJECTS_B }
export const SUBJECT_IDS: readonly SubjectId[] = [...BASE_SUBJECT_IDS, ...SUBJECT_B_IDS]
export type { Facet, SubjectForm, SubjectSockets, Tone }

export type ActId =
  | "forge" | "mend" | "surge" | "ward"
  | "bind" | "sever" | "seek" | "shift"
  | "polish" | "split" | "merge" | "wake"
  | ActBId

export type GroundId = "tile" | "hex" | "shield" | "crest" | "diamond" | "arch"

export type QuestState = "planned" | "building" | "judge" | "live"

export type SigilTheme = "dark" | "light" | "silhouette"

export interface SigilOptions {
  theme?: SigilTheme
  /** Rendered pixel size; <= 28 activates micro mode (thinner rim, larger subject, single-cut act). */
  size?: number
  /** Optional prefix for deterministic SVG mask IDs. */
  idPrefix?: string
  /** Optional accessible <title>. */
  title?: string
}

interface GroundPiece {
  id: GroundId
  outer: string
  bevelHi: string
  bevelLo: string
  inner: string
  /** Slimmer outer plate contour used in micro mode (<= 28 px) to maximize interior subject size. */
  microInner: string
  buildingTicks: string
  judgeNotches: string
  /** Optical center & scale for full mode (>= 32 px). */
  seat: readonly [number, number]
  scale: number
  /** Optical center & scale for micro mode (<= 28 px). */
  microSeat: readonly [number, number]
  microScale: number
  /** Horizontal inner wall x-coords [left, right] for `bind` and `merge`. */
  walls: readonly [number, number]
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

/**
 * 6 Ground plates:
 *   tile (small), hex (system), shield (core/UX, lowered seat),
 *   crest (sovereign winged honour crest — NOT a scalloped shop badge),
 *   diamond (Blood Atlas research/spike lozenge), arch (shared room/space).
 */
export const GROUNDS: Record<GroundId, GroundPiece> = {
  tile: {
    id: "tile",
    outer: "M14 5H50L59 14V50L50 59H14L5 50V14Z",
    bevelHi: "M14 5H50L59 14L56 15.5L48.5 8H15.5L8 15.5V48.5L5 50V14Z",
    bevelLo: "M59 14V50L50 59H14L5 50L8 48.5L15.5 56H48.5L56 48.5V15.5Z",
    inner: "M15.5 8H48.5L56 15.5V48.5L48.5 56H15.5L8 48.5V15.5Z",
    microInner: "M14.5 6.8H49.5L57.2 14.5V49.5L49.5 57.2H14.5L6.8 49.5V14.5Z",
    buildingTicks: "M5 23V14L14 5H23M59 41V50L50 59H41",
    judgeNotches: "M5 26.5L10.5 32L5 37.5ZM59 26.5L53.5 32L59 37.5ZM26.5 5L32 10.5L37.5 5ZM26.5 59L32 53.5L37.5 59Z",
    seat: [32, 32], scale: 0.92,
    microSeat: [32, 32], microScale: 1.04,
    walls: [8, 56],
  },
  hex: {
    id: "hex",
    outer: "M32 2.5L58 17.5V46.5L32 61.5L6 46.5V17.5Z",
    bevelHi: "M32 2.5L58 17.5L55 19.2L32 6L9 19.2V44.8L6 46.5V17.5Z",
    bevelLo: "M58 17.5V46.5L32 61.5L6 46.5L9 44.8L32 58L55 44.8V19.2Z",
    inner: "M32 6L55 19.2V44.8L32 58L9 44.8V19.2Z",
    microInner: "M32 4.5L56.2 18.5V45.5L32 59.5L7.8 45.5V18.5Z",
    buildingTicks: "M6 27V17.5L21 8.8M58 37V46.5L43 55.2",
    judgeNotches: "M6 26.5L11.5 32L6 37.5ZM58 26.5L52.5 32L58 37.5ZM32 2.5L27.5 8.5H36.5ZM32 61.5L27.5 55.5H36.5Z",
    seat: [32, 32], scale: 0.9,
    microSeat: [32, 32], microScale: 1.0,
    walls: [9, 55],
  },
  shield: {
    id: "shield",
    outer: "M11 4.5H53L57 8.5V35L32 61.5L7 35V8.5Z",
    bevelHi: "M11 4.5H53L57 8.5L54 10L51.5 7.5H12.5L10 10V34L7 35V8.5Z",
    bevelLo: "M57 8.5V35L32 61.5L7 35L10 34L32 57L54 34V10Z",
    inner: "M12.5 7.5H51.5L54 10V34L32 57L10 34V10Z",
    microInner: "M11.8 6.2H52.2L55.2 9.2V34.5L32 59.2L8.8 34.5V9.2Z",
    buildingTicks: "M7 21V8.5L11 4.5H24M57 26V35L44 48.5",
    judgeNotches: "M7 21.5L12.5 27L7 32.5ZM57 21.5L51.5 27L57 32.5ZM26.5 4.5L32 10L37.5 4.5ZM32 61.5L27.5 54.5H36.5Z",
    seat: [32, 30.5], scale: 0.88,
    microSeat: [32, 30.5], microScale: 0.98,
    walls: [10, 54],
    wardPinch: 3.2,
  },
  crest: {
    // Sovereign Winged Citadel Honour-Crest: rising twin blade-wings flanking a tall zenith spear & sharp armored keel
    id: "crest",
    outer: "M32 1.5L40 9.5L46 7L57 12L60 22L56.5 34L59 41L50 51.5L32 62.5L14 51.5L5 41L7.5 34L4 22L7 12L18 7L24 9.5Z",
    bevelHi: "M32 1.5L40 9.5L46 7L57 12L60 22L56.5 23L54.2 14.5L45.5 10.5L39.5 13L32 5.5L24.5 13L18.5 10.5L9.8 14.5L7.5 23L10.5 34L8.5 40L5 41L7.5 34L4 22L7 12L18 7L24 9.5Z",
    bevelLo: "M60 22L56.5 34L59 41L50 51.5L32 62.5L14 51.5L5 41L8.5 40L16.5 49L32 58.5L47.5 49L55.5 40L53.5 34L56.5 23Z",
    inner: "M32 5.5L39.5 13L45.5 10.5L54.2 14.5L56.5 23L53.5 34L55.5 40L47.5 49L32 58.5L16.5 49L8.5 40L10.5 34L7.5 23L9.8 14.5L18.5 10.5L24.5 13Z",
    microInner: "M32 3.5L39.8 11.2L45.8 8.8L55.5 13.2L58.2 22.5L55 34L57.2 40.5L48.8 50.2L32 60.5L15.2 50.2L6.8 40.5L9 34L5.8 22.5L8.5 13.2L18.2 8.8L24.2 11.2Z",
    buildingTicks: "M4 22L7 12L18 7M59 41L50 51.5L38 58.8",
    judgeNotches: "M7.5 29L13 34L7.5 39ZM56.5 29L51 34L56.5 39ZM32 1.5L28 8H36ZM32 62.5L28 56H36Z",
    seat: [32, 33], scale: 0.9,
    microSeat: [32, 33], microScale: 1.0,
    walls: [10, 54],
  },
  diamond: {
    // Blood Atlas expedition lozenge (sharp chamfered tips so subjects breathe cleanly)
    id: "diamond",
    outer: "M29.5 2H34.5L62 29.5V34.5L34.5 62H29.5L2 34.5V29.5Z",
    bevelHi: "M29.5 2H34.5L62 29.5L58.5 30.8L33.5 5.8H30.5L5.5 30.8V33.2L2 34.5V29.5Z",
    bevelLo: "M62 29.5V34.5L34.5 62H29.5L2 34.5L5.5 33.2L30.5 58.2H33.5L58.5 33.2V30.8Z",
    inner: "M30.5 5.8H33.5L58.5 30.8V33.2L33.5 58.2H30.5L5.5 33.2V30.8Z",
    microInner: "M30 4H34L60 30V34L34 60H30L4 34V30Z",
    buildingTicks: "M2 29.5L19 12.5M62 34.5L45 51.5",
    judgeNotches: "M29.5 2H34.5L32 8.5ZM29.5 62H34.5L32 55.5ZM2 29.5V34.5L8.5 32ZM62 29.5V34.5L55.5 32Z",
    seat: [32, 32], scale: 0.78,
    microSeat: [32, 32], microScale: 0.88,
    walls: [10, 54],
    wardPinch: 4,
  },
  arch: {
    // Forged gothic room/space archway with solid flat plinth
    id: "arch",
    outer: "M32 2.5L56 17.5V59H8V17.5Z",
    bevelHi: "M32 2.5L56 17.5L53 19.2L32 6L11 19.2V56L8 59V17.5Z",
    bevelLo: "M56 17.5V59H8L11 56H53V19.2Z",
    inner: "M32 6L53 19.2V56H11V19.2Z",
    microInner: "M32 4.5L54.2 18.5V57.2H9.8V18.5Z",
    buildingTicks: "M8 29V17.5L22 8.8M56 44V59H41",
    judgeNotches: "M8 29L13.5 34.5L8 40ZM56 29L50.5 34.5L56 40ZM32 2.5L27.5 8.5H36.5ZM26.5 59L32 53.5L37.5 59Z",
    seat: [32, 35], scale: 0.89,
    microSeat: [32, 35], microScale: 0.99,
    walls: [11, 53],
  },
}

const r1 = (n: number) => Math.round(n * 10) / 10
const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v)

interface ActBuild {
  subjectTransform: string
  /** Optional second split half transform (used by `split` and `shift` ghost). */
  ghostSvg: string
  maskCut: string
  /** Optional second masked subject copy (e.g. right half for `split`). */
  splitRightMask?: string
  splitRightTransform?: string
  back: string
  front: string
}

/**
 * Micro-mode Act builder (size <= 28 px):
 * Keeps the subject huge and expresses the Act as ONE bold arterial-red cut, edge, or forged part (>= 3.5u thick).
 */
function buildMicroAct(act: ActId, sub: SubjectPiece, g: GroundPiece, p: Palette): ActBuild {
  const s = sub.sockets
  const [hx, hy] = s.heart
  const [cx, cy] = s.crown
  const [lx, ly] = s.flankL
  const [rx, ry] = s.flankR
  const [bx, by] = s.base
  const [sx, sy] = s.span
  const cut = s.cutAngle ?? -32

  switch (act) {
    case "forge": {
      if (s.forgePart) {
        return {
          subjectTransform: "", ghostSvg: "", maskCut: "", back: "",
          front: `<path d="${s.forgePart[0]}" fill="${p.aHi}"/><path d="${s.forgePart[1]}" fill="${p.aMid}"/>`,
        }
      }
      // Single bold red-metal crest/corner growing from top-right
      const x = r1(clamp(cx, 24, 40))
      const y = r1(clamp(cy + 1, 13, 22))
      return {
        subjectTransform: "", ghostSvg: "",
        maskCut: `<path d="M${x} ${r1(y - 6)}L${r1(x + 7)} ${r1(y + 2)}L${x} ${r1(y + 8)}L${r1(x - 7)} ${r1(y + 2)}Z" fill="#000"/>`,
        back: "",
        front: `<path d="M${x} ${r1(y - 5.5)}L${r1(x + 5.8)} ${r1(y + 1.5)}L${x} ${r1(y + 6.8)}L${r1(x - 5.8)} ${r1(y + 1.5)}Z" fill="${p.aHi}"/>`,
      }
    }
    case "mend": {
      // ONE bold glowing arterial weld + heavy perpendicular clamp bridging the real break
      const maskCut = `<rect x="${r1(hx - 24)}" y="${r1(hy - 3)}" width="48" height="6" transform="rotate(${cut} ${hx} ${hy})" fill="#000"/>`
      const front =
        `<g transform="rotate(${cut} ${hx} ${hy})">` +
        `<rect x="${r1(hx - 15)}" y="${r1(hy - 1.6)}" width="30" height="3.2" fill="${p.aHi}"/>` +
        `<rect x="${r1(hx - 3.2)}" y="${r1(hy - 7.5)}" width="6.4" height="15" fill="${p.aHi}"/>` +
        `</g>`
      return { subjectTransform: "", ghostSvg: "", maskCut, back: "", front }
    }
    case "surge": {
      // Subject shears hard right + ONE bold swept crimson speed-blade off its left flank
      const tipX = clamp(lx + 4, 17, 29)
      return {
        subjectTransform: "translate(34 32) skewX(-12) translate(-32 -32)",
        ghostSvg: "",
        maskCut: `<path d="M9 ${r1(ly - 5)}H${r1(tipX + 2)}L${r1(tipX - 2)} ${r1(ly + 5)}H9Z" fill="#000"/>`,
        back: "",
        front: `<path d="M8 ${r1(ly - 3.6)}H${r1(tipX + 1.5)}L${r1(tipX - 2.5)} ${r1(ly + 3.6)}H11.5Z" fill="${p.aHi}"/>`,
      }
    }
    case "ward": {
      // ONE bold crimson cradle/rim closing under the subject
      const ky = clamp(by + 3.5, 48, 55)
      return {
        subjectTransform: "translate(32 29) scale(0.9) translate(-32 -32)",
        ghostSvg: "",
        maskCut: "",
        back: "",
        front: `<path d="M12 31L17.5 34.5L20 45L32 50L44 45L46.5 34.5L52 31L48 48.5L32 ${r1(ky)}L16 48.5Z" fill="${p.aHi}"/>`,
      }
    }
    case "bind": {
      const [wL, wR] = g.walls
      const barY = r1((ly + ry) / 2)
      return {
        subjectTransform: "", ghostSvg: "",
        maskCut: `<rect x="${wL}" y="${r1(barY - 4)}" width="${r1(lx - wL + 3)}" height="8" fill="#000"/><rect x="${r1(rx - 3)}" y="${r1(barY - 4)}" width="${r1(wR - rx + 3)}" height="8" fill="#000"/>`,
        back: "",
        front: `<path d="M${wL} ${r1(barY - 2.6)}H${r1(lx + 2)}V${r1(barY + 2.6)}H${wL}ZM${r1(rx - 2)} ${r1(barY - 2.6)}H${wR}V${r1(barY + 2.6)}H${r1(rx - 2)}Z" fill="${p.aHi}"/>`,
      }
    }
    case "sever": {
      const deg = cut > 0 ? 42 : -42
      return {
        subjectTransform: "", ghostSvg: "",
        maskCut: `<rect x="${r1(hx - 28)}" y="${r1(hy - 4)}" width="56" height="8" transform="rotate(${deg} ${hx} ${hy})" fill="#000"/>`,
        back: "",
        front: `<path d="M${r1(hx - 23)} ${hy}L${r1(hx - 16)} ${r1(hy - 2.8)}H${r1(hx + 16)}L${r1(hx + 23)} ${hy}L${r1(hx + 16)} ${r1(hy + 2.8)}H${r1(hx - 16)}Z" transform="rotate(${deg} ${hx} ${hy})" fill="${p.aHi}"/>`,
      }
    }
    case "seek": {
      // ONE bold pierced crimson eye-diamond at heart + two opposing corner ticks
      return {
        subjectTransform: "", ghostSvg: "",
        maskCut: `<path d="M${hx} ${r1(hy - 6.5)}L${r1(hx + 6.5)} ${hy}L${hx} ${r1(hy + 6.5)}L${r1(hx - 6.5)} ${hy}Z" fill="#000"/>`,
        back: "",
        front: `<path d="M${hx} ${r1(hy - 4.8)}L${r1(hx + 4.8)} ${hy}L${hx} ${r1(hy + 4.8)}L${r1(hx - 4.8)} ${hy}Z" fill="${p.aHi}"/>`,
      }
    }
    case "shift": {
      // ONE bold crimson displacement chevron thrusting the balanced subject right
      return {
        subjectTransform: "translate(34.5 32) scale(0.88) translate(-32 -32)",
        ghostSvg: "",
        maskCut: "<path d=\"M9 19L23 32L9 45V35.5L13 32L9 28.5Z\" fill=\"#000\"/>",
        back: "",
        front: `<path d="M10.5 22L20.5 32L10.5 42V36.2L14.8 32L10.5 27.8Z" fill="${p.aHi}"/>`,
      }
    }
    case "polish": {
      // ONE bold crimson honed corner-star gleam at upper-left (distinct from sever's center diagonal!)
      const x0 = clamp(32 - sx + 2, 13, 21)
      const y0 = clamp(32 - sy + 2, 13, 21)
      return {
        subjectTransform: "", ghostSvg: "",
        maskCut: `<path d="M${x0} ${r1(y0 - 8)}L${r1(x0 + 8)} ${y0}L${x0} ${r1(y0 + 8)}L${r1(x0 - 8)} ${y0}Z" fill="#000"/>`,
        back: "",
        front: `<path d="M${x0} ${r1(y0 - 7.2)}L${r1(x0 + 2.4)} ${r1(y0 - 2.4)}L${r1(x0 + 7.2)} ${y0}L${r1(x0 + 2.4)} ${r1(y0 + 2.4)}L${x0} ${r1(y0 + 7.2)}L${r1(x0 - 2.4)} ${r1(y0 + 2.4)}L${r1(x0 - 7.2)} ${y0}L${r1(x0 - 2.4)} ${r1(y0 - 2.4)}Z" fill="${p.aHi}"/>`,
      }
    }
    case "split": {
      return {
        subjectTransform: "", ghostSvg: "",
        maskCut: `<path d="M${r1(hx - 4.2)} 8H${r1(hx + 4.2)}V56H${r1(hx - 4.2)}Z" fill="#000"/>`,
        back: "",
        front: `<path d="M${r1(hx - 2.6)} 11H${r1(hx + 2.6)}L${hx} 50Z" fill="${p.aHi}"/>`,
      }
    }
    case "merge": {
      const [wL, wR] = g.walls
      return {
        subjectTransform: "", ghostSvg: "", maskCut: "", back: "",
        front:
          `<path d="M${wL} 22L${r1(wL + 10)} 32L${wL} 42Z" fill="${p.aHi}"/>` +
          `<path d="M${wR} 22L${r1(wR - 10)} 32L${wR} 42Z" fill="${p.aMid}"/>`,
      }
    }
    case "wake": {
      const x = r1(clamp(cx, 24, 40))
      return {
        subjectTransform: "translate(32 34) scale(0.94) translate(-32 -32)",
        ghostSvg: "",
        maskCut: `<path d="M${r1(x - 4)} 8H${r1(x + 4)}V${r1(cy + 8)}H${r1(x - 4)}Z" fill="#000"/>`,
        back: "",
        front: `<path d="M${r1(x + 3)} 9L${r1(x - 4)} 22H${r1(x + 1)}L${r1(x - 3)} 32L${r1(x + 5)} 18H${x}Z" fill="${p.aHi}"/>`,
      }
    }
    default:
      return buildMicroActB(act, sub, g, p)
  }
}

/**
 * Full-mode morphology-driven Act builder (size >= 32 px).
 * Every Act adapts to `sub.form` ("flat" | "standing" | "round" | "open" | "long") so no Act reads as a repeated stamp.
 */
function buildFullAct(act: ActId, sub: SubjectPiece, g: GroundPiece, p: Palette, subFacetsSvg: string): ActBuild {
  const s = sub.sockets
  const form = sub.form
  const [hx, hy] = s.heart
  const [cx, cy] = s.crown
  const [lx, ly] = s.flankL
  const [rx, ry] = s.flankR
  const [bx, by] = s.base
  const [sx, sy] = s.span
  const cut = s.cutAngle ?? -32

  switch (act) {
    case "forge": {
      // Grows the missing part of the object itself out of forged arterial red metal!
      if (s.forgePart) {
        // Carve a crisp dark weld-seam just beneath the forged red-metal piece so it emerges cleanly out of steel
        const front = `<path d="${s.forgePart[0]}" fill="${p.aHi}"/><path d="${s.forgePart[1]}" fill="${p.aMid}"/>`
        return { subjectTransform: "", ghostSvg: "", maskCut: "", back: "", front }
      }
      if (form === "round") {
        // Upper-right 90-deg quadrant of the disc/ring forged in glowing red steel
        const r = clamp(Math.min(sx, sy), 14, 21)
        const maskCut = `<path d="M${r1(hx - 1)} ${r1(hy - r - 2)}H${r1(hx + r + 3)}V${r1(hy + 1)}H${r1(hx - 1)}Z" fill="#000"/>`
        const front =
          `<path d="M${hx} ${r1(hy - r)}L${r1(hx + r * 0.78)} ${r1(hy - r * 0.78)}L${r1(hx + r)} ${hy}H${r1(hx + r - 5.2)}L${r1(hx + (r - 5.2) * 0.76)} ${r1(hy - (r - 5.2) * 0.76)}L${hx} ${r1(hy - r + 5.2)}Z" fill="${p.aHi}"/>` +
          `<path d="M${r1(hx + r * 0.78)} ${r1(hy - r * 0.78)}L${r1(hx + r)} ${hy}H${r1(hx + r - 5.2)}L${r1(hx + (r - 5.2) * 0.76)} ${r1(hy - (r - 5.2) * 0.76)}Z" fill="${p.aMid}"/>`
        return { subjectTransform: "", ghostSvg: "", maskCut, back: "", front }
      }
      if (form === "long") {
        // Upper third / spear-tip of the shaft forged in blazing crimson steel
        const splitY = r1(cy + 13)
        const maskCut = `<rect x="8" y="${r1(splitY - 1.5)}" width="48" height="3" fill="#000"/>`
        const front =
          `<path d="M${cx} ${r1(cy - 1)}L${r1(cx - 5.5)} ${r1(splitY - 1.5)}H${cx}Z" fill="${p.aHi}"/>` +
          `<path d="M${cx} ${r1(cy - 1)}L${r1(cx + 5.5)} ${r1(splitY - 1.5)}H${cx}Z" fill="${p.aMid}"/>`
        return { subjectTransform: "", ghostSvg: "", maskCut, back: "", front }
      }
      if (form === "flat") {
        // Upper-right forged red corner shard growing out of a notched seam in the slab
        const x1 = clamp(32 + sx, 44, 52)
        const y0 = clamp(32 - sy, 12, 18)
        const maskCut = `<path d="M${r1(x1 - 14)} ${r1(y0 - 2)}H${r1(x1 + 3)}V${r1(y0 + 14)}L${r1(x1 - 14)} ${r1(y0 - 2)}Z" fill="#000"/>`
        const front =
          `<path d="M${r1(x1 - 11)} ${y0}H${r1(x1 + 1)}V${r1(y0 + 12)}Z" fill="${p.aHi}"/>` +
          `<path d="M${r1(x1 - 5)} ${y0}H${r1(x1 + 1)}V${r1(y0 + 12)}Z" fill="${p.aMid}"/>`
        return { subjectTransform: "", ghostSvg: "", maskCut, back: "", front }
      }
      // "standing" & "open": forged crimson cathedral spire rising cleanly from a masked crown notch
      const dy = 2.5
      const yTop = clamp(cy + dy - 2, 12, 22)
      const maskCut = `<path d="M${cx} ${r1(yTop - 6)}L${r1(cx + 6.5)} ${r1(yTop + 3.5)}L${cx} ${r1(yTop + 8.5)}L${r1(cx - 6.5)} ${r1(yTop + 3.5)}Z" fill="#000"/>`
      const front =
        `<path d="M${cx} ${r1(yTop - 5.5)}L${r1(cx - 5.2)} ${r1(yTop + 3)}L${cx} ${r1(yTop + 7)}Z" fill="${p.aHi}"/>` +
        `<path d="M${cx} ${r1(yTop - 5.5)}L${r1(cx + 5.2)} ${r1(yTop + 3)}L${cx} ${r1(yTop + 7)}Z" fill="${p.aMid}"/>`
      return { subjectTransform: `translate(32 ${r1(32 + dy)}) scale(0.92) translate(-32 -32)`, ghostSvg: "", maskCut, back: "", front }
    }

    case "mend": {
      // Bold, readable-at-32px forged blood-weld & heavy iron clamp bridging the subject's REAL structural break (by form!)
      if (form === "long") {
        // Horizontal shaft snap + heavy crimson repair sleeve/splint clamping the two halves
        const maskCut = `<rect x="10" y="${r1(hy - 2.6)}" width="44" height="5.2" fill="#000"/>`
        const front =
          `<path d="M${r1(hx - 8.5)} ${r1(hy - 3.6)}H${r1(hx + 8.5)}V${hy}H${r1(hx - 8.5)}Z" fill="${p.aHi}"/>` +
          `<path d="M${r1(hx - 8.5)} ${hy}H${r1(hx + 8.5)}V${r1(hy + 3.6)}H${r1(hx - 8.5)}Z" fill="${p.aMid}"/>` +
          `<path d="M${r1(hx - 11.5)} ${r1(hy - 1.5)}H${r1(hx + 11.5)}V${r1(hy + 1.5)}H${r1(hx - 11.5)}Z" fill="${p.aHi}"/>`
        return { subjectTransform: "", ghostSvg: "", maskCut, back: "", front }
      }
      if (form === "round") {
        // Broken diagonal rim cleft + glowing crimson seam + thick outer splice-clamps kept tight inside the ring
        const maskCut = `<rect x="${r1(hx - 24)}" y="${r1(hy - 2.6)}" width="48" height="5.2" transform="rotate(${cut} ${hx} ${hy})" fill="#000"/>`
        const front =
          `<g transform="rotate(${cut} ${hx} ${hy})">` +
          `<path d="M${r1(hx - 14.5)} ${r1(hy - 1.4)}H${r1(hx + 14.5)}V${r1(hy + 1.4)}H${r1(hx - 14.5)}Z" fill="${p.aHi}"/>` +
          `<path d="M${r1(hx - 10.5)} ${r1(hy - 5.4)}H${r1(hx - 6)}V${r1(hy + 5.4)}H${r1(hx - 10.5)}Z" fill="${p.aHi}"/>` +
          `<path d="M${r1(hx + 6)} ${r1(hy - 5.4)}H${r1(hx + 10.5)}V${r1(hy + 5.4)}H${r1(hx + 6)}Z" fill="${p.aMid}"/>` +
          `</g>`
        return { subjectTransform: "", ghostSvg: "", maskCut, back: "", front }
      }
      if (form === "open") {
        // Vertical fracture across span fused by a heavy riveted horizontal crimson splice-bar
        const maskCut = `<rect x="${r1(hx - 2.6)}" y="10" width="5.2" height="44" fill="#000"/>`
        const front =
          `<path d="M${r1(hx - 1.4)} 15H${r1(hx + 1.4)}V49H${r1(hx - 1.4)}Z" fill="${p.aMid}"/>` +
          `<path d="M${r1(hx - 9.5)} ${r1(hy - 3.6)}H${r1(hx + 9.5)}V${hy}H${r1(hx - 9.5)}Z" fill="${p.aHi}"/>` +
          `<path d="M${r1(hx - 9.5)} ${hy}H${r1(hx + 9.5)}V${r1(hy + 3.6)}H${r1(hx - 9.5)}Z" fill="${p.aMid}"/>`
        return { subjectTransform: "", ghostSvg: "", maskCut, back: "", front }
      }
      // "flat" & "standing": bold kintsugi-of-blood diagonal seam + ONE unmistakable heavy perpendicular weld-clamp (crystal clear at 32 px!)
      const maskCut = `<rect x="${r1(hx - 26)}" y="${r1(hy - 2.8)}" width="52" height="5.6" transform="rotate(${cut} ${hx} ${hy})" fill="#000"/>`
      const front =
        `<g transform="rotate(${cut} ${hx} ${hy})">` +
        `<path d="M${r1(hx - 17)} ${r1(hy - 1.5)}H${r1(hx + 17)}V${r1(hy + 1.5)}H${r1(hx - 17)}Z" fill="${p.aHi}"/>` +
        `<path d="M${r1(hx - 3.2)} ${r1(hy - 8)}H${r1(hx + 3.2)}V${hy}H${r1(hx - 3.2)}Z" fill="${p.aHi}"/>` +
        `<path d="M${r1(hx - 3.2)} ${hy}H${r1(hx + 3.2)}V${r1(hy + 8)}H${r1(hx - 3.2)}Z" fill="${p.aMid}"/>` +
        `</g>`
      return { subjectTransform: "", ghostSvg: "", maskCut, back: "", front }
    }

    case "surge": {
      // Physically bends/shears the Subject itself into motion + form-specific crimson velocity wake!
      if (form === "long") {
        // Cants the shaft forward +18 deg with a razor crimson slipstream edge along its trailing spine
        const front =
          `<path d="M13 42L27 17L31 19L19 42Z" fill="${p.aHi}"/>` +
          `<path d="M10 47L21 28L24 30L14 47Z" fill="${p.aMid}"/>`
        return {
          subjectTransform: "translate(35 32) rotate(18) scale(0.92) translate(-32 -32)",
          ghostSvg: "", maskCut: "", back: "", front,
        }
      }
      if (form === "round") {
        // Circular form streaks forward right leaving a tapered crimson comet-plume off its left rim
        const dx = 4.5
        const tipX = clamp(lx + dx + 3, 19, 30)
        const maskCut = `<path d="M9 ${r1(hy - 9)}H${r1(tipX + 2)}L${r1(tipX - 3)} ${r1(hy + 9)}H9Z" fill="#000"/>`
        const front =
          `<path d="M10 ${r1(hy - 7.5)}L${r1(tipX + 2)} ${r1(hy - 4.5)}L${r1(tipX - 1)} ${hy}H14Z" fill="${p.aHi}"/>` +
          `<path d="M14 ${hy}H${r1(tipX - 1)}L${r1(tipX + 1)} ${r1(hy + 5)}L10 ${r1(hy + 7.5)}Z" fill="${p.aMid}"/>`
        return {
          subjectTransform: `translate(${r1(32 + dx)} 32) scale(0.88) translate(-32 -32)`,
          ghostSvg: "", maskCut, back: "", front,
        }
      }
      // "flat", "standing", "open": shears the subject itself forward (skewX -13) + forged crimson trailing thrust-blades
      const dx = 4
      const slx = clamp(32 + (lx - 32) * 0.88 + dx, 16, 28)
      const tailX = clamp(g.walls[0] + 2.5, 10.5, 13.5)
      const y1 = clamp(ly - 6, 19, 28)
      const y2 = clamp(ly + 6, 36, 45)
      const maskCut =
        `<path d="M${tailX} ${r1(y1 - 3.6)}H${r1(slx + 3.5)}L${r1(slx + 0.5)} ${r1(y1 + 3.6)}H${tailX}Z" fill="#000"/>` +
        `<path d="M${tailX} ${r1(y2 - 3.4)}H${r1(slx + 2)}L${r1(slx - 1)} ${r1(y2 + 3.4)}H${tailX}Z" fill="#000"/>`
      const front =
        `<path d="M${tailX} ${r1(y1 - 2.8)}H${r1(slx + 3)}L${r1(slx + 1)} ${r1(y1 + 0.6)}H${r1(tailX + 3.5)}Z" fill="${p.aHi}"/>` +
        `<path d="M${r1(tailX + 3.5)} ${r1(y1 + 0.6)}H${r1(slx + 1)}L${r1(slx - 0.5)} ${r1(y1 + 2.8)}H${r1(tailX + 1.5)}Z" fill="${p.aMid}"/>` +
        `<path d="M${r1(tailX + 2)} ${r1(y2 - 2.6)}H${r1(slx + 1.5)}L${r1(slx - 0.5)} ${r1(y2 + 0.6)}H${r1(tailX + 5)}Z" fill="${p.aHi}"/>` +
        `<path d="M${r1(tailX + 5)} ${r1(y2 + 0.6)}H${r1(slx - 0.5)}L${r1(slx - 2)} ${r1(y2 + 2.8)}H${r1(tailX + 3)}Z" fill="${p.aMid}"/>`
      return {
        subjectTransform: `translate(${r1(32 + dx)} 32) skewX(-13) scale(0.88) translate(-32 -32)`,
        ghostSvg: "", maskCut, back: "", front,
      }
    }

    case "ward": {
      // Closes tightly around the subject's actual contour by `form` — NEVER amputates!
      const pinch = g.wardPinch ?? 0
      if (form === "round") {
        // Armored twin crimson crescent jaws wrapping tightly around the circular perimeter
        const r = clamp(Math.max(sx, sy) * 0.84 + 3.2, 16.5, 20.5)
        const rIn = r - 3.6
        const front =
          `<path d="M${r1(32 - r * 0.35)} ${r1(32 - r)}L${r1(32 - r)} ${r1(32 - r * 0.35)}V${r1(32 + r * 0.35)}L${r1(32 - r * 0.35)} ${r1(32 + r)}L${r1(32 - rIn * 0.32)} ${r1(32 + rIn)}L${r1(32 - rIn)} ${r1(32 + rIn * 0.32)}V${r1(32 - rIn * 0.32)}L${r1(32 - rIn * 0.32)} ${r1(32 - rIn)}Z" fill="${p.aHi}"/>` +
          `<path d="M${r1(32 + r * 0.35)} ${r1(32 - r)}L${r1(32 + r)} ${r1(32 - r * 0.35)}V${r1(32 + r * 0.35)}L${r1(32 + r * 0.35)} ${r1(32 + r)}L${r1(32 + rIn * 0.32)} ${r1(32 + rIn)}L${r1(32 + rIn)} ${r1(32 + rIn * 0.32)}V${r1(32 - rIn * 0.32)}L${r1(32 + rIn * 0.32)} ${r1(32 - rIn)}Z" fill="${p.aMid}"/>`
        return {
          subjectTransform: "translate(32 32) scale(0.82) translate(-32 -32)",
          ghostSvg: "", maskCut: "", back: "", front,
        }
      }
      if (form === "long") {
        // Twin vertical forged crimson scabbard-rails guarding left & right flanks of the tall shaft
        const xL = clamp(32 - sx * 0.84 - 4.2, 12.5, 19)
        const xR = clamp(32 + sx * 0.84 + 4.2, 45, 51.5)
        const front =
          `<path d="M${r1(xL)} 16L${r1(xL + 4)} 19V45L${r1(xL)} 48V16Z" fill="${p.aHi}"/>` +
          `<path d="M${r1(xR)} 16L${r1(xR - 4)} 19V45L${r1(xR)} 48V16Z" fill="${p.aMid}"/>`
        return {
          subjectTransform: "translate(32 32) scale(0.86) translate(-32 -32)",
          ghostSvg: "", maskCut: "", back: "", front,
        }
      }
      if (form === "flat") {
        // Armored bastion top-cap & bottom-keel clamping the slab cleanly
        const yT = clamp(32 - sy * 0.82 - 3.5, 11.5, 16)
        const yB = clamp(32 + sy * 0.82 + 3.5, 48, 52.5)
        const w = clamp(sx * 0.82 + 2 - pinch * 0.5, 14, 19)
        const front =
          `<path d="M${r1(32 - w)} ${r1(yT + 5)}L${r1(32 - w + 4)} ${r1(yT)}H${r1(32 + w - 4)}L${r1(32 + w)} ${r1(yT + 5)}L${r1(32 + w - 3.5)} ${r1(yT + 6.5)}L${r1(32 + w - 6)} ${r1(yT + 3.2)}H${r1(32 - w + 6)}L${r1(32 - w + 3.5)} ${r1(yT + 6.5)}Z" fill="${p.aHi}"/>` +
          `<path d="M${r1(32 - w)} ${r1(yB - 5)}L${r1(32 - w + 4)} ${r1(yB)}H${r1(32 + w - 4)}L${r1(32 + w)} ${r1(yB - 5)}L${r1(32 + w - 3.5)} ${r1(yB - 6.5)}L${r1(32 + w - 6)} ${r1(yB - 3.2)}H${r1(32 - w + 6)}L${r1(32 - w + 3.5)} ${r1(yB - 6.5)}Z" fill="${p.aMid}"/>`
        return {
          subjectTransform: "translate(32 32) scale(0.82) translate(-32 -32)",
          ghostSvg: "", maskCut: "", back: "", front,
        }
      }
      // "standing" & "open": twin forged crimson bastion wing-jaws cradling intact subject from below (echoes brand wings)
      const k = 0.8
      const dy = -3.8
      const sby = r1(32 + (by - 32) * k + dy)
      const keelY = clamp(sby + 7.5, 48, 53.5)
      const jawL = clamp(12 + pinch * 0.5, 12, 16.5)
      const jawR = clamp(52 - pinch * 0.5, 47.5, 52)
      const kneeL = r1(jawL + 2 + pinch)
      const kneeR = r1(jawR - 2 - pinch)
      const front =
        `<path d="M${r1(jawL)} 24L${r1(jawL + 4.2)} 27.5L${r1(kneeL + 3.5)} ${r1(keelY - 9.5)}L32 ${r1(keelY - 4.5)}V${r1(keelY + 1)}L${kneeL} ${r1(keelY - 6)}Z" fill="${p.aHi}"/>` +
        `<path d="M${r1(jawR)} 24L${r1(jawR - 4.2)} 27.5L${r1(kneeR - 3.5)} ${r1(keelY - 9.5)}L32 ${r1(keelY - 4.5)}V${r1(keelY + 1)}L${kneeR} ${r1(keelY - 6)}Z" fill="${p.aMid}"/>`
      return {
        subjectTransform: `translate(32 ${r1(32 + dy)}) scale(${k}) translate(-32 -32)`,
        ghostSvg: "", maskCut: "", back: "", front,
      }
    }

    case "bind": {
      // Conduit clasps lock onto outer flanks (or wrap shaft collar for `long`) and wire into Ground walls
      const k = 0.86
      const [wL, wR] = g.walls
      const barY = r1(32 + ((ly + ry) / 2 - 32) * k)
      const edgeL = clamp(r1(32 + (lx - 32) * k), 16.5, 29)
      const edgeR = clamp(r1(32 + (rx - 32) * k), 35, 47.5)
      const maskCut =
        `<path d="M${wL} ${r1(barY - 4.4)}H${r1(edgeL + 1.8)}V${r1(barY + 4.4)}H${wL}Z" fill="#000"/>` +
        `<path d="M${r1(edgeR - 1.8)} ${r1(barY - 4.4)}H${wR}V${r1(barY + 4.4)}H${r1(edgeR - 1.8)}Z" fill="#000"/>`
      const collar = form === "long"
        ? `<path d="M${r1(edgeL - 1)} ${r1(barY - 3)}H${r1(edgeR + 1)}V${r1(barY)}H${r1(edgeL - 1)}Z" fill="${p.aHi}"/><path d="M${r1(edgeL - 1)} ${r1(barY)}H${r1(edgeR + 1)}V${r1(barY + 3)}H${r1(edgeL - 1)}Z" fill="${p.aMid}"/>`
        : ""
      const front =
        `<path d="M${wL} ${r1(barY - 2.2)}H${r1(edgeL - 3)}L${r1(edgeL - 1.2)} ${r1(barY - 4.2)}L${r1(edgeL + 1.4)} ${r1(barY)}H${wL}Z" fill="${p.aHi}"/>` +
        `<path d="M${wL} ${r1(barY)}H${r1(edgeL + 1.4)}L${r1(edgeL - 1.2)} ${r1(barY + 4.2)}L${r1(edgeL - 3)} ${r1(barY + 2.2)}H${wL}Z" fill="${p.aMid}"/>` +
        `<path d="M${wR} ${r1(barY - 2.2)}H${r1(edgeR + 3)}L${r1(edgeR + 1.2)} ${r1(barY - 4.2)}L${r1(edgeR - 1.4)} ${r1(barY)}H${wR}Z" fill="${p.aHi}"/>` +
        `<path d="M${wR} ${r1(barY)}H${r1(edgeR - 1.4)}L${r1(edgeR + 1.2)} ${r1(barY + 4.2)}L${r1(edgeR + 3)} ${r1(barY + 2.2)}H${wR}Z" fill="${p.aMid}"/>` +
        collar
      return { subjectTransform: `translate(32 32) scale(${k}) translate(-32 -32)`, ghostSvg: "", maskCut, back: "", front }
    }

    case "sever": {
      // Strictly for taking away / removing: cleaves cleanly through a 6.4u dark furrow (opposing mend's angle)
      const slashDeg = cut > 0 ? 42 : -42
      const maskCut = `<rect x="${r1(hx - 28)}" y="${r1(hy - 3.3)}" width="56" height="6.6" transform="rotate(${slashDeg} ${hx} ${hy})" fill="#000"/>`
      const front =
        `<g transform="rotate(${slashDeg} ${hx} ${hy})">` +
        `<path d="M${r1(hx - 23)} ${hy}L${r1(hx - 16.5)} ${r1(hy - 2.4)}H${r1(hx + 16.5)}L${r1(hx + 23)} ${hy}Z" fill="${p.aHi}"/>` +
        `<path d="M${r1(hx - 23)} ${hy}H${r1(hx + 23)}L${r1(hx + 16.5)} ${r1(hy + 2.4)}H${r1(hx - 16.5)}Z" fill="${p.aMid}"/>` +
        `</g>`
      return { subjectTransform: "", ghostSvg: "", maskCut, back: "", front }
    }

    case "seek": {
      // Round forms get 4 cardinal crosshair needles; angular forms get 4 razor corner-brackets + pierced heart diamond
      const k = 0.86
      const shx = r1(32 + (hx - 32) * k)
      const shy = r1(32 + (hy - 32) * k)
      const maskCut = `<path d="M${shx} ${r1(shy - 5)}L${r1(shx + 5)} ${shy}L${shx} ${r1(shy + 5)}L${r1(shx - 5)} ${shy}Z" fill="#000"/>`
      if (form === "round") {
        const r = clamp(Math.max(sx, sy) * k + 1.5, 16, 20)
        const front =
          `<path d="M${shx} ${r1(shy - r - 4)}L${r1(shx + 2.4)} ${r1(shy - r + 2)}H${r1(shx - 2.4)}Z" fill="${p.aHi}"/>` +
          `<path d="M${shx} ${r1(shy + r + 4)}L${r1(shx + 2.4)} ${r1(shy + r - 2)}H${r1(shx - 2.4)}Z" fill="${p.aMid}"/>` +
          `<path d="M${r1(shx - r - 4)} ${shy}L${r1(shx - r + 2)} ${r1(shy - 2.4)}V${r1(shy + 2.4)}Z" fill="${p.aHi}"/>` +
          `<path d="M${r1(shx + r + 4)} ${shy}L${r1(shx + r - 2)} ${r1(shy - 2.4)}V${r1(shy + 2.4)}Z" fill="${p.aMid}"/>` +
          `<path d="M${shx} ${r1(shy - 3.6)}L${r1(shx + 3.6)} ${shy}L${shx} ${r1(shy + 3.6)}L${r1(shx - 3.6)} ${shy}Z" fill="${p.aHi}"/>`
        return { subjectTransform: `translate(32 32) scale(${k}) translate(-32 -32)`, ghostSvg: "", maskCut, back: "", front }
      }
      const x0 = clamp(32 - sx * k - 2.8, 11.5, 18.5)
      const x1 = clamp(32 + sx * k + 2.8, 45.5, 52.5)
      const y0 = clamp(32 - sy * k - 2.8, 11.5, 18.5)
      const y1 = clamp(32 + sy * k + 2.8, 45.5, 52)
      const arm = 8
      const th = 2.8
      const front =
        `<path d="M${r1(x0)} ${r1(y0)}H${r1(x0 + arm)}V${r1(y0 + th)}H${r1(x0 + th)}V${r1(y0 + arm)}H${r1(x0)}Z" fill="${p.aHi}"/>` +
        `<path d="M${r1(x1)} ${r1(y0)}H${r1(x1 - arm)}V${r1(y0 + th)}H${r1(x1 - th)}V${r1(y0 + arm)}H${r1(x1)}Z" fill="${p.aHi}"/>` +
        `<path d="M${r1(x0)} ${r1(y1)}H${r1(x0 + arm)}V${r1(y1 - th)}H${r1(x0 + th)}V${r1(y1 - arm)}H${r1(x0)}Z" fill="${p.aMid}"/>` +
        `<path d="M${r1(x1)} ${r1(y1)}H${r1(x1 - arm)}V${r1(y1 - th)}H${r1(x1 - th)}V${r1(y1 - arm)}H${r1(x1)}Z" fill="${p.aMid}"/>` +
        `<path d="M${shx} ${r1(shy - 3.6)}L${r1(shx + 3.6)} ${shy}L${shx} ${r1(shy + 3.6)}L${r1(shx - 3.6)} ${shy}Z" fill="${p.aHi}"/>`
      return { subjectTransform: `translate(32 32) scale(${k}) translate(-32 -32)`, ghostSvg: "", maskCut, back: "", front }
    }

    case "shift": {
      // NEVER a refresh-button circle! Ghosted shadow-steel afterimage + razor arterial displacement chevron thrusting subject into new place.
      const isDiag = form === "flat" || form === "long"
      const gx = isDiag ? 27 : 26.5
      const gy = isDiag ? 35.5 : 32
      const nx = isDiag ? 36 : 36.5
      const ny = isDiag ? 29.5 : 32
      const ghostSvg = `<g opacity="0.32" transform="translate(${gx} ${gy}) scale(0.76) translate(-32 -32)">${subFacetsSvg}</g>`
      const front = isDiag
        ? `<path d="M12 41L23 30L18.5 29.5L26 26L25.5 33.5L25 32L14.5 43.5Z" fill="${p.aHi}"/>` +
          `<path d="M12 41L14.5 43.5L23.5 34.5L21.5 32.5Z" fill="${p.aMid}"/>`
        : `<path d="M10 23.5L19.5 32L10 40.5V35.5L14 32L10 28.5Z" fill="${p.aHi}"/>` +
          `<path d="M15 26L22 32L15 38V34.8L18 32L15 29.2Z" fill="${p.aMid}"/>`
      const maskCut = isDiag
        ? `<path d="M10 41L22 28L28 24.5L27 35L14.5 45.5Z" fill="#000"/>`
        : `<path d="M9 21.5L24.5 32L9 42.5V21.5Z" fill="#000"/>`
      return {
        subjectTransform: `translate(${nx} ${ny}) scale(0.8) translate(-32 -32)`,
        ghostSvg, maskCut, back: "", front,
      }
    }

    case "polish": {
      // Forged whetstone burnish: razor 4-point steel-glint star + tapered honed bevel hugging upper-left contour (never looks like `sever`!)
      if (form === "long") {
        const xL = clamp(32 - sx * 0.6, 17, 25)
        const front =
          `<path d="M${r1(xL - 2.5)} 15L${r1(xL + 0.5)} 13L${r1(xL + 1.5)} 38L${r1(xL - 2)} 35Z" fill="${p.aMid}"/>` +
          `<path d="M${r1(xL - 1)} 13L${r1(xL + 1.2)} 19L${r1(xL + 6)} 21L${r1(xL + 1.2)} 23L${r1(xL - 1)} 29L${r1(xL - 3.2)} 23L${r1(xL - 8)} 21L${r1(xL - 3.2)} 19Z" fill="${p.aHi}"/>`
        return { subjectTransform: "translate(33 32) scale(0.92) translate(-32 -32)", ghostSvg: "", maskCut: "", back: "", front }
      }
      if (form === "round") {
        const r = clamp(Math.max(sx, sy) * 0.88 + 2.2, 16.5, 20.5)
        const gx = r1(32 - r * 0.72)
        const gy = r1(32 - r * 0.72)
        const front =
          `<path d="M${r1(32 - r)} ${r1(32 + 1)}L${r1(32 - r * 0.76)} ${r1(32 - r * 0.76)}L${r1(32 + 1)} ${r1(32 - r)}L${r1(32 + 0.5)} ${r1(32 - r + 3)}L${r1(32 - (r - 3) * 0.76)} ${r1(32 - (r - 3) * 0.76)}L${r1(32 - r + 3)} ${r1(32 + 0.5)}Z" fill="${p.aMid}"/>` +
          `<path d="M${gx} ${r1(gy - 6.5)}L${r1(gx + 2)} ${r1(gy - 2)}L${r1(gx + 6.5)} ${gy}L${r1(gx + 2)} ${r1(gy + 2)}L${gx} ${r1(gy + 6.5)}L${r1(gx - 2)} ${r1(gy + 2)}L${r1(gx - 6.5)} ${gy}L${r1(gx - 2)} ${r1(gy - 2)}Z" fill="${p.aHi}"/>`
        return { subjectTransform: "translate(33 33) scale(0.88) translate(-32 -32)", ghostSvg: "", maskCut: "", back: "", front }
      }
      // "flat", "standing", "open": honed upper-left L-bevel + razor 4-point whetstone glint star cutting cleanly into upper-left corner
      const x0 = clamp(32 - sx * 0.86, 13, 20)
      const y0 = clamp(32 - sy * 0.86, 13, 20)
      const maskCut = `<path d="M${x0} ${r1(y0 - 8.5)}L${r1(x0 + 8.5)} ${y0}L${x0} ${r1(y0 + 8.5)}L${r1(x0 - 8.5)} ${y0}Z" fill="#000"/>`
      const front =
        `<path d="M${r1(x0 + 4)} ${r1(y0 - 1.5)}H${r1(x0 + 18)}L${r1(x0 + 14)} ${r1(y0 + 2)}H${r1(x0 + 4)}Z" fill="${p.aMid}"/>` +
        `<path d="M${r1(x0 - 1.5)} ${r1(y0 + 4)}V${r1(y0 + 18)}L${r1(x0 + 2)} ${r1(y0 + 14)}V${r1(y0 + 4)}Z" fill="${p.aMid}"/>` +
        `<path d="M${x0} ${r1(y0 - 7.5)}L${r1(x0 + 2.2)} ${r1(y0 - 2.2)}L${r1(x0 + 7.5)} ${y0}L${r1(x0 + 2.2)} ${r1(y0 + 2.2)}L${x0} ${r1(y0 + 7.5)}L${r1(x0 - 2.2)} ${r1(y0 + 2.2)}L${r1(x0 - 7.5)} ${y0}L${r1(x0 - 2.2)} ${r1(y0 - 2.2)}Z" fill="${p.aHi}"/>`
      return { subjectTransform: "translate(33 33) scale(0.88) translate(-32 -32)", ghostSvg: "", maskCut, back: "", front }
    }

    case "split": {
      // Razor vertical crimson wedge drives through center, physically parting the Subject into two offset silver halves!
      const maskCut = `<rect x="${r1(hx - 1.5)}" y="0" width="64" height="64" fill="#000"/>`
      const splitRightMask = `<rect x="0" y="0" width="${r1(hx + 1.5)}" height="64" fill="#000"/>`
      const front =
        `<path d="M${r1(hx - 4.2)} 10H${hx}V52Z" fill="${p.aHi}"/>` +
        `<path d="M${hx} 10H${r1(hx + 4.2)}L${hx} 52Z" fill="${p.aMid}"/>`
      return {
        subjectTransform: "translate(29.2 32) scale(0.88) translate(-32 -32)",
        splitRightMask,
        splitRightTransform: "translate(34.8 32) scale(0.88) translate(-32 -32)",
        ghostSvg: "", maskCut, back: "", front,
      }
    }

    case "merge": {
      // Twin opposing forged crimson anvil-wedges drive inward from both walls, fusing a bright vertical seam at heart
      const [wL, wR] = g.walls
      const edgeL = clamp(r1(32 + (lx - 32) * 0.84), 16, 26)
      const edgeR = clamp(r1(32 + (rx - 32) * 0.84), 38, 48)
      const maskCut = `<rect x="${r1(hx - 1.8)}" y="${r1(hy - 9)}" width="3.6" height="18" fill="#000"/>`
      const front =
        `<path d="M${wL} 22L${r1(edgeL + 1.5)} 32L${wL} 42V36.5L${r1(edgeL - 4)} 32L${wL} 27.5Z" fill="${p.aHi}"/>` +
        `<path d="M${wR} 22L${r1(edgeR - 1.5)} 32L${wR} 42V36.5L${r1(edgeR + 4)} 32L${wR} 27.5Z" fill="${p.aMid}"/>` +
        `<path d="M${hx} ${r1(hy - 8)}L${r1(hx + 2.4)} ${hy}L${hx} ${r1(hy + 8)}L${r1(hx - 2.4)} ${hy}Z" fill="${p.aHi}"/>`
      return { subjectTransform: "translate(32 32) scale(0.84) translate(-32 -32)", ghostSvg: "", maskCut, back: "", front }
    }

    case "wake": {
      // Razor arterial lightning-needle strikes cleanly into crown (tight polygon mask hugging bolt — zero boxy forehead bite!)
      const x = r1(clamp(cx, 24, 40))
      const maskCut =
        `<path d="M${r1(x + 4.5)} 7L${r1(x - 6)} 21.5H${r1(x - 1)}L${r1(x - 4.5)} 31.5L${r1(x + 7)} 15.5H${r1(x + 2)}Z" fill="#000"/>` +
        `<path d="M${hx} ${r1(hy - 5)}L${r1(hx + 5)} ${hy}L${hx} ${r1(hy + 5)}L${r1(hx - 5)} ${hy}Z" fill="#000"/>`
      const front =
        `<path d="M${r1(x + 3.5)} 8.5L${r1(x - 4)} 20H${r1(x + 0.8)}L${r1(x - 2.8)} 29L${r1(x + 5)} 17H${r1(x + 0.2)}Z" fill="${p.aHi}"/>` +
        `<path d="M${hx} ${r1(hy - 3.6)}L${r1(hx + 3.6)} ${hy}L${hx} ${r1(hy + 3.6)}L${r1(hx - 3.6)} ${hy}Z" fill="${p.aHi}"/>`
      return {
        subjectTransform: "translate(32 34.5) scale(0.88) translate(-32 -32)",
        ghostSvg: "", maskCut, back: "", front,
      }
    }
    default:
      return buildFullActB(act, sub, g, p)
  }
}

function renderStateOverlay(ground: GroundPiece, state: QuestState, p: Palette, silhouette: boolean, micro: boolean): string {
  if (silhouette) return ""
  const sw = micro ? 1.8 : 2.4
  switch (state) {
    case "planned":
      return `<path d="${ground.outer}" fill="none" stroke="${p.rimHi}" stroke-width="${micro ? 1.8 : 2}" stroke-dasharray="${micro ? "4 3" : "5 3.5"}" stroke-linejoin="miter"/>`
    case "building":
      return `<path d="${ground.buildingTicks}" fill="none" stroke="${p.rimActive}" stroke-width="${micro ? 2.2 : 2.6}" stroke-linejoin="miter"/>`
    case "judge":
      return (
        `<path d="${ground.outer}" fill="none" stroke="${p.rimHi}" stroke-width="${sw}" stroke-linejoin="miter"/>` +
        (micro ? "" : `<path d="${ground.judgeNotches}" fill="${p.rimActive}"/>`)
      )
    case "live":
      return `<path d="${ground.outer}" fill="none" stroke="${p.rimActive}" stroke-width="${sw}" stroke-linejoin="miter"/>`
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
 * Pure function: (subject, act, ground, state, options) -> compact, fast SVG markup.
 * Automatically switches between micro mode (size <= 28) and full mode (size >= 32 or omitted).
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
  const micro = options.size !== undefined && options.size <= 28
  const p = isSil ? SILHOUETTE_PALETTE : PALETTES[theme][state]
  const g = GROUNDS[ground]
  const sub = SUBJECTS[subject]
  const subFacetsSvg = renderFacets(sub.facets, p)
  const actBuilt = micro
    ? buildMicroAct(act, sub, g, p)
    : buildFullAct(act, sub, g, p, subFacetsSvg)

  const sz = options.size ? ` width="${options.size}" height="${options.size}"` : ""
  const title = options.title ? `<title>${options.title}</title>` : ""

  let groundSvg = ""
  if (!isSil) {
    const fillPlate = state === "live" ? p.plateLive : p.plate
    if (state === "planned") {
      groundSvg = `<path d="${micro ? g.microInner : g.inner}" fill="${p.plate}"/>`
    } else if (micro) {
      // Thinner plate line at small sizes (<= 28 px) so subject dominates cleanly
      groundSvg =
        `<path d="${g.outer}" fill="${p.rimHi}"/>` +
        `<path d="${g.microInner}" fill="${fillPlate}"/>`
    } else {
      groundSvg =
        `<path d="${g.outer}" fill="${p.plate}"/>` +
        `<path d="${g.bevelHi}" fill="${p.rimHi}"/>` +
        `<path d="${g.bevelLo}" fill="${p.rimLo}"/>` +
        `<path d="${g.inner}" fill="${fillPlate}"/>`
    }
  }

  const tier = micro ? "m" : "f"
  const maskId = `${options.idPrefix ?? "qm"}-${tier}-${subject}-${act}-${ground}`
  const maskId2 = `${maskId}-r`
  let defs = ""
  if (actBuilt.maskCut || actBuilt.splitRightMask) {
    defs = "<defs>"
    if (actBuilt.maskCut) {
      defs += `<mask id="${maskId}" maskUnits="userSpaceOnUse"><rect width="64" height="64" fill="#fff"/>${actBuilt.maskCut}</mask>`
    }
    if (actBuilt.splitRightMask) {
      defs += `<mask id="${maskId2}" maskUnits="userSpaceOnUse"><rect width="64" height="64" fill="#fff"/>${actBuilt.splitRightMask}</mask>`
    }
    defs += "</defs>"
  }

  const maskAttr = actBuilt.maskCut ? ` mask="url(#${maskId})"` : ""
  const subTx = actBuilt.subjectTransform ? ` transform="${actBuilt.subjectTransform}"` : ""

  const [seatX, seatY] = micro ? g.microSeat : g.seat
  const seatScale = micro ? g.microScale : g.scale
  const needSeat = !isSil && (seatX !== 32 || seatY !== 32 || seatScale !== 1)
  const seatOpen = needSeat
    ? `<g transform="translate(${seatX} ${seatY}) scale(${seatScale}) translate(-32 -32)">`
    : ""
  const seatClose = needSeat ? "</g>" : ""

  const subjectGroup = `<g${maskAttr}><g${subTx}>${subFacetsSvg}</g></g>`
  const splitRightGroup = actBuilt.splitRightMask
    ? `<g mask="url(#${maskId2})"><g transform="${actBuilt.splitRightTransform ?? ""}">${subFacetsSvg}</g></g>`
    : ""
  const stateSvg = renderStateOverlay(g, state, p, isSil, micro)

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"${sz}>` +
    title + defs + groundSvg + seatOpen + actBuilt.ghostSvg + actBuilt.back + subjectGroup + splitRightGroup + actBuilt.front + seatClose + stateSvg +
    `</svg>`
  )
}

export const ACT_IDS: readonly ActId[] = [
  "forge", "mend", "surge", "ward",
  "bind", "sever", "seek", "shift",
  "polish", "split", "merge", "wake",
  ...ACT_B_IDS,
]
export const GROUND_IDS = Object.keys(GROUNDS) as readonly GroundId[]
export const STATE_IDS: readonly QuestState[] = ["planned", "building", "judge", "live"]
