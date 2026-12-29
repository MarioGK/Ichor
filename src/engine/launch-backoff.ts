/** Bounded in-memory backoff for launches cancelled before sending. Repeated validation failures
 * escalate to the owner. Unanswered storage only waits: no answer from the owner could repair it. */
import type { Wait } from "../models.ts"

// First two cancellations stay immediate so multi-step recovery/restart checks run cleanly;
// repeated deterministic failures back off and then escalate to the owner instead of spinning.
const CANCEL_BACKOFF_MS = [0, 0, 2_000, 5_000, 15_000, 30_000] as const
export const LAUNCH_CANCEL_LIMIT = CANCEL_BACKOFF_MS.length

type LaunchBackoff = {
  count: number
  nextAt: number
  why: string
  escalated: boolean
}

const launchBackoffs = new Map<string, LaunchBackoff>()

// Each failed confirmation has already waited for its own deadline.
const UNSAVED_BACKOFF_MS = [2_000, 5_000, 15_000, 30_000] as const
type UnsavedLaunch = { count: number; nextAt: number; why: string; unsaved: () => boolean }
const unsavedLaunches = new Map<string, UnsavedLaunch>()

export function clearLaunchBackoff(key?: string) {
  for (const waits of [launchBackoffs, unsavedLaunches]) {
    if (key === undefined) waits.clear()
    else waits.delete(key)
  }
}

export function isLaunchEscalated(key: string): boolean {
  return launchBackoffs.get(key)?.escalated === true
}

export function launchBackoffState(key: string): Readonly<LaunchBackoff> | undefined {
  return launchBackoffs.get(key)
}

function escalatedWait(why: string): Wait {
  const detail = why.trim()
  const text = detail.startsWith("Automatic recovery stopped after repeated launch checks.")
    ? detail
    : `Automatic recovery stopped after repeated launch checks. ${detail || "Saved work could not be verified."}`
  return { wait: text, cause: "owner", owner: true }
}

export function activeLaunchBackoff(key: string, now = Date.now()): Wait | undefined {
  const entry = launchBackoffs.get(key)
  if (entry?.escalated) return escalatedWait(entry.why)
  if (entry && now < entry.nextAt) return { wait: entry.why, cause: "room" }
  const storage = unsavedLaunches.get(key)
  if (storage && (now < storage.nextAt || storage.unsaved())) return { wait: storage.why, cause: "room" }
  return undefined
}

/** Waits for the earlier save as well as the pause, so an outage prepares no launch and holds no place.
 * Kept apart from the cancellations: it neither spends nor clears their budget. */
export function recordLaunchUnsaved(key: string, why: string, unsaved: () => boolean, now = Date.now()): Wait {
  const count = (unsavedLaunches.get(key)?.count ?? 0) + 1
  const waitMs = UNSAVED_BACKOFF_MS[Math.min(count, UNSAVED_BACKOFF_MS.length) - 1]!
  unsavedLaunches.set(key, { count, nextAt: now + waitMs, why, unsaved })
  return { wait: why, cause: "room" }
}

export function recordLaunchCancel(key: string, why: string, now = Date.now()): Wait {
  const prev = launchBackoffs.get(key)
  const count = (prev?.count ?? 0) + 1
  const escalated = count >= LAUNCH_CANCEL_LIMIT
  const waitMs = escalated ? 0 : CANCEL_BACKOFF_MS[Math.min(count - 1, CANCEL_BACKOFF_MS.length - 1)]!
  const entry: LaunchBackoff = {
    count,
    nextAt: escalated ? Infinity : now + waitMs,
    why,
    escalated,
  }
  launchBackoffs.set(key, entry)
  return escalated ? escalatedWait(why) : { wait: why, cause: "room" }
}
