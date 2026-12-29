import type { KeptQuestion } from "../ask.ts"
import { secretQuestion } from "../ask-risk.ts"
import { bindRepairQuestion, claimEscalation, finishRepair, pendingRepair, repairExhausted, repairHistory, reserveRepair } from "../repair-ledger.ts"
import { diagnoseRepair, type RepairDiagnosis } from "../repair-policy.ts"
import { hide } from "../secret.ts"
import { get, save } from "../store.ts"
import type { Quest, Question } from "../types.ts"

const pending = "System repair pending"
export const escalated = "Automatic repairs exhausted"

export function unsentRepair(question: Question): boolean {
  return question.state === "closed" && question.why === pending && !question.sent
}

const reservations = new WeakMap<Question, { diagnosis: RepairDiagnosis; token: string }>()

export function cancelQuestionRepair(q: Quest, question: Question) {
  const reservation = reservations.get(question)
  if (!reservation || !unsentRepair(question)) return
  finishRepair(q, reservation.diagnosis, reservation.token, "uncertain")
  reservations.delete(question)
}

export function prepareRepairQuestion(q: Quest, question: Question): Quest | undefined {
  return prepareRepairRecord(q, question)?.quest
}

export function prepareRepairRecord(q: Quest, question: Question) {
  q = get("quest", q.id) ?? q
  const list = q.questions ?? []
  const index = list.findIndex(x => x.id === question.id)
  if (index >= 0 && list[index] !== question) return { quest: q, question: list[index]!, created: false }
  const { atRunCount } = question as KeptQuestion
  if (question.state !== "open" || question.kind !== "asked" || question.why === escalated
    || question.answer || question.ownerAction || question.sent || secretQuestion(question)
    || atRunCount === undefined || !Number.isSafeInteger(atRunCount) || atRunCount < 0
    || q.state === "paused") return
  const d = diagnoseRepair(q, question)
  if (!d) return
  const token = `agent:${question.id}:${atRunCount}`
  let next: KeptQuestion
  if (pendingRepair(q, d, token) || (!repairExhausted(q, d) && reserveRepair(q, d, token))) {
    next = { ...question, state: "closed", why: pending }
    reservations.set(next, { diagnosis: d, token })
  } else {
    if (!repairExhausted(q, d)) return
    const id = claimEscalation(q, d)
    if (!id) return
    const prior = list.find(x => x.id === id || (x as KeptQuestion).repairEscalation === id)
    if (prior) {
      if (index < 0) return { quest: q, question: prior, created: false }
      const questions = list.map(x => x === question
        ? { ...x, state: "closed" as const, why: "Already escalated", ended: Date.now() } : x)
      return { quest: save("quest", { ...q, questions }), question: questions[index]!, created: false }
    }
    const history = repairHistory(q, d).map((line, i) => `${i + 1}. ${line}`).join("\n")
    const context = hide(`${d.cause}\n${d.evidence}\nAfter 3 automatic attempts:\n${history}`)
    const published = get("message", `ask-${question.id}`)
    next = {
      ...question, id: published ? question.id : id, why: escalated, repairEscalation: id,
      parts: question.parts.map((part, i) => i ? part : { ...part, text: `${context}\n\n${part.text}` }),
    }
  }
  const questions = [...list]
  if (index < 0) questions.push(next)
  else questions[index] = next
  const saved = save("quest", { ...q, questions })
  if (unsentRepair(next) && !bindRepairQuestion(q, saved, d, token)) cancelQuestionRepair(q, next)
  const current = get("quest", q.id) ?? saved
  return { quest: current, question: current.questions?.find(x => x.id === next.id) ?? next, created: index < 0 }
}

export function reviewRepairQuestions(q: Quest): Quest {
  q = get("quest", q.id) ?? q
  for (const question of q.questions ?? []) {
    if (question.state === "open") q = prepareRepairQuestion(q, question) ?? q
  }
  return q
}
