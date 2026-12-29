import { questionVersion } from "../question-version.ts"
import type { Message, Project, User } from "../types.ts"
import { PICKS_PREFIX, questionScope, writeSessionDraft } from "./question-draft-scope.ts"

export { PICKS_PREFIX }
export const picksStore = new Map<string, Record<number, string[]>>()

// The chat row can disappear before its editor sees the authenticated reply.
// Keep the outbox identity in this tab only, without duplicating answer text.
const key = "ichor:pending-god-picks"
type Submission = { person: string; question: string; version: string; reply: string }
const pending = new Map<string, Submission>()
try {
  for (const [draft, entry] of JSON.parse(sessionStorage.getItem(key) ?? "[]")) {
    if (typeof draft === "string" && entry && [entry.person, entry.question, entry.version, entry.reply]
      .every(value => typeof value === "string")) pending.set(draft, entry)
  }
} catch {}

function save() {
  try {
    if (pending.size) sessionStorage.setItem(key, JSON.stringify([...pending]))
    else sessionStorage.removeItem(key)
  } catch {}
}

export function forgetSubmission(draft: string) {
  if (pending.delete(draft)) save()
}

export function trackGodPicks(draft: string, person: string, note: Message, reply: string) {
  pending.set(draft, { person, question: note.id, version: questionVersion(note), reply })
  save()
}

export function confirmGodPicks(me: User | undefined, projects: ReadonlyMap<string, Project>, messages: ReadonlyMap<string, Message>) {
  if (!me || me.role === "guest") return
  for (const [draft, entry] of pending) {
    if (entry.person !== me.id) continue
    const id = "god:" + entry.question
    const sent = messages.get(entry.reply)
    const note = messages.get(entry.question)
    const project = note && projects.get(note.project)
    if (!sent || sent.from !== "you" || sent.by !== me.id || sent.re?.message !== entry.question ||
      !note?.multi || note.from !== "god" || note.project !== sent.project || note.questChat !== sent.questChat ||
      questionVersion(note) !== entry.version || !project || project.archived) continue
    const scope = questionScope(me.id, note.project, undefined, id)
    if (draft !== scope && draft !== JSON.stringify([me.id, id]) && !(me.id === "owner" && draft === id)) continue

    forgetSubmission(draft)
    const storageKey = PICKS_PREFIX + draft
    let raw: string | null = null
    try { raw = sessionStorage.getItem(storageKey) } catch {}
    let saved = picksStore.get(draft)
    if (!saved && raw) {
      try { saved = JSON.parse(raw) } catch { continue }
    }
    if (!saved || !Array.isArray(saved[0]) || Object.keys(saved).length !== 1 ||
      saved[0].join(", ").trim() !== sent.text || (raw && raw !== JSON.stringify(saved))) continue
    picksStore.delete(draft)
    writeSessionDraft(PICKS_PREFIX, draft)
    // Another tab may already have changed the durable draft. A receipt only
    // acknowledges the selection that actually reached this question.
    try {
      const durable = PICKS_PREFIX + scope
      if (localStorage.getItem(durable) === JSON.stringify(saved)) localStorage.removeItem(durable)
    } catch {}
  }
}
