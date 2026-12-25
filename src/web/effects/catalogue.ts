/**
 * Everything in Ichor that moves or sounds, in words: what it tells and where it is met.
 * The page "Effects" shows this list. `where` is empty when no page plays it: deploy/tests/effects-page.ts
 * looks into the code whether that is true, so that nothing is said to play that does not, and nothing is forgotten.
 */
import type { Happened } from "../../types.ts"
import type { MomentName, MoveFeel } from "./types.ts"

/** `event`: what a quest writes down when this happens, so that one can count how often it really did. */
export type MomentFact = { tells: string; where: string; event?: Happened["what"] }

const CARD = "On its card and its page"
export const MOMENT_FACTS: Record<MomentName, MomentFact> = {
  posted: { tells: "A new quest is on the board", where: CARD, event: "posted" },
  taken: { tells: "A Leader takes a quest", where: CARD, event: "taken" },
  task: { tells: "A part of a quest is done", where: CARD, event: "done" },
  judge: { tells: "The Angel comes to look at the work", where: CARD, event: "judge" },
  back: { tells: "The Angel sends the work back", where: CARD, event: "back" },
  asks: { tells: "A quest needs your answer", where: CARD },
  passed: { tells: "The Angel lets the work through", where: CARD, event: "passed" },
  delivered: { tells: "A quest went live", where: `${CARD}, else in the middle`, event: "delivered" },
  level: { tells: "A Leader rises a level", where: "On the Leader or the card of the quest" },
  stuck: { tells: "A quest cannot go on", where: CARD, event: "stuck" },
  wound: { tells: "The Angel finds a fault", where: "Only on its page" },
  healed: { tells: "A fault is repaired", where: "Only on its page" },
  vein: { tells: "A part fills its vein", where: "Only on its page", event: "done" },
  live: { tells: "The quest you look at goes live", where: "Only on its page", event: "delivered" },
  streak: { tells: "Three quests in a row passed at once", where: "" },
}

export const MOVE_FACTS: Record<MoveFeel, { label: string; tells: string; moves: boolean }> = {
  press: { label: "Press", tells: "A button is pressed", moves: true },
  switch: { label: "Switch", tells: "Another page, tab or filter", moves: false },
  open: { label: "Open", tells: "Something opens", moves: false },
  close: { label: "Close", tells: "Something closes", moves: false },
  tick: { label: "Tick", tells: "Something is chosen or done", moves: true },
  send: { label: "Send", tells: "An order or a message goes out", moves: true },
  count: { label: "Count", tells: "A number counts up", moves: false },
  arm: { label: "Sure?", tells: "It asks for a second tap", moves: true },
}

/** `look`: which piece of the real page is shown (see effects-page.tsx). `once`: it moves one time, else as long as something goes on. */
export type MotionFact = { look: string; label: string; tells: string; where: string; once?: boolean }
export const MOTION_FACTS: readonly MotionFact[] = [
  { look: "pulse", label: "At work", tells: "Somebody works on it right now", where: "Quests" },
  { look: "dots", label: "Thinking", tells: "The God thinks", where: "Chat" },
  { look: "part", label: "Part at work", tells: "This part is being built", where: "Cards of quests" },
  { look: "spin", label: "Sending", tells: "Your order is on its way", where: "Buttons" },
  { look: "upload", label: "Upload", tells: "A file is on its way", where: "Chat" },
  { look: "sweep", label: "Loading", tells: "Ichor opens", where: "First page" },
  { look: "vein", label: "Blood flows", tells: "Work flows to the citadel", where: "Map" },
  { look: "ping", label: "Gold ring", tells: "It waits for you", where: "Map" },
  { look: "wave", label: "Wave", tells: "A quest went live", where: "Map", once: true },
  { look: "ring", label: "Glow", tells: "Something is new or changed", where: "Map", once: true },
  { look: "flash", label: "Card lights up", tells: "The quest changed", where: "Board", once: true },
  { look: "ignite", label: "Went live", tells: "The quest joins those that are live", where: "Board", once: true },
  { look: "jump", label: "Found", tells: "The message you jumped to", where: "Chat", once: true },
  { look: "sheet", label: "Sheet", tells: "A sheet comes in", where: "Everywhere", once: true },
  { look: "count", label: "Counts up", tells: "A number grows", where: "Finished quests", once: true },
]
