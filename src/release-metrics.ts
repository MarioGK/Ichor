import type { EtaReceipt } from "./eta-release.ts"
import { workingMs } from "./eta/timeline.ts"
import { beginsWithPosted } from "./eta/types.ts"
import type { Quest, Task } from "./types.ts"

export type GoalMetric = Readonly<{
  id: string
  label: string
  direction: "lower" | "higher"
  unit: "ms"
  eligibility: "global-owner"
  minimum: number
  rule: string
}>

export type GoalSample = { value: number | null, n: number, from: number, to: number }
export type GoalView = {
  metric: string
  deliveredAt?: number
  dueAt?: number
  baseline?: GoalSample
  outcome?: GoalSample
  verdict: "waiting" | "scheduled" | "improved" | "worse" | "inconclusive" | "missing" | "low-sample" | "unavailable"
}

export const goalWeek = 7 * 86_400_000

export const approvedMetrics: readonly GoalMetric[] = Object.freeze([Object.freeze({
  id: "working-ms",
  label: "Shorter working time for comparable delivered quests",
  direction: "lower",
  unit: "ms",
  eligibility: "global-owner",
  minimum: 7,
  rule: "Compare weekly medians only when their uncertainty intervals do not overlap.",
} as const)])

export type GoalHistory = {
  owner: boolean
  project: string
  quests: readonly Quest[]
  tasks: readonly Task[]
  receipts: readonly EtaReceipt[]
}

export type GoalEvidence = {
  sample: GoalSample
  metric: string
  unit: GoalMetric["unit"]
  cohort: string
  low?: number
  high?: number
}

function delivery(q: Quest, receipts: readonly EtaReceipt[] | undefined) {
  if (q.state !== "delivered" || q.report || q.reviewOnly || q.joined || q.undo || q.backWanted || !q.commit || !Number.isSafeInteger(q.at)
    || q.ended === undefined || !Number.isSafeInteger(q.ended) || q.ended < q.at) return
  const matches = receipts?.filter(r => r.at === q.ended && r.ref === q.commit)
  if (matches?.length !== 1) return
  const kind = matches[0]!.kind
  if (kind === "live" || kind === "repository") return kind
}

export function sampleMetric(metric: string, target: Quest, period: "baseline" | "outcome",
  history: GoalHistory): GoalEvidence | undefined {
  const definition = approvedMetrics.find(m => m.id === metric)
  if (!definition || history.owner !== true || target.project !== history.project) return
  const end = target.ended
  if (end === undefined || !Number.isSafeInteger(end)) return
  const from = period === "baseline" ? end - goalWeek : end
  const to = from + goalWeek
  const receipts = Map.groupBy(history.receipts, r => r.quest)
  const kind = delivery(target, receipts.get(target.id))
  const cohort = JSON.stringify([target.project, target.id, target.commit, end, kind, !!target.small])
  const identity = { metric, unit: definition.unit, cohort }
  const missing = { ...identity, sample: { from, to, value: null, n: 0 } }
  if (!kind) return missing

  const tasks = Map.groupBy(history.tasks, t => t.quest)
  const values: number[] = []
  const seen = new Set<string>()
  for (const q of history.quests) {
    if (q.id === target.id || q.project !== target.project || !!q.small !== !!target.small
      || q.ended === undefined || q.ended < from || q.ended >= to
      || delivery(q, receipts.get(q.id)) !== kind || seen.has(q.id)) continue
    if (!beginsWithPosted(q) || !q.events?.some(e => e.what === "delivered")
      || q.events.some(e => !Number.isSafeInteger(e.at))) continue
    seen.add(q.id)
    values.push(workingMs(q, tasks.get(q.id) ?? [], q.at, q.ended))
  }
  const n = values.length
  if (!n) return missing
  values.sort((a, b) => a - b)
  const value = (values[Math.floor((n - 1) / 2)]! + values[Math.floor(n / 2)]!) / 2
  return { ...identity, sample: { from, to, value, n }, low: values[0], high: values[n - 1] }
}

export function compareGoal(metric: string, baseline: GoalEvidence | undefined,
  outcome: GoalEvidence | undefined): GoalView["verdict"] {
  const definition = approvedMetrics.find(m => m.id === metric)
  if (!definition || !baseline || !outcome) return "unavailable"
  if (baseline.metric !== metric || outcome.metric !== metric
    || baseline.unit !== definition.unit || outcome.unit !== definition.unit) return "unavailable"
  const a = baseline.sample, b = outcome.sample
  if (baseline.cohort !== outcome.cohort || a.to !== b.from
    || a.to - a.from !== goalWeek || b.to - b.from !== goalWeek) return "unavailable"
  if (a.value === null || b.value === null || !a.n || !b.n) return "missing"
  if (a.n < definition.minimum || b.n < definition.minimum) return "low-sample"
  for (const { sample, low, high } of [baseline, outcome]) {
    if (!Number.isSafeInteger(sample.n) || low === undefined || high === undefined || sample.value === null
      || !Number.isFinite(low) || !Number.isFinite(high) || !Number.isFinite(sample.value)
      || low < 0 || low > sample.value || sample.value > high) return "missing"
  }
  if (outcome.high! < baseline.low!) return definition.direction === "lower" ? "improved" : "worse"
  if (outcome.low! > baseline.high!) return definition.direction === "lower" ? "worse" : "improved"
  return "inconclusive"
}
