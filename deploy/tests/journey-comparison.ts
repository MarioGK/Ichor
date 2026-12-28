import assert from "node:assert/strict"
import { compareJourney, type JourneyRow } from "../journey-comparison.ts"

// Independent fixture so changing the expectation table cannot change the observations.
const rows: JourneyRow[] = []
for (const profile of ["member", "owner", "poor"] as const) {
  for (const [step, observed] of Object.entries({
    history: "visible", draft: "saved", people: "visible",
    invite: profile === "owner" ? "allowed" : "denied",
    return: "restored", reload: "restored",
  })) rows.push({ profile, step, observed, detail: profile === "poor" ? "delayed 800 ms" : "measured" })
}

function change(profile: JourneyRow["profile"], step: string, observed: string | null, detail = "measured") {
  return rows.map(row => row.profile === profile && row.step === step ? { ...row, observed, detail } : row)
}

const good = compareJourney(rows)
assert.deepEqual(compareJourney(rows.toReversed()), good)
assert.equal(good.regressions, 0)
assert.equal(good.unavailable, 0)
assert.match(good.text, /invite: member=denied \| owner=allowed \| poor=denied \(expected permission difference/)
assert.doesNotMatch(good.text, /unexpected divergence/)
console.log(good.text)

for (const profile of ["member", "owner", "poor"] as const) {
  const result = compareJourney(change(profile, "invite", profile === "owner" ? "denied" : "allowed"))
  assert.equal(result.regressions, 1)
  assert.equal(result.unavailable, 0)
  assert.ok(result.text.includes(`First unexpected divergence: invite (${profile})`))
}

const loss = change("poor", "return", "lost")
assert.equal(compareJourney(loss).regressions, 1)
const shared = loss.map(row => row.step === "history" ? { ...row, observed: "hidden" } : row)
const failures = compareJourney(shared.toReversed())
assert.deepEqual(failures, compareJourney(shared))
assert.equal(failures.regressions, 4)
assert.match(failures.text, /First unexpected divergence: history \(member\).*earlier revision/)
assert.match(failures.text, /return: .*poor=lost expected restored\nreload: .*poor=restored/)
console.log(failures.text)

assert.equal(compareJourney([]).unavailable, 18)
const partial = compareJourney(rows.filter(row => row.profile !== "owner"))
assert.equal(partial.unavailable, 6)
assert.equal(partial.regressions, 0)
assert.match(partial.text, /Incomplete/)
assert.doesNotMatch(partial.text, /Passed|unexpected divergence/)

const extra: JourneyRow = { profile: "poor", step: "return", observed: "restored", detail: "PRIVATE" }
for (const input of [
  change("member", "history", null),
  change("member", "history", " "),
  change("member", "history", "PRIVATE\nPassed"),
  change("member", "history", "visible", "   "),
  change("member", "history", "visible", "unmeasured"),
  change("member", "invite", "denied", "allowed"),
  change("owner", "invite", "allowed", "not measured: offline"),
  [...rows, extra],
  [...rows, { ...extra, step: "PRIVATE" }],
  [...rows, { ...extra, profile: "PRIVATE" as JourneyRow["profile"] }],
]) {
  const result = compareJourney(input)
  assert.equal(result.unavailable, 1)
  assert.equal(result.regressions, 0)
  assert.doesNotMatch(result.text, /PRIVATE|Passed/)
}

const mixed = compareJourney([...loss.slice(1), extra])
assert.equal(mixed.regressions, 1)
assert.equal(mixed.unavailable, 2)
assert.match(mixed.text, /contradictory, duplicate/)
assert.match(mixed.text, /First unexpected divergence: return \(poor\)/)
assert.doesNotMatch(mixed.text, /PRIVATE|Passed/)
console.log(mixed.text)
