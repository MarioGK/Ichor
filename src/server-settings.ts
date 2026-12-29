/** Account controls and stored limits inspected by God and MCP, independent of the Settings screens. */
import type { Place, SettingMetadata, Who } from "./setting-metadata.ts"

function about(item: string, name: string, what: string, words: string, who: Who = "all"): SettingMetadata {
  return { place: "ichor", tab: "about", tabName: "Ichor", tabWho: "all", item, name, what, words, who, help: what }
}

function rent(place: Place, item: string, name: string, what: string, words: string): SettingMetadata {
  return { place, tab: "rent", tabName: "Rented machines", tabWho: "owner", item, name, what, words, who: "owner", help: what }
}

// Keep stable IDs for saved references and the protected order inventory. None of these rows creates a browser tab.
export const serverSettings: readonly SettingMetadata[] = [
  about("version", "What is new", "The version of Ichor running now.", "release update version changes history"),
  about("data", "Where your data is", "The storage service in use.", "store terrascale database saved"),
  about("keys", "Keys", "Check which services are configured without showing any key.", "secret token api password missing", "owner"),
  ...(["ichor", "god"] as const).flatMap(place => [
    rent(place, "on", place === "god" ? "May use rented machines" : "Rent when yours are full", "Automatic rentals follow saved limits and the account stop.", "agent 37 cloud automatic renting"),
    rent(place, "day_usd", "Most money in a day", "Daily spending limit for one workspace.", "limit cost budget dollars price"),
    rent(place, "month_usd", "Most money in a month", "Monthly spending limit for one workspace.", "limit cost budget dollars price"),
    rent(place, "type", "Kind of machine", "The processor class for new rentals.", "shared vm performance fast dedicated"),
    rent(place, "size", "Size", "Processor and memory limits for rented machines.", "cpu cores processors memory ram gb"),
    rent(place, "disk_gb", "Disk of each", "Disk space for new rentals. Disk charges continue during sleep.", "size storage gb space"),
    rent(place, "machines", place === "god" ? "Its machines" : "Machines now", "Inspect current rentals in Servers.", "agent37 list awake asleep instances copy ip terminal diagnostics logs usage"),
  ]),
  rent("god", "key", "Key of Agent 37", "A workspace with its own key pays from its own wallet.", "api key token account wallet"),
  rent("ichor", "all_day_usd", "All Gods together in a day", "Daily spending limit across all workspaces.", "limit cost budget dollars total"),
  rent("ichor", "all_month_usd", "All Gods together in a month", "Monthly spending limit across all workspaces.", "limit cost budget dollars total"),
  rent("ichor", "tools", "Tools on a machine", "The last verification of the shared worker image.", "image versions programs docker codex opencode claude browser"),
  rent("ichor", "use", "What they are for", "Which work is eligible for rented machines.", "purpose compile testing agents"),
  rent("ichor", "adaptive", "Adaptive scheduling", "Whether sleeping machines may wake in anticipation of tests.", "forecast prewarm speed cost capacity balance"),
  rent("ichor", "wait_s", "Wait for your own servers", "The saved wait before ordering a rental.", "patience seconds delay"),
  rent("ichor", "idle_min", "Sleep when idle for", "A sleeping machine costs only its disk.", "pause idle time minutes"),
  rent("ichor", "delete_days", "Delete after sleeping for", "How long to keep a sleeping machine before retiring it.", "remove days end"),
  rent("ichor", "stop", "Stop everything now", "Stop rented work and prevent new rentals until you resume.", "emergency sleep all halt end"),
]
