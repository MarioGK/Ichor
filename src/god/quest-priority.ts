import { projectRole } from "../access.ts"
import { isOwnerTurn } from "../decide.ts"
import { writeQuest } from "../engine/record.ts"
import { verifiedOwnerNote } from "../owner-action.ts"
import type { QuestDecision } from "../quest-decision.ts"
import { looksSecret } from "../secret.ts"
import { get } from "../store.ts"
import type { Message, Quest, QuestPriority } from "../types.ts"

export const PRIORITY_RULE = 'Choose quests[].priority (critical|high|normal|low) by urgency and importance. Explicit owner instructions take precedence. Use normal when uncertain. Give quests[].priorityReason for non-normal levels. Update with "steer":[{"quest":N,"do":"priority","priority":"high","priorityReason":"Release blocked"}] and mark the note steer for N. Reasons must be public, one line, at most 160 characters. Only use first if explicitly requested.'

/** Only direct, still-open wishes from one current project Owner carry local queue authority. */
export function projectFirstAuthor(project: string, notes: Message[]) {
  const by = notes[0]?.by
  if (!by || get("user", by)?.role !== "guest" || get("project", project)?.archived
    || projectRole({ id: by, owner: false }, project) !== "owner") return
  if (notes.every(m => m.project === project && m.by === by && m.from === "you" && m.note === "open"
    && !m.other && !m.hops && !m.back && !m.wake && !m.todo && !m.habit)) return by
}

export function mayPrioritize(project: string, notes: Message[]) {
  const workspace = get("project", project)
  return !!workspace && !workspace.archived && isOwnerTurn(notes)
    && notes.every(m => !m.other && verifiedOwnerNote(m.id, project))
}

type Decision = { priority: QuestPriority; priorityReason?: string }

export function readPriority(raw: { priority?: unknown; priorityReason?: unknown }, creating = false): Decision | undefined {
  const { priority, priorityReason: reason } = raw
  if (priority !== "critical" && priority !== "high" && priority !== "normal" && priority !== "low") return
  if (creating && priority === "normal" && reason === undefined) return { priority }
  if (typeof reason !== "string" || reason.length > 160 || !reason.trim()
    || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(reason) || looksSecret(reason)) return
  return { priority, priorityReason: reason.trim() }
}

export function setPriority(q: Quest, decision: Decision, accepted?: QuestDecision) {
  const now = get("quest", q.id)
  if (!now || (accepted && now !== q) || now.project !== q.project || now.n !== q.n) return
  if (now.priority === decision.priority && now.priorityReason === decision.priorityReason) return now
  return accepted ? writeQuest(now, decision, { what: "decision", decision: accepted }) : writeQuest(now, decision)
}
