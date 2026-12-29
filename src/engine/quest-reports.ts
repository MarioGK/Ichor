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
  reportOwnerWait(q)
  if (q.state !== "stuck" && q.state !== "stopped") return
  const episode = q.outcomeId ?? (q.state === "stuck" ? "existing" : undefined)
  if (!episode || (!q.by && !q.also?.length)) return
  const source = get("project", q.project)
  if (!source) return
  const outcome = q.state === "stuck" ? "is stuck" : "was stopped"
  const text = `${label(source.name, 48)} — Quest ${q.n} “${label(q.title, 110)}” ${outcome}.`
  reportRequesters(q, `${q.state}-${episode}`, text)
}
