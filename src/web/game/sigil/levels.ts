/**
 * Ichor Level Marks 1 to 50 — Five Heraldic Ranks (64x64 grid, zero text).
 * Pure function returning minimal SVG text. Lazy-load only on Heroes / Leader views.
 *
 * Five Ranks (10 levels each):
 *   Rank I   (1-10)  Iron      — Bare forged chevron progression
 *   Rank II  (11-20) Steel     — Framed inside a chamfered iron shield surround
 *   Rank III (21-30) Silver    — Twin swept forged-silver blade wings flanking the frame
 *   Rank IV  (31-40) Crimson   — Horned upper crown + arterial wing-edges
 *   Rank V   (41-50) Sovereign — Grand double-winged crest (brand DNA) + blazing arterial heart
 *
 * Ten steps inside each Rank (sub-level 1..10):
 *   1-3: 1, 2, 3 forged chevrons
 *   4:   2 chevrons + upper keystone bar
 *   5:   Half-rank milestone cradle with arterial inner blade
 *   6-8: 1, 2, 3 chevrons with arterial lead edge + apex needle
 *   9:   2 chevrons + horned keystone cap + arterial edge
 *   10:  Full-rank capstone crest crowning the tier
 */

import { renderSvg, type Shape, type SigilOpts } from "./icons.ts"

export type RankIndex = 1 | 2 | 3 | 4 | 5
export type RankMeta = { rank: RankIndex; name: string; min: number; max: number; desc: string }

export const LEVEL_RANKS: readonly RankMeta[] = [
  { rank: 1, name: "Iron",      min: 1,  max: 10, desc: "Bare forged chevrons; initiates learning the forge." },
  { rank: 2, name: "Steel",     min: 11, max: 20, desc: "Shield-framed chevrons; proven builders holding a lane." },
  { rank: 3, name: "Silver",    min: 21, max: 30, desc: "Swept blade-wings added; seasoned Leaders carrying campaigns." },
  { rank: 4, name: "Crimson",   min: 31, max: 40, desc: "Horned crown & arterial edges; veterans beating the Judge." },
  { rank: 5, name: "Sovereign", min: 41, max: 50, desc: "Full double-winged brand crest; masters of the citadel." },
]

export function rankOfLevel(level: number): RankMeta {
  const n = Math.max(1, Math.min(50, Math.round(level)))
  const idx = Math.floor((n - 1) / 10)
  return LEVEL_RANKS[idx]!
}

// Outer rank frame shapes (form-following upper-left light, NOT mechanical 50/50 split)
function rankFrame(rank: RankIndex): Shape[] {
  if (rank === 1) return []
  if (rank === 2) {
    // Rank II Steel: crisp chamfered shield frame surrounding the inner rank marks
    return [
      ["s2", "M10 10H54V36L32 58L10 36ZM14 14V34.5L32 52.5L50 34.5V14Z", 1],
      ["s1", "M10 10H54L50 14H14V34.5L10 36Z"],
    ]
  }
  if (rank === 3) {
    // Rank III Silver: shield frame + twin swept forged blade-wings
    return [
      ["s1", "M3 16L13 21V36L5 29Z M11 11H53L49 15H15V34L11 36Z"],
      ["s2", "M11 11H53V36L32 57L11 36ZM15 15V34L32 51L49 34V15Z", 1],
      ["s3", "M61 16L51 21V36L59 29Z"],
    ]
  }
  if (rank === 4) {
    // Rank IV Crimson: winged shield + horned upper crown + arterial wing-edge glint
    return [
      ["s1", "M3 15L12 20V37L4 29Z M12 11L19 5L25 11H39L45 5L52 11V36L32 57L12 36ZM16 15V34.5L32 51L48 34.5V15Z", 1],
      ["s3", "M61 15L52 20V37L60 29Z"],
      ["r1", "M5 17L11 21V28L6 24Z M59 17L53 21V28L58 24Z"],
    ]
  }
  // Rank V Sovereign (41-50): full sweeping brand-DNA double-horns + crowned shield + arterial edge flare
  return [
    ["s1", "M10 6C4 14 3 25 6 35L13 39V22C10 17 10 11 13 6Z M14 11L21 5L32 10L43 5L50 11V36L32 58L14 36ZM18 15V34.5L32 52L46 34.5V15Z", 1],
    ["s3", "M54 6C60 14 61 25 58 35L51 39V22C54 17 54 11 51 6Z"],
    ["r1", "M8 14C6 21 6 28 9 34L12 36V23C10 19 9 16 8 14Z M56 14C58 21 58 28 55 34L52 36V23C54 19 55 16 56 14Z"],
  ]
}

// Helper for a clean forged chevron scaled to fit either open (Rank I) or inside a frame (Rank II-V)
function chev(y: number, halfW: number, h: number, thick: number, fillTop: "s1" | "s2" | "r1", fillBot: "s2" | "s3" | "r2"): Shape[] {
  const xL = 32 - halfW
  const xR = 32 + halfW
  const yMid = y + h
  const yBot = yMid + thick
  const yTopIn = y + thick
  return [
    [fillTop, `M${xL} ${y}L32 ${yMid}L${xR} ${y}L${xR} ${yTopIn}L32 ${yBot}L${xL} ${yTopIn}Z`],
    [fillBot, `M32 ${yMid}L${xR} ${y}L${xR} ${yTopIn}L32 ${yBot}Z`],
  ]
}

function innerSubLevel(sub: number, framed: boolean, isLevel50: boolean): Shape[] {
  const w = framed ? 12 : 20
  const h = framed ? 9 : 13
  const t = framed ? 4.5 : 6
  const yBase = framed ? 26 : 24
  const stepY = framed ? 6.5 : 9

  if (sub === 1) {
    return chev(yBase + 3, w, h, t, "s1", "s3")
  }
  if (sub === 2) {
    return [
      ...chev(yBase - 2, w, h, t, "s1", "s3"),
      ...chev(yBase + stepY - 1, w, h, t, "s2", "s3"),
    ]
  }
  if (sub === 3) {
    return [
      ...chev(yBase - 6, w, h, t, "s1", "s3"),
      ...chev(yBase + stepY - 6, w, h, t, "s2", "s3"),
      ...chev(yBase + stepY * 2 - 6, w, h, t, "s2", "s3"),
    ]
  }
  if (sub === 4) {
    // 2 chevrons anchored beneath a chiseled keystone cap (clean air gap inside shield frame)
    const capW = framed ? 8 : 16
    const capY = framed ? 17.5 : 12
    return [
      ["s1", `M${32 - capW} ${capY + 3.5}L${32 - capW + 3} ${capY}H${32 + capW - 3}L${32 + capW} ${capY + 3.5}L${32 + capW - 2.5} ${capY + 7}H${32 - capW + 2.5}Z`],
      ...chev(yBase + 1, w, h, t, "s1", "s3"),
      ...chev(yBase + stepY + 2, w, h, t, "s2", "s3"),
    ]
  }
  if (sub === 5) {
    // Half-rank milestone: cradle chevron holding an upright arterial flame-blade (not a plain diamond!)
    const by = framed ? 17 : 12
    return [
      ...chev(yBase + 4, w, h, t, "s1", "s3"),
      ["r1", `M32 ${by}L${32 - (framed ? 5 : 8)} ${by + (framed ? 11 : 15)}L32 ${by + (framed ? 16 : 22)}L${32 + (framed ? 5 : 8)} ${by + (framed ? 11 : 15)}Z`],
      ["r2", `M32 ${by}L${32 + (framed ? 5 : 8)} ${by + (framed ? 11 : 15)}L32 ${by + (framed ? 16 : 22)}Z`],
    ]
  }
  if (sub === 6) {
    // 1 arterial-lit chevron + forged apex spear
    const sy = framed ? 16 : 10
    return [
      ["s1", `M32 ${sy}L${32 - (framed ? 4 : 6)} ${sy + (framed ? 8 : 11)}H${32 + (framed ? 4 : 6)}Z`],
      ...chev(yBase + 3, w, h, t, "r1", "r2"),
    ]
  }
  if (sub === 7) {
    // 2 chevrons (top silver, bottom arterial edge) + apex spear
    const sy = framed ? 15 : 9
    return [
      ["s1", `M32 ${sy}L${32 - (framed ? 3.5 : 5)} ${sy + (framed ? 7 : 10)}H${32 + (framed ? 3.5 : 5)}Z`],
      ...chev(yBase - 1, w, h, t, "s1", "s3"),
      ...chev(yBase + stepY, w, h, t, "r1", "r2"),
    ]
  }
  if (sub === 8) {
    // 3 chevrons (lead bottom chevron burning arterial red) + apex spear
    const sy = framed ? 14 : 7
    return [
      ["s1", `M32 ${sy}L${32 - (framed ? 3.5 : 5)} ${sy + (framed ? 6 : 9)}H${32 + (framed ? 3.5 : 5)}Z`],
      ...chev(yBase - 4, w, h, t, "s1", "s3"),
      ...chev(yBase + stepY - 4, w, h, t, "s2", "s3"),
      ...chev(yBase + stepY * 2 - 4, w, h, t, "r1", "r2"),
    ]
  }
  if (sub === 9) {
    // Horned keystone crown + arterial inner bar + twin chevrons
    const capW = framed ? 9 : 18
    const capY = framed ? 16.5 : 10
    return [
      ["s1", `M${32 - capW} ${capY + 2}L${32 - capW + 4} ${capY}H${32 + capW - 4}L${32 + capW} ${capY + 2}L${32 + capW - 2.5} ${capY + 7}H${32 - capW + 2.5}Z`],
      ["r1", `M${32 - (framed ? 5 : 10)} ${capY + 3}H${32 + (framed ? 5 : 10)}V${capY + 5.8}H${32 - (framed ? 5 : 10)}Z`],
      ...chev(yBase + 1, w, h, t, "s1", "s3"),
      ...chev(yBase + stepY + 1, w, h, t, "r1", "r2"),
    ]
  }
  // sub === 10 (Capstone: 10, 20, 30, 40, 50)
  const py = framed ? 15 : 8
  const pw = framed ? 11 : 17
  const shapes: Shape[] = [
    ...chev(yBase + 4, w, h, t, "r1", "r2"),
    ["s1", `M32 ${py}L${32 - pw} ${py + (framed ? 10 : 14)}L${32 - pw + 4} ${py + (framed ? 14 : 19)}L32 ${py + (framed ? 7 : 10)}L${32 + pw - 4} ${py + (framed ? 14 : 19)}L${32 + pw} ${py + (framed ? 10 : 14)}Z`],
    ["r1", `M32 ${py + (framed ? 8 : 11)}L${32 - (framed ? 5 : 8)} ${py + (framed ? 16 : 23)}L32 ${py + (framed ? 21 : 30)}L${32 + (framed ? 5 : 8)} ${py + (framed ? 16 : 23)}Z`],
  ]
  if (isLevel50) {
    // Level 50 Imperial Apex Crown
    shapes.push(["r1", "M32 1L27 9H37Z"])
  }
  return shapes
}

/** Renders any Level Mark from 1 to 50 on a 64x64 grid. */
export function levelMark(level: number, opts?: SigilOpts): string {
  const n = Math.max(1, Math.min(50, Math.round(level)))
  const rank = (Math.floor((n - 1) / 10) + 1) as RankIndex
  const sub = ((n - 1) % 10) + 1
  const shapes: Shape[] = [
    ...rankFrame(rank),
    ...innerSubLevel(sub, rank > 1, n === 50),
  ]
  return renderSvg("0 0 64 64", shapes, opts)
}
