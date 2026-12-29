import type { Answer } from "../../live.ts"
import { olderFailure, type OlderFailure } from "../older-failure.ts"

/** At most this many pages before the last question to Ichor. */
export const LOOKUP_PAGES = 20

export type LookupResult = "found" | "missing" | OlderFailure

export type LookupSource = {
  /** Whether the page has heard of the quest by now. */
  has(): boolean
  /** False once another lookup took its place, or the page closed. */
  current(): boolean
  /** Asks for exactly this quest. Absent when only its number is known. */
  one?(): Promise<Answer>
  /** How many older quests this page has not loaded. */
  more(): number
  page(): Promise<Answer>
  /** Asks for every finished quest, wherever the pages before began or stopped. */
  every(): Promise<Answer>
}

/** Looks once for a quest that this page does not have. "missing" only after Ichor answered and it was not there. */
export async function lookUpQuest(from: LookupSource): Promise<LookupResult | undefined> {
  const ask = async (question: () => Promise<Answer>): Promise<LookupResult | undefined> => {
    const answer = await question()
    if (!from.current()) return undefined
    // It may have come with another answer, also when this one is late.
    if (from.has()) return "found"
    return olderFailure(answer) ?? "missing"
  }
  if (from.has()) return "found"
  if (from.one) return ask(from.one)
  for (let i = 0; i < LOOKUP_PAGES; i++) {
    const before = from.more()
    if (before <= 0) break
    const result = await ask(from.page)
    if (result !== "missing") return result
    if (from.more() >= before) break
  }
  // The pages start below the oldest quest on this page. A linked old quest can lie far below newer ones that never came.
  return ask(from.every)
}
