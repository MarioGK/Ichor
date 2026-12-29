import type { PlanDecision, PlanDraft } from "../../plan-draft.ts"
import { planQuestions } from "../../plan-questions.ts"
import { hide } from "../../secret.ts"

export type PlanAnswer = { selected: string[]; text: string }

export function formatPlanAnswers(questions: PlanDecision[], answers: PlanAnswer[]): string {
  if (!questions.length || answers.length !== questions.length) throw new Error("Answer every question.")
  return JSON.stringify(Array.from(questions, ({ question, choices, multi }, index) => {
    const answer = answers[index]
    if (!question.trim() || !answer || typeof answer.text !== "string" || !Array.isArray(answer.selected) ||
        (!answer.text.trim() && !answer.selected.length)) throw new Error("Answer question " + (index + 1) + ".")
    const labels = (choices ?? []).map(choice => choice.label)
    const picks = new Set(answer.selected)
    const selected = labels.filter(label => picks.has(label))
    if (new Set(labels).size !== labels.length || labels.some(label => !label.trim()) ||
        picks.size !== answer.selected.length || selected.length !== picks.size || (multi !== true && selected.length > 1)) {
      throw new Error("Check the choices for question " + (index + 1) + ".")
    }
    return { number: index + 1, question, selected, text: answer.text }
  }))
}

export function answerScope(reader: string, id: string) {
  return "plan answers " + JSON.stringify([reader, id]) + " "
}

export function answerKey(plan: PlanDraft, version = plan.version, turn = plan.turns.length) {
  const reply = plan.turns[turn - 1]?.reply
  return answerScope(plan.by, plan.id) + JSON.stringify([version, turn, reply?.phase, planQuestions(reply)])
}

export type AnswerDraft = {
  version: number
  turn: number
  questions: PlanDecision[]
  answers: PlanAnswer[]
  submitted?: { text: string; media: string[] }
}

// The next author turn is the receipt, even when several more turns have arrived.
export function acceptedAnswers(plan: PlanDraft, key: string, draft: AnswerDraft) {
  const { submitted, version, turn } = draft
  const saved = plan.turns[turn]
  if (!submitted || !saved || plan.version <= version || answerKey(plan, version, turn) !== key ||
      saved.text !== hide(submitted.text) || JSON.stringify(saved.media ?? []) !== JSON.stringify(submitted.media)) return false
  try {
    return hide(formatPlanAnswers(draft.questions, draft.answers)) === saved.text
  } catch {
    return false
  }
}
