/** Second candidate design look: Night Chronicle. */
import type { Look } from "../types.ts"
import { boardPage, chatPage, questPage, startPage } from "./pages-core.ts"
import { settingsPage, systemPage, teachPage } from "./pages-more.ts"

const name = "Night Chronicle"

const better =
  "Large type, engraved hairlines, and generous black space replace boxed clutter so urgent choices read at a glance."

const answers = [
  "Map clutter: replaces overlapping quest boxes with six calm named cities on single roads and a quiet ledger note below.",
  "Models buried 5–7 taps deep: puts Teach in the primary bar with spend tiers and one-field, one-tap example rules.",
  "Mixed boxes and double sidebars: removes card frames and stacked rails in favor of engraved hairlines and one reading column.",
  "Chat and Board overload: folds settled talk, keeps quest links quiet, trims tab chrome, and reserves gold only for owner actions.",
  "Crushed names and noisy proof: lets long titles wrap cleanly, keeps in-progress proofs calm, and moves metadata to a desktop margin.",
]

const extras = [
  "Warm parchment quote tint (#e8dec8) for book excerpts in long views — bends the strict silver/crimson/gold palette, so kept off the main pages.",
  "Engraved Roman chapter marks in the desktop margin — pure book ornament, so kept off the main pages.",
]

const contrast = [
  { what: "Primary ink on true black ground", ink: "#f3f1ec", ground: "#050506" },
  { what: "Secondary prose on true black ground", ink: "#c8c4bc", ground: "#050506" },
  { what: "Marginalia and timestamps on true black ground", ink: "#9c9992", ground: "#050506" },
  { what: "Owner gold text on true black ground", ink: "#f2b632", ground: "#050506" },
  { what: "Obsidian ink on solid gold action button", ink: "#080705", ground: "#f2b632" },
  { what: "Arterial crimson live status on true black ground", ink: "#ff5263", ground: "#050506" },
  { what: "Stopped fault status on true black ground", ink: "#ff6e6e", ground: "#050506" },
  { what: "Primary ink on recessed ink well", ink: "#f3f1ec", ground: "#0c0c0f" },
  { what: "Marginalia and placeholders on proof well", ink: "#9c9992", ground: "#121318" },
  { what: "Arterial crimson status on proof well", ink: "#ff5263", ground: "#121318" },
]

export const look: Look = {
  id: "second",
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
