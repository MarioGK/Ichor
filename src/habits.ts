/** The owner's recurring wishes ("habits"): validation, due-time dispatch with idempotent message IDs, and background loop. */
import { createHash } from "node:crypto"
import { wish } from "./god.ts"
import { scheduleModel } from "./schedule-model.ts"
import { looksSecret } from "./leaders.ts"
import { all, get, newId, remove, save } from "./store.ts"
import type { Habit, Message, Project, When } from "./types.ts"
import { checkWhen, nextRun, normalizeWhen, validZone } from "./when.ts"

export const MAX_HABITS = 20
export const MAX_TEXT = 2_000
export const LATE_MS = 60 * 60_000
const LOOP_MS = 20_000

function no(why: string): never { throw new Error(why) }
const HM = /^([01]\d|2[0-3]):[0-5]\d$/
const ID = /^[\w.-]{1,80}$/

/** Deterministic 24-hex message ID from habit + due time, so a due run can never send twice. */
export function habitMessageId(habitId: string, due: number): string {
  return createHash("sha256").update(`habit:${habitId}:${due}`).digest("hex").slice(0, 24)
}

/** Zone of the owner's newest habit, else that of Ichor's process. */
export function defaultZone(ownerId?: string): string {
  const list = ownerId ? all("habit").filter(h => h.by === ownerId) : all("habit")
  const newest = list.sort((a, b) => b.at - a.at)[0]
  if (newest && validZone(newest.tz)) return newest.tz
  const proc = Intl.DateTimeFormat().resolvedOptions().timeZone
  return validZone(proc) ? proc : "UTC"
}

export function cleanHabitText(v: unknown): string {
  if (typeof v !== "string") return no("Write what the routine should ask.")
  const s = v.trim()
  if (!s || s.length > MAX_TEXT) return no(`A routine wish must be 1 to ${MAX_TEXT} characters.`)
  if (looksSecret(s)) return no("Do not put keys, tokens or passwords in a routine.")
  return s
}

function checkZone(v: unknown): string {
  if (!validZone(v)) return no("That is not a known IANA time zone.")
  return v
}

export function parseWhen(v: unknown): When {
  if (!v || typeof v !== "object" || Array.isArray(v)) return no("Give a schedule.")
  const x = v as Record<string, unknown>
  if (!Array.isArray(x.days) || !x.days.length || x.days.length > 7) return no("Pick at least one day.")
  const days = x.days.map(d => typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 6 ? d : no("Days must be 0 (Sun) to 6 (Sat)."))
  if (x.at !== undefined && x.every !== undefined) return no("Choose either a time of day or an interval, not both.")
  let when: When
  if (x.at !== undefined) {
    if (typeof x.at !== "string" || !HM.test(x.at)) return no("Time must be written as HH:MM.")
    if (x.from !== undefined || x.to !== undefined) return no("Time windows only apply to intervals.")
    when = { days, at: x.at }
  } else if (x.every !== undefined) {
    if (typeof x.every !== "number" || !Number.isFinite(x.every)) return no("Interval must be a number of minutes.")
    const from = x.from === undefined || x.from === "" ? undefined : typeof x.from === "string" && HM.test(x.from) ? x.from : no("Start time must be written as HH:MM.")
    const to = x.to === undefined || x.to === "" ? undefined : typeof x.to === "string" && HM.test(x.to) ? x.to : no("End time must be written as HH:MM.")
    when = { days, every: x.every, ...(from ? { from } : {}), ...(to ? { to } : {}) }
  } else {
    return no("Give a time of day or an interval.")
  }
  const err = checkWhen(when)
  if (err) return no(err)
  return normalizeWhen(when)
}

/** Creates or updates a habit from a trusted owner order or God action. */
export function setHabit(x: Record<string, unknown>, ownerId: string, now = Date.now()): Habit {
  // Once restricted, editing a schedule must never grant it general God commands.
  const guard = x.tidyOnly === true ? { tidyOnly: true as const } : {}
  if (x.id !== undefined) {
    if (typeof x.id !== "string" || !ID.test(x.id)) return no("There is no such routine.")
    const old = get("habit", x.id) ?? no("There is no such routine.")
    const text = x.text !== undefined ? cleanHabitText(x.text) : old.text
    const on = x.on !== undefined ? (typeof x.on === "boolean" ? x.on : no("That is a yes or a no.")) : old.on
    const tz = x.tz !== undefined ? checkZone(x.tz) : old.tz
    const when = x.when !== undefined ? parseWhen(x.when) : old.when
    const scheduleChanged = tz !== old.tz || JSON.stringify(when) !== JSON.stringify(old.when)
    const turnedOn = !old.on && on
    const next = !on ? undefined : (turnedOn || scheduleChanged || old.next === undefined) ? nextRun(when, tz, now) : old.next
    const skipped = !on || turnedOn || scheduleChanged ? undefined : old.skipped
    return save("habit", { ...old, ...guard, model: scheduleModel(x.model, old.model), text, on, tz, when, next, skipped })
  }
  if (typeof x.project !== "string" || !ID.test(x.project)) return no("There is no such workspace.")
  const p = get("project", x.project) ?? no("There is no such workspace.")
  if (all("habit").filter(h => h.project === p.id).length >= MAX_HABITS) return no(`A workspace can have at most ${MAX_HABITS} routines.`)
  const text = cleanHabitText(x.text)
  const tz = checkZone(x.tz)
  const when = parseWhen(x.when)
  const on = x.on !== undefined ? (typeof x.on === "boolean" ? x.on : no("That is a yes or a no.")) : true
  const next = on ? nextRun(when, tz, now) : undefined
  return save("habit", { ...guard, id: newId(), project: p.id, model: scheduleModel(x.model), text, by: ownerId, on, tz, when, at: now, next })
}

export function removeHabit(habitId: string) {
  const old = get("habit", habitId) ?? no("There is no such routine.")
  remove("habit", old.id)
}

/** Sends every habit that is due at `now`, skipping runs older than 60 minutes or blocked by an open previous run. */
export function habitsDue(now = Date.now()): Message[] {
  const sent: Message[] = []
  for (const h of all("habit")) {
    if (!h.on) continue
    const p = get("project", h.project) as (Project & { archived?: unknown }) | undefined
    if (!p || p.archived) continue
    if (!validZone(h.tz) || checkWhen(h.when)) continue
    if (h.next === undefined) {
      save("habit", { ...h, next: nextRun(h.when, h.tz, now) })
      continue
    }
    if (h.next > now) continue

    let due = h.next
    let last = h.last
    // Crash recovery: if Ichor stopped after wish() but before saving this habit, record it without sending again.
    if (get("message", habitMessageId(h.id, due))) {
      last = Math.max(last ?? 0, due)
      const afterSent = nextRun(h.when, h.tz, due)
      if (afterSent > now) {
        save("habit", { ...h, last, next: afterSent, skipped: undefined })
        continue
      }
      due = afterSent
    }

    // After a pause: at most one run within 60 minutes; older runs are skipped.
    let latestDue = due
    if (now - due > LATE_MS) {
      const recent = nextRun(h.when, h.tz, now - LATE_MS - 1)
      if (recent > now) {
        save("habit", { ...h, ...(last !== undefined && { last }), next: recent, skipped: "Skipped because Ichor was away for more than an hour." })
        continue
      }
      latestDue = recent
    }
    for (;;) {
      const cand = nextRun(h.when, h.tz, latestDue)
      if (cand > now) break
      latestDue = cand
    }

    const next = nextRun(h.when, h.tz, now)
    const msgId = habitMessageId(h.id, latestDue)
    if (get("message", msgId)) {
      save("habit", { ...h, last: Math.max(last ?? 0, latestDue), next, skipped: undefined })
      continue
    }

    const openPrev = [
      ...(last !== undefined ? [get("message", habitMessageId(h.id, last))].filter((m): m is Message => m?.note === "open") : []),
      ...all("message").filter(m => m.habit === h.id && m.note === "open"),
    ]
    if (openPrev.length) {
      const exhausted = openPrev.some(m => m.state === "failed" || (m.missed ?? 0) >= 3)
      const skipped = exhausted
        ? "Skipped because the last run failed and is still open on the God's board. Open it to Try again or pause the routine."
        : "Skipped because the last run is still open on the God's board."
      save("habit", { ...h, ...(last !== undefined && { last }), next, skipped })
      continue
    }

    const msg = wish(p, { id: msgId, text: h.text, by: h.by, habit: h.id, routineModel: h.model })
    save("habit", { ...h, last: latestDue, next, skipped: undefined })
    sent.push(msg)
  }
  return sent
}

/** Background loop started alongside the other loops in main.ts. */
export async function habits(signal?: AbortSignal): Promise<void> {
  while (!signal?.aborted) {
    try { habitsDue() } catch (e) { console.error("Habits:", e) }
    await Bun.sleep(LOOP_MS)
  }
}
