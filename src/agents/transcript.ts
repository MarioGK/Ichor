/** Message normalization, turn assignment, result extraction, diff-safe splitting, and transcript building. */
import { hide, hideAsync } from "../secret.ts"
import * as t3 from "../t3.ts"
import {
  MAX_MESSAGE_CHARS,
  MAX_TRANSCRIPT_BYTES,
  PART_CHARS,
  textHash,
  utf8Len,
  type AgentQuestion,
  type StoredMessage,
  type StoredTranscript,
} from "./types.ts"

/** Assigns a turn ordinal to each raw message using `runId` (`ordinal:N`) with fallback for messages without `runId`. */
export function assignTurns(raw: readonly t3.ThreadMessage[]): number[] {
  const explicit = raw.map(m => {
    const hit = typeof m.runId === "string" ? /ordinal:(\d+)$/.exec(m.runId) : null
    return hit ? Number(hit[1]) : undefined
  })
  const out = new Array<number>(raw.length)
  let cur = 0
  for (let i = 0; i < raw.length; i++) {
    if (explicit[i] !== undefined) {
      cur = explicit[i]!
    } else if (raw[i]!.role === "user") {
      let nextOrd: number | undefined
      for (let j = i + 1; j < raw.length && raw[j]!.role !== "user"; j++) {
        if (explicit[j] !== undefined) { nextOrd = explicit[j]; break }
      }
      cur = nextOrd ?? (cur + 1)
    } else if (cur === 0) {
      cur = 1
    }
    out[i] = cur
  }
  return out
}

/**
 * Extracts the JSON object of the last ```json fenced block (or a pure JSON object message) using `t3.answer`,
 * and returns the remaining text without repeating that JSON block.
 */
export function splitResult(raw: string): { text: string; result?: Record<string, unknown> } {
  const trimmed = raw.trim()
  if (!trimmed) return { text: "" }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const obj = t3.answer<Record<string, unknown>>(trimmed)
    if (obj) return { text: "", result: obj }
  }
  const fenceStarts = [...raw.matchAll(/^[ \t]*```json[ \t]*\r?\n/gim)]
  for (let k = fenceStarts.length - 1; k >= 0; k--) {
    const m = fenceStarts[k]!
    const fenceStart = m.index!
    const bodyStart = fenceStart + m[0].length
    const rest = raw.slice(bodyStart)
    const closings = [...rest.matchAll(/\r?\n[ \t]*```[ \t]*(?=\r?\n|$)/g)]
    for (let j = closings.length - 1; j >= 0; j--) {
      const c = closings[j]!
      const inner = rest.slice(0, c.index!)
      const cleanInner = inner.trim()
      if (!cleanInner.startsWith("{") || !cleanInner.endsWith("}")) continue
      const obj = t3.answer<Record<string, unknown>>(inner)
      if (obj) {
        const fenceEnd = bodyStart + c.index! + c[0].length
        const before = raw.slice(0, fenceStart).trimEnd()
        const after = raw.slice(fenceEnd).trimStart()
        const text = before && after ? `${before}\n\n${after}` : (before || after)
        return { text, result: obj }
      }
    }
  }
  return { text: raw }
}

/** Finds all fenced ```diff blocks as [start, end] offsets in `text`. */
function findDiffBlocks(text: string): [number, number][] {
  const blocks: [number, number][] = []
  const lines = text.split("\n")
  let off = 0
  let inDiff = false
  let inOther = false
  let start = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const nextOff = off + line.length + (i < lines.length - 1 ? 1 : 0)
    const open = /^[ \t]*```([^\r\n]*)\r?$/.exec(line)
    if (open) {
      const info = open[1]!.trim().toLowerCase()
      if (!inDiff && !inOther) {
        if (info === "diff" || info.startsWith("diff ")) {
          inDiff = true
          start = off
        } else {
          inOther = true
        }
      } else if (!info) {
        if (inDiff) {
          blocks.push([start, nextOff])
          inDiff = false
        } else {
          inOther = false
        }
      }
    }
    off = nextOff
  }
  if (inDiff) blocks.push([start, text.length])
  return blocks
}

/**
 * Splits a message's text deterministically into parts of ~`maxChars`.
 * Concatenating all parts yields the exact original text.
 * Short/medium ```diff blocks stay whole; huge ```diff blocks are cut at the end of a line.
 */
export function splitParts(text: string, maxChars = PART_CHARS): string[] {
  if (text.length <= maxChars) return [text]
  const diffs = findDiffBlocks(text)
  const parts: string[] = []
  let pos = 0
  const slack = Math.min(8_000, Math.floor(maxChars / 2))

  while (pos < text.length) {
    if (text.length - pos <= maxChars) {
      parts.push(text.slice(pos))
      break
    }
    let end = pos + maxChars
    const hit = diffs.find(([s, e]) => s < end && e > end)
    if (hit) {
      const [bStart, bEnd] = hit
      if (bEnd - pos <= maxChars + slack) {
        // Keep this ```diff block whole in the current part.
        end = bEnd
      } else if (bStart > pos && bEnd - bStart <= maxChars + slack) {
        // End right before the ```diff block so it stays whole in the next part.
        end = bStart
      } else {
        // Huge diff block: cut at the end of a line inside the block.
        const nl = text.lastIndexOf("\n", end - 1)
        if (nl >= pos) end = nl + 1
      }
    } else {
      const nl = text.lastIndexOf("\n", end - 1)
      if (nl >= pos + Math.floor(maxChars * 0.5)) {
        end = nl + 1
      } else {
        const sp = text.lastIndexOf(" ", end - 1)
        if (sp >= pos + Math.floor(maxChars * 0.75)) end = sp + 1
      }
    }
    if (end <= pos) end = Math.min(text.length, pos + maxChars)
    parts.push(text.slice(pos, end))
    pos = end
  }
  return parts
}

/** Cuts a single message to at most `maxChars`, cutting at a line end inside ```diff blocks. */
export function trimMessageText(text: string, maxChars = MAX_MESSAGE_CHARS): { text: string; cut: boolean } {
  if (text.length <= maxChars) return { text, cut: false }
  const diffs = findDiffBlocks(text)
  let end = maxChars
  const hit = diffs.find(([s, e]) => s < end && e > end)
  if (hit) {
    const nl = text.lastIndexOf("\n", end - 1)
    if (nl > 0) end = nl + 1
  } else {
    const nl = text.lastIndexOf("\n", end - 1)
    if (nl >= Math.floor(maxChars * 0.8)) end = nl + 1
  }
  return { text: text.slice(0, end), cut: true }
}

function messageBytes(m: StoredMessage): number {
  return utf8Len(m.text) + (m.result ? utf8Len(JSON.stringify(m.result)) : 0)
}

function extractQuestion(
  thread: t3.ThreadShown["thread"] | undefined,
  messages: readonly StoredMessage[],
): AgentQuestion | undefined {
  const count = thread?.pendingRequestCount ?? 0
  if (!count) return
  if (Array.isArray(thread?.pendingRequests) && thread.pendingRequests.length) {
    const first = thread.pendingRequests[0]
    if (typeof first === "string" && first.trim()) return { text: hide(first).trim().slice(0, 2_000), count }
    if (first && typeof first === "object") {
      const rec = first as Record<string, unknown>
      const raw = [rec.question, rec.prompt, rec.message, rec.title, rec.text].find(v => typeof v === "string" && v.trim()) as string | undefined
      if (raw) return { text: hide(raw).trim().slice(0, 2_000), count }
    }
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.who === "agent" && m.text.trim()) {
      const prose = m.text.replace(/```[\s\S]*?```/g, "").trim()
      const paras = prose.split(/\n{2,}/).map(p => p.trim()).filter(Boolean)
      const ask = [...paras].reverse().find(p => p.includes("?")) ?? paras.at(-1) ?? m.text.trim()
      return { text: ask.slice(0, 600), count }
    }
  }
  return { text: "The agent is waiting for your answer.", count }
}

/** Builds a redacted, size-bounded transcript from raw `t3 thread show` output. */
export async function buildTranscript(
  shown: t3.ThreadShown,
  opts: { isGod?: boolean; ordinal?: number; ownerHashes?: Set<string>; reduced?: boolean } = {},
): Promise<{ transcript: StoredTranscript; ordinal?: number }> {
  const raw = shown.messages ?? []
  const turns = assignTurns(raw)
  let selectedOrdinal = opts.ordinal
  const indices: number[] = []

  if (opts.isGod) {
    if (selectedOrdinal === undefined || (turns.length && !turns.includes(selectedOrdinal))) {
      selectedOrdinal = turns.length ? turns[turns.length - 1] : undefined
    }
    for (let i = 0; i < raw.length; i++) {
      if (selectedOrdinal === undefined || turns[i] === selectedOrdinal) indices.push(i)
    }
  } else {
    for (let i = 0; i < raw.length; i++) indices.push(i)
  }

  const allMsgs: StoredMessage[] = []
  let anyCut = Boolean(opts.reduced)
  for (let idx = 0; idx < indices.length; idx++) {
    const origIdx = indices[idx]!
    const m = raw[origIdx]!
    const turn = turns[origIdx] ?? 1
    const hidden = await hideAsync(typeof m.text === "string" ? m.text : "")
    let who: StoredMessage["who"]
    if (m.role === "assistant") {
      who = "agent"
    } else if (!opts.isGod && origIdx > 0 && opts.ownerHashes?.has(textHash(hidden))) {
      who = "owner"
    } else {
      who = "told"
    }
    let body = hidden
    let result: Record<string, unknown> | undefined
    if (who === "agent") {
      const split = splitResult(hidden)
      body = split.text
      result = split.result
    }
    const trimmed = trimMessageText(body, MAX_MESSAGE_CHARS)
    if (trimmed.cut) anyCut = true
    allMsgs.push({
      turn,
      who,
      text: trimmed.text,
      ...(trimmed.cut && { cut: true }),
      ...(result && { result }),
    })
  }

  // Enforce 2 MB total text limit: keep the first message and the newest ones.
  let totalBytes = 0
  for (const m of allMsgs) totalBytes += messageBytes(m)
  let kept = allMsgs
  let omitted = 0
  if (totalBytes > MAX_TRANSCRIPT_BYTES && allMsgs.length > 0) {
    anyCut = true
    const first = allMsgs[0]!
    let used = messageBytes(first)
    const tail: StoredMessage[] = []
    for (let i = allMsgs.length - 1; i >= 1; i--) {
      const m = allMsgs[i]!
      const sz = messageBytes(m)
      if (used + sz <= MAX_TRANSCRIPT_BYTES) {
        tail.push(m)
        used += sz
      } else {
        break
      }
    }
    tail.reverse()
    kept = [first, ...tail]
    omitted = allMsgs.length - kept.length
    totalBytes = used
  }

  const reasons: string[] = []
  if (opts.reduced) reasons.push("Earlier messages were left out because the thread output exceeded 8 MB.")
  if (omitted > 0) reasons.push(`${omitted} older message${omitted === 1 ? "" : "s"} left out to stay within the 2 MB limit.`)
  if (kept.some(m => m.cut)) reasons.push("Long messages were shortened to 120,000 characters.")

  const question = extractQuestion(shown.thread, kept)
  const transcript: StoredTranscript = {
    v: 1,
    messages: kept,
    size: totalBytes,
    ...(anyCut && { cut: true }),
    ...(omitted > 0 && { omitted }),
    ...(reasons.length && { cutWhy: reasons.join(" ") }),
    ...(shown.thread.pendingRequestCount ? { pendingRequestCount: shown.thread.pendingRequestCount } : {}),
    ...(question && { question }),
  }
  return { transcript, ordinal: selectedOrdinal }
}
