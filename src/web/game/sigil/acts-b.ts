/**
 * Artist B Acts (`weigh`, `seal`) — morphology-driven forged arterial verbs matching `quest.ts`.
 * Kept in its own file for clean one-line join into `quest.ts` and `catalogue.ts`.
 */
import type { SubjectForm, SubjectSockets } from "./subjects.ts"

export type ActBId = "weigh" | "seal"

export const ACT_B_IDS: readonly ActBId[] = ["weigh", "seal"]

export interface ActBSubjectLike {
  form: SubjectForm
  sockets: SubjectSockets
}

export interface ActBGroundLike {
  walls: readonly [number, number]
  wardPinch?: number
}

export interface ActBPaletteLike {
  aHi: string
  aMid: string
  aLo: string
  void: string
}

export interface ActBResult {
  subjectTransform: string
  ghostSvg: string
  maskCut: string
  splitRightMask?: string
  splitRightTransform?: string
  back: string
  front: string
}

const r1 = (n: number) => Math.round(n * 10) / 10
const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v)

/**
 * Micro-mode builder (size <= 28 px) for `weigh` and `seal`:
 * Keeps subject bold and expresses each Act as ONE unmistakable arterial forged cut/part (>= 3.5u thick).
 */
export function buildMicroActB(
  act: ActBId,
  sub: ActBSubjectLike,
  g: ActBGroundLike,
  p: ActBPaletteLike,
): ActBResult {
  const pinch = g.wardPinch ?? 0
  if (act === "weigh") {
    // Bold crimson balance beam + fulcrum apex + twin diamond weights beneath subject
    const w = clamp(16.5 - pinch * 1.25, 11.5, 16.5)
    const xL = r1(32 - w)
    const xR = r1(32 + w)
    const yB = 44
    const front =
      `<path d="M${xL} ${r1(yB - 1.8)}H${xR}V${r1(yB + 1.8)}H${xL}Z" fill="${p.aHi}"/>` +
      `<path d="M32 ${r1(yB - 1.5)}L26.5 ${r1(yB + 8.5)}H37.5Z" fill="${p.aMid}"/>` +
      `<path d="M${xL} ${r1(yB + 0.5)}L${r1(xL - 3.2)} ${r1(yB + 4.8)}L${xL} ${r1(yB + 8.6)}L${r1(xL + 3.2)} ${r1(yB + 4.8)}Z" fill="${p.aHi}"/>` +
      `<path d="M${xR} ${r1(yB + 0.5)}L${r1(xR - 3.2)} ${r1(yB + 4.8)}L${xR} ${r1(yB + 8.6)}L${r1(xR + 3.2)} ${r1(yB + 4.8)}Z" fill="${p.aMid}"/>`
    return {
      subjectTransform: "translate(32 26.5) scale(0.84) translate(-32 -32)",
      ghostSvg: "",
      maskCut: "",
      back: "",
      front,
    }
  }

  // `seal`: ONE bold hexagonal arterial wax-clasp stamped onto the lower seam with crisp dark core
  const cy = 46
  const maskCut = `<path d="M22.5 ${r1(cy - 8.5)}H41.5L46 ${cy}L41.5 ${r1(cy + 8.5)}H22.5L18 ${cy}Z" fill="#000"/>`
  const front =
    `<path d="M24 ${r1(cy - 7)}H32V${r1(cy + 7)}H24L20 ${cy}Z" fill="${p.aHi}"/>` +
    `<path d="M32 ${r1(cy - 7)}H40L44 ${cy}L40 ${r1(cy + 7)}H32Z" fill="${p.aMid}"/>` +
    `<path d="M32 ${r1(cy - 3.5)}L35.5 ${cy}L32 ${r1(cy + 3.5)}L28.5 ${cy}Z" fill="${p.void}"/>`
  return {
    subjectTransform: "translate(32 29.5) scale(0.92) translate(-32 -32)",
    ghostSvg: "",
    maskCut,
    back: "",
    front,
  }
}

/**
 * Full-mode morphology-driven builder (size >= 32 px) for `weigh` and `seal`.
 * Adapts cleanly to `sub.form` ("flat" | "standing" | "round" | "open" | "long") and Ground pinch.
 */
export function buildFullActB(
  act: ActBId,
  sub: ActBSubjectLike,
  g: ActBGroundLike,
  p: ActBPaletteLike,
): ActBResult {
  const s = sub.sockets
  const form = sub.form
  const pinch = g.wardPinch ?? 0

  if (act === "weigh") {
    // Forged crimson balance beam + central triangular fulcrum + twin suspended diamond tips
    const w = clamp(16.5 - pinch * 1.3, 11, 16.5)
    const xL = r1(32 - w)
    const xR = r1(32 + w)

    if (form === "long") {
      // Tall shaft balanced cleanly atop a central forged fulcrum yoke with flanking diamond tips
      const yB = 44
      const front =
        `<path d="M${xL} ${r1(yB - 1.5)}H32V${r1(yB + 1.5)}H${xL}Z" fill="${p.aHi}"/>` +
        `<path d="M32 ${r1(yB - 1.5)}H${xR}V${r1(yB + 1.5)}H32Z" fill="${p.aMid}"/>` +
        `<path d="M32 ${r1(yB - 2.8)}L27 ${r1(yB + 7.5)}H32Z" fill="${p.aHi}"/>` +
        `<path d="M32 ${r1(yB - 2.8)}L37 ${r1(yB + 7.5)}H32Z" fill="${p.aMid}"/>` +
        `<path d="M${xL} ${r1(yB + 1)}L${r1(xL - 3.1)} ${r1(yB + 4.8)}L${xL} ${r1(yB + 8.4)}L${r1(xL + 3.1)} ${r1(yB + 4.8)}Z" fill="${p.aHi}"/>` +
        `<path d="M${xR} ${r1(yB + 1)}L${r1(xR - 3.1)} ${r1(yB + 4.8)}L${xR} ${r1(yB + 8.4)}L${r1(xR + 3.1)} ${r1(yB + 4.8)}Z" fill="${p.aMid}"/>`
      return {
        subjectTransform: "translate(32 26) scale(0.76) translate(-32 -32)",
        ghostSvg: "",
        maskCut: "",
        back: "",
        front,
      }
    }

    if (form === "round") {
      // Gentle forged yoke beam hugging lower contour + fulcrum apex + twin hanging diamonds
      const yB = 44
      const front =
        `<path d="M${xL} ${r1(yB - 2.2)}L32 ${r1(yB - 0.5)}V${r1(yB + 2)}L${xL} ${r1(yB + 0.4)}Z" fill="${p.aHi}"/>` +
        `<path d="M${xR} ${r1(yB - 2.2)}L32 ${r1(yB - 0.5)}V${r1(yB + 2)}L${xR} ${r1(yB + 0.4)}Z" fill="${p.aMid}"/>` +
        `<path d="M32 ${r1(yB + 1)}L27.5 ${r1(yB + 8.2)}H32Z" fill="${p.aHi}"/>` +
        `<path d="M32 ${r1(yB + 1)}L36.5 ${r1(yB + 8.2)}H32Z" fill="${p.aMid}"/>` +
        `<path d="M${xL} ${r1(yB)}L${r1(xL - 3.1)} ${r1(yB + 4.4)}L${xL} ${r1(yB + 8.2)}L${r1(xL + 3.1)} ${r1(yB + 4.4)}Z" fill="${p.aHi}"/>` +
        `<path d="M${xR} ${r1(yB)}L${r1(xR - 3.1)} ${r1(yB + 4.4)}L${xR} ${r1(yB + 8.2)}L${r1(xR + 3.1)} ${r1(yB + 4.4)}Z" fill="${p.aMid}"/>`
      return {
        subjectTransform: "translate(32 26.5) scale(0.78) translate(-32 -32)",
        ghostSvg: "",
        maskCut: "",
        back: "",
        front,
      }
    }

    // "standing", "flat", "open": horizontal forged balance beam beneath base + faceted fulcrum + twin diamond tips
    const yB = 44
    const front =
      `<path d="M${xL} ${r1(yB - 1.5)}H32V${r1(yB + 1.5)}H${xL}Z" fill="${p.aHi}"/>` +
      `<path d="M32 ${r1(yB - 1.5)}H${xR}V${r1(yB + 1.5)}H32Z" fill="${p.aMid}"/>` +
      `<path d="M32 ${r1(yB - 2.4)}L27 ${r1(yB + 7.8)}H32Z" fill="${p.aHi}"/>` +
      `<path d="M32 ${r1(yB - 2.4)}L37 ${r1(yB + 7.8)}H32Z" fill="${p.aMid}"/>` +
      `<path d="M${xL} ${r1(yB + 1)}L${r1(xL - 3.1)} ${r1(yB + 4.8)}L${xL} ${r1(yB + 8.4)}L${r1(xL + 3.1)} ${r1(yB + 4.8)}Z" fill="${p.aHi}"/>` +
      `<path d="M${xR} ${r1(yB + 1)}L${r1(xR - 3.1)} ${r1(yB + 4.8)}L${xR} ${r1(yB + 8.4)}L${r1(xR + 3.1)} ${r1(yB + 4.8)}Z" fill="${p.aMid}"/>`
    return {
      subjectTransform: "translate(32 26.5) scale(0.78) translate(-32 -32)",
      ghostSvg: "",
      maskCut: "",
      back: "",
      front,
    }
  }

  // `seal`: Heavy hexagonal arterial wax-clasp stamped across the lower seam (`base`)
  const cy = form === "long" ? 41.5 : 44
  const barW = clamp(17.5 - pinch * 1.25, 11.5, 17.5)
  const xL = r1(32 - barW)
  const xR = r1(32 + barW)

  if (form === "long") {
    // Horizontal iron seal-band clamping the lower shaft + hexagonal arterial signet boss
    const maskCut =
      `<rect x="${r1(xL - 1)}" y="${r1(cy - 3.8)}" width="${r1(barW * 2 + 2)}" height="7.6" fill="#000"/>` +
      `<path d="M24.5 ${r1(cy - 8.5)}H39.5L43.5 ${cy}L39.5 ${r1(cy + 8.5)}H24.5L20.5 ${cy}Z" fill="#000"/>`
    const front =
      `<path d="M${xL} ${r1(cy - 2.4)}H32V${cy}H${xL}Z" fill="${p.aHi}"/>` +
      `<path d="M32 ${r1(cy - 2.4)}H${xR}V${cy}H32Z" fill="${p.aMid}"/>` +
      `<path d="M${xL} ${cy}H${xR}V${r1(cy + 2.4)}H${xL}Z" fill="${p.aMid}"/>` +
      `<path d="M26 ${r1(cy - 7)}H32V${r1(cy + 7)}H26L22.5 ${cy}Z" fill="${p.aHi}"/>` +
      `<path d="M32 ${r1(cy - 7)}H38L41.5 ${cy}L38 ${r1(cy + 7)}H32Z" fill="${p.aMid}"/>` +
      `<path d="M32 ${r1(cy - 3.4)}L35.4 ${cy}L32 ${r1(cy + 3.4)}L28.6 ${cy}Z" fill="${p.void}"/>`
    return {
      subjectTransform: "translate(32 30.5) scale(0.9) translate(-32 -32)",
      ghostSvg: "",
      maskCut,
      back: "",
      front,
    }
  }

  if (form === "round") {
    // Hexagonal crimson signet stamped onto the lower rim with angled clasp lugs so center stays open
    const maskCut =
      `<path d="M23.5 ${r1(cy - 8.5)}H40.5L44.5 ${cy}L40.5 ${r1(cy + 8.5)}H23.5L19.5 ${cy}Z" fill="#000"/>` +
      `<path d="M${r1(xL - 1)} ${r1(cy - 5)}L24 ${r1(cy - 2)}V${r1(cy + 3)}L${r1(xL - 1)} ${r1(cy)}Z" fill="#000"/>` +
      `<path d="M${r1(xR + 1)} ${r1(cy - 5)}L40 ${r1(cy - 2)}V${r1(cy + 3)}L${r1(xR + 1)} ${r1(cy)}Z" fill="#000"/>`
    const front =
      `<path d="M${xL} ${r1(cy - 3.8)}L24 ${r1(cy - 1)}V${r1(cy + 2.2)}L${xL} ${r1(cy - 0.6)}Z" fill="${p.aHi}"/>` +
      `<path d="M${xR} ${r1(cy - 3.8)}L40 ${r1(cy - 1)}V${r1(cy + 2.2)}L${xR} ${r1(cy - 0.6)}Z" fill="${p.aMid}"/>` +
      `<path d="M25.5 ${r1(cy - 7)}H32V${r1(cy + 7)}H25.5L21.5 ${cy}Z" fill="${p.aHi}"/>` +
      `<path d="M32 ${r1(cy - 7)}H38.5L42.5 ${cy}L38.5 ${r1(cy + 7)}H32Z" fill="${p.aMid}"/>` +
      `<path d="M32 ${r1(cy - 3.4)}L35.4 ${cy}L32 ${r1(cy + 3.4)}L28.6 ${cy}Z" fill="${p.void}"/>`
    return {
      subjectTransform: "translate(32 29) scale(0.86) translate(-32 -32)",
      ghostSvg: "",
      maskCut,
      back: "",
      front,
    }
  }

  // "flat", "standing", "open": heavy hexagonal wax-clasp stamped across lower seam + horizontal locking tangs
  const bx = clamp(s.base[0], 28, 36)
  const maskCut =
    `<rect x="${r1(xL - 1)}" y="${r1(cy - 3.4)}" width="${r1(barW * 2 + 2)}" height="6.8" fill="#000"/>` +
    `<path d="M${r1(bx - 8.5)} ${r1(cy - 8.5)}H${r1(bx + 8.5)}L${r1(bx + 12.5)} ${cy}L${r1(bx + 8.5)} ${r1(cy + 8.5)}H${r1(bx - 8.5)}L${r1(bx - 12.5)} ${cy}Z" fill="#000"/>`
  const front =
    `<path d="M${xL} ${r1(cy - 2.2)}H${bx}V${r1(cy + 2.2)}H${xL}Z" fill="${p.aHi}"/>` +
    `<path d="M${bx} ${r1(cy - 2.2)}H${xR}V${r1(cy + 2.2)}H${bx}Z" fill="${p.aMid}"/>` +
    `<path d="M${r1(bx - 6.8)} ${r1(cy - 7)}H${bx}V${r1(cy + 7)}H${r1(bx - 6.8)}L${r1(bx - 10.8)} ${cy}Z" fill="${p.aHi}"/>` +
    `<path d="M${bx} ${r1(cy - 7)}H${r1(bx + 6.8)}L${r1(bx + 10.8)} ${cy}L${r1(bx + 6.8)} ${r1(cy + 7)}H${bx}Z" fill="${p.aMid}"/>` +
    `<path d="M${bx} ${r1(cy - 3.4)}L${r1(bx + 3.4)} ${cy}L${bx} ${r1(cy + 3.4)}L${r1(bx - 3.4)} ${cy}Z" fill="${p.void}"/>`
  return {
    subjectTransform: "translate(32 29) scale(0.86) translate(-32 -32)",
    ghostSvg: "",
    maskCut,
    back: "",
    front,
  }
}

export const ACT_CATALOGUE_B = {
  weigh: {
    name: "weigh" as const,
    meaning: "Measure or compare: suspends a forged crimson balance beam with fulcrum and twin diamond tips beneath the subject.",
    useWhen: "The quest benchmarks performance, compares options, measures metrics, scores quality, or weighs trade-offs.",
    avoidWhen: "The quest enforces a strict binary pass/fail gate (use ward) or speeds something up (use surge).",
    near: [
      "weigh", "measure", "benchmark", "compare", "evaluate", "score", "metric", "metrics", "trade-off",
      "pesar", "medir", "comparar", "avaliar", "metrica", "metricas", "pontuar",
      "wiegen", "messen", "vergleichen", "bewerten", "benchmark", "kennzahl",
    ],
  },
  seal: {
    name: "seal" as const,
    meaning: "Lock or freeze: stamps a heavy hexagonal arterial wax-clasp across the subject's lower seam.",
    useWhen: "The quest locks state, freezes a release, archives records, pins immutability, or signs off final proof.",
    avoidWhen: "The quest merely guards a live mutable flow (use ward) or deletes data (use sever).",
    near: [
      "seal", "freeze", "lock down", "archive", "finalize", "immutable", "sign off", "pin",
      "selar", "congelar", "arquivar", "travar", "finalizar", "imutar",
      "versiegeln", "einfrieren", "archivieren", "sperren", "abschliessen", "festschreiben",
    ],
  },
} as const

export const AVOIDED_PAIRS_B = [
  {
    subject: "scale" as const,
    act: "weigh" as const,
    kind: "semantic-double" as const,
    reason: "Both scale and weigh mean 'balance/compare'.",
    prefer: "Use the concrete thing being measured + weigh (e.g. server+weigh, blade+weigh), or scale+forge/polish.",
  },
  {
    subject: "seal" as const,
    act: "seal" as const,
    kind: "semantic-double" as const,
    reason: "Both subject seal and act seal mean 'stamp/attest'.",
    prefer: "Use the thing being sealed + seal (e.g. deed+seal, vault+seal, chronicle+seal), or seal+forge.",
  },
  {
    subject: "target" as const,
    act: "seek" as const,
    kind: "geometry-tight" as const,
    reason: "target already has four cardinal sight-fins; seek's cardinal needles double the perimeter ticks at 20 px.",
    prefer: "Use target+forge/ward/weigh or a concrete subject+seek.",
  },
] as const

export const LEADER_ACTS_B = "weigh(measure/benchmark/compare) seal(lock/freeze/archive)"
