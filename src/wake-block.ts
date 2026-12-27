import { get, save } from "./store.ts"
import { fallbackAsk, isWakeActive, wakeNoteId } from "./stuck.ts"
import type { Message } from "./types.ts"

// Never copy a server error (which can include credentials) into quest status.
export const wakeReason = {
  model: "The God’s model has reached its limit.",
  missing: "The God needs a model chosen in workspace settings.",
  room: "No server has room for the God right now.",
  server: "No available server can run the God’s model.",
  measuring: "Ichor is checking which servers have room for the God.",
  start: "T3 Code could not start the God.",
}

function current(project: string, attempted: Message) {
  const wake = attempted.wake
  if (!wake || attempted.project !== project || attempted.id !== wakeNoteId(wake.quest, wake.n)) return
  const p = get("project", project)
  const m = get("message", attempted.id)
  if (!p || p.archived || !m || m.project !== project || m.note !== "open"
    || m.wake?.quest !== wake.quest || m.wake.n !== wake.n || !isWakeActive(m)) return
  const q = get("quest", wake.quest)
  if (q?.project !== project || q.help?.state !== "looking" || q.help.n !== wake.n) return
  return { q, help: q.help }
}

export function blockWake(project: string, attempted: Message, why: string, owner: boolean) {
  const active = current(project, attempted)
  if (!active) return
  const { q, help } = active
  const prev = help.blocked?.n === help.n ? help.blocked : undefined
  const now = Date.now()
  const since = prev?.since ?? now
  const ticks = (prev?.ticks ?? 0) + 1
  save("quest", { ...q, help: { ...help, blocked: { n: help.n, since, ticks, why } } })
  // Leave capacity waits queued for the usual placement loop. A busy machine
  // is not a failed repair attempt, regardless of the number of engine ticks.
  if (!owner && !help.case && (why === wakeReason.room || why === wakeReason.measuring)) return
  if ((owner || ticks >= 30 || now - since >= 5 * 60_000) && current(project, attempted)) {
    fallbackAsk(q.id, help.n)
  }
}

/** A late start must neither claim a closed note nor clear another wake's delay. */
export function wakeStarted(project: string, attempted: Message) {
  const active = current(project, attempted)
  if (!active) return false
  const { q, help } = active
  if (help.blocked?.n === help.n) save("quest", { ...q, help: { ...help, blocked: undefined } })
  return true
}
