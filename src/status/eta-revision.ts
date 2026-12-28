import type { EtaPresentation } from "./eta.ts"
import type { QuestEta } from "./shared.ts"

export type EtaSnapshot = {
  presentation: EtaPresentation
  at: number
  middleMs: number
  highMs: number
  longer?: string
  reasonAt?: number
  reasonBound?: "middleMin" | "upperMin"
}

export type EtaRevision = {
  bound: "middleMin" | "upperMin"
  previousMin: number
  currentMin: number
  deltaMin: number
  reason?: string
}

const minute = 60_000
const numeric = (n: number | undefined): n is number => n !== undefined && Number.isInteger(n) && n > 0

export function etaSnapshot(est: QuestEta): EtaSnapshot | undefined {
  const { presentation, issuedAt, longer, reasonAt, reasonBound } = est
  if (!est.known || !presentation || issuedAt === undefined || !Number.isFinite(issuedAt)) return
  if (!numeric(presentation.middleMin) && !numeric(presentation.upperMin)) return
  return {
    presentation: { ...presentation },
    at: issuedAt,
    middleMs: est.middle,
    highMs: est.high,
    ...(longer && { longer }),
    ...(reasonAt !== undefined && { reasonAt }),
    ...(reasonBound && { reasonBound }),
  }
}

export function compareEta(previous: EtaSnapshot, current: EtaSnapshot): EtaRevision | undefined {
  const a = previous.presentation
  const b = current.presentation
  if (a.quest !== b.quest || a.start !== b.start || a.target !== b.target || current.at < previous.at) return
  const elapsed = a.start === "shown" ? current.at - previous.at : 0
  for (const bound of ["middleMin", "upperMin"] as const) {
    const previousMin = a[bound]
    const currentMin = b[bound]
    if (!numeric(previousMin) || !numeric(currentMin) || previousMin === currentMin) continue

    // Round the difference between displayed finishes once, with half minutes away from zero.
    const shift = (currentMin - previousMin) * minute + elapsed
    const deltaMin = Math.sign(shift) * Math.round(Math.abs(shift) / minute)
    if (!deltaMin) continue

    // Crossing a rounding boundary during countdown can move the displayed finish
    // by several minutes. Require real movement in the same direction.
    const key = bound === "middleMin" ? "middleMs" : "highMs"
    const movement = current[key] - previous[key] + elapsed
    if (!Number.isFinite(movement) || Math.sign(deltaMin) * movement < minute / 2) continue

    const { reasonAt, reasonBound, longer } = current
    const reason = deltaMin > 0 && reasonBound === bound && reasonAt !== undefined
      && reasonAt > previous.at && reasonAt <= current.at && reasonAt !== previous.reasonAt
      && longer?.startsWith("Takes longer: ") ? longer.slice("Takes longer: ".length) : undefined
    return { bound, previousMin, currentMin, deltaMin, ...(reason && { reason }) }
  }
}
