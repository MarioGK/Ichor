import type { Task } from "../../types.ts"
import type { MomentDetail } from "./types.ts"

/** Use the public destination, including waits and questions inside a stage. */
export function destinationReaction(label: string): NonNullable<MomentDetail["reaction"]> {
  switch (label) {
    case "Planning": return "planning"
    case "Angel review": return "review"
    case "Waiting": return "waiting"
    case "Broken":
    case "Stuck": return "blocked"
    case "Question requested":
    case "Permission needed":
    case "Plan approval requested":
    case "Release approval requested": return "decision"
    case "Delivered": return "delivery"
    default: return "status"
  }
}

/** Run timestamps and diagnostics change even when the same agent keeps the part. */
export function assigned(old: Task, t: Task) {
  if (t.state === "done" || t.state === "stuck") return false
  const run = t.run
  if (run && run.ended == null && (run.thread || run.server) &&
    (!old.run || old.run.ended != null || run.thread !== old.run.thread || run.server !== old.run.server || run.model !== old.run.model)) return true
  return !!t.model && t.model !== old.model
}
