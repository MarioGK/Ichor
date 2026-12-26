import { isOwnerNote } from "../decide.ts"
import { habitMessageId } from "../habits.ts"
import { scrubEngineText } from "../owner-view.ts"
import { clean } from "../quests.ts"
import { all, get } from "../store.ts"
import type { Message, Project, RunTurn } from "../types.ts"
import { heldWake, tag, todoOrigin, type Answer, type Note } from "./shared.ts"

// The to-do scanner also finds this reply if we stop between close and settlement.
export const noticeId = (source: string) => `reply-${source}-notice`

function current(p: Project, m: Note, started: number) {
  const workspace = get("project", p.id)
  if (!workspace || workspace.archived || m.project !== p.id || m.from !== "you" || heldWake(m)
    || m.wake || m.manualHabit || m.other || m.back || m.hops || m.re || m.about || m.state === "failed") return false
  if (m.habit) {
    const h = get("habit", m.habit)
    return !m.todo && h?.project === p.id && h.on && h.by === m.by && isOwnerNote({ from: "you", by: h.by })
      && h.last !== undefined && habitMessageId(h.id, h.last) === m.id
  }
  if (!m.todo || m.by) return false
  const { todo, orig } = todoOrigin(p, m)
  return todo?.project === p.id && !todo.pickup && todo.state === "open"
    && todo.due?.note === m.id && todo.due.why === m.todo.why && (todo.touched ?? 0) <= started
    && (!todo.from || !!orig && !orig.other && isOwnerNote({ from: orig.from, by: orig.by, back: orig.back, hops: orig.hops }))
}

type Notice = { id: string; text: string; notice: NonNullable<Message["notice"]> }

export function automaticNotice(p: Project, notes: Note[], turn: RunTurn, answer: Answer, prior?: Message): Notice | undefined {
  if (turn.notes.length !== 1 || notes.length !== 1 || notes[0]!.id !== turn.notes[0]) return
  const input = notes[0]!
  const m = get("message", input.id)
  if (!m || !current(p, m, turn.started) || input.project !== p.id || input.from !== m.from
    || input.by !== m.by || input.habit !== m.habit || input.todo?.id !== m.todo?.id
    || input.todo?.why !== m.todo?.why || input.wake || input.other || input.back || input.hops) return
  const id = noticeId(m.id)
  if (prior) {
    if (prior.id !== id || prior.project !== p.id || prior.from !== "god" || !prior.ownerOnly || !prior.notice
      || (m.note !== "open" && m.became?.kind !== "answer")) return
    return { id, text: prior.text, notice: prior.notice }
  }
  // A notice can stand alone, but never redirect an explicit classification.
  const { notice: raw, notes: named } = answer
  if (named !== undefined) {
    if (!Array.isArray(named) || named.length > 1) return
    if (named.length) {
      const entry = named[0]
      if (![m.id, tag(m.id), `[${tag(m.id)}]`].includes(entry?.id)
        || (Object.hasOwn(entry, "became") ? entry.became : entry.as) !== "answer") return
    }
  }
  if (m.note !== "open" || !raw || typeof raw !== "object" || Array.isArray(raw)) return
  const { kind, text, quest } = raw as Record<string, unknown>
  if (kind !== "message" && kind !== "progress" && kind !== "warning" && kind !== "request") return
  if (typeof text !== "string" || text.length > 8_000) return
  const body = scrubEngineText(clean(text, 8_000)).trim()
  if (!body || body.length > 8_000) return
  if (quest === undefined) return { id, text: body, notice: { kind } }
  if (typeof quest !== "number" || !Number.isSafeInteger(quest) || quest <= 0) return
  const matches = all("quest").filter(q => q.project === p.id && q.n === quest)
  if (matches.length === 1) return { id, text: body, notice: { kind, quest: matches[0]!.id } }
}
