/** Fixed sentences for a quest that waits because of rented machines. Pure, for the page too. Members read them, so they name no money. */
export const RENT_WAITS = {
  most: "Waits for a free place: this workspace already has all the rented machines it may have at once.",
  day: "Waits for a free place: this workspace may rent nothing more today. It goes on tomorrow at the latest.",
  month: "Waits for a free place: this workspace may rent nothing more this month.",
  key: "Waits for a free place: Agent 37 refuses the key of this workspace.",
  all: "Waits for a free place: nothing more is rented for now, because the limit for all workspaces is reached.",
} as const
export type RentLimit = keyof typeof RENT_WAITS
export const COMING = "Waits for a rented machine, which is being made ready."
const words = new Set<string>([...Object.values(RENT_WAITS), COMING])
export const isRentWait = (why: string | undefined): why is string => !!why && words.has(why)
