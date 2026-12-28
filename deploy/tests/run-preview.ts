import assert from "node:assert/strict"
import type { When } from "../../src/types.ts"
import { ALL_DAYS, nextRun } from "../../src/when.ts"

assert.ok(await Bun.file(new URL("../../src/run-preview.ts", import.meta.url)).exists(), "The next three routine runs have no preview")
const { previewRuns } = await import("../../src/run-preview.ts")

type Expected = [utc: string, local: string, note?: RegExp]

function check(when: When, tz: string, start: string, expected: [Expected, Expected, Expected]) {
  const original = structuredClone(when)
  const clock = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  })
  let after = Date.parse(start)
  const runs = previewRuns(when, tz, after)
  assert.deepEqual(when, original)
  assert.equal(runs.length, 3)
  for (const [i, [utc, local, note]] of expected.entries()) {
    const run = runs[i]!
    const due = nextRun(original, tz, after)
    assert.ok(run.at > after)
    assert.equal(run.at, due)
    assert.equal(run.at, Date.parse(utc))
    const p = Object.fromEntries(clock.formatToParts(run.at).map(part => [part.type, part.value]))
    assert.equal(`${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`, local)
    if (note) assert.match(run.note ?? "", note)
    else assert.equal(run.note, undefined)
    after = due
  }
  console.log(tz, start, runs.map(r => [new Date(r.at).toISOString(), r.note ?? ""]))
}

const ny = "America/New_York"
const daily = (at: string): When => ({ days: [...ALL_DAYS], at })

check(daily("02:30"), ny, "2026-03-07T05:00Z", [
  ["2026-03-07T07:30Z", "2026-03-07 02:30"],
  ["2026-03-08T07:00Z", "2026-03-08 03:00", /02:30.*doesn’t exist.*first available minute/],
  ["2026-03-09T06:30Z", "2026-03-09 02:30"],
])
check(daily("01:30"), ny, "2026-10-31T04:00Z", [
  ["2026-10-31T05:30Z", "2026-10-31 01:30"],
  ["2026-11-01T05:30Z", "2026-11-01 01:30", /01:30 occurs twice.*only the first occurrence/],
  ["2026-11-02T06:30Z", "2026-11-02 01:30"],
])
check(daily("09:00"), "Pacific/Apia", "2011-12-29T10:00Z", [
  ["2011-12-29T19:00Z", "2011-12-29 09:00"],
  ["2011-12-30T10:00Z", "2011-12-31 00:00", /skipped 2011-12-30.*start of the next day/],
  ["2011-12-30T19:00Z", "2011-12-31 09:00"],
])
check({ days: [5, 1, 2, 3, 4], at: "09:00" }, ny, "2026-03-06T13:00Z", [
  ["2026-03-06T14:00Z", "2026-03-06 09:00"],
  ["2026-03-09T13:00Z", "2026-03-09 09:00", /^Sat, Sun not selected\.$/],
  ["2026-03-10T13:00Z", "2026-03-10 09:00"],
])
// 03:00 is only ten elapsed minutes after 01:50, so no gap candidate survives.
check({ days: [...ALL_DAYS], every: 20, from: "01:50", to: "03:30" }, ny, "2026-03-08T06:50Z", [
  ["2026-03-08T07:10Z", "2026-03-08 03:10"],
  ["2026-03-08T07:30Z", "2026-03-08 03:30"],
  ["2026-03-09T05:50Z", "2026-03-09 01:50"],
])
// From 01:40 the same 02:10 candidate clears the 15-minute minimum, then 03:10 is too close.
check({ days: [...ALL_DAYS], every: 30, from: "01:40", to: "03:40" }, ny, "2026-03-08T06:40Z", [
  ["2026-03-08T07:00Z", "2026-03-08 03:00", /02:10.*first available minute/],
  ["2026-03-08T07:40Z", "2026-03-08 03:40"],
  ["2026-03-09T05:40Z", "2026-03-09 01:40"],
])

assert.throws(() => previewRuns({ days: [], at: "09:00" }, ny, 0), /Pick at least one day/)
assert.throws(() => previewRuns({ days: [1], every: 14 }, ny, 0), /At least 15 minutes/)
assert.throws(() => previewRuns(daily("09:00"), "Invalid/Zone", 0), /Unknown time zone/)
assert.throws(() => previewRuns(daily("09:00"), ny, NaN), RangeError)
