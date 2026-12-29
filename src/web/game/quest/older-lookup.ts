import type { Answer } from "../../live.ts"
import { olderFailure, type OlderFailure } from "../older-failure.ts"

export const LOOKUP_PAGES = 20

export type LookupResult = "found" | "missing" | OlderFailure

export type LookupSource = {
  has(): boolean
  current(): boolean
  one?(): Promise<Answer>
  more(): number
  page(): Promise<Answer>
  every(): Promise<Answer>
}

export async function lookUpQuest(from: LookupSource): Promise<LookupResult | undefined> {
  const ask = async (question: () => Promise<Answer>): Promise<LookupResult | undefined> => {
    const answer = await question()
    if (!from.current()) return undefined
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
  return ask(from.every)
}
