/** First candidate design system for Ichor: War Table (commander's console). */
import type { Look } from "../types.ts"
import { boardPage, chatPage, questPage, startPage } from "./pages-core.ts"
import { settingsPage, systemPage, teachPage } from "./pages-more.ts"

const name = "War Table"
const better =
  "Locked iron plates, live tabular telemetry, and a three-bay command table put what needs you, what runs, and model rules in one glance."

const answers = [
  "Map clutter: replaced overlapping quest boxes with 6 calm city plates, one vector road each, and a live sector readout.",
  "Gold discipline: moved running counts to crimson and locked gold strictly to owner calls so needs-you orders stand out.",
  "Buried model rules: promoted Teach models to a 1-tap nav item with a low-cost vs paid split and 1-field example entry.",
  "Board & chat chrome: unified stacked headers into one locked status strip, slim quest links in chat, and a clean filter bar.",
  "Settings & desktop rail: collapsed double sidebars into one command rail with searchable, reactive plates and unclipped names.",
  "Uneven frames & heroes: unified every page on hard interlocking plates with compact work-first Leader rows.",
]

const extras = [
  "Zoomed city quest pins: tapping a city on the map could open a local radar ring with individual quest markers (kept off the main map to preserve the calm-map rule).",
  "Gold indicator hairline on mobile nav tabs: a 2px gold cap on tabs holding an owner wait (kept off working pages so gold sits only on waiting items themselves).",
]

const contrast = [
  { what: "Primary ink on void ground", ink: "#f2f5fa", ground: "#050608" },
  { what: "Primary ink on locked plate", ink: "#f2f5fa", ground: "#0d0f14" },
  { what: "Secondary ink on locked plate", ink: "#b4bece", ground: "#0d0f14" },
  { what: "Muted telemetry on elevated plate", ink: "#94a0b5", ground: "#141820" },
  { what: "Muted telemetry on active well", ink: "#94a0b5", ground: "#1c222d" },
  { what: "Gold label on gold bulkhead", ink: "#f2b632", ground: "#1b1507" },
  { what: "Void ink on gold action button", ink: "#050608", ground: "#f2b632" },
  { what: "Arterial crimson on plate", ink: "#ff5c6c", ground: "#0d0f14" },
  { what: "Arterial crimson on elevated plate", ink: "#ff5c6c", ground: "#141820" },
  { what: "Fault vermilion on fault well", ink: "#ff7a59", ground: "#1f0e0a" },
  { what: "Proof & low-cost ink on well", ink: "#6ee7b7", ground: "#0c1b15" },
  { what: "Primary ink on arterial button", ink: "#f2f5fa", ground: "#b81124" },
]

export const look: Look = {
  id: "first",
  name,
  better,
  answers,
  extras,
  contrast,
  pages: {
    start: startPage,
    chat: chatPage,
    quest: questPage,
    board: boardPage,
    settings: settingsPage,
    teach: teachPage,
    system: d => systemPage(d, { name, better, answers, extras, contrast }),
  },
}
