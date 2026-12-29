import type { Need } from "./needs.ts"

export type InboxSnooze = {
  project: string
  key: string
  at: number
  trigger: { kind: "time"; until: number } | { kind: "quest"; questId: string }
}

export function snoozeFor(need: Need, records: readonly InboxSnooze[] | undefined, now: number): InboxSnooze | undefined {
  return records?.find(r => r.project === need.project && r.key === need.key && r.at === need.at &&
    (r.trigger.kind === "quest" || r.trigger.kind === "time" && r.trigger.until > now))
}
