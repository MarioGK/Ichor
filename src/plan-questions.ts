import type { PlanDecision, PlanReply } from "./plan-draft.ts"

export function planQuestions(reply?: PlanReply): PlanDecision[] {
  if (!reply) return []
  if (reply.questions !== undefined) return Array.isArray(reply.questions) ? reply.questions : []
  const { question, choices, multi, suggestion, tradeoff } = reply
  if (!question) return []
  return [{ question, ...(choices && { choices }), ...(multi !== undefined && { multi }),
    ...(suggestion && { suggestion }), ...(tradeoff && { tradeoff }) }]
}

// Even an empty or malformed field makes a stored review ambiguous.
export function hasPlanDecisionFields(reply: PlanReply): boolean {
  return ["questions", "question", "choices", "multi", "suggestion", "tradeoff"].some(key => Object.hasOwn(reply, key))
}
