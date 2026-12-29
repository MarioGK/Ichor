/** Shared to-do limits and local schedule labels for Priorities and To-do. */
import { sayTodoDue } from "../todowords.ts"
import type { Quest, TodoDue, TodoWhen } from "../types.ts"

export const MAX_OPEN_TODOS = 20
export const MAX_TODO_TEXT = 200

export const pad2 = (n: number) => String(n).padStart(2, "0")

export function sameLocalDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

/** Formats a future or recent timestamp plainly in local time (e.g. "Today 14:30", "Tomorrow 09:00"). */
export function formatTodoTimeUi(ms: number, now: number): string {
  const d = new Date(ms)
  const base = new Date(now)
  const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  if (sameLocalDay(d, base)) return `Today ${hhmm}`
  const tomorrow = new Date(base.getFullYear(), base.getMonth(), base.getDate() + 1)
  if (sameLocalDay(d, tomorrow)) return `Tomorrow ${hhmm}`
  const yesterday = new Date(base.getFullYear(), base.getMonth(), base.getDate() - 1)
  if (sameLocalDay(d, yesterday)) return `Yesterday ${hhmm}`
  const datePart = d.toLocaleDateString([], {
    day: "numeric",
    month: "short",
    year: d.getFullYear() === base.getFullYear() ? undefined : "numeric",
  })
  return `${datePart} ${hhmm}`
}

/** Plain label and optional linked quest for a to-do's `when`. */
export function formatTodoWhenUi(
  when: TodoWhen | undefined,
  quests: readonly Quest[],
  now: number,
): { label: string; quest?: Quest } | undefined {
  if (!when) return undefined
  if ("now" in when) return { label: "Now" }
  if ("at" in when) return { label: formatTodoTimeUi(when.at, now) }
  if ("after" in when) {
    const q = quests.find(x => x.id === when.after)
    return { label: q ? `After quest ${q.n}` : "After quest", quest: q }
  }
  const q = quests.find(x => x.id === when.with)
  return { label: q ? `Closes with quest ${q.n}` : "Closes with quest", quest: q }
}

/** Plain sentence explaining why a due to-do woke up (e.g. "Quest 11 is live"). */
export function formatTodoDueWhyUi(due: TodoDue | undefined, quests: readonly Quest[], live?: string): string {
  if (!due) return ""
  const quest = due.quest ? quests.find(q => q.id === due.quest) : undefined
  if (!quest && (due.why === "live" || due.why === "stopped")) return "Quest unavailable"
  const raw = sayTodoDue(due, { quest: () => quest, live })
  return raw ? raw[0]!.toUpperCase() + raw.slice(1) : ""
}

/** Converts UTC milliseconds to a local `YYYY-MM-DDTHH:MM` string for `<input type="datetime-local">`. */
export function toDateTimeLocalValue(ms: number): string {
  const d = new Date(ms)
  if (!Number.isFinite(d.getTime())) return ""
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/** Parses a local `YYYY-MM-DDTHH:MM` string from `<input type="datetime-local">` into UTC milliseconds. */
export function parseDateTimeLocalValue(value: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value.trim())
  if (!m) return undefined
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]), h = Number(m[4]), mi = Number(m[5])
  const dt = new Date(y, mo - 1, d, h, mi, 0, 0)
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return undefined
  const ms = dt.getTime()
  return Number.isFinite(ms) ? ms : undefined
}
