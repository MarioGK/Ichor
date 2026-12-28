import assert from "node:assert/strict"

assert.ok(await Bun.file(new URL("../../src/quest-deadline.ts", import.meta.url)).exists(),
  "Quests need a shared resolver for local deadlines such as Friday by 4 pm")
const { formatDeadline, resolveDeadline, validateDeadline } = await import("../../src/quest-deadline.ts")

const ny = "America/New_York"
const now = Date.parse("2026-12-31T23:00:00Z")
console.log("Host zone", Intl.DateTimeFormat().resolvedOptions().timeZone)

function expectTime(input: string, zone: string, utc: string, display: string, clock = now) {
  const saved = resolveDeadline(input, zone, clock)
  if (typeof saved === "string") throw new Error(`${input} in ${zone}: ${saved}`)
  assert.deepEqual(saved, { at: Date.parse(utc), zone })
  assert.deepEqual(validateDeadline(saved, clock), saved)
  const restored = JSON.parse(JSON.stringify(saved))
  assert.equal(validateDeadline(restored, saved.at + 1), "Choose a deadline in the future.")
  assert.equal(formatDeadline(restored), `${display} ${zone}`)
  console.log(input, zone, "=>", new Date(saved.at).toISOString(), formatDeadline(restored))
}

expectTime("Friday by 4 pm", ny, "2027-01-01T21:00Z", "Friday, 2027-01-01 16:00")
expectTime("Friday by 4 pm", "Asia/Kathmandu", "2027-01-01T10:15Z", "Friday, 2027-01-01 16:00")
expectTime("FRIDAY BY 4 PM", ny, "2027-01-01T21:00Z", "Friday, 2027-01-01 16:00", Date.parse("2027-01-01T20:59:59Z"))
expectTime("Friday by 4 pm", ny, "2027-01-08T21:00Z", "Friday, 2027-01-08 16:00", Date.parse("2027-01-01T21:00Z"))
expectTime("Friday by 12 am", "Pacific/Kiritimati", "2027-01-07T10:00Z", "Friday, 2027-01-08 00:00")
expectTime("Friday by 12:30 pm", "UTC", "2027-01-01T12:30Z", "Friday, 2027-01-01 12:30")
expectTime("2027-03-14T03:00", ny, "2027-03-14T07:00Z", "Sunday, 2027-03-14 03:00")
expectTime("2028-02-29 16:00", "Australia/Adelaide", "2028-02-29T05:30Z", "Tuesday, 2028-02-29 16:00")

function rejected(input: unknown, result: unknown, reason: RegExp) {
  assert.equal(typeof result, "string")
  assert.match(String(result), reason)
  console.log("Rejected", input, "=>", result)
}

for (const input of ["", "Friday by 13 pm", "Fryday by 4 pm", "Friday by 4:60 pm", "2027-01-01 24:00",
  "2027-01-01T16:00Z", "2027-02-29 16:00", "2027-04-31 16:00", "2027-13-01 16:00"]) {
  rejected([input, ny], resolveDeadline(input, ny, now), /Enter/)
}
rejected("past", resolveDeadline("2026-12-31 17:59", ny, now), /future/)
for (const zone of ["Mars/Olympus", "+02:00", ""]) {
  rejected(zone, resolveDeadline("Friday by 4 pm", zone, now), /zone/)
  rejected(zone, validateDeadline({ at: now + 60_000, zone }, now), /zone/)
}
for (const [input, zone, reason] of [
  ["2027-03-14 02:30", ny, /does not exist/],
  ["2027-11-07 01:30", ny, /twice/],
  ["2027-04-04 01:45", "Australia/Lord_Howe", /twice/],
  ["2027-10-03 02:15", "Australia/Lord_Howe", /does not exist/],
] as const) rejected([input, zone], resolveDeadline(input, zone, now), reason)
rejected("Sunday by 2:30 am", resolveDeadline("Sunday by 2:30 am", ny, Date.parse("2027-03-13T12:00Z")), /does not exist/)
for (const utc of ["2027-11-07T05:30Z", "2027-11-07T06:30Z"]) {
  rejected([utc, ny], validateDeadline({ at: Date.parse(utc), zone: ny }, now), /twice/)
}
for (const at of [NaN, Infinity, 9e15, now + 1, now + 60_000.5, String(now)]) {
  rejected(at, validateDeadline({ at, zone: ny }, now), /minute/)
}
for (const value of [null, {}, [], { at: now, zone: ny }, { at: now - 60_000, zone: ny }]) {
  rejected(value, validateDeadline(value, now), /Enter|zone|future/)
}
