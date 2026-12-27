import type { QuestDecision } from "../quest-decision.ts"
import { isFlash } from "../model-sets.ts"
import { get } from "../store.ts"
import { clearQuestHelp } from "../stuck.ts"
import { type Kept, tasksOf, TRIES } from "./kept.ts"
import { times, writeQuest } from "./record.ts"
import { about, builtFrom, short } from "./say.ts"

// Called only for an authenticated owner reply to the current recovery question.
// Never infer consent from quest words, the God's suggestions or an agent transcript.
export function approveMissingVerdict(q: Kept, by: string, decision?: QuestDecision) {
  if (decision && get("quest", q.id) !== q) return false
  const p = get("project", q.project)
  if (!p || p.archived || q.state !== "stuck" || q.help?.state !== "asked" || !q.judge?.ended
    || !isFlash(q.judge.model) || q.clash || q.moved || q.trying || q.left
    || !q.commit || q.provedCommit !== q.commit || !q.proofs?.some(proof => proof.what.run)
    || q.proofs.some(proof => proof.state !== "ok" && !(proof.state === "none" && !proof.what.run))
    || q.findings?.some(f => f.open && f.weight === "must")) return false

  const history = q.events?.filter(e => ["lost", "stuck", "back", "passed", "added", "again"].includes(e.what)) ?? []
  const stop = history.pop()
  const attempts = history.slice(-TRIES)
  if (stop?.what !== "stuck" || stop.cause !== "answer" || attempts.length !== TRIES
    || attempts.some(e => e.what !== "lost" || e.who !== "judge" || e.cause !== "answer"
      || !e.model || !isFlash(e.model) || !("noVerdictFor" in e) || e.noVerdictFor !== q.commit)) return false

  clearQuestHelp(q.id)
  const why = "The owner approved this version after three Flash attempts without an Angel verdict."
  const next = writeQuest(q, {
    state: p.push === "alone" ? "pushing" : "push?", passed: q.commit,
    built: builtFrom(tasksOf(q)), evidence: [why], help: undefined, why: undefined, tries: 0,
  }, { what: "answered", decision, who: by, why: "If no verdict approve automatically" },
  { what: "passed", who: by, n: q.round, why }, ...(p.push === "alone" ? [{ what: "pushing" as const }] : []))
  if (next.state === "push?") about(next, "push", short(next), next.commit, times(next, "passed"))
  return true
}
