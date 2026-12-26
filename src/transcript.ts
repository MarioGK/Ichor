function foldCompare(text: string): string {
  return text.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim()
}

/** A caption can surround the transcript. A fragment inside a longer word doesn't count. */
export function containsWords(message: string, words: string): boolean {
  const text = foldCompare(message)
  const full = foldCompare(words)
  if (!full) return false
  for (let at = text.indexOf(full); at >= 0; at = text.indexOf(full, at + 1)) {
    const end = at + full.length
    if (!/[\p{L}\p{M}\p{N}]$/u.test(text.slice(Math.max(0, at - 2), at)) &&
        !/^[\p{L}\p{M}\p{N}]/u.test(text.slice(end, end + 2))) return true
  }
  return false
}
