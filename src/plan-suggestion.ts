import { restrictedMetadata } from "./answer-suggestion.ts"
import type { PlanReply, PlanTurn } from "./plan-draft.ts"
import { writtenRecommendation } from "./question-recommendation.ts"

/** Validate at the private write and again before presenting a saved turn.
 * Treat the explanation, supporting evidence and the author's request as
 * context. A harmless heading alone cannot make a protected decision safe. */
export function writtenPlanSuggestion(reply: PlanReply, turns?: readonly PlanTurn[]) {
  if (!reply.suggestion || !reply.question || reply.phase === "review" || reply.briefs || reply.proof ||
    reply.choices?.length || reply.multi !== undefined || restrictedMetadata(reply) ||
    (reply.tradeoff !== undefined && typeof reply.tradeoff !== "string")) return
  const context = [reply.question, reply.text, ...(reply.tradeoff ? [reply.tradeoff] : [])]
  for (const source of reply.sources ?? []) {
    if (restrictedMetadata(source)) return
    context.push(source.title, source.finding)
  }
  if (turns?.length) {
    context.push(turns[0]!.text)
    if (turns.length > 1) context.push(turns.at(-1)!.text)
  }
  const result = writtenRecommendation(reply.suggestion, {
    kind: "asked", about: "other", parts: context.map(text => ({ text, choices: [] })),
  })
  if (!result || [...context, result.text, result.why].some(s => s && /\b(?:e-?mail|telephone|phone number|mailing address)\b/i.test(s))) return
  return result
}
