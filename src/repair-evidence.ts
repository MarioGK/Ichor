import { AsyncLocalStorage } from "node:async_hooks"
import { createHash } from "node:crypto"
import type { KeptTask } from "./engine/kept.ts"
import type { Run } from "./types.ts"

export type RepairEvidence = {
  attempt: string; rental: string; stage: "capture" | "backup" | "sleep" | "removal"; reads: number
  reason?: string; seal?: string; cycle?: string; confirmed?: number
  deadline?: number; verified?: boolean
}

// The tuple contains only primitive values. Resetting the task, parking its
// branch and appending dependency delivery must leave the key unchanged.
export function repairAttempt(t: KeptTask, r: Run) {
  return createHash("sha256").update(JSON.stringify([t.quest, t.id, t.n, r.server, r.thread,
    r.model, r.branch, r.started, r.ended, r.seen, r.seenCount])).digest("hex")
}

export function transientRepairRead(error: unknown) {
  if (!error || typeof error !== "object") return false
  const e = error as { lost?: boolean; code?: string; name?: string }
  return e.lost === true || e.name === "TimeoutError" ||
    ["ECONNRESET", "ETIMEDOUT", "EPIPE", "ECONNREFUSED", "EAI_AGAIN"].includes(e.code ?? "")
}

// Keep cleanRepair's public result unchanged. A nested worker read can
// report a lost response without passing command output to the task.
const reads = new AsyncLocalStorage<{ transient: boolean }>()
export function noteRepairRead(error: unknown) {
  const read = reads.getStore()
  if (read && transientRepairRead(error)) read.transient = true
}

export async function readRepair<T>(probe: () => Promise<T | undefined>) {
  const read = { transient: false }
  try {
    const value = await reads.run(read, probe)
    return { value, transient: value === undefined && read.transient }
  } catch (error) {
    return { value: undefined, transient: transientRepairRead(error) }
  }
}
