import type { When } from "./types.ts"
import { minToHm, nextRunDetails } from "./when.ts"

const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]

function explain(run: ReturnType<typeof nextRunDetails>, days: number[]): string {
  const notes: string[] = []
  const excluded: string[] = []
  for (let day = run.startDay; day < run.day; day += 86_400_000) {
    const weekday = new Date(day).getUTCDay()
    if (!days.includes(weekday)) excluded.push(weekdays[weekday]!)
  }
  if (excluded.length) notes.push(`${excluded.join(", ")} not selected.`)
  const time = minToHm(run.minute)
  if (run.kind === "gap") notes.push(`${time} doesn’t exist. Uses the first available minute.`)
  if (run.kind === "repeated") notes.push(`${time} occurs twice. Uses only the first occurrence.`)
  if (run.kind === "missing-date") {
    const date = new Date(run.day).toISOString().slice(0, 10)
    notes.push(`This time zone skipped ${date}. Uses the start of the next day.`)
  }
  return notes.join(" ")
}

/** Chain the same calculation as nextRun, retaining the winning civil minute for each explanation. */
export function previewRuns(when: When, tz: string, after: number): { at: number; note?: string }[] {
  const runs = []
  for (let i = 0; i < 3; i++) {
    const run = nextRunDetails(when, tz, after)
    const note = explain(run, when.days)
    runs.push(note ? { at: run.at, note } : { at: run.at })
    after = run.at
  }
  return runs
}
