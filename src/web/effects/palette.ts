const red = "#ff4343"

/** Canvas scenes share one pixel palette across chat, Quests and Inbox. */
export const IMPACT_COLORS = {
  red,
  rose: red, // Existing local milestone scenes use this name.
  pale: "#ffa184",
  crimson: "#ed1c2b",
  mint: "#83f9cc",
  gold: "#ffd189",
  ivory: "#fff5ec",
  silver: "#bcddff",
  cyan: "#86eeff",
  black: "#000000",
} as const
