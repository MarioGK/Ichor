/**
 * Gives back the God's last counted repair try when the hour ended the quest before any agent began.
 * Never gives back twice in a row. Pure, without store or waiting.
 */
import type { Happened, Quest, QuestHelp, Task } from "./types.ts"

const AGENT_EVENTS: ReadonlySet<Happened["what"]> = new Set([
  "leader",
  "planned",
  "begun",
  "judge",
  "done",
  "again",
  "lost",
  "back",
  "passed",
])

function agentBeganSince(
  q: Pick<Quest, "leader" | "judge" | "events">,
  tasks: Pick<Task, "run" | "check">[],
  since: number,
): boolean {
  if (q.leader && q.leader.started >= since) return true
  if (q.judge && q.judge.started >= since) return true
  for (const t of tasks) {
    if (t.run && t.run.started >= since) return true
    if (t.check && t.check.started >= since) return true
  }
  for (const e of q.events ?? []) {
    if (e.at >= since && AGENT_EVENTS.has(e.what)) return true
  }
  return false
}

/**
 * Takes one lost repair try off the God's count when no agent began since the try was recorded.
 * Returns `q.help` itself unchanged when nothing should be given back.
 */
export function giveBack(
  q: Pick<Quest, "help" | "leader" | "judge" | "events">,
  tasks: Pick<Task, "run" | "check">[],
): QuestHelp | undefined {
  const help = q.help
  if (!help || !help.tried?.length) return help
  const lastIdx = help.tried.length - 1
  const last = help.tried[lastIdx]!
  if (last.lost) return help
  if (lastIdx > 0 && help.tried[lastIdx - 1]!.lost) return help
  if (agentBeganSince(q, tasks, last.at)) return help

  const reasonKey = last.key ?? (help.reasons.length === 1 ? help.reasons[0]!.key : undefined)
  if (reasonKey === undefined) return help
  const reasonIdx = help.reasons.findIndex(r => r.key === reasonKey)
  if (reasonIdx < 0) return help

  const reasons = help.reasons.flatMap((r, i) => {
    if (i !== reasonIdx) return [{ ...r }]
    return r.tries > 1 ? [{ ...r, tries: r.tries - 1 }] : []
  })
  const tried = help.tried.map((entry, i) =>
    i === lastIdx ? { ...entry, lost: true } : { ...entry },
  )
  return {
    ...help,
    reasons,
    total: Math.max(0, help.total - 1),
    mustAsk: undefined,
    tried,
  }
}
