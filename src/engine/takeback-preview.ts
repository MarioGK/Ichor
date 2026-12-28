import { createHash } from "node:crypto"
import { all, get } from "../store.ts"
import type { Project, Undo } from "../types.ts"
import { lookUndo } from "../undo.ts"
import { foundTrain, liveMates, madeOf, ownTip } from "../undo-train.ts"
import { fresh, type Kept } from "./kept.ts"
import { laterThan, undoTarget } from "./undo.ts"
import { staging } from "./plan-release.ts"

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
export const reviewedRevision = (revision: string, result: unknown) => digest([revision, result])
const evidence = (q: Kept) => ({
  n: q.n, title: q.title, built: q.built, base: q.base, tip: q.tip ?? q.passed, commit: q.commit,
})

/** Simulate older shared deliveries without backfilling any quest. Include even work beyond the displayed list. */
export function inputs(p: Project, q: Kept) {
  const project = (all("quest") as Kept[]).filter(o => o.project === q.project).sort((a, b) => a.n - b.n)
  const recovered = foundTrain(q, project)
  const quests = project.map(o => recovered.has(o.n) ? { ...o, train: recovered.get(o.n) } : o)
  const now = quests.find(o => o.id === q.id)!
  const mates = liveMates(now, quests)
  const later = laterThan(now).filter(o => !mates.some(m => m.n === o.n))
  const keep = quests.filter(o => mates.some(m => m.n === o.n)).map(o => {
    const own = ownTip(o)
    return { ...evidence(o), tip: own ?? o.tip ?? o.passed ?? o.commit, joined: !own }
  })
  const target = { ...undoTarget(now), built: now.built, delivered: now.state === "delivered" }
  const made = madeOf(now, quests)
  // A dependency declared while still waiting can invalidate a review before it has begun changing files.
  const pending = quests.filter(o => o.state !== "stopped" && o.after?.includes(now.n)).map(o => o.id)
  const revision = digest([p.id, p.url, p.branch, p.live, now.id, now.at, now.goal, now.train, target, later, keep, made, pending])
  return { target, later, keep, mates: now.train ? mates : undefined, made, revision }
}

export async function inspectUndo(p: Project, snapshot: ReturnType<typeof inputs>) {
  const r = await lookUndo(p, snapshot.target, snapshot.later, snapshot.keep, true)
  if ("found" in r && snapshot.mates) r.found.with = snapshot.mates
  return r
}

function eligible(q: Kept, owner: string) {
  const p = get("project", q.project)
  if (get("user", owner)?.role !== "owner" || !p || p.archived || fresh(q) !== q || staging(q)
    || q.state !== "delivered" || q.report || !q.commit || (q.undo && q.undo.state !== "asks")) return
  return p
}

type Ticket = { owner: string; project: string; quest: string; action: string; expires: number; revision: string; result: string }
const tickets = new Map<string, Ticket>()
const stale = "The preview has changed or expired. Open Take it back again."

async function review(q: Kept, owner: string) {
  const p = eligible(q, owner)
  if (!p) return
  const snapshot = inputs(p, q)
  const r = await inspectUndo(p, snapshot)
  const current = eligible(q, owner)
  if (!current || snapshot.revision !== inputs(current, q).revision) return
  const undo: Undo = { state: "asks", at: Date.now() }
  if (!("found" in r)) {
    undo.why = "taken" in r ? "This quest was already taken back." : "Ichor could not read the changes just now."
    return { undo }
  }
  undo.found = r.found
  if (snapshot.made) undo.made = snapshot.made
  const action = r.found.can === "yes" ? r.from && r.tip && "yes" : snapshot.mates && !snapshot.made && "quest"
  if (!action || !r.found.main) return { undo }
  const ticket: Ticket = { owner, project: p.id, quest: q.id, action, expires: undo.at + 5 * 60_000,
    revision: snapshot.revision, result: reviewedRevision(snapshot.revision, r) }
  return { undo, ticket }
}

export async function previewBack(q: Kept, owner: string) {
  const reviewed = await review(q, owner)
  if (!reviewed) return
  const { undo, ticket } = reviewed
  if (!ticket) return { undo }
  for (const [key, item] of tickets) if (item.expires <= Date.now()) tickets.delete(key)
  if (tickets.size >= 256) tickets.delete(tickets.keys().next().value!)
  const token = crypto.randomUUID()
  tickets.set(token, ticket)
  return { undo, token }
}

/** Claim before waiting. The caller commits synchronously after checking the current quest again. */
export async function confirmBack(q: Kept, owner: string, action: string, token: string) {
  const ticket = tickets.get(token)
  if (!ticket || ticket.owner !== owner || ticket.quest !== q.id || ticket.project !== q.project ||
    ticket.action !== action || ticket.expires <= Date.now()) throw new Error(stale)
  tickets.delete(token)
  const reviewed = await review(q, owner)
  const next = reviewed?.ticket
  if (!reviewed || !next || next.action !== action || ticket.expires <= Date.now() ||
    next.revision !== ticket.revision || next.result !== ticket.result) throw new Error(stale)
  return { ...reviewed.undo, revision: ticket.result }
}
