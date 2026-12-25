/** Removes words duplicated across an intentional audio overlap seam. Pure, no browser globals. */

const EDGE_PUNCT = /^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu
const MAX_OVERLAP_WORDS = 8

type WordToken = {
  norm: string
  start: number
  end: number
}

function tokenize(text: string): WordToken[] {
  const out: WordToken[] = []
  const re = /\S+/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const raw = m[0]
    const norm = raw.replace(EDGE_PUNCT, "").toLowerCase()
    if (!norm) continue
    out.push({ norm, start: m.index, end: m.index + raw.length })
  }
  return out
}

/**
 * Removes leading words from `next` that repeat the end of `prev` because of an audio overlap.
 * Ignores capitals and punctuation. When `overlapped` is false, nothing is removed so words said
 * twice on purpose across a pause stay intact.
 */
export function trimOverlap(prev: string, next: string, overlapped: boolean): string {
  const cleanNext = next.trim()
  if (!overlapped || !cleanNext) return cleanNext
  const cleanPrev = prev.trim()
  if (!cleanPrev) return cleanNext

  const prevWords = tokenize(cleanPrev)
  const nextWords = tokenize(cleanNext)
  if (!prevWords.length || !nextWords.length) return cleanNext

  const limit = Math.min(prevWords.length, nextWords.length, MAX_OVERLAP_WORDS)
  let matchLen = 0

  for (let k = limit; k >= 1; k--) {
    let ok = true
    const pStart = prevWords.length - k
    for (let i = 0; i < k; i++) {
      if (prevWords[pStart + i]!.norm !== nextWords[i]!.norm) {
        ok = false
        break
      }
    }
    if (ok) {
      matchLen = k
      break
    }
  }

  if (matchLen === 0) return cleanNext
  if (matchLen >= nextWords.length) return ""
  return cleanNext.slice(nextWords[matchLen]!.start).trim()
}

/** Joins a sequence of transcribed parts in order, removing overlap duplicates only where overlapped is true. */
export function joinParts(parts: readonly { text: string; overlapped?: boolean }[]): string {
  let rawPrev = ""
  const out: string[] = []
  for (const part of parts) {
    const raw = part.text.trim()
    if (!raw) continue
    const piece = trimOverlap(rawPrev, raw, !!part.overlapped)
    rawPrev = raw
    if (piece) out.push(piece)
  }
  return out.join(" ")
}
