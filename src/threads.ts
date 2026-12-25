/** Clearing ended Ichor threads and quiet owner threads. Stub filled in by task 2. */
import type { Routine } from "./types.ts"

export async function clearThreads(_r: Routine): Promise<Partial<Routine>> {
  return { changes: [], why: "Nothing to clear yet." }
}

export async function takeBackThreads(_r: Routine): Promise<Routine> {
  throw new Error("Taking back cleared threads is not possible yet.")
}
