/**
 * Pure compositional quest sigil engine: (subject, act, ground, state, options) -> SVG string.
 *
 * Two-tier optical sizing:
 *   - size <= 28 px (micro): pixel rim, oversized subject filling the field, Act distilled to ONE bold red cue.
 *   - size >= 32 px or omitted (full): two-tone stepped rim, morphology-driven Act (by subject.form), full State overlay.
 *
 * Lazy pack architecture:
 *   - Core 48 subjects live in subjects.ts; Artist A's subjects live in subjects-a.ts and load on demand via ensureSubjects().
 *   - Artist B's pack (subjects-b.ts) plugs in via registerSubjects() / registerSubjectPackLoader() without touching this file.
 */
import {
  SUBJECT_IDS as CORE_SUBJECT_IDS,
  SUBJECTS as CORE_SUBJECTS,
  type Facet,
  type SubjectForm,
  type SubjectId as CoreSubjectId,
  type SubjectPiece,
  type SubjectSockets,
  type Tone,
} from "./subjects.ts"
import { steppedAct, steppedPath } from "./quest-pixels.ts"
import type { SubjectAId } from "./subjects-a.ts"
import type { SubjectBId } from "./subjects-b.ts"
import { ACT_B_IDS, buildFullActB, buildMicroActB, type ActBId } from "./acts-b.ts"

export type { ActBId, CoreSubjectId, Facet, SubjectAId, SubjectBId, SubjectForm, SubjectPiece, SubjectSockets, Tone }

export type SubjectId = CoreSubjectId | SubjectAId | SubjectBId

export type ActId =
  | "forge" | "mend" | "surge" | "ward"
  | "bind" | "sever" | "seek" | "shift"
  | "polish" | "split" | "merge" | "wake"
  | "teach" | "grow"
  | ActBId

export type GroundId = "tile" | "hex" | "shield" | "crest" | "diamond" | "arch"

export type QuestState = "planned" | "building" | "judge" | "live"

export type SigilTheme = "dark" | "light" | "silhouette"

export interface SigilOptions {
  theme?: SigilTheme
  /** Rendered pixel size; <= 28 activates micro mode (larger subject, single-cue act). */
  size?: number
  /** Optional prefix for deterministic SVG mask IDs. */
  idPrefix?: string
  /** Optional accessible <title>. */
  title?: string
}

/** Lightweight name list for Artist A's pack so the first page knows all valid names before loading path data. */
export const SUBJECT_A_NAMES: readonly SubjectAId[] = [
  "panel", "tab", "card", "cursor",
  "sign",
  "ear", "horn", "drum", "mute", "wave",
  "frame",
  "helm", "cloak",
  "pendulum", "calendar", "relay",
  "arrow", "turbine", "comet", "spark",
  "jar", "shelf", "crate", "crystal", "ledger", "bucket", "flask",
  "tower", "pipe", "antenna",
  "compass", "road", "port",
]

/** Lightweight name list for Artist B's pack so the first page knows all valid names before loading path data. */
export const SUBJECT_B_NAMES: readonly SubjectBId[] = [
  "funnel", "rail", "target", "plumb", "lantern", "oracle", "ring", "flag", "podium",
  "badge", "purse", "receipt", "gem", "deed", "bar", "dice", "pawn", "trophy",
  "owl", "maze", "kite", "harp", "deck", "roof", "bed", "bowl", "leaf", "drop", "sun", "pill",
]

export const SUBJECT_IDS: readonly SubjectId[] = [...CORE_SUBJECT_IDS, ...SUBJECT_A_NAMES, ...SUBJECT_B_NAMES]

/** Mutable runtime registry seeded with core 48; extended lazily by ensureSubjects() or registerSubjects(). */
const REGISTRY = new Map<string, SubjectPiece<string>>(
  Object.entries(CORE_SUBJECTS) as [string, SubjectPiece<string>][],
)

const PACK_OF = new Map<string, string>()
for (const id of CORE_SUBJECT_IDS) PACK_OF.set(id, "core")
for (const id of SUBJECT_A_NAMES) PACK_OF.set(id, "a")
for (const id of SUBJECT_B_NAMES) PACK_OF.set(id, "b")

const PACK_LOADERS = new Map<string, () => Promise<Record<string, SubjectPiece<string>>>>([
  ["a", async () => (await import("./subjects-a.ts")).SUBJECTS_A],
  ["b", async () => (await import("./subjects-b.ts")).SUBJECTS_B],
])
const PACK_PROMISES = new Map<string, Promise<void>>()

/** Register additional subject drawings (used by lazy packs and Artist B's subjects-b.ts). */
export function registerSubjects(pieces: Record<string, SubjectPiece<string>>, pack = "custom"): void {
  for (const [id, piece] of Object.entries(pieces)) {
    REGISTRY.set(id, piece)
    if (!PACK_OF.has(id)) PACK_OF.set(id, pack)
  }
}

/** Register a lazy pack loader for future packs (e.g. pack "b" -> import("./subjects-b.ts")). */
export function registerSubjectPackLoader(
  pack: string,
  names: readonly string[],
  loader: () => Promise<Record<string, SubjectPiece<string>>>,
): void {
  for (const name of names) PACK_OF.set(name, pack)
  PACK_LOADERS.set(pack, loader)
}

/** Load only the subject packs required by the given subject IDs (keeps first page light). */
export async function ensureSubjects(ids: readonly string[]): Promise<void> {
  const needed = new Set<string>()
  for (const id of ids) {
    if (REGISTRY.has(id)) continue
    const pack = PACK_OF.get(id)
    if (pack && PACK_LOADERS.has(pack)) needed.add(pack)
  }
  if (!needed.size) return
  await Promise.all(
    Array.from(needed, pack => {
      let pending = PACK_PROMISES.get(pack)
      if (!pending) {
        const load = PACK_LOADERS.get(pack)!
        pending = load().then(pieces => { registerSubjects(pieces, pack) })
        PACK_PROMISES.set(pack, pending)
      }
      return pending
    }),
  )
}

export function getSubjectPiece(id: string): SubjectPiece<string> | undefined {
  return REGISTRY.get(id)
}

export function isSubjectLoaded(id: string): boolean {
  return REGISTRY.has(id)
}

/** Core subjects map kept exported for backwards compatibility. */
export const SUBJECTS = CORE_SUBJECTS

interface GroundPiece {
  id: GroundId
  outer: string
  buildingTicks: string
  judgeNotches: string
  seat: readonly [number, number]
  scale: number
  microSeat: readonly [number, number]
  microScale: number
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
      hi: "#b8adbf", mid: "#87788d", lo: "#574c62", void: "#100d15",
      aHi: "#958498", aMid: "#685873", aLo: "#493d52",
      plate: "#100d15", plateLive: "#100d15",
      rimHi: "#87788d", rimLo: "#47394e", rimActive: "#87788d",
    },
    building: {
      hi: "#fff4ee", mid: "#b8adbf", lo: "#685873", void: "#100d15",
      aHi: "#ff4865", aMid: "#ba2048", aLo: "#741735",
      plate: "#100d15", plateLive: "#100d15",
      rimHi: "#dfced7", rimLo: "#685873", rimActive: "#ff4865",
    },
    judge: {
      hi: "#fff4ee", mid: "#b8adbf", lo: "#685873", void: "#100d15",
      aHi: "#ff4865", aMid: "#ba2048", aLo: "#741735",
      plate: "#100d15", plateLive: "#28131e",
      rimHi: "#fff4ee", rimLo: "#bda9c3", rimActive: "#ff4865",
    },
    live: {
      hi: "#fff4ee", mid: "#d4c0d2", lo: "#80677f", void: "#100d15",
      aHi: "#ff4865", aMid: "#ba2048", aLo: "#741735",
      plate: "#2b111c", plateLive: "#351524",
      rimHi: "#ff4865", rimLo: "#961e42", rimActive: "#ff4865",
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

export const GROUNDS: Record<GroundId, GroundPiece> = {
  tile: {
    id: "tile",
    outer: "M4 32V12H8V8H12V4H52V8H56V12H60V52H56V56H52V60H12V56H8V52H4Z",
    buildingTicks: "M4 24V12H8V8H12V4H24M60 40V52H56V56H52V60H40",
    judgeNotches: "M4 28H10V36H4ZM54 28H60V36H54ZM28 4H36V10H28ZM28 54H36V60H28Z",
    seat: [32, 32], scale: 0.92,
    microSeat: [32, 32], microScale: 1.04,
    walls: [8, 56],
  },
  hex: {
    id: "hex",
    outer: "M6 32V16H12V12H20V8H28V4H36V8H44V12H52V16H58V48H52V52H44V56H36V60H28V56H20V52H12V48H6Z",
    buildingTicks: "M6 28V16H12V12H20V8H24M58 36V48H52V52H44V56H40",
    judgeNotches: "M6 28H12V36H6ZM52 28H58V36H52ZM28 4H36V10H28ZM28 54H36V60H28Z",
    seat: [32, 32], scale: 0.9,
    microSeat: [32, 32], microScale: 1.0,
    walls: [9, 55],
  },
  shield: {
    id: "shield",
    outer: "M6 32V10H10V6H54V10H58V38H54V44H50V48H44V52H40V56H36V60H28V56H24V52H20V48H14V44H10V38H6Z",
    buildingTicks: "M6 22V10H10V6H24M58 28V38H54V44H50V48H44V52",
    judgeNotches: "M6 22H12V30H6ZM52 22H58V30H52ZM28 6H36V12H28ZM28 54H36V60H28Z",
    seat: [32, 30.5], scale: 0.88,
    microSeat: [32, 30.5], microScale: 0.98,
    walls: [10, 54],
    wardPinch: 3.2,
  },
  crest: {
    id: "crest",
    outer: "M8 32V26H4V14H8V10H16V6H20V10H26V8H28V4H36V8H38V10H44V6H48V10H56V14H60V26H56V38H60V44H54V48H48V52H42V56H36V60H28V56H22V52H16V48H10V44H4V38H8Z",
    buildingTicks: "M4 24V14H8V10H16V6H20M60 40V44H54V48H48V52H42V56H38",
    judgeNotches: "M8 28H14V36H8ZM50 28H56V36H50ZM28 4H36V10H28ZM28 54H36V60H28Z",
    seat: [32, 33], scale: 0.9,
    microSeat: [32, 33], microScale: 1.0,
    walls: [10, 54],
  },
  diamond: {
    id: "diamond",
    outer: "M4 32V28H8V24H12V20H16V16H20V12H24V8H28V4H36V8H40V12H44V16H48V20H52V24H56V28H60V36H56V40H52V44H48V48H44V52H40V56H36V60H28V56H24V52H20V48H16V44H12V40H8V36H4Z",
    buildingTicks: "M4 32V28H8V24H12V20H16V16H20V12M60 32V36H56V40H52V44H48V48H44V52",
    judgeNotches: "M4 28H10V36H4ZM54 28H60V36H54ZM28 4H36V10H28ZM28 54H36V60H28Z",
    seat: [32, 32], scale: 0.78,
    microSeat: [32, 32], microScale: 0.88,
    walls: [10, 54],
    wardPinch: 4,
  },
  arch: {
    id: "arch",
    outer: "M8 32V18H14V14H20V10H26V6H38V10H44V14H50V18H56V58H8Z",
    buildingTicks: "M8 28V18H14V14H20V10H26M56 42V58H40",
    judgeNotches: "M8 28H14V36H8ZM50 28H56V36H50ZM28 6H36V12H28ZM28 52H36V58H28Z",
    seat: [32, 35], scale: 0.89,
    microSeat: [32, 35], microScale: 0.99,
    walls: [11, 53],
  },
}

const r1 = (n: number) => Math.round(n * 10) / 10
const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v)

interface ActBuild {
  subjectTransform: string
  ghostSvg: string
  maskCut: string
  /** Optional second masked copy of the subject (used by `split` and whole-again `mend` red-metal re-forging!). */
  secondMask?: string
  secondMaskDefaultBlack?: boolean
  secondTransform?: string
  secondUseArterial?: boolean
  back: string
  front: string
}

/**
 * Helper for WHOLE-AGAIN `mend` (zero slash, zero X, zero forbidden look!):
 * Renders the lower-right repaired shard of the Subject's OWN silhouette in glowing arterial red metal,
 * separated from the silver metal by a fine 1.6u dark weld-hairline, closed by two crisp contour-following stitches.
 */
function buildMendKintsugi(sub: SubjectPiece<string>, p: Palette, micro: boolean): ActBuild {
  const s = sub.sockets
  const form = sub.form
  const [hx, hy] = s.heart
  const sx = s.span[0]
  const sy = s.span[1]

  if (form === "long") {
    // Lower section of the shaft is re-forged flush in glowing red metal across a fine horizontal seam + 2 vertical stitch-pins
    const seamY = r1(clamp(hy + 3, 28, 39))
    const maskCut = `<rect x="0" y="${r1(seamY - 0.8)}" width="64" height="64" fill="#000"/>`
    const secondMask = `<rect x="0" y="${r1(seamY + 0.9)}" width="64" height="64" fill="#fff"/>`
    const stitches = micro
      ? ""
      : `<rect x="${r1(hx - 4.5)}" y="${r1(seamY - 3)}" width="2.4" height="6.2" fill="${p.aHi}"/>` +
        `<rect x="${r1(hx + 2.1)}" y="${r1(seamY - 3)}" width="2.4" height="6.2" fill="${p.aHi}"/>`
    return {
      subjectTransform: "", ghostSvg: "", maskCut,
      secondMask, secondMaskDefaultBlack: true, secondUseArterial: true,
      back: "", front: stitches,
    }
  }

  // "flat", "standing", "round", "open":
  // Stepped jagged kintsugi shard in the lower-right quadrant set back FLUSH in glowing arterial red metal!
  const jx = r1(clamp(hx + (form === "open" ? 0 : 1), 26, 36))
  const jy = r1(clamp(hy + 1, 27, 37))
  // Jagged L-step seam dividing silver upper-left body from re-forged arterial lower-right piece (100% inside the silhouette!)
  const shardPoly = `M${jx} ${r1(jy - 2)}L${r1(jx + 6)} ${r1(jy + 3)}L${r1(jx + 18)} ${r1(jy - 1)}L64 ${r1(jy - 1)}V64H${r1(jx - 3)}V${r1(jy + 10)}Z`
  const maskCut =
    `<path d="${shardPoly}" fill="#000" stroke="#000" stroke-width="${micro ? 2.4 : 2.8}" stroke-linejoin="miter"/>`
  const secondMask = `<path d="${shardPoly}" fill="#fff"/>`

  // Two tiny, tidy horizontal/angled kintsugi stitch-pins sitting RIGHT ON the fine seam (never crossing the whole object!)
  const p1x = r1(clamp(jx + Math.min(sx * 0.45, 7.5), jx + 3, 45))
  const p1y = r1(jy + 0.8)
  const p2x = r1(jx - 1.2)
  const p2y = r1(clamp(jy + Math.min(sy * 0.42, 7.5), jy + 4, 46))
  const stitches = micro
    ? ""
    : `<rect x="${r1(p1x - 1.2)}" y="${r1(p1y - 2.6)}" width="2.4" height="5.2" fill="${p.hi}"/>` +
      `<rect x="${r1(p2x - 2.6)}" y="${r1(p2y - 1.2)}" width="5.2" height="2.4" fill="${p.hi}"/>`

  return {
    subjectTransform: "", ghostSvg: "", maskCut,
    secondMask, secondMaskDefaultBlack: true, secondUseArterial: true,
    back: "", front: stitches,
  }
}

/** A cut through the heart socket. Flip the sprite instead of rotating the
 * finished paths so its two edges stay on the same pixel grid as the subject. */
function sever(hx: number, hy: number, cut: number, p: Palette, micro: boolean): ActBuild {
  const transform = `translate(${hx} ${hy}) scale(1 ${cut > 0 ? -1 : 1})`
  const maskCut = `<path transform="${transform}" d="M-26 20L18 -24H30L-14 20Z" fill="#000"/>`
  const front = `<g transform="${transform}">` +
    `<path d="M-16 16L-14 10L10 -14L16 -16Z" fill="${p.aHi}"/>` +
    `<path d="M-16 16L16 -16L14 -10L-10 14Z" fill="${micro ? p.aHi : p.aMid}"/></g>`
  return { subjectTransform: "", ghostSvg: "", maskCut, back: "", front }
}

function buildMicroAct(act: ActId, sub: SubjectPiece<string>, g: GroundPiece, p: Palette): ActBuild {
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
      const x = r1(clamp(cx, 24, 40))
      const y = r1(clamp(cy + 1, 13, 22))
      return {
        subjectTransform: "", ghostSvg: "",
        maskCut: `<path d="M${x} ${r1(y - 6)}L${r1(x + 7)} ${r1(y + 2)}L${x} ${r1(y + 8)}L${r1(x - 7)} ${r1(y + 2)}Z" fill="#000"/>`,
        back: "",
        front: `<path d="M${x} ${r1(y - 5.5)}L${r1(x + 5.8)} ${r1(y + 1.5)}L${x} ${r1(y + 6.8)}L${r1(x - 5.8)} ${r1(y + 1.5)}Z" fill="${p.aHi}"/>`,
      }
    }
    case "mend":
      return buildMendKintsugi(sub, p, true)

    case "surge": {
      // ZERO crumbs: intact sheared subject pushed right + ONE clean bold swept wake-blade behind its left edge
      const dx = 4.5
      const edgeL = clamp(32 + (lx - 32) * 0.88 + dx - 2.5, 16, 26)
      return {
        subjectTransform: `translate(${r1(32 + dx)} 32) skewX(-9) scale(0.88) translate(-32 -32)`,
        ghostSvg: "", maskCut: "", back: "",
        front: `<path d="M9 ${r1(ly - 4)}H${r1(edgeL)}L${r1(edgeL - 2.5)} ${r1(ly + 3.5)}H12Z" fill="${p.aHi}"/>`,
      }
    }
    case "ward": {
      const ky = clamp(by + 3.5, 48, 55)
      return {
        subjectTransform: "translate(32 29) scale(0.9) translate(-32 -32)",
        ghostSvg: "", maskCut: "", back: "",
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
    case "sever": return sever(hx, hy, cut, p, true)
    case "seek": {
      return {
        subjectTransform: "", ghostSvg: "",
        maskCut: `<path d="M${hx} ${r1(hy - 6.5)}L${r1(hx + 6.5)} ${hy}L${hx} ${r1(hy + 6.5)}L${r1(hx - 6.5)} ${hy}Z" fill="#000"/>`,
        back: "",
        front: `<path d="M${hx} ${r1(hy - 4.8)}L${r1(hx + 4.8)} ${hy}L${hx} ${r1(hy + 4.8)}L${r1(hx - 4.8)} ${hy}Z" fill="${p.aHi}"/>`,
      }
    }
    case "shift": {
      return {
        subjectTransform: "translate(34.5 32) scale(0.88) translate(-32 -32)",
        ghostSvg: "",
        maskCut: "<path d=\"M9 19L23 32L9 45V35.5L13 32L9 28.5Z\" fill=\"#000\"/>",
        back: "",
        front: `<path d="M10.5 22L20.5 32L10.5 42V36.2L14.8 32L10.5 27.8Z" fill="${p.aHi}"/>`,
      }
    }
    case "polish": {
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
        maskCut: `<path d="M${r1(x + 4.5)} 7L${r1(x - 6)} 22H${r1(x - 1)}L${r1(x - 4.5)} 33L${r1(x + 7)} 16H${r1(x + 2)}Z" fill="#000"/>`,
        back: "",
        front: `<path d="M${r1(x + 3)} 9L${r1(x - 4)} 22H${r1(x + 1)}L${r1(x - 3)} 32L${r1(x + 5)} 18H${x}Z" fill="${p.aHi}"/>`,
      }
    }
    case "teach": {
      // Three bold crimson illumination rays rising cleanly above the Subject
      return {
        subjectTransform: "translate(32 35.5) scale(0.88) translate(-32 -32)",
        ghostSvg: "", maskCut: "", back: "",
        front:
          `<path d="M30 8H34L33 17H31Z" fill="${p.aHi}"/>` +
          `<path d="M16 11L20 9.5L25 18L22 20Z" fill="${p.aHi}"/>` +
          `<path d="M48 11L44 9.5L39 18L42 20Z" fill="${p.aMid}"/>`,
      }
    }
    case "grow": {
      // One bold upward expanding crimson chevron crown
      return {
        subjectTransform: "translate(32 35) scale(0.88) translate(-32 -32)",
        ghostSvg: "", maskCut: "", back: "",
        front: `<path d="M17 20L32 9L47 20L43.5 23.5L32 14.8L20.5 23.5Z" fill="${p.aHi}"/>`,
      }
    }
    default:
      return buildMicroActB(act, sub, g, p)
  }
}

function buildFullAct(act: ActId, sub: SubjectPiece<string>, g: GroundPiece, p: Palette, subFacetsSvg: string): ActBuild {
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
      if (s.forgePart) {
        const front = `<path d="${s.forgePart[0]}" fill="${p.aHi}"/><path d="${s.forgePart[1]}" fill="${p.aMid}"/>`
        return { subjectTransform: "", ghostSvg: "", maskCut: "", back: "", front }
      }
      if (form === "round") {
        const r = clamp(Math.min(sx, sy), 14, 21)
        const maskCut = `<path d="M${r1(hx - 1)} ${r1(hy - r - 2)}H${r1(hx + r + 3)}V${r1(hy + 1)}H${r1(hx - 1)}Z" fill="#000"/>`
        const front =
          `<path d="M${hx} ${r1(hy - r)}L${r1(hx + r * 0.78)} ${r1(hy - r * 0.78)}L${r1(hx + r)} ${hy}H${r1(hx + r - 5.2)}L${r1(hx + (r - 5.2) * 0.76)} ${r1(hy - (r - 5.2) * 0.76)}L${hx} ${r1(hy - r + 5.2)}Z" fill="${p.aHi}"/>` +
          `<path d="M${r1(hx + r * 0.78)} ${r1(hy - r * 0.78)}L${r1(hx + r)} ${hy}H${r1(hx + r - 5.2)}L${r1(hx + (r - 5.2) * 0.76)} ${r1(hy - (r - 5.2) * 0.76)}Z" fill="${p.aMid}"/>`
        return { subjectTransform: "", ghostSvg: "", maskCut, back: "", front }
      }
      if (form === "long") {
        const splitY = r1(cy + 13)
        const maskCut = `<rect x="8" y="${r1(splitY - 1.5)}" width="48" height="3" fill="#000"/>`
        const front =
          `<path d="M${cx} ${r1(cy - 1)}L${r1(cx - 5.5)} ${r1(splitY - 1.5)}H${cx}Z" fill="${p.aHi}"/>` +
          `<path d="M${cx} ${r1(cy - 1)}L${r1(cx + 5.5)} ${r1(splitY - 1.5)}H${cx}Z" fill="${p.aMid}"/>`
        return { subjectTransform: "", ghostSvg: "", maskCut, back: "", front }
      }
      if (form === "flat") {
        const x1 = clamp(32 + sx, 44, 52)
        const y0 = clamp(32 - sy, 12, 18)
        const maskCut = `<path d="M${r1(x1 - 14)} ${r1(y0 - 2)}H${r1(x1 + 3)}V${r1(y0 + 14)}L${r1(x1 - 14)} ${r1(y0 - 2)}Z" fill="#000"/>`
        const front =
          `<path d="M${r1(x1 - 11)} ${y0}H${r1(x1 + 1)}V${r1(y0 + 12)}Z" fill="${p.aHi}"/>` +
          `<path d="M${r1(x1 - 5)} ${y0}H${r1(x1 + 1)}V${r1(y0 + 12)}Z" fill="${p.aMid}"/>`
        return { subjectTransform: "", ghostSvg: "", maskCut, back: "", front }
      }
      const dy = 2.5
      const yTop = clamp(cy + dy - 2, 12, 22)
      const maskCut = `<path d="M${cx} ${r1(yTop - 6)}L${r1(cx + 6.5)} ${r1(yTop + 3.5)}L${cx} ${r1(yTop + 8.5)}L${r1(cx - 6.5)} ${r1(yTop + 3.5)}Z" fill="#000"/>`
      const front =
        `<path d="M${cx} ${r1(yTop - 5.5)}L${r1(cx - 5.2)} ${r1(yTop + 3)}L${cx} ${r1(yTop + 7)}Z" fill="${p.aHi}"/>` +
        `<path d="M${cx} ${r1(yTop - 5.5)}L${r1(cx + 5.2)} ${r1(yTop + 3)}L${cx} ${r1(yTop + 7)}Z" fill="${p.aMid}"/>`
      return { subjectTransform: `translate(32 ${r1(32 + dy)}) scale(0.92) translate(-32 -32)`, ghostSvg: "", maskCut, back: "", front }
    }

    case "mend":
      return buildMendKintsugi(sub, p, false)

    case "surge": {
      // ZERO detached crumbs! Intact forward-pitched Subject + 1 or 2 crisp bold arterial slipstream cuts cleanly behind left contour.
      if (form === "long") {
        // Gentle +12 deg cant + ONE bold swept crimson slipstream wing cleanly hugging its left spine (no scraps!)
        const front =
          `<path d="M14 37L25 15H30L20.5 37Z" fill="${p.aHi}"/>` +
          `<path d="M18.5 37L27 19H30L20.5 37Z" fill="${p.aMid}"/>`
        return {
          subjectTransform: "translate(36 32) rotate(12) scale(0.9) translate(-32 -32)",
          ghostSvg: "", maskCut: "", back: "", front,
        }
      }
      if (form === "round") {
        const dx = 5
        const edgeL = clamp(32 + (lx - 32) * 0.86 + dx - 1.8, 16, 26)
        const front =
          `<path d="M10 ${r1(hy - 6.5)}H${r1(edgeL)}L${r1(edgeL - 2.5)} ${hy}H13.5Z" fill="${p.aHi}"/>` +
          `<path d="M13.5 ${hy}H${r1(edgeL - 2.5)}L${r1(edgeL)} ${r1(hy + 6.5)}H10Z" fill="${p.aMid}"/>`
        return {
          subjectTransform: `translate(${r1(32 + dx)} 32) scale(0.86) translate(-32 -32)`,
          ghostSvg: "", maskCut: "", back: "", front,
        }
      }
      // "flat", "standing", "open": clean forward shear (skewX -9) + 2 bold wake-blades stopping 1.5u clear of silver (ZERO crumbs!)
      const dx = 5.5
      const k = 0.84
      const slx = clamp(32 + (lx - 32) * k + dx - 1.8, 16.5, 25.5)
      const tailX = clamp(g.walls[0] + 2.2, 10.2, 13)
      const y1 = clamp(ly - 5.5, 20, 27)
      const y2 = clamp(ly + 5.5, 37, 44)
      const front =
        `<path d="M${tailX} ${r1(y1 - 2.8)}H${r1(slx + 1.5)}L${r1(slx - 0.5)} ${r1(y1 + 0.6)}H${r1(tailX + 3)}Z" fill="${p.aHi}"/>` +
        `<path d="M${r1(tailX + 3)} ${r1(y1 + 0.6)}H${r1(slx - 0.5)}L${r1(slx - 2)} ${r1(y1 + 2.8)}H${r1(tailX + 1.2)}Z" fill="${p.aMid}"/>` +
        `<path d="M${r1(tailX + 2)} ${r1(y2 - 2.6)}H${r1(slx)}L${r1(slx - 1.8)} ${r1(y2 + 0.6)}H${r1(tailX + 4.8)}Z" fill="${p.aHi}"/>` +
        `<path d="M${r1(tailX + 4.8)} ${r1(y2 + 0.6)}H${r1(slx - 1.8)}L${r1(slx - 3.2)} ${r1(y2 + 2.8)}H${r1(tailX + 3)}Z" fill="${p.aMid}"/>`
      return {
        subjectTransform: `translate(${r1(32 + dx)} 32) skewX(-9) scale(${k}) translate(-32 -32)`,
        ghostSvg: "", maskCut: "", back: "", front,
      }
    }

    case "ward": {
      const pinch = g.wardPinch ?? 0
      if (form === "round") {
        const r = clamp(Math.max(sx, sy) * 0.84 + 3.2, 16.5, 20.5)
        const rIn = r - 3.6
        const front =
          `<path d="M${r1(32 - r * 0.35)} ${r1(32 - r)}L${r1(32 - r)} ${r1(32 - r * 0.35)}V${r1(32 + r * 0.35)}L${r1(32 - r * 0.35)} ${r1(32 + r)}L${r1(32 - rIn * 0.32)} ${r1(32 + rIn)}L${r1(32 - rIn)} ${r1(32 + rIn * 0.32)}V${r1(32 - rIn * 0.32)}L${r1(32 - rIn * 0.32)} ${r1(32 - rIn)}Z" fill="${p.aHi}"/>` +
          `<path d="M${r1(32 + r * 0.35)} ${r1(32 - r)}L${r1(32 + r)} ${r1(32 - r * 0.35)}V${r1(32 + r * 0.35)}L${r1(32 + r * 0.35)} ${r1(32 + r)}L${r1(32 + rIn * 0.32)} ${r1(32 + rIn)}L${r1(32 + rIn)} ${r1(32 + rIn * 0.32)}V${r1(32 - rIn * 0.32)}L${r1(32 + rIn * 0.32)} ${r1(32 - rIn)}Z" fill="${p.aMid}"/>`
        return { subjectTransform: "translate(32 32) scale(0.82) translate(-32 -32)", ghostSvg: "", maskCut: "", back: "", front }
      }
      if (form === "long") {
        const xL = clamp(32 - sx * 0.84 - 4.2, 12.5, 19)
        const xR = clamp(32 + sx * 0.84 + 4.2, 45, 51.5)
        const front =
          `<path d="M${r1(xL)} 16L${r1(xL + 4)} 19V45L${r1(xL)} 48V16Z" fill="${p.aHi}"/>` +
          `<path d="M${r1(xR)} 16L${r1(xR - 4)} 19V45L${r1(xR)} 48V16Z" fill="${p.aMid}"/>`
        return { subjectTransform: "translate(32 32) scale(0.86) translate(-32 -32)", ghostSvg: "", maskCut: "", back: "", front }
      }
      if (form === "flat") {
        const yT = clamp(32 - sy * 0.82 - 3.5, 11.5, 16)
        const yB = clamp(32 + sy * 0.82 + 3.5, 48, 52.5)
        const w = clamp(sx * 0.82 + 2 - pinch * 0.5, 14, 19)
        const front =
          `<path d="M${r1(32 - w)} ${r1(yT + 5)}L${r1(32 - w + 4)} ${r1(yT)}H${r1(32 + w - 4)}L${r1(32 + w)} ${r1(yT + 5)}L${r1(32 + w - 3.5)} ${r1(yT + 6.5)}L${r1(32 + w - 6)} ${r1(yT + 3.2)}H${r1(32 - w + 6)}L${r1(32 - w + 3.5)} ${r1(yT + 6.5)}Z" fill="${p.aHi}"/>` +
          `<path d="M${r1(32 - w)} ${r1(yB - 5)}L${r1(32 - w + 4)} ${r1(yB)}H${r1(32 + w - 4)}L${r1(32 + w)} ${r1(yB - 5)}L${r1(32 + w - 3.5)} ${r1(yB - 6.5)}L${r1(32 + w - 6)} ${r1(yB - 3.2)}H${r1(32 - w + 6)}L${r1(32 - w + 3.5)} ${r1(yB - 6.5)}Z" fill="${p.aMid}"/>`
        return { subjectTransform: "translate(32 32) scale(0.82) translate(-32 -32)", ghostSvg: "", maskCut: "", back: "", front }
      }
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
      return { subjectTransform: `translate(32 ${r1(32 + dy)}) scale(${k}) translate(-32 -32)`, ghostSvg: "", maskCut: "", back: "", front }
    }

    case "bind": {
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

    case "sever": return sever(hx, hy, cut, p, false)
    case "seek": {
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
      return { subjectTransform: `translate(${nx} ${ny}) scale(0.8) translate(-32 -32)`, ghostSvg, maskCut, back: "", front }
    }

    case "polish": {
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
      const maskCut = `<rect x="${r1(hx - 1.5)}" y="0" width="64" height="64" fill="#000"/>`
      const secondMask = `<rect x="0" y="0" width="${r1(hx + 1.5)}" height="64" fill="#000"/>`
      const front =
        `<path d="M${r1(hx - 4.2)} 10H${hx}V52Z" fill="${p.aHi}"/>` +
        `<path d="M${hx} 10H${r1(hx + 4.2)}L${hx} 52Z" fill="${p.aMid}"/>`
      return {
        subjectTransform: "translate(29.2 32) scale(0.88) translate(-32 -32)",
        secondMask,
        secondTransform: "translate(34.8 32) scale(0.88) translate(-32 -32)",
        ghostSvg: "", maskCut, back: "", front,
      }
    }

    case "merge": {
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
      const x = r1(clamp(cx, 24, 40))
      const maskCut =
        `<path d="M${r1(x + 4.5)} 7L${r1(x - 6)} 21.5H${r1(x - 1)}L${r1(x - 4.5)} 31.5L${r1(x + 7)} 15.5H${r1(x + 2)}Z" fill="#000"/>` +
        `<path d="M${hx} ${r1(hy - 5)}L${r1(hx + 5)} ${hy}L${hx} ${r1(hy + 5)}L${r1(hx - 5)} ${hy}Z" fill="#000"/>`
      const front =
        `<path d="M${r1(x + 3.5)} 8.5L${r1(x - 4)} 20H${r1(x + 0.8)}L${r1(x - 2.8)} 29L${r1(x + 5)} 17H${r1(x + 0.2)}Z" fill="${p.aHi}"/>` +
        `<path d="M${hx} ${r1(hy - 3.6)}L${r1(hx + 3.6)} ${hy}L${hx} ${r1(hy + 3.6)}L${r1(hx - 3.6)} ${hy}Z" fill="${p.aHi}"/>`
      return { subjectTransform: "translate(32 34.5) scale(0.88) translate(-32 -32)", ghostSvg: "", maskCut, back: "", front }
    }

    case "teach": {
      // Artist A act: Explain / Guide / Document — radiating arterial illumination beams fanning from the Subject!
      if (form === "long" || form === "open") {
        // Twin symmetrical angled lantern-beams radiating left & right from the upper third
        const front =
          `<path d="M12 14L23 20L21 23L10 18Z" fill="${p.aHi}"/>` +
          `<path d="M10 26L21 26.5V30L10 30.5Z" fill="${p.aHi}"/>` +
          `<path d="M52 14L41 20L43 23L54 18Z" fill="${p.aMid}"/>` +
          `<path d="M54 26L43 26.5V30L54 30.5Z" fill="${p.aMid}"/>`
        return { subjectTransform: "translate(32 33) scale(0.86) translate(-32 -32)", ghostSvg: "", maskCut: "", back: "", front }
      }
      // "flat", "standing", "round": 3 crisp forged arterial light-beams radiating upward from the upper contour
      const front =
        `<path d="M29.8 8.5H34.2L33 17.5H31Z" fill="${p.aHi}"/>` +
        `<path d="M15.5 11.5L19.5 9.5L25 18.5L22.5 20.5Z" fill="${p.aHi}"/>` +
        `<path d="M48.5 11.5L44.5 9.5L39 18.5L41.5 20.5Z" fill="${p.aMid}"/>`
      return { subjectTransform: "translate(32 36) scale(0.84) translate(-32 -32)", ghostSvg: "", maskCut: "", back: "", front }
    }

    case "grow": {
      // Artist A act: Scale / Expand / Multiply — stepped outward arterial expansion chevrons/fangs pushing the Subject bigger!
      if (form === "round") {
        // Four outward diagonal expansion fangs radiating away from the perimeter (exact opposite of seek's inward lock!)
        const front =
          `<path d="M12 12H21L18.5 14.8H14.8V18.5L12 21Z" fill="${p.aHi}"/>` +
          `<path d="M52 12H43L45.5 14.8H49.2V18.5L52 21Z" fill="${p.aHi}"/>` +
          `<path d="M12 52H21L18.5 49.2H14.8V45.5L12 43Z" fill="${p.aMid}"/>` +
          `<path d="M52 52H43L45.5 49.2H49.2V45.5L52 43Z" fill="${p.aMid}"/>`
        return { subjectTransform: "translate(32 32) scale(0.84) translate(-32 -32)", ghostSvg: "", maskCut: "", back: "", front }
      }
      if (form === "long") {
        // Stepped ascending expansion chevrons flanking the upper shaft upward
        const front =
          `<path d="M14 27L22 18V23L14 31Z" fill="${p.aHi}"/>` +
          `<path d="M50 27L42 18V23L50 31Z" fill="${p.aMid}"/>` +
          `<path d="M18 16L25 10V14.5L18 20Z" fill="${p.aHi}"/>` +
          `<path d="M46 16L39 10V14.5L46 20Z" fill="${p.aMid}"/>`
        return { subjectTransform: "translate(32 34) scale(0.86) translate(-32 -32)", ghostSvg: "", maskCut: "", back: "", front }
      }
      // "flat", "standing", "open": twin stepped ascending crimson expansion chevrons crowning the Subject upward
      const front =
        `<path d="M16 21L32 9.5L48 21L44.8 24L32 14.5L19.2 24Z" fill="${p.aHi}"/>` +
        `<path d="M21 26.5L32 18.5L43 26.5L40.5 29L32 22.8L23.5 29Z" fill="${p.aMid}"/>`
      return { subjectTransform: "translate(32 37.5) scale(0.8) translate(-32 -32)", ghostSvg: "", maskCut: "", back: "", front }
    }
    default:
      return buildFullActB(act, sub, g, p)
  }
}

/** All plates start at the left edge and run clockwise, so the top and
 * bottom halves can use distinct metal colours without an extra bevel path. */
function pixelFrame(g: GroundPiece, state: QuestState, p: Palette, micro: boolean): string {
  const width = micro ? 3 : 4
  const dashed = state === "planned" ? ' stroke-dasharray="6 4"' : ""
  const rim = state === "building" ? p.rimLo : p.rimHi
  const plate = state === "live" ? p.plateLive : p.plate
  const base = `<path d="${g.outer}" fill="${plate}" stroke="${rim}" stroke-width="${width}"${dashed}/>`
  if (state === "building") {
    return base + `<path d="${g.outer}" fill="none" stroke="${p.rimHi}" stroke-width="${width}" pathLength="100" stroke-dasharray="50 50"/>` +
      `<path d="${g.buildingTicks}" fill="none" stroke="${p.rimActive}" stroke-width="${width}"/>`
  }
  if (state === "judge" && !micro) return base + `<path d="${g.judgeNotches}" fill="${p.rimActive}"/>`
  return base
}

function renderFacets(facets: readonly Facet[], p: Palette, arterial = false): string {
  let out = ""
  for (let i = 0; i < facets.length; i++) {
    const f = facets[i]!
    const rule = f.rule ? ` fill-rule="${f.rule}"` : ""
    const fill = arterial
      ? (f.t === "void" ? p.void : f.t === "hi" ? p.aHi : f.t === "mid" ? p.aMid : p.aLo)
      : p[f.t]
    out += `<path d="${steppedPath(f.d)}" fill="${fill}"${rule}/>`
  }
  return out
}

/** Render a standalone solo Subject SVG (requires subject pack to be loaded via ensureSubjects() for lazy packs). */
export function subjectSvg(subject: SubjectId | string, options: SigilOptions = {}): string {
  const sub = REGISTRY.get(subject)
  if (!sub) throw new Error(`Subject "${subject}" is not loaded. Call ensureSubjects(["${subject}"]) first.`)
  const theme = options.theme ?? "dark"
  const p = theme === "silhouette" ? SILHOUETTE_PALETTE : PALETTES[theme].building
  const sz = options.size ? ` width="${options.size}" height="${options.size}"` : ""
  const title = options.title ? `<title>${options.title}</title>` : ""
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" shape-rendering="crispEdges"${sz}>${title}${renderFacets(sub.facets, p)}</svg>`
}

/**
 * Pure function: (subject, act, ground, state, options) -> compact, fast SVG markup.
 * Automatically selects micro tier (size <= 28) vs full tier (size >= 32 or omitted).
 */
export function questSigil(
  subject: SubjectId | string,
  act: ActId,
  ground: GroundId,
  state: QuestState = "building",
  options: SigilOptions = {},
): string {
  const sub = REGISTRY.get(subject)
  if (!sub) throw new Error(`Subject "${subject}" is not loaded. Call ensureSubjects(["${subject}"]) first.`)
  const theme = options.theme ?? "dark"
  const isSil = theme === "silhouette"
  const micro = options.size !== undefined && options.size <= 28
  const p = isSil ? SILHOUETTE_PALETTE : PALETTES[theme][state]
  const g = GROUNDS[ground]
  const subFacetsSvg = renderFacets(sub.facets, p)
  const actBuilt = micro
    ? buildMicroAct(act, sub, g, p)
    : buildFullAct(act, sub, g, p, subFacetsSvg)

  const sz = options.size ? ` width="${options.size}" height="${options.size}"` : ""
  const title = options.title ? `<title>${options.title}</title>` : ""

  const groundSvg = isSil ? "" : pixelFrame(g, state, p, micro)

  const tier = micro ? "m" : "f"
  const maskId = `${options.idPrefix ?? "qm"}-${tier}-${subject}-${act}-${ground}`
  const maskId2 = `${maskId}-2`
  let defs = ""
  if (actBuilt.maskCut || actBuilt.secondMask) {
    defs = "<defs>"
    if (actBuilt.maskCut) {
      defs += `<mask id="${maskId}" maskUnits="userSpaceOnUse"><rect width="64" height="64" fill="#fff"/>${actBuilt.maskCut}</mask>`
    }
    if (actBuilt.secondMask) {
      const bg = actBuilt.secondMaskDefaultBlack ? "#000" : "#fff"
      defs += `<mask id="${maskId2}" maskUnits="userSpaceOnUse"><rect width="64" height="64" fill="${bg}"/>${actBuilt.secondMask}</mask>`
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
  const secondGroup = actBuilt.secondMask
    ? `<g mask="url(#${maskId2})"><g${actBuilt.secondTransform ? ` transform="${actBuilt.secondTransform}"` : ""}>${
        actBuilt.secondUseArterial ? renderFacets(sub.facets, p, true) : subFacetsSvg
      }</g></g>`
    : ""

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" shape-rendering="crispEdges"${sz}>` +
    title + steppedAct(defs) + groundSvg + seatOpen + actBuilt.ghostSvg + steppedAct(actBuilt.back) + subjectGroup + secondGroup + steppedAct(actBuilt.front) + seatClose +
    `</svg>`
  )
}

export const ACT_IDS: readonly ActId[] = [
  "forge", "mend", "surge", "ward",
  "bind", "sever", "seek", "shift",
  "polish", "split", "merge", "wake",
  "teach", "grow",
  ...ACT_B_IDS,
]
export const GROUND_IDS = Object.keys(GROUNDS) as readonly GroundId[]
export const STATE_IDS: readonly QuestState[] = ["planned", "building", "judge", "live"]
