import type { Evidence } from "./eta-evidence.ts"
import { reconstruct } from "./eta-reconstruct.ts"

export type AuditRow = {
  id: string
  at: number
  startAt?: number
  endAt: number
  midDueAt?: number
  highDueAt?: number
  evidence: "observed" | "reconstructed" | "missing"
  finish: "live" | "repository" | "report" | "unknown"
  outcome: "completed" | "unfinished" | "stopped" | "pending" | "unverified" | "mismatch" | "invalid" | "missing"
  unfinished: boolean
  midOverdue: boolean
  highOverdue: boolean
  gaps: string[]
}

type Quest = Evidence["quests"][number]

function resolve(q: Quest, quests: Quest[], { facts, tasks, cutoff }: Evidence): AuditRow {
  const fact = facts[q.id]
  const first = fact?.first ?? reconstruct(q, quests, tasks, cutoff, { estimationVersion: "baseline" })
  const finish = fact?.finish && fact.finish.at <= cutoff ? fact.finish : undefined
  const verified = finish && finish.kind !== "unknown" ? finish : undefined
  // A terminal snapshot with no timestamp still rules out counting it as open.
  // A known later terminal time, however, is outside this audit.
  const terminal = q.ended === undefined || q.ended <= cutoff
  const stopped = terminal && q.state === "stopped"
  const delivered = terminal && q.state === "delivered"
  const unfinished = !stopped && !delivered && !verified
  const terminalAt = stopped || delivered ? q.ended : undefined
  const endAt = stopped ? terminalAt ?? cutoff : verified?.at ?? terminalAt ?? cutoff
  const gaps = new Set(fact?.gaps)
  if (first?.kind !== "observed") gaps.add("missing observed first estimate")
  if (delivered && !verified) gaps.add("unverified delivery")
  if ((stopped || delivered) && q.ended === undefined && !verified) gaps.add("missing terminal time")

  const row: AuditRow = {
    id: q.id, at: first?.at ?? q.at, endAt, evidence: first?.kind ?? "missing",
    finish: verified?.kind ?? "unknown", outcome: "missing", unfinished,
    midOverdue: false, highOverdue: false, gaps: [],
  }
  function result(outcome: AuditRow["outcome"], gap?: string): AuditRow {
    if (gap) gaps.add(gap)
    return { ...row, outcome, gaps: [...gaps] }
  }

  if (!Number.isSafeInteger(endAt) || endAt < q.at || !Number.isSafeInteger(q.at))
    return result("invalid", "invalid quest chronology")
  if (!first) return result(stopped ? "stopped" : "missing")
  const { at, midMin, highMin, condition, triggerAt, target } = first
  if (!Number.isSafeInteger(at) || at < q.at || at > endAt)
    return result("invalid", "estimate outside quest window")
  if (midMin === undefined) gaps.add("missing midpoint")
  if (highMin === undefined) gaps.add("missing upper bound")
  if (target === "unknown") gaps.add("unknown promise target")

  const start = condition === "none" ? at : triggerAt
  if (start === undefined || start > cutoff)
    return result(stopped ? "stopped" : "pending", "condition not evidenced by cutoff")
  if (!Number.isSafeInteger(start) || start < at || start > endAt)
    return result("invalid", "trigger outside promise window")

  // The displayed minutes are already rounded. All waits after the trigger count.
  for (const minutes of [midMin, highMin]) {
    if (minutes !== undefined && (minutes < 0 || !Number.isSafeInteger(start + minutes * 60_000)))
      return result("invalid", "invalid estimate duration")
  }
  if (midMin !== undefined && highMin !== undefined && midMin > highMin)
    return result("invalid", "inverted estimate bounds")
  row.startAt = start
  if (midMin !== undefined) row.midDueAt = start + midMin * 60_000
  if (highMin !== undefined) row.highDueAt = start + highMin * 60_000
  row.midOverdue = unfinished && row.midDueAt !== undefined && cutoff > row.midDueAt
  row.highOverdue = unfinished && row.highDueAt !== undefined && cutoff > row.highDueAt

  if (stopped) return result("stopped")
  if (midMin === undefined && highMin === undefined) return result("missing")
  if (unfinished) return result("unfinished")
  if (!verified || target === "unknown") return result("unverified")
  if (verified.kind !== (target === "done" ? "repository" : target))
    return result("mismatch", "finish differs from promise target")
  return result("completed")
}

export function auditRows(data: Evidence): AuditRow[] {
  // Keep one snapshot per neutral ID, including in the reconstruction history.
  const unique = new Map<string, Quest>()
  for (const q of data.quests) {
    if (q.at > data.cutoff) continue
    const previous = unique.get(q.id)
    if (!previous || (q.ended ?? q.at) > (previous.ended ?? previous.at)) unique.set(q.id, q)
  }
  const quests = [...unique.values()].sort((a, b) =>
    a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return quests.map(q => resolve(q, quests, data))
}
