import { useLayoutEffect, useMemo, useReducer } from "react"
import type { PlanDraft } from "../../plan-draft.ts"
import { planQuestions } from "../../plan-questions.ts"
import { hide } from "../../secret.ts"
import { usePlanInput } from "../composer.tsx"
import { acceptedAnswers, answerKey, answerScope, formatPlanAnswers, type AnswerDraft, type PlanAnswer } from "./plan-answers.ts"

function recover(scope: string) {
  const records = new Map<string, AnswerDraft>()
  if (!scope) return records
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(scope)) continue
      try {
        const record: AnswerDraft = JSON.parse(localStorage.getItem(key)!)
        if (Array.isArray(record.questions) && record.questions.every(q => typeof q?.question === "string") &&
            (!record.submitted || (typeof record.submitted.text === "string" && Array.isArray(record.submitted.media))) &&
            Array.isArray(record.answers) &&
            record.questions.length === record.answers.length && record.answers.every(a =>
              typeof a?.text === "string" && Array.isArray(a.selected) && a.selected.every(s => typeof s === "string"))) {
          records.set(key, record)
        }
      } catch {}
    }
  } catch {}
  return records
}

function stored(record: AnswerDraft) {
  return JSON.stringify({
    ...record,
    answers: record.answers.map(answer => ({ ...answer, text: hide(answer.text) })),
    submitted: record.submitted && { ...record.submitted, text: hide(record.submitted.text) },
  })
}

export function usePlanAnswers(plan: PlanDraft | undefined, reader: string) {
  const scope = plan && plan.by === reader ? answerScope(reader, plan.id) : ""
  const records = useMemo(() => recover(scope), [scope])
  const [, redraw] = useReducer(n => n + 1, 0)
  const questions = planQuestions(plan?.turns.at(-1)?.reply)
  const key = plan && scope && questions.length > 1 ? answerKey(plan) : ""
  const current = records.get(key)
  const answers = current?.answers ?? questions.map(() => ({ selected: [], text: "" }))
  const previous = [...records].filter(([id]) => id !== key)
  let text = ""
  if (key) {
    try { text = formatPlanAnswers(questions, answers) } catch { /* Still editing. */ }
  }

  function save(next: PlanAnswer[], submitted?: AnswerDraft["submitted"]) {
    if (!plan || !key) return
    const record = { version: plan.version, turn: plan.turns.length, questions, answers: next, submitted }
    records.set(key, record)
    try {
      // A send from an older tab must leave newer words on disk for recovery.
      const raw = localStorage.getItem(key)
      if (!submitted || !raw || (current && raw === stored(current))) localStorage.setItem(key, stored(record))
    } catch {}
    redraw()
  }

  function forget(id: string, record: AnswerDraft) {
    if (records.get(id) !== record) return
    records.delete(id)
    try {
      const raw = localStorage.getItem(id)
      if (raw === stored(record)) localStorage.removeItem(id)
      else if (raw) {
        const newer = recover(scope).get(id)
        if (newer && stored(newer) !== stored(record)) records.set(id, newer)
      }
    } catch {}
    redraw()
  }

  return {
    key, answers, text, previous, forget,
    change(index: number, answer: PlanAnswer) {
      const next = [...(records.get(key)?.answers ?? answers)]
      if (!next[index]) return
      next[index] = answer
      save(next)
    },
    submit(media: string[]) { save(answers, { text, media }) },
    syncTray(files: number) {
      if (files && !current) save(answers)
      if (!files && current && !current.submitted && !answers.some(a => a.text || a.selected.length)) forget(key, current)
    },
  }
}

// Mount the original tray to reconcile even after reload. Never clear a later edit.
export function usePreviousAnswers(plan: PlanDraft, id: string, record: AnswerDraft, forget: () => void) {
  const tray = usePlanInput(id)
  const accepted = acceptedAnswers(plan, id, record)
  const media = record.submitted?.media ?? []
  const matching = !tray.text && (!tray.files.length || (tray.files.length === media.length &&
    tray.files.every((file, i) => file.ready && file.id === media[i])))
  useLayoutEffect(() => {
    if (!accepted || !matching) return
    if (tray.files.length) tray.clear()
    forget()
  }, [accepted, matching, record])
  return { tray, accepted }
}
