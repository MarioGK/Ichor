import type { Task } from "../../types.ts"
import type { PlaceFn } from "../places.ts"
import { ProofEntry } from "./fight.tsx"

export function taskEvidence({ checked, notes }: Pick<Task, "checked" | "notes">): string[] {
  // Compare trimmed text but keep the original indentation and line breaks for ProofEntry.
  const entries = checked?.trim() ? [checked] : []
  const seen = new Set<string>()
  for (const note of notes ?? []) {
    const key = note.trim()
    if (!key || seen.has(key) || checked?.includes(key)) continue
    seen.add(key)
    entries.push(note)
  }
  return entries
}

export function TaskEvidence({ entries, place, detail }: {
  entries: string[]
  place?: PlaceFn
  detail?: boolean
}) {
  if (!entries.length) return null
  return (
    <div className={detail ? "gq-part-block" : "task-checked"}>
      {detail && <span className="gq-kicker">Helper's note</span>}
      {entries.map(text => <ProofEntry key={text} text={text} place={place} />)}
    </div>
  )
}
