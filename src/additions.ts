/**
 * Pure helpers for quest additions: campaign naming and which quest states route additions through the God.
 */
import { CAMPAIGN_NAME_MAX, cleanAgentText } from "./campaign.ts"
import type { Quest, QuestState } from "./types.ts"

const SORTING_STATES: ReadonlySet<QuestState> = new Set(["working", "judging", "push?"])
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim()

/** Normalizes a quest title into a valid campaign name (one line, secret-scrubbed, <= CAMPAIGN_NAME_MAX). */
export function campaignName(title: string): string {
  return oneLine(cleanAgentText(title, CAMPAIGN_NAME_MAX)) || "Campaign"
}

/** True when an addition to this quest goes through the God to decide clarification vs next quest. */
export function sortsThroughGod(q: Pick<Quest, "state" | "before">): boolean {
  if (SORTING_STATES.has(q.state)) return true
  return q.state === "paused" && !!q.before && SORTING_STATES.has(q.before)
}
