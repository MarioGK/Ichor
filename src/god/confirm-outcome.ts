/** Match a pending wish to a saved change without replaying that change. */
import { live, type Me } from "../auth.ts"
import { mayRetryNote } from "../note-retry.ts"
import { conversationOwner, verifiedOwnerNote } from "../owner-action.ts"
import { whole } from "../quest-text.ts"
import { all, generation, get, save } from "../store.ts"
import { releaseWishes } from "../todos.ts"
import type { Project } from "../types.ts"
import { pendingOutcome, persistedAddition } from "./outcome-coverage.ts"
import { explicitRefs, separateRequest } from "./refinement.ts"
import type { Note } from "./shared.ts"
import { validSource } from "./targets.ts"

type Confirmation = {
  quest: string; n: number; note: string; key: string
  request: string; change: string; subject: string; outcome: string
}

// The human selects both passages and confirms the complete texts. Reject a
// clipped word or amount (19 does not establish 19:00), ambiguity and reversal.
function matches(text: string, subject: string, outcome: string) {
  const s = text.toLowerCase(), what = subject.toLowerCase(), result = outcome.toLowerCase()
  if (!/\p{L}/u.test(what) || !/[\p{L}\p{N}]/u.test(result) || what.trim() !== what || result.trim() !== result) return false
  const i = s.indexOf(what), j = s.indexOf(result)
  if (i < 0 || j <= i + what.length || i !== s.lastIndexOf(what) || j !== s.lastIndexOf(result)) return false
  const wholePassage = (start: number, length: number) =>
    (start === 0 || /\s/u.test(s[start - 1]!)) && /^(?:\s|$|[.,!?](?:\s|$))/u.test(s.slice(start + length))
  return wholePassage(i, what.length) && wholePassage(j, result.length)
    && !/\b(?:not|never|don['’]t|n[ãa]o)\b/iu.test(s) && !separateRequest(text)
}

// Ordinary project messages have no decision receipt. Never treat a
// targeted command, withdrawn receipt or private reply as an ordinary wish.
function ordinarySource(p: Project, note: Note) {
  return validSource(p, note) && !note.back && !note.went?.length && !note.soundCheck
    && !note.asks && !note.notice && !note.to && !note.routineLaunch
    && (get("user", note.by!)?.role === "guest" ? note.ownerAction === undefined
      : conversationOwner(note) && verifiedOwnerNote(note.id, p.id))
}

function verifiedMatch(p: Project, m: Note, edit: Note) {
  const item = pendingOutcome(m)
  if (!item || item.quote !== m.text || !ordinarySource(p, m) || separateRequest(m.text)
    || Object.values(p.turns ?? {}).some(turn => turn.notes.includes(m.id))
    || m.done?.steers?.some(s => s.notes.includes(m.id)) || m.done?.quests?.some(q => q.notes.includes(m.id))
    || m.done?.answers?.some(a => a.note === m.id)
    || all("quest").some(q => q.project === p.id && (q.notes?.includes(m.id)
      || q.better?.some(b => b.notes?.includes(m.id)) || q.sourceItems?.some(i => i.note === m.id)))) return
  if (edit.by !== m.by || edit.project !== p.id || edit.at <= m.at
    || edit.state || edit.coverage || edit.note !== "done" || edit.became?.kind !== "steer"
    || edit.became.also?.length || edit.became.quest !== edit.quest || !ordinarySource(p, edit)) return
  const q = persistedAddition(edit)
  if (!q || q.id !== edit.quest || q.undo || q.backWanted || q.broke || q.help?.state === "asked"
    || q.questions?.some(x => x.state === "open") || !["posted", "planning", "working", "judging", "delivered"].includes(q.state)
    || !q.better || q.better.at(-1)?.notes?.[0] !== edit.id || q.better.at(-1)?.text !== edit.text
    || !q.wish || q.goal !== whole(q.wish, q.better)
    || explicitRefs(m.text).some(r => r.numbers.some(n => n !== q.n))) return
  return q
}

// A candidate is a lookup hint only. Validate the current records and role
// again before linking, even when the quest collection hasn't changed.
const hints = new WeakMap<Note, { revision: number; id?: string }>()
function identicalEdit(m: Note) {
  const revision = generation("quest")
  const cached = hints.get(m)
  if (cached?.revision === revision) return cached.id
  const matches = all("quest").flatMap(q => q.project !== m.project || q.by !== m.by ? [] :
    q.better?.filter(b => b.words === m.text && b.by === m.by && b.at > m.at) ?? [])
  const id = matches.length === 1 ? matches[0]!.notes?.[0] : undefined
  hints.set(m, { revision, id })
  return id
}

export function recoverIdentical(m: Note) {
  if (!m.coverage || m.coverage.items.length !== 1 || m.text !== m.coverage.items[0]?.quote
    || !m.by || get("message", m.id) !== m || m.note !== "open") return false
  const id = identicalEdit(m)
  const edit = id && get("message", id)
  const p = get("project", m.project)
  if (!p || !edit || edit.text !== m.text || (p.reading?.includes(m.id) && p.reading.length !== 1)) return false
  const q = verifiedMatch(p, m, edit)
  if (!q) return false
  // Invalidate any result already being read for this one message. applyStep
  // rejects a stale generation before applying even an unrelated command.
  save("message", { ...m, note: "done", state: undefined, missed: undefined, coverage: undefined,
    retrySeq: (m.retrySeq ?? 0) + 1, quest: q.id, became: { kind: "same", quest: q.id, why: "The same request is already on this quest." } })
  return true
}

// No model response can reach this path. Only the normal signed retry order
// may link non-identical messages after a person has checked both snapshots.
export function confirmOutcome(p: Project, m: Note, me: Me, c: Confirmation) {
  const actor = live(me.session)
  if (!actor || actor.id !== me.id || actor.owner !== me.owner || !mayRetryNote(actor, m)
    || m.note !== "open" || m.state !== "failed" || p.reading?.includes(m.id)) return false
  const edit = get("message", c.note)
  if (!edit || edit.text !== c.change || m.text !== c.request || c.key !== m.coverage?.items[0]?.key
    || !matches(m.text, c.subject, c.outcome) || !matches(edit.text, c.subject, c.outcome)) return false
  const q = verifiedMatch(p, m, edit)
  if (!q || q.id !== c.quest || q.n !== c.n) return false
  const why = actor.owner ? "The operator confirmed the later request on this quest." : "The author confirmed the later request on this quest."
  save("message", { ...m, note: "done", state: undefined, missed: undefined, retrySeq: (m.retrySeq ?? 0) + 1,
    coverage: undefined, quest: q.id, became: { kind: "same", quest: q.id, why } })
  releaseWishes(p.id, new Set([m.id]))
  return true
}
