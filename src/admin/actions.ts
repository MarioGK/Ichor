import { sha } from "../auth.ts"
import { entries } from "../capabilities/actions.ts"
import type { Change, Context } from "../capabilities/types.ts"
import { authorized, context } from "../capabilities/access.ts"
import { decisionActor } from "../engine/decision-actor.ts"
import { tasksOf, type Kept, type KeptTask } from "../engine/kept.ts"
import { retryVoiceFirst } from "../engine/retry-preview.ts"
import { retryVoice } from "../engine/voice-hold.ts"
import { allow } from "../models.ts"
import { orders } from "../orders/quest.ts"
import { questConfirmation } from "../quest-confirmation.ts"
import { hasOwnerRecoveryHold } from "../quests.ts"
import { view } from "../shared.ts"
import { all, confirmWrite, documentRevision, get } from "../store.ts"
import type { Writer } from "./contracts.ts"

type Move = "pause" | "resume" | "again" | "first" | "anyway" | "model" | "later"

function current(c: Context) {
  const q = c.quest && get("quest", c.quest.id) as Kept | undefined
  const p = c.project && get("project", c.project.id)
  if (!q || !p || q.project !== p.id || p.archived) throw new Error("Reopen the quest in its workspace.")
  return { q, p }
}

function confirmation(c: Context, move: Move) {
  const { q, p } = current(c)
  if (move === "again") {
    const { retryPreview } = orders["quest.retryPreview"]({ id: q.id, what: move, ticket: "review" }, c.me)
    return JSON.parse(retryPreview.output).confirmation as string
  }
  const shown = view(c.me, "quest", q)
  if (!shown) throw new Error("Reopen the quest.")
  return questConfirmation(shown, p)
}

function check(c: Context, move: Move, change: Change) {
  const entry = entries.find(e => e.id === "move." + move)
  if (!entry || !authorized(c, entry, change.target, "change") || !entry.adapter.validate(c, change).ok) throw new Error("Review this quest action again.")
}

async function applyMove(c: Context, move: Move, change: Change, guard: () => void) {
  check(c, move, change)
  const { q, p } = current(c)
  if (move === "first" && (c.me.owner ? q.first : q.projectFirst)) throw new Error("Already first.")
  const reviewed = confirmation(c, move)
  const tier = q.wants?.tier
  const model = move === "model" && tier ? allow(p, tier, change.value) : undefined
  const oldEvents = new Set(q.events)
  const existing = new Set(move === "later" ? all("quest").map(o => o.id) : [])
  const verifyAuthority = () => {
    guard()
    check(c, move, change)
    if (get("quest", q.id) !== q || confirmation(c, move) !== reviewed) throw new Error("Review the changed quest.")
  }
  verifyAuthority()
  if (move === "again" && retryVoiceFirst(q)) {
    const actor = decisionActor(q.project, c.me.id)
    if (!actor) throw new Error("Reopen this quest.")
    await retryVoice(q, { actor, action: move }, verifyAuthority)
  } else {
    await orders.quest({ id: q.id, what: move, confirmation: reviewed, ...(model && { text: model }) }, c.me)
  }

  // A decision must be new, attributed to this actor and accompanied by the
  // corresponding state transition. Engine progress after admission is separate.
  const next = get("quest", q.id)
  if (!next || next === q || next.project !== p.id || !next.events?.some(event =>
    !oldEvents.has(event) && event.decision?.action === move && event.decision.actor.id === c.me.id))
    throw new Error("The quest decision could not be verified.")
  const follow = move === "later" && next.laterQuest !== undefined
    ? all("quest").find(o => o.project === p.id && o.n === next.laterQuest && !existing.has(o.id)) : undefined
  const accepted = {
    pause: next.state === "paused" && next.before === q.state,
    resume: next.state === (q.before ?? "working") && !next.before,
    again: next.state !== "stuck" && next.state !== "stopped",
    first: c.me.owner ? !q.first && !!next.first : !q.projectFirst && !!next.projectFirst,
    anyway: !q.anyway && next.anyway,
    model: tier && model && !next.wants && next.instead?.[tier] === model,
    later: follow && next.findings?.some(f => f.quest === follow.n),
  } satisfies Record<Move, unknown>
  if (!accepted[move]) throw new Error("Check the current quest before continuing.")
  await Promise.all([confirmWrite("quest", q.id), ...(follow ? [confirmWrite("quest", follow.id)] : [])])
  if (get("quest", q.id) !== next || (follow && get("quest", follow.id) !== follow))
    throw new Error("The quest changed during verification.")
}

function scoped(c: Context, x: Change) {
  if (c.quest || !x.target || !c.project) return c
  return context(c.me, { project: c.project.id, quest: x.target, audience: c.audience })
}

function observed(c: Context, move: Move, x: Change) {
  const { q, p } = current(c)
  const entry = entries.find(e => e.id === x.id)
  if (x.id !== "move." + move || !entry || !authorized(c, entry, x.target, "change")) throw new Error("Quest unavailable.")
  const decision = q.events?.findLast(e => e.decision)
  const linked = move === "later" && q.laterQuest !== undefined && q.findings?.some(f => f.quest === q.laterQuest)
    && all("quest").some(o => o.project === p.id && o.n === q.laterQuest && o.id !== q.id)
  const label = (tier: string) => tier === "judge" ? "Angel" : tier
  const tier = move === "model" ? q.wants?.tier : undefined
  const value = {
    state: q.state === "judging" ? "Angel review" : q.state,
    resume: q.state === "paused" ? (q.before === "judging" ? "Angel review" : q.before ?? "working") : undefined,
    first: move === "first" && (c.me.owner ? !!q.first : !!q.projectFirst),
    anyway: move === "anyway" && !!q.anyway,
    linked: !!linked,
    choice: tier ? label(tier) : undefined,
    replacements: move === "model" ? Object.entries(q.instead ?? {}).flatMap(([role, model]) =>
      model === allow(p, role as keyof typeof p.models, x.value) ? [label(role)] : []) : [],
    accepted: decision?.decision?.action === move && decision.decision.actor.id === c.me.id,
  }
  const retry = move === "again" && ((q.state === "stuck" || q.state === "stopped") || (c.me.owner && hasOwnerRecoveryHold(q, tasksOf(q) as KeptTask[]))) && !q.undo
    ? confirmation(c, move) : undefined
  // Changing priority can replace a different mark. Bind that selection too.
  const priority = move === "first" && all("quest").filter(o => c.me.owner ? o.first || o.firstFor :
    o.project === p.id && o.projectFirst).map(o => [o.id, documentRevision("quest", o.id)])
  return {
    value, revision: sha(JSON.stringify([documentRevision("quest", q.id), q, retry, priority, p.peopleRev, p.models, p.allowed,
      move === "again" && tasksOf(q).map(t => documentRevision("task", t.id))])),
    evidence: ["Quest stage and recorded decision only. Subsequent work is checked separately."],
  }
}

function action(move: Move): Writer {
  return {
    ids: ["move." + move],
    async read(c, x) { return observed(scoped(c, x), move, x) },
    async apply(c, x, guard) {
      const bound = scoped(c, x)
      await applyMove(bound, move, x, () => {
        const live = scoped(guard.recheck(), x)
        if (live.me.id !== bound.me.id || live.me.owner !== bound.me.owner || live.quest?.id !== bound.quest?.id)
          throw new Error("Review this quest again.")
        check(live, move, x)
      })
    },
    verify(before, after, x) {
      type State = ReturnType<typeof observed>["value"]
      const a = before.value as State, b = after.value as State
      if (x.id !== "move." + move || !a || !b?.accepted || before.revision === after.revision) return false
      switch (move) {
        case "pause": return a.state !== "paused" && b.state === "paused" && b.resume === a.state
        case "resume": return a.state === "paused" && b.state === a.resume
        case "again": return ["stuck", "stopped"].includes(a.state) && !["stuck", "stopped"].includes(b.state)
        case "first": return !a.first && b.first
        case "anyway": return !a.anyway && b.anyway
        case "later": return !a.linked && b.linked
        case "model": return !!a.choice && !b.choice && b.replacements.includes(a.choice)
      }
    },
  }
}

export const actionWriters: readonly Writer[] = [
  action("pause"), action("resume"), action("again"), action("first"),
  action("anyway"), action("model"), action("later"),
]
