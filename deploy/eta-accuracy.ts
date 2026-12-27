import type { AuditRow } from "./eta-outcomes.ts"

function median(values: number[]) {
  if (!values.length) return null
  values.sort((a, b) => a - b)
  const i = Math.floor(values.length / 2)
  return values.length % 2 ? values[i]! : (values[i - 1]! + values[i]!) / 2
}

function bound(rows: readonly AuditRow[], key: "midDueAt" | "highDueAt") {
  const errors: number[] = []
  const worst: { id: string; overrunMs: number }[] = []
  for (const row of rows) {
    const due = row[key]
    if (row.outcome !== "completed" || due == null || !Number.isFinite(due) || !Number.isFinite(row.endAt)) continue
    const error = row.endAt - due
    errors.push(error)
    if (error > 0) worst.push({ id: row.id, overrunMs: error })
  }
  const eligible = errors.length
  const hits = eligible - worst.length
  return {
    eligible, hits, pct: eligible ? 100 * hits / eligible : null,
    medianSignedMs: median(errors),
    medianAbsoluteMs: median(errors.map(Math.abs)),
    worst: worst.sort((a, b) => b.overrunMs - a.overrunMs),
  }
}

export function accuracy(rows: readonly AuditRow[]) {
  // Preserve input order for ties. A later revision must never replace the first estimate.
  const first = new Map<string, AuditRow>()
  for (const row of rows) {
    const previous = first.get(row.id)
    if (!previous || row.at < previous.at) first.set(row.id, row)
  }
  const quests = [...first.values()]
  const outcomes: Record<AuditRow["outcome"], number> = {
    completed: 0, unfinished: 0, stopped: 0, pending: 0, unverified: 0, mismatch: 0, invalid: 0, missing: 0,
  }
  const evidence = { observed: 0, reconstructed: 0, missing: 0 }
  const gaps = new Map<string, number>()
  for (const row of quests) {
    outcomes[row.outcome]++
    evidence[row.evidence]++
    for (const gap of new Set(row.gaps)) gaps.set(gap, (gaps.get(gap) ?? 0) + 1)
  }

  const unfinished = quests.filter(row => row.unfinished)
  const coverage = {
    total: quests.length, outcomes, evidence,
    missingObserved: quests.length - evidence.observed,
    unfinished: unfinished.length,
    midOverdue: unfinished.filter(row => row.midOverdue).length,
    highOverdue: unfinished.filter(row => row.highOverdue).length,
    gaps: Object.fromEntries(gaps),
    uncertainty: {
      missingObservedMid: quests.filter(row => row.evidence !== "observed" || !Number.isFinite(row.midDueAt)).length,
      missingObservedHigh: quests.filter(row => row.evidence !== "observed" || !Number.isFinite(row.highDueAt)).length,
      censored: unfinished.length,
      note: "Rates describe verified completions with known deadlines. Missing estimates and unfinished quests can bias them. Overdue work has no final error yet.",
    },
  }
  const groups = (["observed", "reconstructed"] as const).flatMap(evidence =>
    (["live", "repository", "report", "unknown"] as const).map(finish => {
      const cohort = quests.filter(row => row.evidence === evidence && row.finish === finish)
      return { evidence, finish, mid: bound(cohort, "midDueAt"), high: bound(cohort, "highDueAt") }
    }),
  )
  return { coverage, groups }
}
