import { get } from "../store.ts"
import { guest, otherGodNote, type Note } from "./shared.ts"

export const NOTICE_PROMPT = `Optional top-level field "notice":{"kind":"message"|"progress"|"warning"|"request","text":"","quest":N}. One notice replaces the visible reply for this occurrence; put all its words only in notice.text. Kinds: message=short update or fact; progress=a step or change in current work; warning=a risk, failure or blocker; request=a real question and must also set "asks":true with optional "answers". "quest":N is optional and only a current quest number in this workspace. A request never invents an action, grants approval or bypasses a pickup hold. Keep "notes" classification and settlement fields as usual. Stay silent (no notice) when there is nothing useful to tell the owner.`

function ownerRoutineOrTodo(m: Note): boolean {
  if (m.from !== "you" || m.wake || m.back || m.other) return false
  if (m.hops && m.hops > 0) return false
  if (!m.habit && !m.todo) return false
  if (guest(m) || otherGodNote(m)) return false
  if (!m.by) return true
  const user = get("user", m.by)
  return user ? user.role === "owner" : m.by === "owner"
}

export function noticePrompt(notes: readonly Note[]): string | undefined {
  return notes.length > 0 && notes.every(ownerRoutineOrTodo) ? NOTICE_PROMPT : undefined
}
