import { isOwner } from "../../rights.ts"
import type { State } from "../live.ts"
import { scheduleStatus } from "../schedule-status.ts"
import type { TabMark } from "./tab.ts"

export type ScheduleAttention = {
  tone: "bad" | "quiet" | "you"
  text: "Failed" | "Waiting"
  label: string
}

export type ScheduleSummaryLive = Pick<State, "me" | "state" | "schedule" | "routine" | "project">

/** Summarizes the three built-in schedules using failure before retry and workspace waits. */
export function scheduleAttention(
  live: Pick<State, "me" | "schedule" | "routine" | "project">,
): ScheduleAttention | undefined {
  if (!isOwner(live.me)) return undefined
  const statuses = (["memory", "learn", "threads"] as const).map(id =>
    scheduleStatus(id, live.schedule.find(s => s.id === id), live.routine, live.project),
  )
  if (statuses.some(s => s.failed)) return { tone: "bad", text: "Failed", label: "Schedule failed" }
  if (statuses.some(s => s.retryAt !== undefined)) return { tone: "quiet", text: "Waiting", label: "Schedule waiting to retry" }
  if (statuses.some(s => s.workspaceWait)) return { tone: "you", text: "Waiting", label: "Schedule waiting for workspace" }
  return undefined
}

export function schedulesSummary(live: ScheduleSummaryLive): string {
  const attention = scheduleAttention(live)
  if (live.state === "closed") return attention ? `Offline · ${attention.text}` : "Offline · status unavailable"
  if (live.state !== "open") return attention ? `Connecting · ${attention.text}` : "Connecting · status unavailable"
  if (attention) return attention.text
  return "On Schedules"
}

export function schedulesMark(live: ScheduleSummaryLive): TabMark | undefined {
  const attention = scheduleAttention(live)
  if (attention) return attention
  if (live.state === "closed") return { text: "Offline", tone: "wait", label: "Offline" }
  if (live.state !== "open") return { text: "Connecting", tone: "wait", label: "Connecting" }
  return undefined
}
