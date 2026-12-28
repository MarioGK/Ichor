import assert from "node:assert/strict"
import { runJourney } from "../angel-journey.ts"
import { compareJourney } from "../journey-comparison.ts"

const rows = await runJourney()
const report = compareJourney(rows)
const output = JSON.stringify(rows) + report.text
assert.ok(output.length < 10000, "journey proof exceeded its output budget")
assert.ok(!/@|ichor=|\/open\/|bearer|token|cookie|[a-f0-9]{8}-[a-f0-9]{4}-|alex|sam\b|lee\b|harbour|unsent note|private instructions/i.test(output),
  "account, session or private fixture data in journey proof")
console.log(report.text)
for (const row of rows) console.log(row.profile, row.step, row.observed, row.detail)
assert.equal(rows.length, 18)
assert.equal(report.unavailable, 0, "required evidence unavailable, see profile details above")
assert.equal(report.regressions, 0)

const profiles = ["member", "owner", "poor"] as const
const steps = ["history", "draft", "people", "invite", "return", "reload"]
for (const [i, profile] of profiles.entries()) {
  const group = rows.slice(i * steps.length, (i + 1) * steps.length)
  assert.ok(group.every(r => r.profile === profile && r.detail.trim()))
  assert.deepEqual(group.map(r => r.step), steps)
  const access = profile === "owner" ? "allowed" : "denied"
  assert.deepEqual(group.map(r => r.observed), ["visible", "saved", "visible", access, "restored", "restored"])
  const first = group[0]!.detail
  assert.match(first, /shared history and privacy verified/)
  assert.match(first, profile === "owner" ? /prior visit draft restored=true/ : /fresh Member=true/)
  assert.ok(group[3]!.detail.includes(`UI=${access} server=${access}, roster unchanged=true`))
  for (const r of group.slice(4)) assert.match(r.detail, /history and personal draft=true, unsent=true/)
  if (profile === "poor") {
    const measured = first.match(/online (\d+)ms, latency 350ms down 1048576 up 262144 B\/s, measured (\d+)ms/)
    const recovered = group[5]!.detail.match(/online recovery (\d+)ms after (\d+)ms/)
    assert.ok(measured && recovered)
    assert.equal(measured[2], recovered[2])
    assert.ok(Number(measured[2]) >= 200 + Math.max(Number(measured[1]), Number(recovered[1])))
    assert.match(group[4]!.detail, /latency 350ms/)
  } else assert.doesNotMatch(first, /latency/)
}

const incomplete = rows.map(r => r.profile === "poor" && r.step === "reload"
  ? { ...r, observed: null, detail: "online recovery unverified" } : r)
assert.equal(compareJourney(incomplete).unavailable, 1)
const disagreement = rows.map(r => r.step === "invite" && r.profile === "member"
  ? { ...r, observed: "failed", detail: "UI=denied server=allowed" } : r)
assert.equal(compareJourney(disagreement).regressions, 1)
