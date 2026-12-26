/**
 * Shared limits, option types, text decoding, and JSON-size budgeting helpers
 * used by both the parent process pool and the isolated reader worker.
 */
import type { Kind, Readable } from "../kinds.ts"

export type ReadableOptions = {
  timeoutMs?: number
  maxRssBytes?: number
}

export const MAX_CONCURRENT = 2
export const DEFAULT_TIMEOUT_MS = 20_000
export const DEFAULT_MAX_RSS_BYTES = 500 * 1024 * 1024
export const MEM_POLL_MS = 20
export const MAX_STDOUT_BYTES = 4 * 1024 * 1024
export const MAX_CHILD_JSON_BYTES = 3_600_000
export const MAX_TEXT_BYTES = 1_500_000
export const MAX_SHEETS_BYTES = 2_000_000
export const MAX_ENTRIES_BYTES = 2_000_000
export const MAX_MISSING_ITEMS = 50
export const MAX_STDERR_BYTES = 64 * 1024

export const MAX_FILE_BYTES = 64 * 1024 * 1024
export const MAX_ZIP_ENTRIES = 2_000
export const MAX_ZIP_PART_BYTES = 20 * 1024 * 1024
export const MAX_ZIP_TOTAL_BYTES = 50 * 1024 * 1024
export const MAX_ROWS = 2_000
export const MAX_COLS = 200
export const MAX_TEXT_CHARS = 400_000
export const MAX_XML_DEPTH = 256
export const MAX_XML_NODES = 500_000

export function fallback(kind: Kind, reason: string): Readable {
  return { kind, text: "", missing: [reason] }
}

export function finalize(res: Readable): Readable {
  if (res.kind !== "program" && !res.text.trim() && res.missing.length === 0) {
    res.missing.push("No readable text was found in this file.")
  }
  return res
}

export function decodeTextBytes(bytes: Uint8Array): string | undefined {
  if (bytes.length === 0) return ""
  // UTF-16LE BOM (reject UTF-32LE BOM FF FE 00 00)
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    if (!(bytes.length >= 4 && bytes[2] === 0x00 && bytes[3] === 0x00)) {
      const rest = bytes.subarray(2, bytes.length - ((bytes.length - 2) % 2))
      try {
        return new TextDecoder("utf-16le", { fatal: true }).decode(rest)
      } catch {
        // fall through
      }
    }
  }
  // UTF-16BE BOM
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const rest = bytes.subarray(2, bytes.length - ((bytes.length - 2) % 2))
    try {
      return new TextDecoder("utf-16be", { fatal: true }).decode(rest)
    } catch {
      // fall through
    }
  }
  // Reject NUL bytes in single-byte / UTF-8 text
  for (let i = 0; i < Math.min(bytes.length, 8192); i++) {
    if (bytes[i] === 0x00) return undefined
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    return text.startsWith("\uFEFF") ? text.slice(1) : text
  } catch {
    // Windows-1252 fallback
    try {
      return new TextDecoder("windows-1252").decode(bytes)
    } catch {
      return undefined
    }
  }
}

function jsonCharBytes(s: string, i: number): { step: number; bytes: number } {
  const c = s.charCodeAt(i)
  if (c >= 0xd800 && c <= 0xdbff) {
    const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0
    if (next >= 0xdc00 && next <= 0xdfff) return { step: 2, bytes: 4 }
    return { step: 1, bytes: 6 }
  }
  if (c >= 0xdc00 && c <= 0xdfff) return { step: 1, bytes: 6 }
  if (c === 0x22 || c === 0x5c || c === 0x08 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d) {
    return { step: 1, bytes: 2 }
  }
  if (c < 0x20) return { step: 1, bytes: 6 }
  if (c < 0x80) return { step: 1, bytes: 1 }
  if (c < 0x800) return { step: 1, bytes: 2 }
  return { step: 1, bytes: 3 }
}

export function jsonStringBytes(s: string): number {
  let total = 2
  for (let i = 0; i < s.length; ) {
    const { step, bytes } = jsonCharBytes(s, i)
    total += bytes
    i += step
  }
  return total
}

export function sliceToJsonBudget(
  s: string,
  maxChars: number,
  maxJsonBytes: number,
): { text: string; cutByChars: boolean; cutByBytes: boolean } {
  const innerLimit = Math.max(0, maxJsonBytes - 2)
  let used = 0
  let i = 0
  while (i < s.length) {
    const { step, bytes } = jsonCharBytes(s, i)
    if (i + step > maxChars) {
      return { text: s.slice(0, i), cutByChars: true, cutByBytes: false }
    }
    if (used + bytes > innerLimit) {
      return { text: s.slice(0, i), cutByChars: false, cutByBytes: true }
    }
    used += bytes
    i += step
  }
  return { text: s, cutByChars: false, cutByBytes: false }
}

export function rowJsonBytes(row: string[]): number {
  let total = 3 // "[],"
  for (let i = 0; i < row.length; i++) {
    if (i > 0) total += 1
    total += jsonStringBytes(row[i]!)
  }
  return total
}

export function trimRowToBudget(row: string[], budgetBytes: number): { row: string[]; bytes: number } {
  const out: string[] = []
  let used = 3 // "[],"
  for (let i = 0; i < row.length; i++) {
    const sep = out.length > 0 ? 1 : 0
    const cell = row[i]!
    const cost = jsonStringBytes(cell)
    if (used + sep + cost <= budgetBytes) {
      out.push(cell)
      used += sep + cost
    } else {
      const avail = budgetBytes - used - sep
      if (avail >= 16) {
        const sliced = sliceToJsonBudget(cell, cell.length, avail)
        out.push(sliced.text)
        used += sep + jsonStringBytes(sliced.text)
      }
      break
    }
  }
  return { row: out, bytes: used }
}

export function capText(text: string, missing: string[], maxJsonBytes = MAX_TEXT_BYTES): string {
  const res = sliceToJsonBudget(text, MAX_TEXT_CHARS, maxJsonBytes)
  if (res.cutByChars) {
    missing.push(`Text was cut at ${res.text.length.toLocaleString("en-US")} characters.`)
  } else if (res.cutByBytes) {
    missing.push(`Text was cut at ${res.text.length.toLocaleString("en-US")} characters to fit the size limit.`)
  }
  return res.text
}
