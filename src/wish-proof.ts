/** Read-only Proof view. Task checks and delivery decisions still use provenRows directly. */
import { provenRows, type Row } from "./proven.ts"
import type { Proof, Quest } from "./types.ts"

type Span = { start: number; end: number }
type Link = Span & { proofs: string[] }
type Asked = NonNullable<Quest["asked"]>[number] & { promises?: Link[] }

const substantive = (s: string) => /[\p{L}\p{N}\p{So}]/u.test(s) && !/^\s*\d+[.)]\s*$/.test(s)
const normalized = (s: string) => s.trim().replace(/\s+/g, " ")

// Establish boundaries even if the Angel omitted a clause or linked the entire list.
function clauses(text: string): Span[] {
  const parts: Span[] = []
  let start = 0
  function add(end: number) {
    const raw = text.slice(start, end)
    if (substantive(raw)) parts.push({ start: start + raw.length - raw.trimStart().length, end: start + raw.trimEnd().length })
  }
  const breaks = /[\r\n;]+|(?<=[.!?])\s+|(?<=[。！？])\s*|(?:,\s*|\s+(?:and then|and|then)\s+)(?=(?:add|allow|create|delete|export|fix|hide|keep|let|make|open|preserve|remove|save|send|show|support|verify)\b)/giu
  for (const match of text.matchAll(breaks)) {
    add(match.index)
    start = match.index + match[0].length
  }
  add(text.length)
  return parts
}

function validLink(text: string, link: Link) {
  if (!link || !Array.isArray(link.proofs) || !link.proofs.every(id => typeof id === "string")) return false
  const { start, end } = link
  const splitsPair = (i: number) => /[\uDC00-\uDFFF]/.test(text.charAt(i))
  return Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start < end && end <= text.length &&
    !splitsPair(start) && !splitsPair(end) && substantive(text.slice(start, end))
}

function pieces(text: string, asked?: Asked): Link[] {
  const parts = clauses(text)
  const links = Array.isArray(asked?.promises) ? asked.promises.filter(l => validLink(text, l)) : []
  if (asked && asked.promises === undefined && parts.length === 1 && normalized(asked.what) === normalized(text)) {
    return [{ ...parts[0]!, proofs: asked.proofs ?? [] }]
  }

  return parts.flatMap(part => {
    const inside = links.filter(l => l.start < part.end && l.end > part.start).sort((a, b) => a.start - b.start)
    const result: Link[] = []
    let cursor = part.start
    function gap(end: number) {
      const missing = text.slice(cursor, end)
      if (substantive(missing) && !/^[\s,]*(?:and|then|and then)[\s,]*$/i.test(missing)) {
        result.push({ start: cursor, end, proofs: [] })
      }
    }
    for (const link of inside) {
      // Overlap or a link spanning two promises cannot identify this evidence uniquely.
      if (link.start < cursor || link.end > part.end) return [{ ...part, proofs: [] }]
      gap(link.start)
      result.push(link)
      cursor = link.end
    }
    gap(part.end)
    return result
  })
}

export function wishProofRows(q: Quest): Row[] {
  const current = new Map<string, Proof | undefined>()
  for (const p of q.proofs ?? []) {
    if (p.id.trim()) current.set(p.id, current.has(p.id) ? undefined : p)
  }

  // Mirror wishesOf without importing server prompts. Only the projected words are available here.
  const goal = q.goal?.trim()
  const skip = Math.max(0, q.part?.words ?? q.whole ?? 0)
  const words = (q.words ?? []).slice(skip).map(w => w.trim()).filter(Boolean)
  const rows: Row[] = []
  const cut = !!q.wordsCut
  const campaign = !!q.part || skip > 0
  if (cut || (!words.length && !(campaign && goal))) {
    rows.push({ key: "wish-unavailable", what: "Original wish unavailable", state: "not", proofs: [],
      why: cut ? "Earlier words are no longer available." : "The original words are unavailable here." })
  }

  function append(text: string, of: number, label: string) {
    const matches = q.asked?.filter(a => a.of === of)
    const asked = matches?.length === 1 ? matches[0] : undefined
    if (text === "Something was added") {
      rows.push({ key: `wish-${of}`, what: text, state: "not", proofs: [], why: "The original words are unavailable here." })
      return
    }
    for (const { start, end, proofs } of pieces(text, asked)) {
      const what = text.slice(start, end).trim()
      const ids = [...new Set(proofs)]
      const linked = ids.flatMap(id => current.get(id) ?? [])
      // Keep unresolved IDs in the request so a successful subset never passes.
      const [row] = provenRows({ ...q, proofs: linked, asked: [{
        of, what, there: !asked || asked.there === true, saw: "", proofs: ids,
      }] }, [])
      rows.push({ ...row!, key: `wish-${of}-${start}-${end}`, what: label + what })
    }
  }

  if (campaign && goal) append(goal, 1, "Campaign goal · ")
  words.forEach((text, i) => append(text, i + (goal ? 2 : 1), i || cut || campaign ? "Amendment · " : ""))
  return rows
}
