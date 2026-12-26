import type { Message } from "./types.ts"

export function freshNote(m: Message): boolean {
  return m.note === "open" && !m.wake && !m.todo
}

export function freshNoteIds(project: string, messages: readonly Message[]): string[] {
  return [...new Set(messages.filter(m => m.project === project && freshNote(m)).map(m => m.id))]
}

// Leave room for the order, workspace, previous line and memory choice in the 256 KiB socket frame.
// Validated IDs are ASCII. Even a one-character ID takes four bytes with quotes and separator.
const dropBytes = 256 * 1024 - 512
export const maxDropIds = Math.floor((dropBytes - 1) / 4)
export const dropFits = (ids: readonly string[]) => JSON.stringify(ids).length <= dropBytes
