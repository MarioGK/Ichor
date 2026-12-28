import { isOwnerNote } from "../decide.ts"
import { all } from "../store.ts"
import type { Project, RunTold } from "../types.ts"
import { wantsReopen } from "../todo-progress.ts"
import { doneTodos } from "../todowords.ts"
import { isShared, privateNote, todoOrigin, type Note } from "./shared.ts"

// The owner can capture a new commitment in shared chat without reading private entries into it.
export function todoScope(p: Project, notes: readonly Note[]) {
  const trusted = notes.length > 0 && notes.every(m => {
    if (m.project !== p.id || m.other || !isOwnerNote({ ...m, todo: undefined, habit: undefined })) return false
    if (!m.todo) return true
    const { todo, orig } = todoOrigin(p, m)
    return todo?.project === p.id && (!orig || (!orig.other && isOwnerNote({ ...orig, habit: undefined })))
  })
  if (!trusted) return "none"
  return isShared(p) && !notes.every(privateNote) ? "shared" : "private"
}

export function previousScope(told: RunTold | undefined) {
  if (!told?.abilities.includes("todo")) return "none"
  return told.todos ? "private" : "shared"
}

const guidance = [
  "Before replying, reconcile every open request against owner notes, promises and quest changes. Return todo for every change, including cleanup.",
  "Capture concrete unfinished or deferred actions even without a reminder request.",
  "Skip questions, suggestions, finished work and routine quest activity. Never copy a quest, repeat reminders or disclose private entries.",
  "Reuse the matching id for changes or cancellation (drop). Check context first. Ask only if the owner must disambiguate the target. Keep unresolved work and schedules. Age alone never justifies closing. Only drop cancellations or proven duplicates.",
  "Retry unsaved actions when space opens. Done needs owner confirmation naming the item or verified delivery. Cite evidence in why.",
  'On owner request use do:"top" to prioritize, do:"reopen" for an ended id, or when:null to clear a reminder. Never claim a change without the action.',
  "with N = delivery fulfills it, after N = separate action once live. Use quest number or exact new title in this answer.",
].join(" ")

export function todoReview(
  scope: ReturnType<typeof todoScope>, notes: Note[], map: Record<string, string>,
  previous?: RunTold,
) {
  if (scope === "none") return
  if (scope === "shared") return "Shared reply. Keep private list details out. Capture only new commitments from the owner here."

  const text = notes.map(m => m.text).join(" ").toLowerCase()
  const history = wantsReopen(text)
    ? doneTodos(all("todo").filter(t => t.project === notes[0]?.project))
      .sort((a, b) => Number(text.includes(b.text.toLowerCase())) - Number(text.includes(a.text.toLowerCase())))
      .slice(0, 20).map(t => `Ended (${t.state}): [${t.id.slice(-6)}] ${t.text}`)
    : []
  if (!previous?.abilities.includes("todo")) return [guidance, ...history].join("\n")
  if (!Object.keys(map).length && !history.length) return "Track unfinished requests."
  // Changed entries are in the delta. Keep the rest in list order, even
  // when the owner uses different words or asks about another topic.
  const unchanged = Object.entries(map).flatMap(([id, line]) =>
    line === previous.todos?.[id] ? [`Still open: ${line}`] : [])
  return [guidance, ...unchanged, ...history].join("\n")
}
