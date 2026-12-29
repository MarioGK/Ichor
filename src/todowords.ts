/** Pure helpers for the God's to-do list, shared by server and page. No store, no React, no clock reads. */
import { deliveryOutcome } from "./live-proof.ts"
import type { Quest, Todo, TodoDue, TodoLine, TodoWhen } from "./types.ts"

export type QuestLookup = (id: string) => Quest | (Pick<Quest, "n" | "title"> & { state?: never }) | undefined

/** Open to-do whose time, quest, or 3-day check has come. */
export function isDue(t: Pick<Todo, "state" | "due">): boolean {
  return t.state === "open" && !!t.due
}

/** Stable sort comparator by `order`, then creation time, then id. */
export function compareTodos(a: Pick<Todo, "order" | "at" | "id">, b: Pick<Todo, "order" | "at" | "id">): number {
  return a.order - b.order || a.at - b.at || a.id.localeCompare(b.id)
}

/** Returns a new array of to-dos sorted by `order`. */
export function sortTodos<T extends Pick<Todo, "order" | "at" | "id">>(list: readonly T[]): T[] {
  return [...list].sort(compareTodos)
}

/** Open to-dos sorted by `order`. */
export function openTodos(list: readonly Todo[]): Todo[] {
  return list.filter(t => t.state === "open").sort(compareTodos)
}

/** Done and dropped to-dos, newest ended first. */
export function doneTodos(list: readonly Todo[]): Todo[] {
  return list
    .filter(t => t.state !== "open")
    .sort((a, b) => (b.ended ?? b.changed) - (a.ended ?? a.changed) || b.at - a.at || b.id.localeCompare(a.id))
}

/** Number of open to-dos that are currently due. */
export function dueCount(list: readonly Pick<Todo, "state" | "due">[]): number {
  let n = 0
  for (const t of list) if (isDue(t)) n++
  return n
}

const pad2 = (n: number) => String(n).padStart(2, "0")

/** Formats a UTC timestamp as `YYYY-MM-DD HH:MM` in `tz` (or UTC when invalid/omitted). */
export function formatTodoTime(ms: number, tz?: string): string {
  const safeMs = Number.isFinite(ms) ? ms : 0
  let parts: Intl.DateTimeFormatPart[]
  try {
    parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz || "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(safeMs))
  } catch {
    parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(safeMs))
  }
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? "00"
  const h = get("hour") === "24" ? "00" : get("hour")
  return `${get("year")}-${pad2(Number(get("month")))}-${pad2(Number(get("day")))} ${pad2(Number(h))}:${pad2(Number(get("minute")))}`
}

/** Formats the current time together with its IANA time zone for the God's prompt. */
export function formatNowWithZone(now: number, tz: string): string {
  return `${formatTodoTime(now, tz)} ${tz}`
}

/** Plain words describing when a to-do is due or what quest it belongs with. */
export function sayTodoWhen(when: TodoWhen | undefined, opts?: { tz?: string; quest?: QuestLookup }): string {
  if (!when) return ""
  if ("now" in when) return "now"
  if ("at" in when) return `at ${formatTodoTime(when.at, opts?.tz)}`
  if ("after" in when) {
    const q = opts?.quest?.(when.after)
    return q ? `after quest ${q.n}` : "after quest"
  }
  const q = opts?.quest?.(when.with)
  return q ? `with quest ${q.n}` : "with quest"
}

/** Plain words explaining why an open to-do became due. */
export function sayTodoDue(due: TodoDue | undefined, opts?: { quest?: QuestLookup; live?: string }): string {
  if (!due) return ""
  if (due.why === "now") return "due now"
  if (due.why === "time") return "time reached"
  if (due.why === "live") {
    const q = due.quest ? opts?.quest?.(due.quest) : undefined
    // Older wakes use "live" for every delivery, including reports.
    const outcome = q?.state === "delivered" ? deliveryOutcome(q, opts?.live) : "was delivered"
    return q ? `quest ${q.n} ${outcome}` : "quest was delivered"
  }
  if (due.why === "stopped") {
    const q = due.quest ? opts?.quest?.(due.quest) : undefined
    return q ? `quest ${q.n} was stopped` : "quest was stopped"
  }
  return "open for 3 days without a date"
}

/** Plain words for why a to-do closed. */
export function sayTodoClosed(t: Pick<Todo, "state" | "closed">): string {
  if (t.closed?.trim()) return t.closed.trim()
  if (t.state === "done") return "Done"
  if (t.state === "dropped") return "Dropped"
  return ""
}

const VERB: Record<TodoLine["what"], string> = {
  added: "Added to-do",
  changed: "Updated to-do",
  done: "Done to-do",
  dropped: "Dropped to-do",
  due: "Due to-do",
}

/** Plain chat line summarizing one or more to-do changes. */
export function sayTodoLine(items: readonly TodoLine[]): string {
  if (!items.length) return ""
  return items.map(i => `${VERB[i.what]}: ${i.text}`).join(" · ")
}
