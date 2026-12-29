import { isOwnerNote } from "../decide.ts"
import { coverageReadiness } from "../engine/coverage-readiness.ts"
import { onlyOf } from "../member.ts"
import { clean } from "../quest-text.ts"
import { get, save } from "../store.ts"
import type { Message, Project, Quest } from "../types.ts"
import { preparedText } from "../view.ts"
import { recoverIdentical } from "./confirm-outcome.ts"
import { acceptedAddition, type OutcomeResult } from "./outcome-coverage.ts"
import { refinement } from "./refinement.ts"
import { close, ofMembers, otherGodNote, unassignedItem, type Answer, type Note } from "./shared.ts"

type Ledger = NonNullable<Message["coverage"]>
type Row = Ledger["items"][number]
type Batch = Map<string, Ledger>
export const QUEST_BATCH = 128
export const CLASSIFICATIONS = 512

export function ordinary(m: Note) {
  return m.note === "open" && !m.habit && !m.todo && !m.wake && !m.about && !m.questChat && !otherGodNote(m)
}

export function numbered(text: string) {
  const matches = [...text.matchAll(/^[ \t]*(?:[-*]\s*)?(?:(?:ticket|item|tarefa)\s*)?#?\d{1,6}(?:[.):–—-]\s*|\s+)\S/gimu)]
  return matches.map((m, i) => text.slice(m.index, matches[i + 1]?.index).trim())
}

function object(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === "object" && !Array.isArray(x)
}

export function actionOverflow(a: Answer) {
  const limits = { steer: 20, answer: 20, todo: 25, schedule: 10, save: 10, read: 12, tell: 4, routines: 5, remember: 5 }
  return Object.entries(limits).flatMap(([name, limit]) => {
    const values = a[name as keyof Answer]
    return Array.isArray(values) && values.length > limit
      ? [`${name} actions 1–${values.length} held (limit ${limit} per answer)`] : []
  })
}

// Write before post(). Even a crash between two posts must not let closeLinked
// conclude that the entire message has been handled.
export function checkpoint(notes: Note[], a: Answer, resolve: (id: unknown) => Note | undefined,
  started: number, errors: string[] = []): Batch {
  const batch: Batch = new Map()
  const raw: unknown = a.coverage
  const inventory = object(raw) ? raw : undefined
  const entries = Array.isArray(inventory?.items) ? inventory.items : []
  const proposals = Array.isArray(a.quests) ? a.quests : []
  const sources = notes.filter(ordinary)
  for (const m of sources) {
    const unavailable: string[] = []
    const sections = numbered(m.text)
    for (const [i, id] of (m.media ?? []).entries()) {
      const file = get("media", id)
      if (!file || file.project !== m.project || file.by !== m.by || file.ownerOnly && !m.ownerOnly || m.went?.some(w => w.media === id && w.way === "none")) {
        unavailable.push(`Attachment ${i + 1} unavailable`)
      } else {
        sections.push(...numbered(file.words || file.film?.words || preparedText(id) || ""))
      }
    }
    const refers = (x: unknown) => object(x) && resolve(x.note)?.id === m.id
    const proposed = new Set(proposals.filter(q => object(q) && (Array.isArray(q.notes)
      ? q.notes.some(id => resolve(id)?.id === m.id) : sources.length === 1)))
    const claims = Array.isArray(a.notes) && a.notes.some(x => resolve(x?.id)?.id === m.id && x?.became === "quest")
    // An attachment on a legacy correction belongs to the existing quest, and one that does not say which quest needs a question.
    // Keep its proposal available for applyRefinement to verify and settle, or to ask.
    if (m.media?.length && sections.length < 2 && m.text.length <= 8000 && isOwnerNote(m)
      && !m.coverage && raw === undefined && !errors.length && proposals.length <= QUEST_BATCH
      && ![...proposed].some(q => q.items !== undefined)
      && refinement(m.text, []).kind !== "new") continue
    const structured = sections.length > 1 || m.text.length > 8000 || !!m.media?.length
    const missing = !a.asks && !a.steer && !a.answer && !a.read && !a.save && !a.todo && !a.schedule && !a.routines
      && (sections.length > 1 || m.text.length > 8000 && !m.text.trimEnd().endsWith("?") || unavailable.length > 0)
    const expects = m.coverage || entries.some(x => !object(x) || !resolve(x.note) || refers(x)) || [...proposed].some(q => q.items !== undefined)
      || (raw !== undefined && (claims || proposed.size || inventory?.complete !== true || !entries.length && structured))
      || (structured && (claims || proposed.size || errors.length || missing))
      || proposals.length > QUEST_BATCH || errors.length && !inventory
    if (!expects) continue
    const remaining = new Set([...errors, ...unavailable])
    const rows = new Map<string, Row>(m.coverage?.items.map(i => [i.key, { ...i }]))
    const seen = new Set<string>()
    const unlisted = new Set<string>()
    if (!entries.length || inventory?.complete !== true) remaining.add("Source inventory incomplete")
    if (inventory?.remaining !== undefined) {
      if (!Array.isArray(inventory.remaining)) remaining.add("Unreadable remainder")
      else for (const x of inventory.remaining) unlisted.add(clean(x, typeof x === "string" ? x.length : 0) || "Unreadable remainder")
    }
    for (const [index, x] of entries.entries()) {
      if (!object(x) || !resolve(x.note)) {
        remaining.add(`Item ${index + 1} has no accessible source`)
        continue
      }
      if (!refers(x)) continue
      const key = clean(x.key, 256), quote = clean(x.quote, 20_000)
      const old = rows.get(key)
      if (!key || key !== x.key || !quote || seen.has(key) || (old && old.quote !== quote)) {
        remaining.add(`Invalid or conflicting item ${index + 1} (${key || "missing key"})`)
        continue
      }
      seen.add(key)
      if (!old) rows.set(key, { key, quote, state: "pending", reason: "No persisted quest" })
    }
    if (!rows.size) remaining.add("No valid inventory for this source")
    if (Array.isArray(a.notes) && a.notes.length > CLASSIFICATIONS) remaining.add(`Classifications beyond ${CLASSIFICATIONS} need review`)
    for (const [index, q] of proposals.entries()) {
      if (object(q) && !proposed.has(q) && sources.length > 1) continue
      if (!object(q) || !Array.isArray(q.items) || !q.items.length || !q.items.some(k => rows.has(k))) {
        remaining.add(`Proposal ${index + 1} lacks a matching item`)
      } else if (index >= QUEST_BATCH) {
        for (const k of q.items) {
          const row = rows.get(k)
          if (row && !row.questId) row.reason = "Proposal limit reached"
        }
      }
    }
    const items = [...rows.values()]
    for (const section of sections) {
      if (!items.some(i => section.includes(i.quote) || i.quote.includes(section))) {
        remaining.add(`Missing numbered entry — ${clean(section.split("\n")[0], 180)}`)
      }
    }
    // A repeated complete flag alone cannot resolve an explicitly named omission.
    for (const gap of m.coverage?.unlisted ?? []) {
      if (!items.some(i => i.key === gap || i.quote.includes(gap) || gap.includes(i.quote))) unlisted.add(gap)
    }
    for (const gap of unlisted) remaining.add(gap)
    // A truncated continuation cannot erase a previously named gap.
    for (const gap of m.coverage?.remaining ?? []) {
      if (inventory?.complete !== true || !entries.length) remaining.add(gap)
    }
    const ledger = { items, remaining: [...remaining], unlisted: [...unlisted], started }
    batch.set(m.id, ledger)
    save("message", { ...(get("message", m.id) ?? m), coverage: structuredClone(ledger) })
  }
  return batch
}

function persisted(project: string, row: Row) {
  if (row.state !== "created" && row.state !== "reused") return
  const q = row.questId && get("quest", row.questId)
  return q && q.project === project && q.state !== "stopped" ? q : undefined
}

// Save the link and clear the failed checkpoint together. Never edit the
// quest or repeat the addition while repairing a missing acknowledgement.
function closeAddition(m: Note, q: Quest, receipt?: OutcomeResult["addition"]) {
  save("message", { ...m, note: "done", state: undefined, coverage: undefined, quest: q.id,
    ...(receipt && !m.done && { done: { steers: [receipt] } }),
    became: { kind: "steer", quest: q.id } })
}

export function recoverAddition(m: Note) {
  const target = acceptedAddition(m)
  if (!target) return recoverIdentical(m)
  closeAddition(m, target)
  return true
}

export function reconcile(p: Project, batch: Batch, results: OutcomeResult[], closed: Set<string>, failure?: string) {
  if (!batch.size) return ""
  const created = new Map<string, Quest>(), reused = new Set<string>()
  const gaps: string[] = []
  const covered: string[] = []
  const notes: Note[] = []
  for (const [id, ledger] of batch) {
    const m = get("message", id)
    if (!m || m.project !== p.id || m.note !== "open" || m.coverage?.started !== ledger.started) continue
    notes.push(m)
    const linked = new Map<string, Quest>()
    let addition: OutcomeResult["addition"]
    if (failure) ledger.remaining.push(failure)
    const prefix = batch.size > 1 ? `Message ${notes.length} · ` : ""
    for (const row of ledger.items) {
      const r = results.find(x => x.key === row.key && x.note === id)
      if (r && !persisted(p.id, row)) {
        row.state = r.state
        row.questId = r.state === "created" || r.state === "reused" ? r.questId : undefined
        if (row.reason !== "Proposal limit reached" || r.state !== "pending") {
          row.reason = clean(r.reason, 500) || (r.state === "refused" ? "Refused" : row.reason || "No persisted quest")
        }
      }
      const q = persisted(p.id, row)
      if (q) {
        if (r?.addition && r.questId === q.id && ledger.items.length === 1) addition = r.addition
        linked.set(q.id, q)
        const status = q.state === "judging" ? "Angel review" : q.state
        const excerpt = (q.sourceItems?.length ?? 0) > 1 ? " · " + clean(row.quote, 120).replace(/\s+/g, " ") : ""
        covered.push(`${prefix}${row.key} → Q${q.n} · ${status}${excerpt}`)
        if (row.state === "created") created.set(q.id, q)
        else reused.add(q.id)
      } else {
        if (row.questId || row.state === "created" || row.state === "reused") {
          row.state = "pending"
          row.reason = "Quest unavailable"
          row.questId = undefined
        }
        gaps.push(`${prefix}${row.key} · ${clean(row.quote, 120)} — ${row.reason}`)
      }
    }
    gaps.push(...ledger.remaining.map(g => prefix + g))
    const [first, ...others] = linked.values()
    if (first && !ledger.remaining.length && ledger.items.every(i => !!i.questId)) {
      if (addition) closeAddition(m, first, addition)
      else {
        close(m, "quest", first, undefined, undefined, others)
        save("message", { ...get("message", id)!, coverage: undefined })
      }
      closed.add(id)
    } else {
      save("message", { ...m, coverage: ledger })
      closed.delete(id)
    }
  }
  for (const id of created.keys()) reused.delete(id)
  const ready = [...created.values()].filter(q => coverageReadiness(q) === "ready").length
  const lines = [`Created ${created.size} ${created.size === 1 ? "quest" : "quests"} · ${ready} ready · ${created.size - ready} waiting · ${reused.size} reused.`]
  lines.push(`Linked ${covered.length} ${covered.length === 1 ? "outcome" : "outcomes"}.`, ...covered)
  if (notes.length === 1 && gaps.length === 1 && unassignedItem(get("message", notes[0]!.id)!)) {
    return "The request is saved. I’m checking for a verified quest link."
  }
  if (gaps.length) lines.push(`Unresolved (${gaps.length}). The source stays open. Use Try again if automatic retries stop.`, ...gaps)
  else lines.push("No unresolved items.")
  const text = lines.join("\n")
  return ofMembers(notes) ? onlyOf(p, text) : text
}

export function replyParts(text: string) {
  const parts: string[] = []
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + 8000, text.length)
    if (end < text.length) {
      const line = text.lastIndexOf("\n", end - 1)
      if (line > start) end = line + 1
      else if (/[\uD800-\uDBFF]/.test(text[end - 1]!)) end--
    }
    parts.push(text.slice(start, end))
    start = end
  }
  return parts
}
