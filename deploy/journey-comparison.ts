export type JourneyRow = {
  profile: "member" | "owner" | "poor"
  step: string
  observed: string | null
  detail: string
}

const profiles = ["member", "owner", "poor"] as const
export const journeyExpectations = [
  { step: "history", member: "visible", owner: "visible", poor: "visible" },
  { step: "draft", member: "saved", owner: "saved", poor: "saved" },
  { step: "people", member: "visible", owner: "visible", poor: "visible" },
  { step: "invite", member: "denied", owner: "allowed", poor: "denied" },
  { step: "return", member: "restored", owner: "restored", poor: "restored" },
  { step: "reload", member: "restored", owner: "restored", poor: "restored" },
] as const

// Only fixed outcome words may enter command proof. Timing and private details stay in the runner.
const outcomes = [
  "visible", "saved", "allowed", "denied", "restored",
  "hidden", "missing", "lost", "empty", "blocked", "failed", "error", "timeout",
]
const noMeasurement = /^(?:unknown|unavailable|unmeasured|not measured|not observed|no evidence|not run|skipped|n\/a|none|null|[-?])(?:$|[.:, ])/i

export function compareJourney(rows: readonly JourneyRow[]): { text: string, regressions: number, unavailable: number } {
  const lines: string[] = []
  let regressions = 0
  let unavailable = 0
  let first = ""
  let remaining = rows.length
  for (const expected of journeyExpectations) {
    const cells = profiles.map(profile => {
      const entries = rows.filter(row => row.profile === profile && row.step === expected.step)
      remaining -= entries.length
      const wanted = expected[profile]
      const issues = new Set<string>()
      if (!entries.length) issues.add("no row")
      if (entries.length > 1) issues.add("duplicate")
      const actual = outcomes.filter(value => entries.some(row => row.observed === value))
      if (actual.length > 1) issues.add("contradictory")
      for (const { observed, detail } of entries) {
        if (!observed || !outcomes.includes(observed)) issues.add("unmeasured or unknown outcome")
        const evidence = typeof detail === "string" ? detail.trim().toLowerCase() : ""
        if (!evidence || noMeasurement.test(evidence)) issues.add("no detail")
        if (outcomes.includes(evidence) && evidence !== observed) issues.add("contradictory")
      }
      if (issues.size) unavailable++
      // Count a known mismatch once per cell even if another sample is missing or disagrees.
      const failed = actual.some(value => value !== wanted)
      if (failed) {
        regressions++
        first ||= `${expected.step} (${profile})`
      }
      const gap = issues.size ? ` unavailable (${[...issues].sort().join(", ")})` : ""
      return `${profile}=${actual.join("/") || "?"}${failed ? " expected " + wanted : ""}${gap}`
    })
    const note = expected.step === "invite" ? " (expected permission difference: only project Owner allowed)" : ""
    lines.push(`${expected.step}: ${cells.join(" | ")}${note}`)
  }
  if (remaining) lines.push(`Unknown profile or step: ${remaining} unavailable`)
  unavailable += remaining
  if (first) lines.push(`First unexpected divergence: ${first}. An earlier revision is needed to prove a new regression.`)
  lines.push(`${unavailable ? "Incomplete" : regressions ? "Failed" : "Passed"}: ${regressions} failed expectations, ${unavailable} unavailable`)
  return { text: lines.join("\n"), regressions, unavailable }
}
