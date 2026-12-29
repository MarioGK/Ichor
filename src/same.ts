/**
 * One wish, one quest. What the God is told about the quests near to a message, the guard that holds back a second quest for the
 * same wish once, and how a quest gets better by new words instead of getting a twin.
 */
import type { QuestDecision } from "./quest-decision.ts"
import { joinedAddition } from "./engine/retry-preview.ts"
import { happened } from "./engine/record.ts"
import { planNeeds } from "./engine/plan-release.ts"
import type { Kept } from "./engine/kept.ts"
import { requesterRoutes } from "./engine/requesters.ts"
import { nextCampaign } from "./additions.ts"
import { overAt } from "./clock.ts"
import { buildsOnNumbers } from "./first.ts"
import { whole } from "./quest-text.ts"
import { deliveryLabel, deliveryOutcome } from "./live-proof.ts"
import { canCopyQuest, publicQuest, safeQuestTitle } from "./member.ts"
import { DOUBLE, doubleOf, nearest } from "./near.ts"
import { PartyInputError } from "./party-input.ts"
import { add, clean, post, tasksOf } from "./quests.ts"
import { hide } from "./secret.ts"
import { eta, line, say, usual } from "./status.ts"
import { all, get, newId, save } from "./store.ts"
import type { Held, Project, Quest, RunTurn, Task } from "./types.ts"

const MINUTE = 60_000, WEEK = 7 * 24 * 60 * MINUTE
/** A quest has 60 minutes. After this long there is no room for one more part, the Angel and going live. */
const FULL_MS = 40 * MINUTE
const NEAR = 6

/** open: it can still take something. late: it is nearly live. live, stopped: it is over. */
export type Stage = "open" | "late" | "live" | "stopped"
export function stage(q: Quest, tasks: readonly Task[] = tasksOf(q), now = Date.now()): Stage {
  const state = q.state === "paused" ? q.before ?? "working" : q.state
  if (state === "delivered") return "live"
  if (state === "stopped") return "stopped"
  if (state === "judging" || state === "pushing" || state === "going") return "late"
  const began = (q as Quest & { began?: number }).began
  // With every part begun and most of its time gone, a new part would make it late. A part that still waits can take it in.
  if (state === "working" && began && now - began > FULL_MS && tasks.length && !tasks.some(t => t.state === "waiting")) return "late"
  return "open"
}

export const underReview = (q: Quest) => (q.state === "paused" ? q.before : q.state) === "judging"

/** Review can reopen for a refinement. Joining still uses the stricter stage(). */
export function refinementStage(q: Quest, tasks: readonly Task[] = tasksOf(q), now = Date.now()): Stage {
  return underReview(q) ? "open" : stage(q, tasks, now)
}

const inPlace = (p: Project) => all("quest").filter(q => q.project === p.id)
const name = (id?: string) => id ? get("user", id)?.name ?? (get("project", id) ? `the God of ${get("project", id)!.name}` : "") : "the owner"
const short = (text: string, most: number) => { const s = text.replace(/\s+/g, " ").trim(); return s.length > most ? `${s.slice(0, most - 1).trimEnd()}…` : s }
const SAYS: Record<Stage, string> = { open: "open, still takes more", late: "nearly live, too late to change: a new quest builds on it", live: "LIVE", stopped: "STOPPED, nobody does it" }

/** The quests of this God that a message may be about: number, title, what it wants, and how far it is. */
export function nearLines(p: Project, notes: readonly { text: string; by?: string; re?: { quest?: string }; about?: string }[], now = Date.now()): string[] {
  const there = inPlace(p).filter(q => q.state !== "delivered" && q.state !== "stopped" || now - (overAt(q) ?? q.at) < WEEK)
  if (!there.length) return []
  const found = new Map<string, Quest>()
  const take = (q?: Quest) => { if (q && found.size < NEAR + 4) found.set(q.id, q) }
  for (const m of notes) {
    if (m.re?.quest) take(there.find(q => q.id === m.re!.quest))
    if (m.about) take(there.find(q => q.id === m.about))
    for (const x of nearest(m.text, there, NEAR)) take(x.q)
    // A long message can hold several wishes, so each stretch of it is looked at alone.
    const words = m.text.slice(0, 6_000).split(/\s+/)
    if (words.length > 14) for (let i = 0; i < words.length && i < 600; i += 8) for (const x of nearest(words.slice(i, i + 12).join(" "), there, 1, 0.3)) take(x.q)
  }
  const member = notes.some(m => m.by && get("user", m.by)?.role === "guest")
  const titles = new Map(there.map(q => [q.n, member ? safeQuestTitle(q) : q.title]))
  const u = [...found.values()].some(q => q.state !== "delivered" && q.state !== "stopped")
    ? usual(inPlace(p), all("task"), p.id, { live: !!p.live })
    : undefined
  return [...found.values()].map(q => {
    const viewQ = member ? publicQuest(q) : q
    const tasks = tasksOf(q), at = refinementStage(q, tasks, now)
    const wants = viewQ.better?.length ? `${viewQ.better.at(-1)!.text} ${viewQ.wish ?? viewQ.goal}` : viewQ.goal
    const doing = at === "open" || at === "late" ? ` Now: ${line(say(viewQ, tasks, { ask: p.push === "ask", live: !!p.live, title: n => titles.get(n) }))}` : ""
    const whose = member && (!q.by || get("user", q.by)?.role === "owner") && at === "open" ? " Wished by the owner: when a member wants the opposite, change nothing and ask the owner (asks:true)." : ""
    const est = u && eta(q, tasks, u, { now, live: !!p.live, archived: !!p.archived })
    const when = est?.known ? ` ${est.text}.` : ""
    const label = at === "live" ? deliveryLabel(viewQ, p.live).toUpperCase() : SAYS[at]
    return `${q.n}. ${viewQ.title} [${label}] wants: ${short(wants, at === "open" ? 420 : 260)}${doing}${when}${whose}`
  })
}

/** An open quest that a new one would double. Those cut from the same message on purpose do not count. */
export function twin(p: Project, x: { title: string; goal: string; words?: string[]; notes?: string[] }, except: ReadonlySet<number> = new Set()) {
  const own = new Set(x.notes)
  const there = inPlace(p).filter(q => !except.has(q.n) && !q.notes?.some(n => own.has(n)) && stage(q) !== "live" && stage(q) !== "stopped")
  return doubleOf(x, there, DOUBLE)?.q
}

/** A new quest for something that is live or was stopped names the old one, also when the God left that out. */
export function naming(p: Project, x: { title: string; goal: string; words?: string[] }, said?: number): string {
  if (/\bquests? #?\d+|#\d+/i.test(`${x.title}\n${x.goal}`)) return x.goal
  const there = inPlace(p), over = there.filter(q => q.state === "delivered" || q.state === "stopped")
  const old = there.find(q => q.n === said) ?? doubleOf(x, over, DOUBLE)?.q ?? nearest(`${x.title} ${(x.words ?? []).join(" ").slice(0, 400)}`, over, 1).find(n => n.title > 0.9)?.q
  return old ? `${x.goal}\n\nNear: quest ${old.n}${canCopyQuest(old) ? ` ("${old.title}")` : ""}, which ${old.state === "delivered" ? deliveryOutcome(old, p.live) : old.state === "stopped" ? "was stopped" : "is open"}.` : x.goal
}

// --- Improving ---

/** Ensures a campaign on `base` when active (or continues its existing one) and returns the campaign entry for the next quest. */
export function joinCampaign(p: Project, base: Quest): Quest["campaign"] | undefined {
  const cur = get("quest", base.id) ?? base
  const res = nextCampaign({ ...cur, title: safeQuestTitle(cur) }, all("quest").filter(o => o.project === p.id), newId)
  if (!res) return undefined
  if (res.baseCampaign) save("quest", { ...cur, campaign: res.baseCampaign })
  return res.next
}

/**
 * Puts new words into a quest: the goal says first what is different now, so that Leader, builders and Angel read one wish, and
 * the old goal stays as it was. Gives back the quest that has the words, a new one when this one takes nothing more.
 */
export function improve(q: Quest, x: { decision?: import("./quest-decision.ts").QuestDecision; text: string; change?: string; media?: string[]; by?: string; from?: string; note?: boolean; notes?: string[]; privateSource?: boolean }): Quest {
  const now = get("quest", q.id) ?? q, p = get("project", now.project)
  const at = refinementStage(now)
  const explicitChange = clean(x.change, 1_500)
  const newMedia = x.media?.some(id => !now.media?.includes(id))
  if (!p || (!x.text.trim() && !newMedia)) return now
  if (!x.text.trim()) x = { ...x, text: "See the attached files." }
  const change = explicitChange || clean(x.text, 1_500)
  if (at !== "open") {
    // Quest Chat and timeout recovery can bypass the numbered request resolver.
    // Reuse only an unambiguous linked request from this writer with the same files.
    if (x.notes?.length && x.by) {
      const prior = inPlace(p).filter(other => other.n > now.n && other.state !== "stopped" && other.by === x.by
        && other.words?.[0] === x.text && (other.media?.length ?? 0) === (x.media?.length ?? 0)
        && !x.media?.some(id => !other.media?.includes(id))
        && buildsOnNumbers(other).includes(now.n))
      if (prior.length === 1) return prior[0]!
    }
    const how = at === "late" ? "is nearly live" : at === "live" ? deliveryOutcome(now, p.live) : "was stopped"
    const copy = canCopyQuest(now)
    const title = copy ? (at === "late" ? `${now.title}: the next step` : now.title) : "Follow-up quest"
    const reference = copy ? `quest ${now.n} ("${now.title}")` : `quest ${now.n}`
    const instruction = x.privateSource && explicitChange && explicitChange !== clean(x.text, 1_500) ? "Public instruction" : "What is wanted now"
    const goal = `Builds on ${reference}, which ${how}.` + (change ? ` ${instruction}:\n${change}` : "")
    const campaign = joinCampaign(p, now)
    return post(p, { title, goal, words: [x.text], media: x.media, by: x.by ?? now.by, ...(x.notes?.length && { notes: x.notes }), ...(campaign && { campaign }) })
  }
  if (!newMedia && now.better?.some(b => b.words === hide(x.text).trim().slice(0, 20_000))) return now
  const joinedFrom = x.from ? [...new Set([...(now.joinedFrom ?? []), x.from])] : now.joinedFrom
  const privateNotes = x.privateSource && x.notes?.length ? [...new Set([...(now.notes ?? []), ...x.notes])] : now.notes
  const wish = now.wish ?? now.goal
  const better = [...(now.better ?? []), { at: Date.now(), text: change, words: hide(x.text).trim().slice(0, 20_000), ...(x.by && { by: x.by }), ...(x.from && { from: x.from }), ...(x.notes?.length && { notes: x.notes }) }].slice(-20)
  // A stored source note must never look settled before add has recorded the work.
  const refinement = { wish, better, goal: whole(wish, better), joinedFrom, notes: privateNotes }
  return add(now, x.text, x.media, { refinement, decision: x.decision, by: x.by, change, ...((x.from || x.note) && { note: true }) })
}

/** A rejected attachment is a reply to the author, never a successful steering action. */
export function tryImprove(q: Quest, x: Parameters<typeof improve>[1]): Quest | string {
  try { return improve(q, x) }
  catch (error) {
    if (error instanceof PartyInputError) return error.message
    throw error
  }
}

/** Somebody else wants the same: they hear it too when it is live. */
export function alsoFor(q: Quest, by: string | undefined, note?: string) {
  const now = get("quest", q.id) as Kept | undefined
  if (!now || !by) return
  const also = by === now.by || now.also?.includes(by) ? now.also : [...(now.also ?? []), by]
  const notes = note ? [...(now.notes ?? []), note] : now.notes
  save("quest", { ...now, also, ...requesterRoutes(now.project, notes, now.requesterHops) })
}

// --- Two quests that want the same ---

/** Puts everything of `from` into `into`. `from` ends as joined, not as failed, and `apart` takes it out again. */
export function joinInto(from: Quest, into: Quest, stop: (q: Quest) => void, decision?: QuestDecision): boolean {
  if (decision && (get("quest", from.id) !== from || get("quest", into.id) !== into)) return false
  if (from.id === into.id || from.project !== into.project || stage(from) !== "open" || stage(into) !== "open") return false
  if ((from as Kept).planHold || (into as Kept).planHold || planNeeds(from)) return false
  const name = canCopyQuest(from) ? `Quest ${from.n} ("${from.title}")` : `Quest ${from.n}`
  const joinedGoal = (goal: string) => `${name} is now part of this one. It wants:\n${goal}`
  const change = joinedGoal(short(from.goal, 6_000))
  improve(into, { text: (from.words?.length ? from.words : [from.goal]).join("\n\n"), change, media: from.media, by: from.by, from: from.id })
  // Keep the full goal for the owner and the agents.
  const now = get("quest", into.id)!, better = now.better!.map(b => b.from === from.id ? { ...b, text: joinedGoal(from.goal) } : b)
  save("quest", { ...now, better, goal: whole(now.wish!, better) })
  stop(from)
  const joined = get("quest", from.id)!
  save("quest", { ...joined, joined: into.n, why: `Joined with quest ${into.n}.`,
    ...(decision && { events: happened(joined, { what: "decision", decision }) }) })
  return true
}
export function apart(from: Quest) {
  if (from.joined === undefined) return
  const into = all("quest").find(q => q.project === from.project && q.n === from.joined)
  if (into) {
    const mine = joinedAddition(from, into)
    const joinedFrom = [...new Set([...(into.joinedFrom ?? []), from.id])]
    if (mine) {
      const better = into.better!.filter(b => b !== mine)
      save("quest", { ...into, better, goal: whole(into.wish ?? into.goal, better), words: into.words?.filter(w => w !== mine.words), joinedFrom })
    } else if (!into.joinedFrom?.includes(from.id)) {
      save("quest", { ...into, joinedFrom })
    }
  }
  save("quest", { ...get("quest", from.id)!, joined: undefined })
}

// --- What Ichor held back ---

/** A held goal combines its source notes. Never replay it after any source was settled or withdrawn. */
export function pendingHeld(p: Project, turn: RunTurn, h: Held): boolean {
  return h.notes.length > 0 && h.notes.every(id => {
    const m = get("message", id)
    return turn.notes.includes(id) && m?.project === p.id && m.note === "open"
      && !turn.done.quests?.some(q => q.notes.includes(id))
      && !turn.done.steers?.some(q => q.notes.includes(id))
      && !turn.done.answers?.some(a => a.note === id)
      && !all("quest").some(q => q.project === p.id && q.notes?.includes(id))
  })
}

export const postNear = (p: Project, h: Held, why = "") => {
  const near = all("quest").find(q => q.project === p.id && q.n === h.near)
  const named = !near || new RegExp(`(?<!\\d)${h.near}(?!\\d)`).test(h.goal)
  const chain = h.chain ? get("quest", h.chain) : undefined
  const campaign = chain && chain.project === p.id ? joinCampaign(p, chain) : undefined
  return post(p, { priority: h.priority, priorityReason: h.priorityReason, title: h.title, goal: named && !why ? h.goal : `${h.goal}\n\nNear to quest ${h.near}${near && canCopyQuest(near) ? ` ("${near.title}")` : ""}, and something else${why ? `: ${why}` : ""}. Leave to that quest what it does.`, words: h.words, media: h.media, by: h.by, hero: h.hero, notes: h.notes, sourceItems: h.sourceItems, ...(h.small && { small: true }), ...(h.wished !== undefined && { wished: h.wished }), ...(campaign && { campaign }) })
}
