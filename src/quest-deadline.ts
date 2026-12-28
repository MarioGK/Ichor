import { validZone } from "./when.ts"

export type Deadline = { at: number; zone: string }

const minute = 60_000
const day = 24 * 60 * minute
const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
const badZone = "Choose a supported time zone such as America/New_York."
const badTime = "Enter Friday by 4 pm or a local date and time like 2027-01-01 16:00."
const past = "Choose a deadline in the future."

// Use UTC fields as a calendar for local arithmetic. Only the supplied zone maps them to an instant.
function calendar(zone: string) {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", second: "numeric", hourCycle: "h23",
  })
  return (at: number) => {
    const fields = Object.fromEntries(format.formatToParts(at).map(p => [p.type, Number(p.value)]))
    const date = new Date(0)
    date.setUTCFullYear(fields.year!, fields.month! - 1, fields.day!)
    return date.setUTCHours(fields.hour!, fields.minute!, fields.second!)
  }
}

// Sample offsets on both sides of a possible transition, including fractional-hour changes.
// Only exact round trips count. A gap has no match and a fold has two.
function uniqueInstant(local: number, wall: ReturnType<typeof calendar>): number | string {
  const matches = new Set<number>()
  for (const probe of [local - day, local, local + day]) {
    const offset = wall(probe) - probe
    const at = local - offset
    if (at % minute === 0 && wall(at) === local) matches.add(at)
  }
  if (!matches.size) return "That local time does not exist. Choose another time."
  if (matches.size > 1) return "That local time occurs twice. Choose a time outside the repeated hour."
  return [...matches][0]!
}

function validClock(now: number) {
  return Number.isFinite(now) && now >= Date.parse("0001-01-01T00:00Z") && now < Date.UTC(10000, 0)
}

export function resolveDeadline(text: string, zone: string, now: number): Deadline | string {
  if (!validZone(zone)) return badZone
  if (!validClock(now)) return "Check the current time and try again."
  if (typeof text !== "string") return badTime
  const input = text.trim()
  const wall = calendar(zone)
  const explicit = /^(\d{4}-\d{2}-\d{2})[ T]([01]\d|2[0-3]):([0-5]\d)$/.exec(input)
  let local: number
  if (explicit) {
    const iso = `${explicit[1]}T${explicit[2]}:${explicit[3]}:00.000Z`
    local = Date.parse(iso)
    if (!Number.isFinite(local) || new Date(local).toISOString() !== iso || iso.startsWith("0000-")) {
      return "Enter a valid calendar date."
    }
  } else {
    const match = /^([a-z]+)\s+by\s+(0?[1-9]|1[0-2])(?::([0-5]\d))?\s*(am|pm)$/i.exec(input)
    if (!match) return badTime
    const weekday = weekdays.findIndex(name => name.toLowerCase() === match[1]!.toLowerCase())
    if (weekday < 0) return badTime
    const hour = Number(match[2]) % 12 + (match[4]!.toLowerCase() === "pm" ? 12 : 0)
    const current = wall(now)
    const today = new Date(current)
    const days = (weekday - today.getUTCDay() + 7) % 7
    local = today.setUTCHours(hour, Number(match[3] ?? 0), 0, 0) + days * day
    if (local <= current) local += 7 * day
  }
  if (!validClock(local)) return "Enter a four-digit calendar year."
  const at = uniqueInstant(local, wall)
  if (typeof at === "string") return at
  if (!validClock(at)) return "Choose a deadline within the supported date range."
  return at > now ? { at, zone } : past
}

export function validateDeadline(value: unknown, now: number): Deadline | string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return badTime
  const { at, zone } = value as Partial<Deadline>
  if (!validZone(zone)) return badZone
  if (typeof at !== "number" || !validClock(at) || at % minute !== 0) return "Choose an exact minute."
  if (!validClock(now)) return "Check the current time and try again."
  if (at <= now) return past
  const wall = calendar(zone)
  const local = wall(at)
  if (!validClock(local)) return "Enter a four-digit calendar year."
  const resolved = uniqueInstant(local, wall)
  if (typeof resolved === "string") return resolved
  return resolved === at ? { at, zone } : "Check the local time and time zone."
}

export function deadlineInput({ at, zone }: Deadline): string {
  return new Date(calendar(zone)(at)).toISOString().slice(0, 16)
}

export function formatDeadline({ at, zone }: Deadline): string {
  const local = new Date(calendar(zone)(at))
  return `${weekdays[local.getUTCDay()]}, ${local.toISOString().slice(0, 16).replace("T", " ")} ${zone}`
}
