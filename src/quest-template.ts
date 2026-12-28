import { belongs, myGod } from "./access.ts"
import type { Me } from "./auth.ts"
import { tasksOf, type Kept } from "./engine/kept.ts"
import { onlyOf } from "./member.ts"
import { canCopyQuest, knownNote, memberText } from "./member-privacy.ts"
import { all, get } from "./store.ts"

function unavailable(): never {
  throw new Error("This quest is unavailable as a template.")
}

// Later private amendments can share the notes array with the original request.
function sharedOrigin(q: Kept) {
  const notes = q.notes ?? []
  const changes = new Set(q.better?.flatMap(b => b.notes ?? []))
  if (q.posting && (!Number.isInteger(q.posting.notes) || q.posting.notes < 0 || q.posting.notes > notes.length)) return false
  const ids = new Set(q.posting ? notes.slice(0, q.posting.notes) : notes.filter(id => !changes.has(id)))
  // Some historical posts only recorded the link on the message.
  for (const m of all("message")) {
    if ([m.became, ...(m.became?.also ?? [])].some(a => a?.kind === "quest" && a.quest === q.id)) ids.add(m.id)
  }
  for (const id of ids) {
    const m = get("message", id)
    if (!m || !knownNote(id, q.project) || m.questChat || m.habit || m.notice || m.other || m.to ||
        m.re || m.projectAnswerTo || m.conversationAnswer || m.became?.kind === "answer") return false
  }
  return true
}

export function questTemplate(me: Me, project: string, quest: string): { brief: string; checks: string[] } {
  if (me.trying || !belongs(me, project)) unavailable()
  const p = myGod(me, project)
  const q = get("quest", quest)
  if (p.archived || !q || q.project !== p.id || q.state !== "delivered" || q.undo || q.backWanted ||
      !canCopyQuest(q) || !sharedOrigin(q) || (q.wish === undefined && q.better?.length)) unavailable()

  // Even a global owner's template can later become a shared wish.
  const original = q.wish ?? q.goal
  const shown = memberText(q)
  const excluded = [
    ...(q.questions?.flatMap(x => [x.answer, x.correction?.text]) ?? []),
    ...(q.better?.flatMap(b => [b.text, b.words]) ?? []),
    ...(q.notes?.filter(id => !knownNote(id, project)).map(id => get("message", id)?.text) ?? []),
  ].flatMap(value => value?.trim() ? [value.trim()] : [])
  const masked = /\(hidden\)|\[In reply to |^To-do \[|^Improved\. These newer words win|^Something was added$|^Follow-up from an owner note\./im
  const transcript = /^\s*(?:owner answer|answer|approval|decision|stdout|stderr|exit code|result|evidence)\s*:/im
  function reusable(text: string) {
    return !masked.test(text) && !transcript.test(text) && onlyOf(p, text) === text
      && !excluded.some(value => text.includes(value))
  }
  if ((shown.wish ?? shown.goal) !== original || !reusable(original)) unavailable()

  // goalOf in engine/plan-launch.ts appends exactly one proof section.
  const [goal, proof, extra] = original.split(/\r?\n\r?\nProof required\r?\n/)
  const brief = goal?.trim()
  if (!brief || extra !== undefined) unavailable()
  const checks = new Set<string>()
  function add(value?: string) {
    const check = value?.trim().replace(/^(?:[-*•]|\d+[.)])\s+(?:\[ \]\s*)?/, "").trim()
    if (check && reusable(check)) checks.add(check)
  }
  if (proof?.trim()) {
    for (const line of proof.split(/\r?\n/)) add(line)
  } else {
    for (const task of tasksOf(q)) {
      if (task.role === "repair") continue
      add(task.done_means)
      for (const criterion of task.prove ?? []) add(criterion.why)
    }
  }
  return { brief, checks: [...checks] }
}
