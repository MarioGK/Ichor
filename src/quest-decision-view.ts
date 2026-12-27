/** A stored event may also hold engine evidence. Only the accepted display snapshot travels with a decision. */
import { MOVES } from "./rights.ts"
import { hide } from "./secret.ts"
import type { QuestDecision } from "./quest-decision.ts"
import type { Happened, Quest } from "./types.ts"

function displayDecision(value: QuestDecision | undefined, owner: boolean): QuestDecision | undefined {
  if (!value?.actor) return
  const { action, actor } = value
  if (typeof action !== "string" || !(Object.hasOwn(MOVES, action) || action === "priority" || action === "reject" || action === "quest.model" || action === "approveMissingVerdict")) return
  if (!owner && (action === "approveMissingVerdict" || action === "back")) return
  const { id, name, role } = actor
  if (typeof id !== "string" || !id.trim() || id === name) return
  if (typeof name !== "string" || !name.trim() || name.length > 80 || /[@\p{Cc}\p{Cf}]/u.test(name) || hide(name) !== name) return
  if (role !== "global" && role !== "project" && role !== "member") return
  // Like the rest of the projected quest, the wire copy omits required storage fields.
  return { action, actor: { name, role } } as QuestDecision
}

/** Preserve the milestone without attributing a private or invalid decision. Keep indices for source checks. */
export function decisionEvent(e: Happened, owner: boolean, hidden = false): Happened {
  if (!("decision" in e) && e.what !== "decision") return e
  const { at, what } = e
  const decision = hidden || what === "asks" || (!owner && what === "answered") || !Number.isSafeInteger(at) || at < 0
    ? undefined : displayDecision(e.decision, owner)
  return {
    at, what, ...(decision && { decision }),
    ...(what !== "decision" && e.why && (owner || what === "added") && { why: e.why }),
  }
}

export function ownerDecisionView(q: Quest): Quest {
  if (!q.events?.some(e => "decision" in e || e.what === "decision")) return q
  const events = q.events.map(e => decisionEvent(e, true)).filter(e => e.what !== "decision" || e.decision)
  return { ...q, events }
}
