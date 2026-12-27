/**
 * Everything in Ichor that moves or sounds, in words: what it tells and where it is met.
 * The page "Effects" shows this list. `where` is empty when no page plays it: deploy/tests/effects-page.ts
 * looks into the code whether that is true, so that nothing is said to play that does not, and nothing is forgotten.
 */
import type { Happened } from "../../types.ts"
import type { MomentName, MoveFeel } from "./types.ts"

/** `event`: what a quest writes down when this happens, so that one can count how often it really did. */
export type MomentFact = { tells: string; where: string; event?: Happened["what"] }

const CARD = "On its card, its page and the map"
export const MOMENT_FACTS: Record<MomentName, MomentFact> = {
  posted: { tells: "A new quest appears on the board", where: CARD, event: "posted" },
  taken: { tells: "A Leader takes charge of a quest", where: CARD, event: "taken" },
  task: { tells: "Every part of a quest is finished", where: CARD },
  judge: { tells: "The Angel starts reviewing the work", where: CARD, event: "judge" },
  back: { tells: "The Angel sends the work back for repairs", where: CARD, event: "back" },
  asks: { tells: "A quest waits for your decision", where: CARD },
  passed: { tells: "The Angel passes the work after review", where: CARD, event: "passed" },
  delivered: { tells: "A quest is delivered, or finishes its report", where: `${CARD}, else in the middle`, event: "delivered" },
  level: { tells: "A Leader reaches a new level", where: "On the Leader or the card of the quest" },
  stuck: { tells: "A quest stops and needs help", where: CARD, event: "stuck" },
  wound: { tells: "The Angel finds a problem in the work", where: CARD },
  healed: { tells: "A problem the Angel found is fixed", where: CARD },
  vein: { tells: "A part of a quest is finished", where: CARD, event: "done" },
  live: { tells: "The quest on its page goes live, or delivers its report", where: "Only on its page", event: "delivered" },
  streak: { tells: "Several quests in a row pass the Angel on the first try", where: `${CARD}, else in the middle` },
}

export const MOVE_FACTS: Record<MoveFeel, { label: string; tells: string }> = {
  press: { label: "Press", tells: "A button gives way when pressed" },
  switch: { label: "Switch", tells: "The underline slides to the new page, tab or filter" },
  open: { label: "Open", tells: "A panel, menu or choice opens" },
  close: { label: "Close", tells: "A panel, menu or choice closes" },
  tick: { label: "Tick", tells: "A toggle or choice is picked" },
  send: { label: "Send", tells: "A message or order is sent on its way" },
  count: { label: "Count", tells: "A number changes to its new value" },
  arm: { label: "Sure?", tells: "A button shakes and asks for a second tap" },
}

/** `look`: which piece of the real page is shown (see effects-page.tsx). `once`: it moves one time, else as long as something goes on. */
export type MotionFact = { look: string; label: string; tells: string; where: string; once?: boolean }
export const MOTION_FACTS: readonly MotionFact[] = [
  { look: "pulse", label: "At work", tells: "Someone is working on this quest right now", where: "Board and quests" },
  { look: "dots", label: "Thinking", tells: "The God is working on a reply", where: "Chat" },
  { look: "part", label: "Part at work", tells: "The current part is in progress now", where: "Board and quest page" },
  { look: "spin", label: "Working", tells: "The action you tapped is still running", where: "Buttons" },
  { look: "upload", label: "File progress", tells: "A file is being uploaded or packed", where: "Chat attachments" },
  { look: "sweep", label: "Loading", tells: "Ichor is opening", where: "First page" },
  { look: "vein", label: "Blood flows", tells: "A working party carries its quest across the map", where: "Map" },
  { look: "ping", label: "Needs you", tells: "A quest waits for your decision", where: "Map" },
  { look: "wave", label: "Wave", tells: "A quest just went live", where: "Map", once: true },
  { look: "ring", label: "Changed", tells: "A quest or city just changed", where: "Map", once: true },
  { look: "flash", label: "Card lights up", tells: "A quest card just changed", where: "Board", once: true },
  { look: "ignite", label: "Went live", tells: "A quest moves into Delivered and stays lit", where: "Board", once: true },
  { look: "jump", label: "Found", tells: "The message you jumped to lights up", where: "Chat", once: true },
  { look: "sheet", label: "Sheet", tells: "A sheet or dialog opens", where: "Everywhere", once: true },
  { look: "count", label: "Counts up", tells: "A number counts up to its new value", where: "Board, map and history", once: true },
]
