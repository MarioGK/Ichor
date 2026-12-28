import { all, get } from "./store.ts"
import type { Message, Todo, TodoWhen } from "./types.ts"

export function localQuest(project: string, id: string) {
  const q = get("quest", id)
  return q?.project === project ? q : undefined
}

export function localMessage(projectId: string, m: Message): boolean {
  return m.project === projectId && (!m.quest || !!localQuest(projectId, m.quest))
    && (!m.became?.quest || !!localQuest(projectId, m.became.quest))
    && !m.became?.also?.some(a => !localQuest(projectId, a.quest))
}

export function delivered(t: Todo) {
  if (!t.when || !("with" in t.when)) return
  const q = localQuest(t.project, t.when.with)
  return q?.state === "delivered" ? q : undefined
}

export function dependency(when?: TodoWhen) {
  return when && ("with" in when || "after" in when) ? when : undefined
}

const words = (text: string) => text.normalize("NFC").toLowerCase().trim().replace(/[.!]+$/, "").replace(/\s+/g, " ")

export function ownerNotes(project: string, notes: readonly Message[]) {
  return notes.flatMap(note => {
    const m = get("message", note.id)
    return m?.project === project && m.from === "you" && !m.todo && !m.habit && !m.other && !m.hops && !m.back &&
      m.by && get("user", m.by)?.role === "owner" ? [m] : []
  })
}

// Only a direct confirmation naming the item counts. Never use the model's
// explanation, a quoted passage, or an unrelated "done" in a batch.
export function confirmed(t: Todo, notes: readonly Message[], unique: boolean) {
  const names = [t.id, `[${t.id.slice(-6)}]`]
  if (unique) names.push(t.text)
  return notes.some(m => m.at >= t.changed && m.id !== t.from && names.some(name => {
    const item = words(name)
    const said = words(m.text)
    return [`done: ${item}`, `i completed ${item}`, `i finished ${item}`, `${item} is done`,
      `mark ${item} done`, `mark ${item} as done`, `${item} is complete`].includes(said)
  }))
}

// A saved reply can itself perform a one-off reminder. Require its actual
// payload, not merely a claim that the reminder was sent.
export function reminded(t: Todo, wake: Message) {
  if (!t.due || !["now", "time", "live"].includes(t.due.why)) return false
  const payload = /^(?:remind (?:me|the owner|owner)(?: to| about)?|reminder)[: ]+(.+)$/i.exec(words(t.text))?.[1]
  if (!payload || /\b(?:daily|weekly|monthly|every|recurring)\b/.test(payload)) return false
  const prefix = `reply-${wake.id}-`
  return all("message").some(m => m.from === "god" && !m.asks && localMessage(t.project, m) &&
    (!wake.became?.replyId || wake.became.replyId === m.id) &&
    m.at >= wake.at && m.id.startsWith(prefix) && /^\d+$/.test(m.id.slice(prefix.length)) &&
    words(m.text).replace(/^(?:friendly )?reminder[: ]+(?:to )?/, "") === payload)
}

export const wantsReopen = (text: string) =>
  /\b(reopen|put back|restore|bring back|undo|reabrir|restaurar|reabra|restaure)\b/i.test(text)

// A null field on a rename alone must not cancel a saved reminder.
export function requestedClear(t: Todo, notes: readonly Message[]) {
  return notes.some(m => m.id !== t.from && m.at >= t.changed &&
    /\b(clear|remove|unschedule|cancel|without|no longer|remova|remover|cancelar|sem)\b/i.test(m.text) &&
    (words(m.text).includes(words(t.text)) || m.text.includes(t.id.slice(-6)) || /\b(that|this|it)\b/i.test(m.text)))
}

// Never replace a saved date or dependency on the strength of an unrelated
// conversation. A fresh owner instruction can change an existing plan.
export function requestedEdit(t: Todo, notes: readonly Message[]) {
  return notes.some(m => {
    if (m.id === t.from || m.at < t.changed) return false
    const text = words(m.text).replace(/^please /, "")
    if (t.touched === undefined && /^instead[, ]/.test(text)) return true
    return /^(?:update|reschedule|move|change|rename|edit|push|postpone|defer|delay|instead)\b/.test(text) &&
      (text.includes(words(t.text)) || text.includes(t.id.slice(-6)) ||
        /\b(?:reminders?|to-dos?|that|this|it)\b/.test(text))
  })
}

export function trigger(t: Todo, now: number, oldMs: number) {
  // A restart can leave only the due record of a quest wake.
  const w = t.when ?? (t.due?.quest ? { after: t.due.quest } : undefined)
  if (!w) {
    if (t.due?.why === "now") return { why: "now", occasion: `now:${t.changed}` } as const
    if (t.due?.why === "old" || (t.asked === undefined && now - t.changed >= oldMs)) return { why: "old", occasion: `old:${t.id}` } as const
  } else if ("now" in w) {
    return { why: "now", occasion: `now:${t.changed}` } as const
  } else if ("at" in w) {
    if (w.at <= now) return { why: "time", occasion: `time:${w.at}` } as const
  } else {
    const id = "with" in w ? w.with : w.after
    const quest = localQuest(t.project, id)
    if (!quest || quest.state === "stopped") {
      return { why: "stopped", occasion: `stopped:${id}:${quest?.ended ?? 0}`, id, quest } as const
    }
    if ("after" in w && quest.state === "delivered") {
      return { why: "live", occasion: `live:${id}`, id, quest } as const
    }
  }
}
