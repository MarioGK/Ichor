/** Pure helpers for cited passages: limits, word-boundary cutting, readable formatting, and Markdown text matching.
 *  Shared by the server and the page (no server or React imports). */
import { formatValue, parseBlocks } from "./blocks.ts"
import { exact, snippet } from "./reply.ts"
import type { Cite, CiteChange } from "./types.ts"

/** At most 10 cites in a message. */
export const MAX_CITES = 10
/** At most 2,000 characters kept per cited passage. */
export const MAX_CITE_CHARS = 2_000
/** At most 12,000 characters for all cited passages together (T3 Code takes at most 120,000 characters in one message and one turn of the God holds many notes). */
export const MAX_CITES_TOTAL = 12_000
/** At most 500 characters for one citation's comment. */
export const MAX_CITE_NOTE = 500

export const CITE_HEADER = "Cited passages (quoted, not new wishes):"

const fmtNum = (n: number) => n.toLocaleString("en-US")

/** Keeps the beginning and end of `text`, cuts at words with a visible `[...]` between them, and reports full length `of` when cut. */
export function cut(raw: string, max = MAX_CITE_CHARS, origLength?: number): { text: string; of?: number } {
  const cleaned = raw.replace(/\r\n?/g, "\n").trim()
  if (!cleaned) return origLength !== undefined && origLength > 0 ? { text: "", of: origLength } : { text: "" }
  const full = origLength !== undefined && origLength > cleaned.length ? origLength : cleaned.length
  if (cleaned.length <= max) {
    return full > cleaned.length ? { text: cleaned, of: full } : { text: cleaned }
  }
  if (max <= 0) return { text: "", of: full }
  const text = exact(cleaned, max)
  return { text, of: full }
}

/** Caps each passage to `perCap` and water-fills `total` across all passages so short passages stay uncut. */
export function fitCites(cites: readonly Cite[], total = MAX_CITES_TOTAL, perCap = MAX_CITE_CHARS): Cite[] {
  if (!cites.length) return []
  const capped = cites.map(c => {
    const res = cut(c.text, perCap, c.of)
    const next: Cite = { ...c, text: res.text }
    if (res.of !== undefined) next.of = res.of
    else delete next.of
    return next
  })
  const sum = capped.reduce((acc, c) => acc + c.text.length, 0)
  if (sum <= total) return capped

  const alloc = new Array<number>(capped.length).fill(0)
  const order = capped.map((_, i) => i).sort((a, b) => capped[a]!.text.length - capped[b]!.text.length)
  let rem = Math.max(0, total)
  for (let idx = 0; idx < order.length; idx++) {
    const i = order[idx]!
    const left = order.length - idx
    const share = Math.floor(rem / left)
    const take = Math.min(capped[i]!.text.length, share)
    alloc[i] = take
    rem -= take
  }

  return capped.map((c, i) => {
    const limit = alloc[i]!
    if (c.text.length <= limit) return c
    const res = cut(c.text, Math.max(0, limit), c.of ?? c.text.length)
    const next: Cite = { ...c, text: res.text }
    if (res.of !== undefined) next.of = res.of
    else delete next.of
    return next
  })
}

/** Plain one-line description of a cited range of changed lines. */
export function formatChangeWhere(change: CiteChange, quest?: { n: number }): string {
  const lines = change.to !== undefined && change.to !== change.line
    ? `lines ${change.line} to ${change.to}`
    : `line ${change.line}`
  const side = change.side === "old" ? ", old" : ""
  const q = quest ? `, changes of quest ${quest.n}` : ""
  return `${change.path}, ${lines}${side}${q}`
}

/** Formats one or more cites into a readable block for the God and for agents. */
export function formatCites(cites: readonly Cite[], opts?: { indent?: string }): string {
  if (!cites.length) return ""
  const indent = opts?.indent ?? ""
  const lines: string[] = [`${indent}${CITE_HEADER}`]
  for (let i = 0; i < cites.length; i++) {
    const c = cites[i]!
    const commit = c.change?.commit && !c.where.includes(c.change.commit) ? ` (commit ${c.change.commit})` : ""
    const cutNote = c.of !== undefined && c.of > c.text.length
      ? ` (cut: ${fmtNum(c.text.length)} of ${fmtNum(c.of)} characters)`
      : ""
    lines.push(`${indent}${i + 1}. ${c.where}${commit}${cutNote}:`)
    if (c.text) {
      lines.push(`${indent}> ${c.text.replaceAll("\n", `\n${indent}> `)}`)
    }
    const note = c.note?.trim()
    if (note) {
      lines.push(`${indent}Person's comment: ${note.replaceAll("\n", `\n${indent}  `)}`)
    }
  }
  return lines.join("\n")
}

/**
 * Combines a person's exact words and cites within `maxTotal` (default 20,000),
 * shortening only the cited passages with `cut()` so the cut is visible and neither person words nor comments are cut.
 */
export function formatMessageCites(personWords: string, cites: readonly Cite[], maxTotal = 20_000): string {
  const base = personWords.trim()
  if (!cites.length) return base
  const join = (list: readonly Cite[]) => {
    const block = formatCites(list)
    return base ? `${base}\n${block}` : block
  }
  const full = join(cites)
  if (full.length <= maxTotal) return full

  const min = join(fitCites(cites, 0))
  if (min.length >= maxTotal) return min

  const sumLen = cites.reduce((acc, c) => acc + c.text.length, 0)
  let lo = 0
  let hi = sumLen
  let best = min
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2)
    const cand = join(fitCites(cites, mid))
    if (cand.length <= maxTotal) {
      best = cand
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return best
}

const CITE_HEAD_RE = /^(\d+)\. (.+?)(?: \(cut: ([\d,]+) of ([\d,]+) characters\))?:$/

/**
 * Keeps `add()` within `max` characters (default 20,000): when `text` ends with a formatted cites block and
 * exceeds `max`, shortens only the passages via `cut()` instead of slicing off the person's words or comments.
 */
export function fitAddText(text: string, max = 20_000): string {
  const trimmed = text.trim()
  if (trimmed.length <= max) return trimmed
  const marker = `\n${CITE_HEADER}\n`
  let idx = trimmed.indexOf(marker)
  let prefix = ""
  let body = ""
  if (idx >= 0) {
    prefix = trimmed.slice(0, idx)
    body = trimmed.slice(idx + marker.length)
  } else if (trimmed.startsWith(`${CITE_HEADER}\n`)) {
    body = trimmed.slice(CITE_HEADER.length + 1)
  } else {
    return trimmed.slice(0, max)
  }

  const parsed: Cite[] = []
  const lines = body.split("\n")
  let cur: { where: string; of?: number; textLines: string[]; noteLines: string[]; inNote: boolean } | undefined
  const pushCur = () => {
    if (!cur) return
    const t = cur.textLines.join("\n")
    const note = cur.noteLines.join("\n").trim()
    parsed.push({
      from: "you",
      where: cur.where,
      text: t,
      ...(cur.of !== undefined && cur.of > t.length && { of: cur.of }),
      ...(note && { note }),
    })
  }
  for (const line of lines) {
    const hm = CITE_HEAD_RE.exec(line)
    if (hm) {
      pushCur()
      const origOf = hm[4] ? Number(hm[4].replaceAll(",", "")) : undefined
      cur = {
        where: hm[2]!,
        of: Number.isFinite(origOf) ? origOf : undefined,
        textLines: [],
        noteLines: [],
        inNote: false,
      }
      continue
    }
    if (!cur) return trimmed.slice(0, max)
    if (line.startsWith("> ")) {
      cur.inNote = false
      cur.textLines.push(line.slice(2))
    } else if (line.startsWith("Person's comment: ")) {
      cur.inNote = true
      cur.noteLines.push(line.slice("Person's comment: ".length))
    } else if (cur.inNote && line.startsWith("  ")) {
      cur.noteLines.push(line.slice(2))
    } else {
      return trimmed.slice(0, max)
    }
  }
  pushCur()
  if (!parsed.length) return trimmed.slice(0, max)
  return formatMessageCites(prefix, parsed, max)
}

/** Short preview line for notifications and chat notices when a message has only cites and no text. */
export function citePreview(cites: readonly Cite[] | undefined, max = 200): string {
  if (!cites?.length) return ""
  const first = snippet(cites[0]!.text, max)
  return first ? `Cited: ${first}` : "Cited passage"
}

// --- Markdown visible text extraction (mirrors src/web/markdown.tsx) ---

const INLINE = /(?<!`)(`+)(?!`)([^\n]+?)(?<!`)\1(?!`)|\*\*([^\n]+?)\*\*|\[([^\]\n]{1,300})\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"'`]*[^\s<>"'`.,;:!?)\]*])|(?<![\w*])\*([^\s*](?:[^*\n]*[^\s*])?)\*(?![\w*])/g
const ITEM = /^\s*(?:[-*•]|(\d{1,3})[.)])\s+(.*)$/

function inlineVisible(text: string, depth = 0): string {
  let out = ""
  let last = 0
  for (const m of text.matchAll(INLINE)) {
    out += text.slice(last, m.index)
    const [all, _ticks, code, bold, label, href, url, soft] = m
    const codeText = code !== undefined && code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && /[^ ]/.test(code)
      ? code.slice(1, -1)
      : code
    if (codeText !== undefined) out += codeText
    else if (bold !== undefined) out += depth < 2 ? inlineVisible(bold, depth + 1) : bold
    else if (href !== undefined) out += label ?? ""
    else if (url !== undefined) out += url.replace(/^https?:\/\//, "")
    else if (soft !== undefined) out += soft
    last = m.index + all.length
  }
  out += text.slice(last)
  return out
}

function textSegmentVisible(text: string): string {
  const out: string[] = []
  const lines = text.split("\n")
  for (let i = 0; i < lines.length;) {
    const l = lines[i]!
    if (!l.trim()) { i++; continue }
    if (ITEM.test(l)) {
      const items: string[] = [], first = ITEM.exec(l)![1], ordered = first !== undefined
      for (; i < lines.length; i++) {
        const m = ITEM.exec(lines[i]!)
        if (m && (m[1] !== undefined) === ordered) items.push(m[2]!)
        else if (!m && /^\s{2,}\S/.test(lines[i]!)) items[items.length - 1] += `\n${lines[i]!.trim()}`
        else break
      }
      for (const x of items) out.push(inlineVisible(x))
    } else if (/^#{1,6}\s/.test(l)) {
      out.push(inlineVisible(l.replace(/^#+\s+/, "")))
      i++
    } else {
      const para: string[] = []
      for (; i < lines.length && lines[i]!.trim() && !ITEM.test(lines[i]!) && !/^#{1,6}\s/.test(lines[i]!); i++) para.push(lines[i]!)
      out.push(inlineVisible(para.join("\n")))
    }
  }
  return out.join("\n")
}

/** Extracts the text that `src/web/markdown.tsx` renders, dropping link targets, https://, marks, list markers and fences. */
export function visibleMarkdown(source: string): string {
  const blocks = parseBlocks(source, { brackets: false })
  const out: string[] = []
  for (const b of blocks) {
    if (b.kind === "text") out.push(textSegmentVisible(b.text))
    else if (b.kind === "code") out.push(b.code)
    else if (b.kind === "table") {
      out.push(...b.headers.map(h => inlineVisible(h)))
      for (const row of b.rows) out.push(...row.map(c => inlineVisible(c)))
    } else if (b.kind === "chart") {
      out.push(b.title)
      for (const p of b.points) out.push(`${p.label} ${formatValue(p.value, p.unit)}`)
    } else {
      out.push(b.raw)
    }
  }
  return out.join("\n")
}

const alnum = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "")

/** True when `passage` (as seen on the page) stands in `source` written in Markdown, comparing only letters and digits. */
export function standsInMarkdown(passage: string, source: string): boolean {
  const trimmed = passage.trim()
  if (!trimmed || !source.trim()) return false
  const vis = visibleMarkdown(source)
  const hay = alnum(vis)
  const needle = alnum(trimmed)
  if (!needle) return vis.includes(trimmed)
  if (hay.includes(needle)) return true
  const parts = trimmed.split(/(?:\r?\n\[\.\.\.\]\r?\n| \[\.\.\.\] )/)
  if (parts.length === 2) {
    const h = alnum(parts[0]!)
    const t = alnum(parts[1]!)
    if (h && t) {
      const idx = hay.indexOf(h)
      if (idx >= 0 && hay.indexOf(t, idx + h.length) >= 0) return true
    }
  }
  return false
}
