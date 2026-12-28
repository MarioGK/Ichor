import { confirmWrite, get, save } from "./store.ts"
import type { Routine } from "./types.ts"

function running(id: string) {
  const r = get("routine", id)
  if (r?.kind !== "threads" || r.state !== "running") throw new Error("Thread cleanup is no longer running.")
  return r
}

// Only the selected predecessor can contribute work. Settlement and restoration stay on its record.
export function progressFor(id: string, source?: Routine) {
  const progress = source?.threadProgress
  return {
    root: progress?.root ?? source?.id ?? id,
    completed: [...new Set(progress?.completed)],
  }
}

export function completed(id: string, key: string): boolean {
  return running(id).threadProgress?.completed.includes(key) ?? false
}

export async function checkpoint(id: string, key: string): Promise<void> {
  const r = running(id)
  const progress = r.threadProgress ?? progressFor(id)
  if (!progress.completed.includes(key)) {
    save("routine", { ...r, threadProgress: { ...progress, completed: [...progress.completed, key] } })
  }
  // A duplicate caller must also wait for the first writer, including any coalesced settlement.
  await confirmWrite("routine", id)
  const current = running(id).threadProgress
  if (current?.root !== progress.root || !current.completed.includes(key)) {
    throw new Error("Thread cleanup progress changed during storage.")
  }
}
