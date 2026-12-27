import { isOwnerNote } from "../decide.ts"
import { get } from "../store.ts"
import type { Project, RunTold } from "../types.ts"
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
  "Review the list against owner notes, your promises and quest changes.",
  "Capture concrete unfinished or deferred actions even without a reminder request.",
  "Skip questions, suggestions, finished work and routine quest activity. Never copy a quest, repeat reminders or disclose private entries.",
  "Reuse the matching id for changes or cancellation (drop). Check context first. Ask only if the owner must disambiguate the target. Respect owner edits and schedules.",
  "Retry unsaved actions when space opens. Cite concrete evidence in why for done.",
  "with N = delivery fulfills it, after N = separate action once live. Use quest number or exact new title in this answer.",
].join(" ")

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []

export function todoReview(
  scope: ReturnType<typeof todoScope>, notes: Note[], map: Record<string, string>,
  previous: RunTold | undefined, quests: Record<string, string>, updates: boolean,
) {
  if (scope === "none") return
  if (scope === "shared") return "Shared reply. Keep private list details out. Capture only new commitments from the owner here."
  if (!previous || !previous.abilities.includes("todo")) return guidance

  const text = notes.map(m => m.text).join(" ").toLowerCase()
  const terms = new Set(words(text))
  const replies = new Set(notes.flatMap(m => m.re?.message ? [m.re.message] : []))
  const refs = new Set(notes.flatMap(m => [m.about, m.re?.quest, ...(m.cites?.map(c => c.quest) ?? [])]))
  const matches = Object.entries(map).flatMap(([id, line]) => {
    if (line !== previous.todos?.[id]) return []
    const t = get("todo", id)
    if (!t) return []
    const qid = t.when && ("with" in t.when ? t.when.with : "after" in t.when ? t.when.after : undefined)
    const q = qid && get("quest", qid)
    const linked = q && (refs.has(q.id) || previous.quests[q.n] !== quests[q.n] || new RegExp(`\\b(?:q|quest )?#?${q.n}\\b`, "i").test(text))
    const replyId = replies.size && t.from ? get("message", t.from)?.became?.replyId : undefined
    const direct = notes.some(m => m.todo?.id === id) || text.includes(id.slice(-6).toLowerCase())
      || (t.from && replies.has(t.from)) || (replyId && replies.has(replyId))
    const score = direct ? 100 : linked ? 50 : words(t.text).filter(w => terms.has(w)).length
    return [{ line, score, changed: t.changed }]
  }).sort((a, b) => b.score - a.score || b.changed - a.changed)
  // Keep one recent referent for short continuations such as “defer that”.
  const current = matches.filter((m, i) => m.score || (!i && text.length < 80)).slice(0, 4)
  if (!updates && !current.length) return "Track open work."
  const reminder = updates || current[0]?.score ? guidance : "Review before adding. Revise or cancel by id only."
  return [reminder, ...current.map(m => `Still open: ${m.line}`)].join("\n")
}
