import { isOwnerNote } from "../decide.ts"
import { ownerOnlyMessage } from "../member.ts"
import { projectOwnerAuthor } from "../note-author.ts"
import { hide } from "../secret.ts"
import { all, get } from "../store.ts"
import type { Project, TurnDone } from "../types.ts"
import { preparedText } from "../view.ts"
import { explicitRefs } from "./refinement.ts"
import { guest, otherGodNote, type Note } from "./shared.ts"

export type OutcomeResult = {
  key: string
  note: string
  label: string
  state: "created" | "reused" | "pending" | "refused"
  questId?: string
  reason?: string
  addition?: NonNullable<TurnDone["steers"]>[number]
}

export type Evidence = {
  result: OutcomeResult
  source: Note
  quote: string
  media: string[]
  group: string
  delivery: string
  approval: string
  document: string
  text: string
  start: number
}

const str = (x: unknown) => typeof x === "string" ? x.trim() : ""
const record = (x: unknown): Record<string, unknown> =>
  x && typeof x === "object" && !Array.isArray(x) ? x as Record<string, unknown> : {}

export function disposition(rows: OutcomeResult[], state: OutcomeResult["state"], reason?: string, questId?: string) {
  for (const row of rows) {
    row.state = state
    row.reason = reason
    row.questId = questId
  }
}

export function authorizedOutcomeSource(workspace: Project | undefined, m: Note) {
  if (!workspace || workspace.archived || m.project !== workspace.id || m.from !== "you"
    || m.habit || m.todo || m.other || m.wake || m.hops || otherGodNote(m)
    || !(isOwnerNote(m) || (guest(m) && workspace.members?.includes(m.by!)))) return
  const saved = get("message", m.id)
  return saved?.project === workspace.id && saved.by === m.by && saved.text === m.text && saved.retrySeq === m.retrySeq ? saved : undefined
}

// A direct request must still belong to the same current Owner.
function directSource(m: Note) {
  const workspace = get("project", m.project)
  const saved: Note | undefined = authorizedOutcomeSource(workspace, m)
  if (!workspace || !saved || !saved.by || !get("user", saved.by)
    || !(isOwnerNote(saved) || projectOwnerAuthor(workspace.id, [saved]))
    || saved.inferredSender || saved.questChat || saved.about
    || saved.re || saved.projectAnswerTo || saved.conversationAnswer || saved.cites?.length || saved.media?.length
    || saved.soundFailed || saved.soundUnknown || saved.transcriptFailedAtRetry !== undefined
    || ownerOnlyMessage(saved) || saved.text.includes("(hidden)") || hide(saved.text) !== saved.text
    || saved.at < (workspace.fresh?.at(-1)?.at ?? 0)) return
  return saved
}

export function pendingOutcome(m: Note, evidence?: Evidence) {
  const saved = directSource(m)
  if (!saved || saved.note !== "open" || saved.quest || saved.became) return
  const ledger = saved.coverage, row = ledger?.items[0]
  if (!ledger || !row || ledger.items.length !== 1 || ledger.remaining.length || ledger.unlisted?.length
    || row.state !== "pending" || row.questId !== undefined
    || (row.reason !== "No persisted quest" && row.reason !== "No quest proposed")) return
  // On restart, run the original source checks again (including ambiguity,
  // negation and word boundaries). The checkpoint alone grants no authority.
  const source = evidence ?? inventory(m.project, [saved], id => id === m.id ? saved : undefined,
    { items: [{ key: row.key, quote: row.quote, note: m.id }] }).available.get(row.key)
  if (!source || source.source.id !== m.id || source.quote !== row.quote || source.result.key !== row.key
    || source.result.state !== "pending" || source.result.reason !== "No quest proposed") return
  return row
}

// Turn guards can be copied to every open note. Only the exact source of a
// saved addition can claim its receipt, never a matching key or similar words.
export function persistedAddition(m: Note, done = m.done) {
  const steers = done?.steers?.filter(s => s.notes.includes(m.id))
  const steer = steers?.[0]
  if (!steer || steers?.length !== 1 || steer.do !== "add" || steer.notes.length !== 1
    || !steer.questId || steer.resultId !== steer.questId || steer.text !== m.text
    || done?.quests?.some(q => q.notes.includes(m.id)) || done?.answers?.some(a => a.note === m.id)) return
  const saved = directSource(m)
  const q = get("quest", steer.questId)
  if (!saved || !q || q.project !== saved.project || q.n !== steer.quest || q.by !== saved.by || q.state === "stopped"
    || q.joined || !q.words?.includes(saved.text) || explicitRefs(saved.text).some(r => r.numbers.some(n => n !== q.n))) return
  const changes = q.better?.filter(b => b.notes?.includes(m.id))
  const change = changes?.[0]
  if (!change || changes?.length !== 1 || change.notes?.length !== 1 || change.by !== saved.by
    || change.from || change.words !== saved.text || !(change.at >= Math.max(q.at, saved.at))) return
  if (all("quest").some(other => other.project === q.project && other.id !== q.id && (other.n === q.n
    || other.notes?.includes(m.id) || other.better?.some(b => b.notes?.includes(m.id))
    || other.sourceItems?.some(item => item.note === m.id)))) return
  return q
}

export function acceptedAddition(m: Note, done = m.done, evidence?: Evidence) {
  const q = persistedAddition(m, done)
  return q && pendingOutcome(m, evidence) ? q : undefined
}

export function linkAddition(m: Note, done: TurnDone, available: Map<string, Evidence>) {
  const items = [...available.values()].filter(e => e.source === m)
  if (items.length !== 1) return
  const item = items[0]!
  const q = acceptedAddition(m, done, item)
  if (!q) return
  disposition([item.result], "reused", undefined, q.id)
  item.result.addition = done.steers!.find(s => s.notes.includes(m.id))
}

// A single outcome cannot route to two different edits. A retry can also
// arrive between the quest write and the guard write. In that case hold it,
// even if the proposed title and goal have changed beyond recognition.
export function reserveAddition(m: Note, done: TurnDone, available: Map<string, Evidence>, targets: number[]) {
  if (new Set(targets).size > 1 && get("message", m.id)?.coverage?.items.length === 1) {
    disposition([...available.values()].filter(e => e.source === m).map(e => e.result),
      "refused", "Choose one quest for this change")
    return true
  }
  if (m.coverage?.items.length !== 1) return false
  if (!done.steers?.some(s => s.do === "add" && s.notes.includes(m.id))
    && !all("quest").some(q => q.project === m.project && q.better?.some(b => b.notes?.includes(m.id)))) return false
  linkAddition(m, done, available)
  return true
}

// A tag is resolved by the caller against the original turn, before any notes were consumed.
export function inventory(project: string, notes: Note[], noteOf: (id: unknown) => Note | undefined, raw: unknown) {
  const data = record(raw)
  const results: OutcomeResult[] = []
  const available = new Map<string, Evidence>()
  const seen = new Map<string, OutcomeResult>()
  const texts = new Map<string, string>()
  const workspace = get("project", project)
  const single = notes.length === 1 ? notes[0]!.id : ""
  const items: unknown[] = Array.isArray(data.items) ? data.items : []
  for (const [i, value] of items.entries()) {
    const item = record(value)
    const m = noteOf(item.note)
    const key = str(item.key), quote = str(item.quote)
    const row: OutcomeResult = {
      key: hide(key) || `item-${i + 1}`, note: m?.id ?? "", label: hide(quote || key) || `Item ${i + 1}`,
      state: "refused", reason: "Invalid source or outcome key",
    }
    results.push(row)
    if (!key || key !== row.key || key.length > 256) continue
    const duplicate = seen.get(key)
    if (duplicate) {
      disposition([duplicate, row], "refused", "Ambiguous outcome key")
      available.delete(key)
      continue
    }
    seen.set(key, row)
    if (!m || !notes.includes(m)) continue
    const saved = authorizedOutcomeSource(workspace, m)
    if (!saved) continue

    row.reason = "Unverified attachment"
    const ids: unknown[] = item.media === undefined ? [] : Array.isArray(item.media) ? item.media : [item.media]
    const media = [...new Set(ids.map(str))]
    const sources = new Map<string, string>()
    if (!media.every(id => {
      const file = id ? get("media", id) : undefined
      if (!file || !saved.media?.includes(id) || file.project !== project || file.by !== m.by || (file.ownerOnly && !m.ownerOnly)) return false
      if (!texts.has(id)) texts.set(id, hide(file.words || file.film?.words || preparedText(id) || ""))
      sources.set(id, texts.get(id)!)
      return true
    })) continue
    // A supplied transcript can also appear verbatim in the message.
    if (![...sources.values()].some(text => text.includes(quote))) sources.set("", m.text)
    row.reason = "Missing or ambiguous source quote"
    if (!quote || !/\p{L}/u.test(quote) || hide(quote) !== quote || /^(?:do not|don['’]t|never|n[ãa]o)\s/iu.test(quote)) continue
    const hits = [...sources].filter(([, text]) => text.includes(quote))
    if (hits.length !== 1) continue
    const [document, text] = hits[0]!
    const start = text.indexOf(quote)
    if (text.lastIndexOf(quote) !== start) continue
    // A fragment cut out of a word or a negative instruction is not a new wish.
    const prefix = text.slice(0, start)
    if (/\p{L}$/u.test(prefix) && /^\p{L}/u.test(quote)
      || /\p{L}$/u.test(quote) && /^\p{L}/u.test(text.slice(start + quote.length))
      || /\b(?:do not|don['’]t|never|n[ãa]o)\s+(?:[\p{L}-]+\s+){0,3}$/iu.test(prefix)) continue
    disposition([row], "pending", "No quest proposed")
    available.set(key, { result: row, source: m, quote, media, group: hide(str(item.group)),
      delivery: str(item.delivery), approval: str(item.approval) || "none", document, text, start })
  }

  const remaining = Array.isArray(data.remaining) ? data.remaining : data.remaining ? [data.remaining] : []
  for (const value of remaining) {
    const item = record(value)
    const key = str(item.key) || str(value)
    if (seen.has(key)) continue
    const label = str(item.label) || str(item.quote) || key || "Unidentified remaining item"
    results.push({ key: hide(key) || `remaining-${results.length + 1}`, note: noteOf(item.note)?.id ?? single,
      label: hide(label), state: "pending", reason: "Remaining request" })
  }
  if (raw !== undefined && (!Array.isArray(data.items) || data.complete === false && !remaining.length)) {
    results.push({ key: "incomplete", note: single, label: "Unfinished request inventory", state: "pending", reason: "Incomplete coverage" })
  }
  return { results, available }
}

export function overlaps(a: Evidence, b: Evidence) {
  if (a.source.id !== b.source.id) return false
  if (a.document !== b.document) return a.quote === b.quote
  const [first, last] = a.start < b.start ? [a, b] : [b, a]
  const end = first.start + first.quote.length
  if (end > last.start) return true
  // Do not carve a single noun phrase into several independent commissions.
  const between = first.text.slice(end, last.start)
  return !/[.,;:!?\n/&+]|\b(?:and|also|plus|e|também|mais)\b/iu.test(between)
    && !/[.,;:!?]$/.test(first.quote) && !/^(?:and|also|plus|e|também|mais)\s/iu.test(last.quote)
}

// Old replies lack item keys. Match a distinct clause, never the number of punctuation marks.
export function legacyExcerpt(m: Note, title: string, goal: string) {
  const clauses = m.text.split(/(?:\s+(?:and|plus|also|e|também)\s+|[;\n]+|,\s+|[.!?]\s+)/i).map(s => s.trim()).filter(Boolean)
  if (clauses.length < 2) return
  const words = (s: string) => new Set(s.toLowerCase().match(/[\p{L}\p{N}]+/gu))
  const tokens = words(title + " " + goal)
  const hits = clauses.map(text => ({ text, tokens: words(text) }))
  const matches = hits.filter(hit => [...hit.tokens].some(token => tokens.has(token)
    && (token.length >= 3 || /^\d+$/.test(token)) && !/^(add|the|and|build|make|for|with|then|this|that|para|uma)$/.test(token)
    && !hits.some(other => other !== hit && other.tokens.has(token))))
  if (matches.length === 1 && !/^(?:do not|don['’]t|never|n[ãa]o)\b/i.test(matches[0]!.text)) return matches[0]!.text
}
