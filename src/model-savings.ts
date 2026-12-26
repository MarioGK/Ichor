/**
 * Pure everyday-work savings comparison across base models in measured time (milliseconds).
 * Compares each DeepSeek base model separately against each non-DeepSeek base model,
 * including full handoff and repair duration on the initial model's side.
 * Runs in the browser and on the server.
 */
import { MIN_TASKS, type EverydaySample } from "./model-history.ts"
import { makerOf } from "./model-list.ts"
import { splitModel } from "./model-words.ts"

export type SavingVerdict = "saved" | "outweighed" | "even" | "slower" | "insufficient"

export type SavingComparison = {
  cheap: string
  other: string
  cheapCount: number
  otherCount: number
  firstSavingMs: number
  /** Extra repair and handoff time per task for DeepSeek. Negative means less time. */
  repairMs: number
  netSavingMs: number
  verdict: SavingVerdict
}

type CleanSample = {
  quest: string
  model: string
  firstMs: number
  totalMs: number
}

type Bucket = {
  count: number
  sumFirstMs: number
  sumTotalMs: number
  sumRepairMs: number
}

const INVALID = Symbol("invalid")

function baseModel(value: unknown): string {
  if (typeof value !== "string") return ""
  const trimmed = value.trim()
  if (!trimmed || /\s/.test(trimmed) || trimmed.endsWith(":")) return ""
  const { key } = splitModel(trimmed)
  if (!key || key.includes(":") || key.startsWith("/") || key.endsWith("/") || key.includes("//")) return ""
  return key
}

function isDeepSeek(modelKey: string): boolean {
  const { provider, id } = splitModel(modelKey)
  return makerOf(provider, id).toLowerCase() === "deepseek"
}

function parseSample(quest: string, raw: EverydaySample): CleanSample | undefined {
  if (raw.complete !== true) return undefined
  const model = baseModel(raw.model)
  if (!model) return undefined
  const { firstMs, totalMs } = raw
  if (typeof firstMs !== "number" || typeof totalMs !== "number") return undefined
  if (!Number.isFinite(firstMs) || !Number.isFinite(totalMs)) return undefined
  if (firstMs <= 0 || totalMs < firstMs) return undefined
  return { quest, model, firstMs, totalMs }
}

function cleanZero(n: number): number {
  return n === 0 ? 0 : n
}

function cmpKey(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function addToBucket(map: Map<string, Bucket>, s: CleanSample) {
  const repair = s.totalMs - s.firstMs
  const existing = map.get(s.model)
  if (existing) {
    existing.count++
    existing.sumFirstMs += s.firstMs
    existing.sumTotalMs += s.totalMs
    existing.sumRepairMs += repair
  } else {
    map.set(s.model, {
      count: 1,
      sumFirstMs: s.firstMs,
      sumTotalMs: s.totalMs,
      sumRepairMs: repair,
    })
  }
}

function classify(
  cheapCount: number,
  otherCount: number,
  firstSavingMs: number,
  netSavingMs: number,
): SavingVerdict {
  if (cheapCount < MIN_TASKS || otherCount < MIN_TASKS) return "insufficient"
  if (netSavingMs > 0) return "saved"
  if (netSavingMs === 0) return "even"
  if (firstSavingMs > 0) return "outweighed"
  return "slower"
}

/**
 * Compares each actual DeepSeek base model separately against each non-DeepSeek base model
 * using deduplicated, complete, non-contradictory everyday samples.
 */
export function compareEveryday(samples: readonly EverydaySample[]): SavingComparison[] {
  if (!Array.isArray(samples) || samples.length === 0) return []

  const byQuest = new Map<string, CleanSample | typeof INVALID>()
  for (const raw of samples) {
    if (!raw || typeof raw !== "object") continue
    const quest = typeof raw.quest === "string" ? raw.quest.trim() : ""
    if (!quest) continue

    const clean = parseSample(quest, raw)
    const prev = byQuest.get(quest)
    if (prev === INVALID) continue
    if (!clean) {
      byQuest.set(quest, INVALID)
      continue
    }
    if (!prev) {
      byQuest.set(quest, clean)
      continue
    }
    if (prev.model !== clean.model || prev.firstMs !== clean.firstMs || prev.totalMs !== clean.totalMs) {
      byQuest.set(quest, INVALID)
    }
  }

  const cheapBuckets = new Map<string, Bucket>()
  const otherBuckets = new Map<string, Bucket>()
  for (const entry of byQuest.values()) {
    if (entry === INVALID) continue
    if (isDeepSeek(entry.model)) addToBucket(cheapBuckets, entry)
    else addToBucket(otherBuckets, entry)
  }

  if (cheapBuckets.size === 0 || otherBuckets.size === 0) return []

  const out: SavingComparison[] = []
  for (const [cheap, cb] of cheapBuckets) {
    for (const [other, ob] of otherBuckets) {
      // Subtract on a common denominator so equal fractional milliseconds cancel before division.
      const saving = (field: "sumFirstMs" | "sumRepairMs" | "sumTotalMs") =>
        (ob[field] * cb.count - cb[field] * ob.count) / (cb.count * ob.count)
      const firstSavingMs = cleanZero(saving("sumFirstMs"))
      const repairMs = cleanZero(-saving("sumRepairMs"))
      const netSavingMs = cleanZero(saving("sumTotalMs"))
      const verdict = classify(cb.count, ob.count, firstSavingMs, netSavingMs)
      out.push({
        cheap,
        other,
        cheapCount: cb.count,
        otherCount: ob.count,
        firstSavingMs,
        repairMs,
        netSavingMs,
        verdict,
      })
    }
  }

  out.sort((a, b) => {
    const aReady = a.verdict !== "insufficient" ? 1 : 0
    const bReady = b.verdict !== "insufficient" ? 1 : 0
    if (aReady !== bReady) return bReady - aReady
    const totalDiff = (b.cheapCount + b.otherCount) - (a.cheapCount + a.otherCount)
    if (totalDiff !== 0) return totalDiff
    return cmpKey(a.cheap, b.cheap) || cmpKey(a.other, b.other)
  })

  return out
}
