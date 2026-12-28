import { looksSecret } from "../secret.ts"

// Keep picks separate from written drafts. A version belongs to one turn or
// question revision, even when the next question reuses all the same labels.
const prefix = "ichor:selection:"
const memory = new Map<string, string[]>()

export function selectionKey(person: string, project: string, question: string, version: string): string {
  return person && project && question && version
    ? prefix + JSON.stringify([person, project, question, version]) : ""
}

export function saveSelection(key: string, labels: string[]): void {
  if (!key.startsWith(prefix)) return
  const picks = [...new Set(labels.filter(label => label.trim() && !looksSecret(label)))]
  if (looksSecret(picks.join("\n"))) picks.length = 0
  try {
    if (picks.length) sessionStorage.setItem(key, JSON.stringify(picks))
    else sessionStorage.removeItem(key)
    memory.delete(key)
  } catch {
    // Keep a tombstone too, in case storage is readable but writes are denied.
    memory.set(key, picks)
  }
}

export function readSelection(key: string, labels: string[]): string[] {
  if (!key.startsWith(prefix)) return []
  let raw: unknown = memory.get(key)
  if (!raw) {
    try {
      const stored = sessionStorage.getItem(key)
      if (!stored) return []
      raw = JSON.parse(stored)
    } catch { return [] }
  }
  if (!Array.isArray(raw)) return []
  const permitted = new Set(labels)
  const picks = [...new Set<string>(raw.filter(label =>
    typeof label === "string" && label.trim() && permitted.has(label) && !looksSecret(label)))]
  if (looksSecret(picks.join("\n"))) picks.length = 0
  if (picks.length !== raw.length) saveSelection(key, picks)
  return picks
}
