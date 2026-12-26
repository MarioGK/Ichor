/** Observe saves immediately and replay the same report keys after an interrupted write. */
import { hide } from "../secret.ts"
import { get } from "../store.ts"
import type { Quest } from "../types.ts"
import { reportOwnerWait } from "./owner-reports.ts"
import { reportRequesters } from "./requesters.ts"

function label(text: string, limit: number) {
  return hide(text)
    .replace(/\b(?:https?|t3(?:code)?):\S+|\bt3\s*code\b/gi, "(hidden)")
    .replace(/\s+/g, " ").trim().slice(0, limit)
}

export function reportQuest(q: Quest) {
  // Exits close an earlier owner wait too. A stuck quest has just the outcome below.
  reportOwnerWait(q)
  if (q.state !== "stuck" && q.state !== "stopped") return
  // Old stops are history. An unresolved stuck quest from before the upgrade is still open.
  const episode = q.outcomeId ?? (q.state === "stuck" ? "existing" : undefined)
  if (!episode || (!q.by && !q.also?.length)) return
  const source = get("project", q.project)
  if (!source) return
  const outcome = q.state === "stuck" ? "is stuck" : "was stopped"
  const text = `${label(source.name, 48)} — Quest ${q.n} “${label(q.title, 110)}” ${outcome}.`
  reportRequesters(q, `${q.state}-${episode}`, text)
}
