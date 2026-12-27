import { hear, wordsTotal } from "../ask.ts"
import { isOwnerNote } from "../decide.ts"
import type { Kept } from "../engine/kept.ts"
import { writeQuest } from "../engine/record.ts"
import { withWord } from "../engine/threads.ts"
import { wakeEngine } from "../hear.ts"
import type { Project } from "../types.ts"
import { explicitRefs, separateRequest } from "./refinement.ts"
import { aboutQuestOf, close, type Note } from "./shared.ts"
import { validSource } from "./targets.ts"

// Only an explicit report about an existing check can bypass the God's
// normal choice between steering and making a separate follow-up.
function failureReport(text: string, n: number) {
  if (!/\b(?:no (?:change in scope|scope changes?|new scope)|existing (?:requirements?|wishes|scope|checks?|tests?))\b/i.test(text)) return false
  if (!/\b(?:exit(?:ed)?(?: code)?[ :=]+[1-9]\d*|(?:tests?|checks?|assertions?|build) (?:failed|fails|timed out)|reproducible failure)\b/i.test(text)) return false
  if (separateRequest(text) || explicitRefs(text).some(ref => ref.numbers.some(other => other !== n))) return false
  return !/\?|\b(?:also|add|build a|create|deploy(?!\/)|ship|approve|delete|stop|pause|new feature)\b/i.test(text)
}

export function routeReviewEvidence(p: Project, m: Note) {
  if (!m.about || m.note !== "open" || m.questChat || m.projectAnswerTo || m.re || m.cites || m.media ||
      !isOwnerNote(m) || !validSource(p, m)) return
  const q = aboutQuestOf(p, m) as Kept | undefined
  if (!q || q.state !== "judging" || q.short || q.judge?.ended || (q.passed && !q.judge) ||
      q.help?.question || q.questions?.some(x => x.state === "open") ||
      !failureReport(m.text, q.n)) return
  // The current Angel hears new words before its verdict is accepted. A
  // replacement Angel also gets them in its initial prompt. Never edit the goal.
  const text = `Reported failure. Verify independently against the existing wishes.\n${m.text}`
  const next = writeQuest(q, {
    ...withWord(q, text),
    ...(q.judge && q.judge.heard === undefined && { judge: hear(q.judge, wordsTotal(q)) }),
    notes: [...new Set([...(q.notes ?? []), m.id])],
  }, { what: "added", why: m.text, who: m.by })
  const result = close(m, "steer", next)
  wakeEngine()
  return result
}
