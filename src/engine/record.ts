/** Every change of a quest is stored here, together with what happened and when. */
import { wakeEngine } from "../hear.ts"
import { clearFirstClaim } from "../servers.ts"
import { openWait } from "../status.ts"
import { all, get, save } from "../store.ts"
import type { Happened, Quest, StepKind } from "../types.ts"
import { type Kept, clean, fresh } from "./kept.ts"

export const EVENTS = 400

export type Event = Omit<Happened, "at"> & { planId?: string; noVerdictFor?: string }

export function planned(q: Quest, planId: string): Event[] {
  return q.events?.some(e => e.what === "planned" && "planId" in e && e.planId === planId)
    ? [] : [{ what: "planned", planId }]
}

export function happened(q: Quest | undefined, ...added: Event[]): Happened[] {
  const now = Date.now()
  const next = added.map(e => {
    const out: Happened & Event = { at: now, what: e.what }
    if (e.noVerdictFor) out.noVerdictFor = e.noVerdictFor
    if (e.planId) out.planId = e.planId
    if (e.n !== undefined) out.n = e.n
    if (e.decision) out.decision = { action: e.decision.action, actor: { ...e.decision.actor } }
    if (e.who) out.who = e.who
    if (e.server) out.server = e.server
    if (e.model) out.model = e.model
    if (e.cause) out.cause = e.cause
    if (e.repairSource) out.repairSource = e.repairSource
    if (e.step) out.step = e.step
    if (e.from) out.from = e.from
    if (e.direct) out.direct = true
    if (e.why) { const w = clean(e.why, e.step === "cut" ? e.why.length : 300); if (w) out.why = w }
    return out
  })
  return [...(q?.events ?? []), ...next].slice(-EVENTS)
}

/** Whatever clears or replaces `why` clears `wants` too, unless the new wait sets it; ending a wait clears `wait`. */
export function writeQuest(now: Kept, change: Partial<Kept>, ...events: Event[]): Kept {
  let next: Partial<Kept> = "why" in change && !("wants" in change) ? { wants: undefined, ...change } : change
  const endsWait = ("why" in change && !change.why)
    || change.anyway === true
    || (change.state !== undefined && ["asking", "push?", "going", "delivered", "stopped", "stuck", "paused"].includes(change.state))
    || events.some(e =>
      e.what === "on" || e.what === "stopped" || e.what === "delivered" || e.what === "stuck"
      || e.what === "paused" || e.what === "resumed" || e.what === "go" || e.what === "pushing",
    )
  if (endsWait && !("wait" in change)) next = { wait: undefined, ...next }
  const ending = next.state === "delivered" || next.state === "stopped"
  if (ending && now.projectFirst) next = { ...next, projectFirst: undefined }
  const merged: Partial<Kept> = ending && (now.first !== undefined || now.firstFor !== undefined || next.first !== undefined || next.firstFor !== undefined)
    ? { ...next, first: undefined, firstFor: undefined }
    : next
  const saved = save("quest", { ...now, ...merged, ...(now.small && merged.resuming && { resuming: undefined }), ...(events.length && { events: happened(now, ...events) }) } as Kept) as Kept
  if (ending) {
    if (now.first !== undefined) {
      for (const o of all("quest") as Kept[]) {
        if (o.id !== now.id && o.project === now.project && o.firstFor === now.n) {
          save("quest", { ...o, firstFor: undefined } as Kept)
        }
      }
      clearFirstClaim(now.id)
    } else if (now.firstFor !== undefined) {
      for (const o of all("quest") as Kept[]) {
        if (o.id !== now.id && o.project === now.project && o.n === now.firstFor && o.first?.with.includes(now.n)) {
          save("quest", { ...o, first: { ...o.first, with: o.first.with.filter(n => n !== now.n) } } as Kept)
        }
      }
    }
  }
  // Re-enter through the normal queue so admission, locks and owner decisions still apply.
  // A log line, load update or new wait reason alone must never start a polling loop.
  if (saved.state !== now.state || (saved.priority ?? "normal") !== (now.priority ?? "normal")
    // A short turn may already have finished before its thread was saved.
    // Observe it once now, then rely on normal end notifications and polling.
    || events.some(e => e.what === "done" || e.what === "leader" || e.what === "begun" || e.what === "judge")
    || (saved.state === "judging" && (saved.commit !== now.commit || saved.provedCommit !== now.provedCommit))) wakeEngine()
  return saved
}

/** A step only writes while the quest is as it found it: what a person did meanwhile stays. */
export function move(from: Quest, change: Partial<Kept>, ...events: Event[]): Kept | undefined {
  const now = fresh(from)
  if (now?.state !== from.state) return
  return writeQuest(now, change, ...events)
}

export function record(q: Quest, ...events: Event[]) {
  const now = fresh(q)
  if (now && events.length) save("quest", { ...now, events: happened(now, ...events) } as Kept)
}

/** Words of the owner that went to one agent only stand with the quest too. */
export function keepWords(id: string, text: string) {
  const q = get("quest", id) as Kept | undefined, last = q?.events?.at(-1), why = clean(text, 300)
  if (!q) return
  let words = q.words
  let wordsCut = q.wordsCut
  if (!q.words?.includes(text)) {
    const allWords = [...(q.words ?? []), text]
    const cut = Math.max(0, allWords.length - 30)
    words = cut > 0 ? allWords.slice(cut) : allWords
    if (cut > 0) wordsCut = (q.wordsCut ?? 0) + cut
  }
  if (words !== q.words || last?.what !== "added" || last.why !== why) writeQuest(q, { words, ...(wordsCut !== undefined && { wordsCut }) }, { what: "added", why })
}

/** Records a preparing step before git or agent startup, avoiding duplicates and leaving open waits untouched. */
export function stepEvent(q: Quest | string, step: StepKind, n?: number) {
  const now = typeof q === "string" ? get("quest", q) as Kept | undefined : fresh(q)
  if (!now || openWait(now).open) return
  const last = now.events?.at(-1)
  if (last?.what === "step" && last.step === step && last.n === n) return
  save("quest", { ...now, events: happened(now, { what: "step", step, ...(n !== undefined && { n }) }) } as Kept)
}

export function alreadyTaken(q: Quest, who: string) {
  for (const e of [...(q.events ?? [])].reverse()) {
    if (e.what === "stopped" || e.what === "large") return false
    if (e.what === "taken") return e.who === who
  }
  return false
}

export const closeWait = (q: Quest): Event[] => openWait(q).open ? [{ what: "on" }] : []

export function taskOpen(q: Quest, n: number) {
  for (const e of [...(q.events ?? [])].reverse()) {
    if (e.what === "stopped" || e.what === "resumed" || e.what === "large") return false
    if (e.n === n && (e.what === "begun" || e.what === "done" || e.what === "again" || (e.what === "lost" && e.who === "task"))) return e.what === "begun"
  }
  return false
}

export function judgeOpen(q: Quest, round: number) {
  for (const e of [...(q.events ?? [])].reverse()) {
    if (e.what === "stopped" || e.what === "resumed" || e.what === "large" || e.what === "added" || e.what === "passed" || e.what === "back" || ((e.what === "lost" || e.what === "again") && e.who === "judge")) return false
    if (e.what === "judge" && e.n === round) return true
  }
  return false
}

export const times = (q: Quest, what: Happened["what"]) => (q.events ?? []).filter(e => e.what === what).length
export const withThread = (q: Kept | undefined, thread?: string) => !thread || q?.threads?.includes(thread) ? q?.threads : [...(q?.threads ?? []), thread]
export function rememberThread(questId: string, thread?: string) {
  if (!thread) return
  const now = get("quest", questId) as Kept | undefined
  if (now && !now.threads?.includes(thread)) save("quest", { ...now, threads: [...(now.threads ?? []), thread] } as Kept)
}
