import { CAMPAIGN_NAME_MAX, cleanAgentText, nextOrder } from "./campaign.ts"
import type { Quest, QuestState } from "./types.ts"

const SORTING_STATES: ReadonlySet<QuestState> = new Set(["working", "judging", "push?"])
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim()

export function campaignName(title: string): string {
  return oneLine(cleanAgentText(title, CAMPAIGN_NAME_MAX)) || "Campaign"
}

export function sortsThroughGod(q: Pick<Quest, "state" | "before">): boolean {
  if (SORTING_STATES.has(q.state)) return true
  return q.state === "paused" && !!q.before && SORTING_STATES.has(q.before)
}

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
