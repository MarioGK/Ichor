/** No worker exists during preparation. The normal scheduler keeps trying.
 * Record each idle interval once and retire legacy model wakes without acting
 * on their prose. Never touch a pending action or an actual owner question. */
import { get, save } from "../store.ts"
import type { Quest, QuestHelpCase } from "../types.ts"
import { closeWakeNote, wakeNoteId } from "./shared.ts"

export function preparationWait(q: Quest, c: QuestHelpCase) {
  if (c.what !== "slow" || c.step !== "prepare" || get("quest", q.id) !== q) return false
  const help = q.help
  if (help?.case && (help.case.key !== c.key || help.state !== "looking" || help.pending || help.question)) return false
  if (help?.case) closeWakeNote(wakeNoteId(q.id, help.n), q.id, "dropped", "Preparation is checked by the scheduler.")
  const looked = [...(q.looked ?? []).filter(k => k !== c.key), c.key].slice(-50)
  save("quest", { ...q, looked, ...(help?.case && { help: { ...help, case: undefined, blocked: undefined } }) })
  console.info("Quest preparation delayed", {
    project: q.project, n: q.n, state: q.state, elapsedMs: Math.max(0, Date.now() - c.since),
    source: help?.case ? "legacy-wake" : "scheduler",
  })
  return true
}
