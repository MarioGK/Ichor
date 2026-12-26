/**
 * CSV/TSV delimited table reader and plain text/code/HTML/SVG reader.
 */
import type { Kind, Readable } from "../kinds.ts"
import {
  capText,
  decodeTextBytes,
  finalize,
  jsonStringBytes,
  MAX_COLS,
  MAX_ROWS,
  MAX_SHEETS_BYTES,
  rowJsonBytes,
  trimRowToBudget,
} from "./common.ts"

function parseDelimited(
  text: string,
  sep: string,
  maxRows: number,
  maxSheetBytes = MAX_SHEETS_BYTES,
): { rows: string[][]; totalRows: number; colsTruncated: boolean; budgetHit: boolean; rowTrimmed: boolean } {
  const rows: string[][] = []
  let totalRows = 0
  let colsTruncated = false
  let usedBytes = 0
  let budgetHit = false
  let rowTrimmed = false

  let row: string[] = []
  let field = ""
  let inQuotes = false
  let fieldStart = true
  let hasAnyContent = false

  const keepCells = () => totalRows < maxRows && !budgetHit

  const pushField = () => {
    if (keepCells()) {
      if (row.length < MAX_COLS) {
        row.push(field)
      } else {
        colsTruncated = true
      }
    }
    field = ""
    fieldStart = true
  }

  const pushRow = () => {
    const storing = keepCells()
    pushField()
    totalRows++
    if (storing) {
      const cost = rowJsonBytes(row)
      if (usedBytes + cost <= maxSheetBytes) {
        rows.push(row)
        usedBytes += cost
      } else if (rows.length === 0 && maxSheetBytes >= 64) {
        const trimmed = trimRowToBudget(row, maxSheetBytes)
        rows.push(trimmed.row)
        usedBytes += trimmed.bytes
        budgetHit = true
        rowTrimmed = true
      } else {
        budgetHit = true
      }
    }
    row = []
    hasAnyContent = false
  }

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (inQuotes) {
      if (ch === "\"") {
        if (text[i + 1] === "\"") {
          if (keepCells()) field += "\""
          i++
        } else {
          inQuotes = false
        }
      } else if (keepCells()) {
        field += ch
      }
      continue
    }

    if (fieldStart && ch === "\"") {
      inQuotes = true
      fieldStart = false
      hasAnyContent = true
      continue
    }
    if (ch === sep) {
      hasAnyContent = true
      pushField()
      continue
    }
    if (ch === "\r") {
      if (text[i + 1] === "\n") i++
      pushRow()
      continue
    }
    if (ch === "\n") {
      pushRow()
      continue
    }
    if (keepCells()) field += ch
    fieldStart = false
    hasAnyContent = true
  }

  if (hasAnyContent || row.length > 0 || field.length > 0) {
    pushRow()
  }

  return { rows, totalRows, colsTruncated, budgetHit, rowTrimmed }
}

function detectDelimiter(text: string, name: string): string {
  if (/\.tsv$/i.test(name)) return "\t"
  const sample = text.slice(0, 16_384)
  const candidates = [",", ";", "\t"] as const
  let bestSep = ","
  let bestScore = -1

  for (const sep of candidates) {
    const { rows } = parseDelimited(sample, sep, 10)
    if (rows.length === 0) continue
    const counts = rows.map(r => r.length)
    const firstCols = counts[0]!
    if (firstCols < 2) continue
    const consistent = counts.filter(c => c === firstCols).length
    const score = consistent * 100 + firstCols
    if (score > bestScore) {
      bestScore = score
      bestSep = sep
    }
  }
  return bestSep
}

export function readTable(bytes: Uint8Array, name: string): Readable {
  const missing: string[] = []
  const decoded = decodeTextBytes(bytes)
  if (decoded === undefined) {
    return { kind: "table", text: "", missing: ["This table file could not be decoded as text."] }
  }
  if (!decoded.trim()) {
    return { kind: "table", text: "", missing: ["This table file is empty."] }
  }
  const sheetName = name.replace(/^.*[/\\]/, "").replace(/\.[^.]+$/, "") || "Table"
  const sheetBudget = Math.max(64, MAX_SHEETS_BYTES - jsonStringBytes(sheetName) - 48)
  const sep = detectDelimiter(decoded, name)
  const parsed = parseDelimited(decoded, sep, MAX_ROWS, sheetBudget)
  const truncatedRows = parsed.rows.length < parsed.totalRows
  if (truncatedRows) {
    missing.push(
      `Table shows ${parsed.rows.length.toLocaleString("en-US")} of ${parsed.totalRows.toLocaleString("en-US")} rows.`,
    )
  }
  if (parsed.rowTrimmed) {
    missing.push("A very wide row was shortened to fit the size limit.")
  }
  if (parsed.colsTruncated) {
    missing.push(`Table had columns beyond ${MAX_COLS} that were cut.`)
  }
  const sheet = {
    name: sheetName,
    rows: parsed.rows,
    ...(truncatedRows ? { total: parsed.totalRows } : {}),
  }
  const text = capText(decoded, missing)
  return finalize({ kind: "table", text, sheets: [sheet], missing })
}

export function readTextKind(bytes: Uint8Array, kind: Kind): Readable {
  const missing: string[] = []
  const decoded = decodeTextBytes(bytes)
  if (decoded === undefined) {
    return { kind, text: "", missing: ["This file could not be decoded as text."] }
  }
  if (!decoded.trim()) {
    return { kind, text: "", missing: ["This file is empty."] }
  }
  const text = capText(decoded, missing)
  return finalize({ kind, text, missing })
}
