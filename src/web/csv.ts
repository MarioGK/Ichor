/** Fast RFC-4180 CSV/TSV/semicolon parser for the browser file viewer. */

export type ParsedTable = {
  rows: string[][]
  delimiter: string
  truncated: boolean
  cols: number
}

const CANDIDATES = [",", ";", "\t"] as const

/** Picks `,`, `;`, or `\t` by file extension and quote-aware sampling of the opening rows. */
export function detectDelimiter(text: string, name?: string): string {
  if (name && /\.tsv$/i.test(name.trim())) return "\t"
  const src = text.startsWith("\uFEFF") ? text.slice(1) : text
  const limit = Math.min(src.length, 32_768)

  // Split up to 10 logical lines outside quotes to score each candidate delimiter.
  const lineCounts: Record<string, number[]> = { ",": [], ";": [], "\t": [] }
  const cur: Record<string, number> = { ",": 0, ";": 0, "\t": 0 }
  let inQuote = false
  let nonEmpty = false
  let lines = 0

  const flushLine = () => {
    if (!nonEmpty) return
    for (const c of CANDIDATES) {
      lineCounts[c]!.push(cur[c]!)
      cur[c] = 0
    }
    nonEmpty = false
    lines++
  }

  for (let i = 0; i < limit && lines < 10; i++) {
    const ch = src[i]!
    if (ch === '"') {
      if (inQuote && src[i + 1] === '"') { i++; continue }
      inQuote = !inQuote
      nonEmpty = true
      continue
    }
    if (!inQuote && (ch === "\n" || ch === "\r")) {
      if (ch === "\r" && src[i + 1] === "\n") i++
      flushLine()
      continue
    }
    if (ch !== " " && ch !== "\t") nonEmpty = true
    if (!inQuote && (ch === "," || ch === ";" || ch === "\t")) {
      cur[ch]!++
      if (ch === "\t") nonEmpty = true
    }
  }
  if (lines < 10) flushLine()

  let best: string = ","
  let bestScore = -1
  for (const c of CANDIDATES) {
    const counts = lineCounts[c]!
    if (!counts.length) continue
    const first = counts[0]!
    if (first === 0) continue
    const matching = counts.filter(n => n === first).length
    const total = counts.reduce((a, b) => a + b, 0)
    // Consistency across rows matters most, then total column count.
    const score = matching * 1_000 + total + (c === "," ? 0.1 : 0)
    if (score > bestScore) {
      bestScore = score
      best = c
    }
  }
  return best
}

/**
 * Parses CSV/TSV text with RFC-4180 quoting (`""` escapes), embedded newlines in quoted cells,
 * and `,`, `;`, or `\t` delimiters.
 */
export function parseDelimited(
  raw: string,
  opts: { delimiter?: string; name?: string; maxRows?: number; maxCols?: number } = {},
): ParsedTable {
  const text = raw.startsWith("\uFEFF") ? raw.slice(1) : raw
  const delimiter = opts.delimiter ?? detectDelimiter(text, opts.name)
  const sep = delimiter.charCodeAt(0)
  const maxRows = opts.maxRows ?? 50_000
  const maxCols = opts.maxCols ?? 500
  const len = text.length

  if (!len || !text.trim()) {
    return { rows: [], delimiter, truncated: false, cols: 0 }
  }

  const rows: string[][] = []
  let row: string[] = []
  let cols = 0
  let truncated = false
  let i = 0

  const pushRow = () => {
    if (row.length > cols) cols = row.length
    rows.push(row)
    row = []
  }

  while (i < len) {
    if (rows.length >= maxRows) {
      truncated = true
      break
    }

    let cell: string
    const ch = text.charCodeAt(i)
    if (ch === 34) { // '"'
      i++
      let parts = ""
      let segStart = i
      while (i < len) {
        if (text.charCodeAt(i) === 34) {
          if (i + 1 < len && text.charCodeAt(i + 1) === 34) {
            parts += text.slice(segStart, i + 1)
            i += 2
            segStart = i
          } else {
            parts += text.slice(segStart, i)
            i++
            break
          }
        } else {
          i++
        }
      }
      if (i >= len && segStart < i) {
        parts += text.slice(segStart, i)
      }
      cell = parts
      // Skip any stray characters after closing quote until delimiter or newline.
      while (i < len) {
        const c = text.charCodeAt(i)
        if (c === sep || c === 10 || c === 13) break
        i++
      }
    } else {
      const start = i
      while (i < len) {
        const c = text.charCodeAt(i)
        if (c === sep || c === 10 || c === 13) break
        i++
      }
      cell = text.slice(start, i)
    }

    if (row.length < maxCols) {
      row.push(cell)
    }

    if (i >= len) {
      pushRow()
      break
    }

    const next = text.charCodeAt(i)
    if (next === sep) {
      i++
      // Trailing delimiter at end of input creates a final empty cell.
      if (i === len) {
        if (row.length < maxCols) row.push("")
        pushRow()
      }
    } else if (next === 13 || next === 10) {
      if (next === 13 && i + 1 < len && text.charCodeAt(i + 1) === 10) i += 2
      else i++
      pushRow()
    }
  }

  return { rows, delimiter, truncated, cols }
}
