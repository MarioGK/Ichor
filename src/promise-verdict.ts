import type { Quest } from "./types.ts"

export const PROMISE_RULE = 'In each "asked" item quote every distinct promise in source order. Use exact contiguous, non-overlapping quotes from that numbered wish, covering all requested wording. Give each its own proving IDs in "proof", [] for gaps. Never inherit wish proof or a verdict.'

export const PROMISE_SHAPE = '"promises":[{"quote":"","proof":[]}]'

type Range = NonNullable<NonNullable<Quest["asked"]>[number]["promises"]>[number]

/** indexOf and slice both count UTF-16 code units in the trimmed numbered wish. */
export function promiseRanges(text: string, raw: unknown, known: Set<string>): Range[] {
  const unproven = [{ start: 0, end: text.length, proofs: [] }]
  if (!Array.isArray(raw) || !raw.length || raw.length > text.length) return unproven
  const ranges: Range[] = []
  let cursor = 0
  function gap(end: number) {
    const words = text.slice(cursor, end).trim()
    if (!words || /^[\s.,;:!?、。！？；，]*$/u.test(words)) return
    const start = text.indexOf(words, cursor)
    ranges.push({ start, end: start + words.length, proofs: [] })
  }
  for (const item of raw) {
    const quote = item?.quote
    if (typeof quote !== "string" || !quote.trim()) continue
    const start = text.indexOf(quote)
    // Even a second occurrence before the cursor makes the attribution ambiguous.
    if (start < 0 || text.indexOf(quote, start + 1) !== -1) continue
    if (start < cursor) return unproven
    gap(start)
    cursor = start + quote.length
    const ids: unknown = item.proof
    const valid = Array.isArray(ids) && ids.length <= 20 &&
      ids.every((id): id is string => typeof id === "string" && !!id && known.has(id))
    ranges.push({ start, end: cursor, proofs: valid ? [...new Set(ids)] : [] })
  }
  gap(text.length)
  return ranges.length ? ranges : unproven
}
