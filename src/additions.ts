/**
 * Pure helpers for quest additions: campaign naming, campaign placement for a follow-up/next quest,
 * and which quest states route additions through the God.
 */
import { CAMPAIGN_NAME_MAX, cleanAgentText, nextOrder } from "./campaign.ts"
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

/**
 * Computes campaign placement for a new quest linked to `base`:
 * - If `base` already has a campaign, joins it at the next free order (whether active, delivered, or stopped).
 * - If `base` is still active and has no campaign yet, starts one on `base` at order 1 and puts the new quest at order 2.
 * - If `base` is already delivered or stopped without a campaign, returns undefined (does not invent a campaign).
 */
export function nextCampaign(
  base: Pick<Quest, "title" | "state" | "campaign">,
  projectQuests: readonly Quest[],
  makeId: () => string,
): { baseCampaign?: NonNullable<Quest["campaign"]>; next: NonNullable<Quest["campaign"]> } | undefined {
  if (base.campaign) {
    return {
      next: { id: base.campaign.id, name: base.campaign.name, order: nextOrder(projectQuests, base.campaign.id) },
    }
  }
  if (base.state === "delivered" || base.state === "stopped") return undefined
  const baseCampaign = { id: makeId(), name: campaignName(base.title), order: 1 }
  return { baseCampaign, next: { id: baseCampaign.id, name: baseCampaign.name, order: 2 } }
}
