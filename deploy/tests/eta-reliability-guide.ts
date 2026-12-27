import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { audit } from "../eta-audit.ts"

const root = resolve(import.meta.dir, "../..")
const guides = resolve(root, "docs/product")
const page = (name: string) => readFileSync(resolve(guides, name), "utf8")
const guide = page("operations.md").split("\n## Track first estimate reliability\n")[1]?.split("\n## ")[0]
assert.ok(guide, "Missing first estimate reliability instructions")

for (const file of ["delivery.md", "quests.md"]) {
  assert.ok(page(file).includes("](operations.md#track-first-estimate-reliability)"), file)
}
for (const file of [
  "src/first-eta.ts", "src/eta-release.ts", "deploy/eta-real.ts", "deploy/eta-paired.ts",
  "deploy/eta-reliability.ts", "deploy/tests/eta-release.ts", "deploy/tests/eta-real.ts",
  "deploy/tests/eta-reliability.ts", "deploy/tests/eta-reliability-guide.ts",
]) {
  assert.ok(guide.includes(`](../../${file})`), `Missing link to ${file}`)
  assert.ok(existsSync(resolve(root, file)), `Broken link to ${file}`)
}

function run(...args: string[]) {
  return Bun.spawnSync([process.execPath, "deploy/eta-reliability.ts", ...args], {
    cwd: root, stdout: "pipe", stderr: "pipe",
    env: { PATH: process.env.PATH!, TS_KEY: "", ICHOR_URL: "offline:" },
  })
}

const usage = "bun deploy/eta-reliability.ts [--json] [--as-of ISO] [--historical-only]"
assert.ok(guide.includes(`\`${usage}\``))
const help = run("--unknown")
assert.equal(help.exitCode, 2)
assert.equal(help.stderr.toString().trim(), `Usage: ${usage}`)

// Exercise the published offline command without ever invoking a trusted capture.
const offline = "bun deploy/eta-reliability.ts --historical-only --json"
assert.ok(guide.includes(`\`${offline}\``))
const result = run(...offline.split(" ").slice(2))
assert.equal(result.exitCode, 0, result.stderr.toString())
const report = JSON.parse(result.stdout.toString())
assert.equal(report.mode, "historical-only")
assert.equal(report.real.captureStatus, "not-captured-historical-only")
assert.equal(report.verdict.liveImprovement, "unproven")
assert.equal(report.verdict.followUp.required, true)
assert.equal(report.verdict.followUp.blockingRelease, false)
assert.equal(report.historicalReplay.cohorts.exploratoryProxy.changesAuditEligibility, false)

// The audit verifies the raw snapshot against the manifest. The report hashes its projection.
const { source, cutoff, coverage } = await audit()
assert.equal(report.historicalAudit.source, source)
assert.equal(report.historicalAudit.cutoff, cutoff)
assert.deepEqual(report.historicalAudit.coverage, coverage)
assert.match(report.historicalAudit.sourceDigest, /^[0-9a-f]{64}$/)
const { observed, reconstructed, missing } = coverage.evidence
assert.ok(guide.includes(
  `${coverage.total} quests, ${observed} observed first estimates, ${reconstructed} reconstructed and ${missing} missing, `
  + `with ${coverage.outcomes.completed} verified completions`,
), "Historical counts must match the pinned audit")

for (const meaning of [
  /authorized server environment.*trusted store reader.*failed capture as zero/i,
  /cutoff.*--as-of.*future cutoffs/i,
  /uncaptured/i,
  /historical replay.*chronological holdout.*exploratory proxies/i,
  /subsequent real deliveries.*immutable.*issuance time.*version.*activation.*unscored/i,
  /workload class, target, start condition and displayed bounds/i,
  /Go or decision.*pending.*finish receipt.*live verification.*repository inclusion.*report publication/i,
  /midpoint and upper bound separate denominators.*finish minus deadline.*positive for late.*negative for early/i,
  /uncertainty intervals.*null.*unavailable.*open overdue.*remaining causes/i,
  /nonblocking follow-up.*live improvement remains unproven.*comparable verified observations/i,
  /after new verified deliveries.*rerun.*cutoff.*sample sizes.*exclusions and results.*without delaying release/i,
]) assert.match(guide, meaning)

console.log("ETA reliability guide matches CLI help, pinned offline report and follow-up instructions")
