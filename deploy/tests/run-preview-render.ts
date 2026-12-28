/** SSR rendering checks for RunPreview inside the shared WhenFields editor. */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { When } from "../../src/types.ts"
import { ALL_DAYS, nextRun, WEEKDAYS } from "../../src/when.ts"
import { draftFromWhen, WhenFields, type WhenDraft } from "../../src/web/habits.tsx"

process.env.TZ = "UTC"

function decodeHtml(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, num: string) => String.fromCodePoint(Number(num)))
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
}

function independentFormat(at: number, tz: string): string {
  const sec = Math.floor(at / 1000) * 1000
  const date = new Date(sec)
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date)
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? ""
  const y = Number(get("year"))
  const mo = Number(get("month"))
  const d = Number(get("day"))
  const rawH = Number(get("hour"))
  const h = rawH === 24 ? 0 : rawH
  const mi = Number(get("minute"))
  const s = Number(get("second"))
  const diffMin = Math.round((Date.UTC(y, mo - 1, d, h, mi, s) - sec) / 60_000)
  const sign = diffMin < 0 ? "-" : "+"
  const abs = Math.abs(diffMin)
  const offset = `UTC${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`
  const display = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    weekday: "short",
    year: "numeric",
    month: "short",
    day: "numeric",
  }).formatToParts(date)
  const pick = (type: string) => display.find(p => p.type === type)?.value ?? ""
  const hh = String(h).padStart(2, "0")
  const mm = String(mi).padStart(2, "0")
  return `${pick("weekday")}, ${pick("day")} ${pick("month")} ${pick("year")}, ${hh}:${mm} ${offset}`
}

function expectedThree(when: When, tz: string, now: number): number[] {
  const out: number[] = []
  let after = now
  for (let i = 0; i < 3; i++) {
    const next = nextRun(when, tz, after)
    out.push(next)
    after = next
  }
  return out
}

type ParsedRow = {
  iso: string
  text: string
  note?: string
}

function extractPreview(html: string): { block: string; rows: ParsedRow[] } {
  const match = html.match(/<section[^>]*data-run-preview(?:="")?[^>]*>([\s\S]*?)<\/section>/)
  assert.ok(match, "Expected [data-run-preview] section")
  const block = match[1]!
  const rows: ParsedRow[] = []
  for (const li of block.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)) {
    const body = li[1]!
    const time = body.match(/<time\b[^>]*\bdatetime="([^"]+)"[^>]*>([\s\S]*?)<\/time>/i)
    assert.ok(time, `Expected <time datetime="..."> inside preview row: ${body}`)
    const noteMatch = body.match(/<p\b[^>]*class="run-preview-note"[^>]*>([\s\S]*?)<\/p>/)
    rows.push({
      iso: decodeHtml(time[1]!),
      text: decodeHtml(time[2]!),
      note: noteMatch ? decodeHtml(noteMatch[1]!) : undefined,
    })
  }
  return { block, rows }
}

function renderWhenFields(draft: WhenDraft, now: number): string {
  return renderToStaticMarkup(createElement(WhenFields, { draft, onChange: () => {}, now }))
}

async function checkFixture(
  name: string,
  when: When,
  rawTz: string,
  now: number,
  expectNoteAtFirst: boolean,
) {
  const tz = rawTz.trim()
  const draft = draftFromWhen(when, rawTz)
  const html = renderWhenFields(draft, now)

  assert.doesNotMatch(html, /role="alert"/, `${name}: valid draft should not show validation alert`)
  const { block, rows } = extractPreview(html)
  const plainBlock = decodeHtml(block.replace(/<[^>]+>/g, " "))

  assert.match(plainBlock, /Next three runs/, `${name}: missing heading`)
  assert.ok(plainBlock.includes(tz), `${name}: missing trimmed zone ${tz}`)
  assert.match(plainBlock, /proposed/i, `${name}: must identify proposed schedule times`)
  assert.match(plainBlock, /paused/i, `${name}: must note preview applies when paused`)
  assert.equal(rows.length, 3, `${name}: expected exactly 3 preview rows`)

  const expectedTimes = expectedThree(when, tz, now)
  // Let the pre-feature editor fail on its missing preview before loading preview-only modules.
  const { previewRuns } = await import("../../src/run-preview.ts")
  const previewResult = previewRuns(when, tz, now)
  assert.equal(previewResult.length, 3, `${name}: previewRuns must return 3 occurrences`)

  for (let i = 0; i < 3; i++) {
    const row = rows[i]!
    const expectedAt = expectedTimes[i]!
    const expectedIso = new Date(expectedAt).toISOString()
    const expectedText = independentFormat(expectedAt, tz)
    assert.equal(row.iso, expectedIso, `${name} row ${i}: ISO mismatch`)
    assert.equal(row.text, expectedText, `${name} row ${i}: formatted local time mismatch`)
    assert.match(row.text, /\b\d{4}\b/, `${name} row ${i}: must include 4-digit year`)
    assert.match(row.text, /\b(?:[01]\d|2[0-3]):[0-5]\d\b/, `${name} row ${i}: must include 24-hour time`)
    assert.match(row.text, /UTC[+-]\d{2}:\d{2}$/, `${name} row ${i}: must include numeric UTC offset`)
    if (i > 0) assert.ok(expectedAt > expectedTimes[i - 1]!, `${name}: occurrences must be strictly ordered`)

    const expectedNote = previewResult[i]?.note?.trim() || undefined
    if (expectedNote) {
      assert.equal(row.note, expectedNote, `${name} row ${i}: note must match previewRuns next to its occurrence`)
    } else {
      assert.equal(row.note, undefined, `${name} row ${i}: unexpected note rendered`)
    }
  }

  if (expectNoteAtFirst) {
    assert.ok(rows[0]?.note, `${name}: expected transition/skip explanation on first occurrence`)
  }
}

// 1. Host zone differs from fixture zones.
const hostTz = Intl.DateTimeFormat().resolvedOptions().timeZone
assert.notEqual(hostTz, "America/New_York", "Host zone must differ from New York fixture")
assert.notEqual(hostTz, "Pacific/Apia", "Host zone must differ from Apia fixture")
assert.notEqual(hostTz, "Asia/Tokyo", "Host zone must differ from Tokyo fixture")

// 2. New York spring-forward (2026-03-08 02:30 does not exist; shifts to 03:00 UTC-04:00).
await checkFixture(
  "New York spring-forward",
  { days: [...ALL_DAYS], at: "02:30" },
  "America/New_York",
  Date.parse("2026-03-08T05:00:00Z"),
  true,
)

// 3. New York fall-back (2026-11-01 01:30 occurs twice; only the first 01:30 UTC-04:00 counts that day).
await checkFixture(
  "New York fall-back",
  { days: [...ALL_DAYS], at: "01:30" },
  "America/New_York",
  Date.parse("2026-11-01T04:00:00Z"),
  true,
)

// 4. Apia's missing date (Friday 2011-12-30 skipped across the date line jump from UTC-10:00 to UTC+14:00).
await checkFixture(
  "Apia skipped date",
  { days: [...ALL_DAYS], at: "09:00" },
  "Pacific/Apia",
  Date.parse("2011-12-29T20:00:00Z"),
  true,
)

// 5. Weekday exclusion in a zone different from host, with surrounding whitespace trimmed.
const weekdayNow = Date.parse("2026-05-01T01:00:00Z") // Fri 2026-05-01 10:00 JST
await checkFixture(
  "Weekday exclusion (trimmed zone != host)",
  { days: [...WEEKDAYS], at: "09:00" },
  "  Asia/Tokyo  ",
  weekdayNow,
  false,
)
const weekdayTimes = expectedThree({ days: [...WEEKDAYS], at: "09:00" }, "Asia/Tokyo", weekdayNow)
for (const at of weekdayTimes) {
  const wd = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Tokyo", weekday: "short" }).format(new Date(at))
  assert.ok(wd !== "Sat" && wd !== "Sun", `Weekday exclusion must skip weekends, got ${wd}`)
}

// 6. Invalid drafts keep validation alert and emit no preview or stale <time> rows; invalid -> valid -> invalid works.
const invalidDrafts: WhenDraft[] = [
  { ...draftFromWhen({ days: [...WEEKDAYS], at: "09:00" }, "Asia/Tokyo"), days: [] },
  { ...draftFromWhen({ days: [...WEEKDAYS], at: "09:00" }, "Asia/Tokyo"), at: "25:99" },
  draftFromWhen({ days: [...WEEKDAYS], at: "09:00" }, "Mars/Olympus"),
]
for (const bad of invalidDrafts) {
  const html = renderWhenFields(bad, weekdayNow)
  assert.match(html, /role="alert"/, "Invalid draft must preserve validation alert")
  assert.doesNotMatch(html, /data-run-preview/, "Invalid draft must not render preview section")
  assert.doesNotMatch(html, /<time\b/, "Invalid draft must not emit stale time elements")
}

// Transition invalid -> valid -> invalid.
const recoveredHtml = renderWhenFields(draftFromWhen({ days: [...WEEKDAYS], at: "09:00" }, "Asia/Tokyo"), weekdayNow)
assert.equal(extractPreview(recoveredHtml).rows.length, 3, "Recovered valid draft must render 3 rows")
const reInvalidHtml = renderWhenFields(draftFromWhen({ days: [...WEEKDAYS], at: "09:00" }, "Invalid/Zone"), weekdayNow)
assert.match(reInvalidHtml, /role="alert"/)
assert.doesNotMatch(reInvalidHtml, /data-run-preview|<time\b/)

// 7. Direct calculation failure fallback inside RunPreview does not throw or emit <time> rows.
const { RunPreview } = await import("../../src/web/game/run-preview.tsx")
const failedHtml = renderToStaticMarkup(createElement(RunPreview, {
  when: { days: [...ALL_DAYS], at: "09:00" },
  tz: "Mars/Olympus",
  now: weekdayNow,
}))
assert.match(failedHtml, /data-run-preview/)
assert.match(failedHtml, /role="status"/)
assert.doesNotMatch(failedHtml, /<time\b/)

// 8. Verify every schedule editor path uses the same WhenFields.
const root = join(import.meta.dir, "../..")
const habitsSrc = readFileSync(join(root, "src/web/habits.tsx"), "utf8")
const schedulesSrc = readFileSync(join(root, "src/web/schedules.tsx"), "utf8")
const createSrc = readFileSync(join(root, "src/web/routine-create.tsx"), "utf8")
assert.match(habitsSrc, /<RunPreview\s+when=\{when\}\s+tz=\{trimmedTz\}\s+now=\{now\}\s*\/>/)
assert.match(habitsSrc, /<WhenFields\b/)
assert.match(schedulesSrc, /<HabitForm\b/)
assert.match(schedulesSrc, /<WhenFields\b/)
assert.match(createSrc, /<HabitForm\b/)

console.log("RunPreview SSR checks passed: New York spring/fall, Apia skip, weekday exclusion, trimmed zone, invalid-to-valid, fallback, and shared editor wiring.")
