import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const root = resolve(import.meta.dir, "..", "..")
const read = (rel: string) => readFileSync(resolve(root, rel), "utf8")
const guide = read("docs/product/operations.md")
const heading = "## Audit first estimates against delivery logs"
const start = guide.indexOf(heading)
need(start >= 0, `operations.md must keep the "${heading}" section`)
const rest = guide.slice(start + heading.length)
const next = rest.search(/\n##\s/)
const section = next >= 0 ? rest.slice(0, next) : rest

const manifest = JSON.parse(read("deploy/eta-evidence.json")) as {
  version: number
  source: string
  sha256: string
  cutoff: number
  gaps: string[]
  repairs: { cause: string, n: number }[]
}
const { audit } = await import("../eta-audit.ts")
const { readEvidence } = await import("../eta-evidence.ts")
const evidence = readEvidence()
const report = await audit()

need(report.source === evidence.source && report.source === manifest.source, "Audit source must match committed evidence")
need(report.cutoff === evidence.cutoff && report.cutoff === manifest.cutoff, "Audit cutoff must match committed evidence")
need(section.includes(report.source), `Guide must state source ${report.source}`)
const utc = new Date(report.cutoff).toISOString()
need(section.includes(String(report.cutoff)), "Guide must state the numeric cutoff")
need(section.includes(utc), `Guide must state the UTC cutoff ${utc}`)
for (const gap of manifest.gaps)
  need(section.includes(`- \`${gap}\``), `Guide must record evidence gap code ${gap}`)
for (const gap of report.gaps)
  need(section.includes(gap), `Guide must state committed gap: ${gap}`)

const eventCount = evidence.quests.reduce((n, q) => n + (q.events?.length ?? 0), 0)
need(section.includes(`${evidence.quests.length} quests`), "Guide must state quest coverage")
need(section.includes(`${evidence.tasks.length} tasks`), "Guide must state task coverage")
need(section.includes(`${eventCount} recorded events`), "Guide must state event coverage")
need(section.includes("p1-q1") && /neutral/i.test(section) && /not real quest numbers/i.test(section),
  "Guide must distinguish neutral snapshot IDs from real quest numbers")

const { coverage, groups, rankings } = report
const { observed, reconstructed, missing } = coverage.evidence
need(section.includes(`${observed} observed, ${reconstructed} reconstructed and ${missing} missing`),
  "Guide evidence coverage must match the audit")
const outcomes = coverage.outcomes
const otherOutcomes = outcomes.pending + outcomes.mismatch + outcomes.invalid
need(
  section.includes(
    `Outcomes are ${outcomes.completed} completed, ${outcomes.unfinished} unfinished, ${outcomes.stopped} stopped, `
    + `${outcomes.unverified} unverified, ${outcomes.missing} missing, and ${otherOutcomes} pending, invalid or mismatched`,
  ),
  "Guide outcome coverage must match the audit",
)
need(
  section.includes(
    `At the cutoff ${coverage.midOverdue} unfinished quests are past their midpoint and ${coverage.highOverdue} past their upper bound`,
  ),
  "Guide overdue coverage must match the audit",
)
for (const [gap, count] of Object.entries(coverage.gaps))
  need(section.includes(`${gap}: ${count}`), `Guide must state gap count ${gap}: ${count}`)
const uncertainty = coverage.uncertainty
need(
  section.includes(
    `${uncertainty.missingObservedMid} quests without an observed midpoint, `
    + `${uncertainty.missingObservedHigh} without an observed upper bound and ${uncertainty.censored} censored`,
  ),
  "Guide uncertainty counts must match the audit",
)
need(!section.includes("%"), "Guide must not publish unsupported percentages")
need(section.includes("No hit percentage is published"), "Guide must state that no hit percentage is published")
need(groups.every(group => !group.mid.eligible && !group.high.eligible),
  "Committed snapshot has no eligible estimate groups")
const eligible = Math.max(0, ...groups.map(group => Math.max(group.mid.eligible, group.high.eligible)))
need(section.includes(`every evidence/finish cohort has ${eligible} eligible estimates`),
  "Guide must state that no cohort has eligible estimates")

const causeName = (cause: string) => cause === "angel" ? "Angel" : cause
for (const entry of rankings.all.byElapsed) {
  const repairs = entry.repairs.map(n => `Q${n}`).join(", ") || "none"
  const row = `| ${causeName(entry.cause)} | ${entry.elapsedMs} | ${entry.quests} | `
    + `${entry.midOverrunMs} | ${entry.highOverrunMs} | ${repairs} |`
  need(section.includes(row), `Guide cause ranking row must match audit: ${row}`)
}
const frequency = rankings.all.byFrequency.map(entry => `${causeName(entry.cause)} (${entry.quests})`).join(", ")
need(section.includes(`By frequency the order is ${frequency}.`), "Guide frequency ranking must match the audit")

for (const repair of report.repairs) {
  need(section.includes(`Q${repair.n}`), `Guide must mention verified repair Q${repair.n}`)
  need(section.includes(repair.cause), `Guide must mention repair cause ${repair.cause}`)
}
const evidenceSource = read("deploy/eta-evidence.ts")
for (const ref of ["eeda56728", "d3995b84e", "c6c863b9c"]) {
  need(evidenceSource.includes(ref), `Evidence source must record repair reference ${ref}`)
  need(section.includes(ref), `Guide must record repair reference ${ref}`)
}

for (const phrase of [
  "bun run eta --audit",
  "--file PATH",
  "--json",
  "umask 077",
  "bun run eta WORKSPACE --save",
  "bun deploy/eta-evidence.ts",
  "authorized",
  "observed",
  "reconstructed",
  "**live** verification",
  "**repository** delivery",
  "**report** publication",
  "midpoint",
  "upper bound",
  "Go or decision trigger",
  "pending",
  "Uncertainty counts",
  "productive work takes precedence over retry, check, Angel review, deployment, unknown, owner, dependency and capacity",
  "never double-counted",
  "never added to elapsed time",
  "verified repair links do not prove that a delay was avoidable",
]) need(section.includes(phrase), `Guide must explain: ${phrase}`)

const links = [
  "../../deploy/eta-audit.ts",
  "../../deploy/eta-evidence.ts",
  "../../deploy/eta-evidence.json",
  "../../deploy/eta-reconstruct.ts",
  "../../deploy/eta-outcomes.ts",
  "../../deploy/eta-accuracy.ts",
  "../../deploy/eta-intervals.ts",
  "../../deploy/eta-rank.ts",
  "../../deploy/tests/eta-audit.ts",
  "../../deploy/tests/eta-evidence.ts",
  "../../deploy/tests/eta-outcomes.ts",
  "../../deploy/tests/eta-accuracy.ts",
  "../../deploy/tests/eta-reconstruct.ts",
  "../../deploy/tests/eta-intervals.ts",
  "../../deploy/tests/eta-rank.ts",
  "../../deploy/tests/eta-audit-guide.ts",
]
for (const href of links) {
  need(section.includes(`](${href})`), `Guide must link ${href}`)
  need(existsSync(resolve(root, "docs/product", href)), `Guide link target is missing: ${href}`)
}

console.log(`ETA audit guide matches committed evidence: ${report.source} at ${report.cutoff}, ${coverage.total} quests`)
