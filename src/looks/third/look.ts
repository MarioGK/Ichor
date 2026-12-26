/** Third candidate design system for Ichor: Living Realm. */
import type { Look } from "../types.ts"
import {
  boardPage,
  chatPage,
  questPage,
  settingsPage,
  startPage,
  systemPage,
  teachPage,
} from "./pages.ts"

const NAME = "Living Realm"

const BETTER =
  "The world stays in view while every action rises into your thumb as a solid game piece, cutting taps to answer, ship, and teach."

const ANSWERS: string[] = [
  "Map clutter & clipped tags: calm six-city atlas with one road per city, no individual quests on the map, and solid nameplates.",
  "Models buried 5–7 taps deep: dedicated Teach tab in the thumb dock with structured craft playbooks and 1-field, 1-tap examples.",
  "Chat & Board chrome and gold bleed: single unified count, 1-tap question choices above the stream, and gold strictly for what waits on you.",
  "Uneven frames & double Settings sidebar: one forged hard-light piece geometry across every page and a single desktop navigation rail.",
  "Crushed God names & giant Hero portraits: full God name stays readable and compact horizontal Leader cards put current work first.",
]

const EXTRAS: string[] = [
  "Living vein pulse on active map roads: a slow crimson heartbeat along roads where builders work, shown only here because it adds decorative motion beyond strict utility.",
]

const CONTRAST: { what: string; ink: string; ground: string }[] = [
  { what: "Primary silver ink on forged sheet", ink: "#f2f5fa", ground: "#0e1118" },
  { what: "Primary silver ink on game piece", ink: "#f2f5fa", ground: "#151a24" },
  { what: "Secondary silver ink on game piece", ink: "#c2cbd9", ground: "#151a24" },
  { what: "Muted steel ink on game piece", ink: "#9aa6ba", ground: "#151a24" },
  { what: "Muted steel ink on raised field", ink: "#9aa6ba", ground: "#1b212e" },
  { what: "Owner gold text on gold command plaque", ink: "#f5bd38", ground: "#1c1608" },
  { what: "Void ink on solid gold action button", ink: "#08090c", ground: "#f5bd38" },
  { what: "Arterial ember ink on game piece", ink: "#ff746c", ground: "#151a24" },
  { what: "White ink on arterial action button", ink: "#ffffff", ground: "#c8182e" },
  { what: "Fault ink on stopped check plaque", ink: "#ff8278", ground: "#210c10" },
  { what: "Verified proof ink on game piece", ink: "#5ce0a0", ground: "#151a24" },
]

export const look: Look = {
  id: "third",
  name: NAME,
  better: BETTER,
  answers: ANSWERS,
  extras: EXTRAS,
  contrast: CONTRAST,
  pages: {
    start: startPage,
    chat: chatPage,
    quest: questPage,
    board: boardPage,
    settings: settingsPage,
    teach: teachPage,
    system: d =>
      systemPage(d, {
        name: NAME,
        better: BETTER,
        answers: ANSWERS,
        extras: EXTRAS,
        contrast: CONTRAST,
      }),
  },
}
