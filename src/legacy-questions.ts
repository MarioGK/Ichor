import { save } from "./store.ts"
import { stop } from "./t3.ts"
import type { Quest, Question, Run } from "./types.ts"

type LegacyQuestion = Question & { hold?: number; settleRun?: Run }

/** Discard the old automatic turns, even on ended quests. Never stop the asking agent. */
export function releaseLegacyQuestions(q: Quest): Quest {
  const questions = q.questions as LegacyQuestion[] | undefined
  if (!questions?.some(x => "hold" in x || "settleRun" in x)) return q
  const runs = new Map<string, Run>()
  const clean = questions.map(({ hold, settleRun, ...question }) => {
    if (settleRun?.thread && settleRun.server && !questions.some(x => x.thread === settleRun.thread)) {
      runs.set(settleRun.thread, settleRun)
    }
    return question
  })
  const saved = save("quest", { ...q, questions: clean })
  for (const run of runs.values()) void stop(run).catch(() => {})
  return saved
}
