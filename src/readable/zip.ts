/**
 * ZIP reader: lists entries and safely unpacks text entries (nested zips are only listed).
 */
import { kindOf, type Readable } from "../kinds.ts"
import { inspect as inspectZip, unpack as unpackZip } from "../zip.ts"
import {
  capText,
  decodeTextBytes,
  finalize,
  jsonStringBytes,
  MAX_ENTRIES_BYTES,
  MAX_TEXT_BYTES,
  MAX_TEXT_CHARS,
  MAX_ZIP_ENTRIES,
  MAX_ZIP_PART_BYTES,
  MAX_ZIP_TOTAL_BYTES,
} from "./common.ts"

export function readZip(bytes: Uint8Array): Readable {
  const missing: string[] = []
  let info: ReturnType<typeof inspectZip>
  try {
    info = inspectZip(bytes, MAX_ZIP_ENTRIES)
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Invalid zip archive."
    return { kind: "zip", text: "", missing: [`This zip archive is damaged and could not be read (${msg})`] }
  }

  let unpacked: ReturnType<typeof unpackZip> | undefined
  try {
    unpacked = unpackZip(bytes, {
      maxEntries: MAX_ZIP_ENTRIES,
      maxEntryBytes: MAX_ZIP_PART_BYTES,
      maxTotalBytes: MAX_ZIP_TOTAL_BYTES,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Invalid zip archive."
    missing.push(`Could not unpack zip entries safely (${msg})`)
  }

  // Merge any bad reasons discovered during real-byte unpacking onto entries
  if (unpacked) {
    const badByPath = new Map<string, string>()
    for (const b of unpacked.bad) {
      if (!badByPath.has(b.path)) badByPath.set(b.path, b.reason)
    }
    for (const e of info.entries) {
      if (!e.bad) {
        const reason = badByPath.get(e.path)
        if (reason) e.bad = reason
      }
    }
    if (unpacked.truncated && !info.truncated) {
      missing.push(unpacked.truncated)
    }
  }

  // Enforce a byte budget on listed entries so very long paths never exceed parent stdout limit
  const keptEntries: typeof info.entries = []
  let usedEntryBytes = 2 // "[]"
  let entriesCutByBudget = false
  for (const e of info.entries) {
    const cost = 24 + jsonStringBytes(e.path) + String(e.size).length + (e.bad ? 9 + jsonStringBytes(e.bad) : 0)
    if (keptEntries.length > 0 && usedEntryBytes + cost > MAX_ENTRIES_BYTES) {
      entriesCutByBudget = true
      break
    }
    keptEntries.push(e)
    usedEntryBytes += cost
  }

  const entriesTruncated = info.truncated || entriesCutByBudget || keptEntries.length < info.total
  if (entriesTruncated) {
    missing.push(
      `Zip archive lists ${keptEntries.length.toLocaleString("en-US")} of ${info.total.toLocaleString("en-US")} entries.`,
    )
  }

  const badEntries = info.entries.filter(e => e.bad)
  if (badEntries.length > 0) {
    const uniqueReasons = [...new Set(badEntries.map(e => e.bad!))].slice(0, 4).join(" ")
    missing.push(`Skipped ${badEntries.length} unsafe or unreadable ${badEntries.length === 1 ? "entry" : "entries"} in the zip: ${uniqueReasons}`)
  }

  const listLines = keptEntries.map(e => {
    const note = e.bad ? ` [skipped: ${e.bad}]` : ""
    return `${e.path} (${e.size} bytes)${note}`
  })

  const textSections: string[] = []
  if (listLines.length > 0) {
    textSections.push(listLines.join("\n"))
  }

  let usedChars = textSections.reduce((n, s) => n + s.length, 0)
  let usedTextBytes = textSections.reduce((n, s) => n + jsonStringBytes(s), 0)
  let nestedZipCount = 0
  let unreadBinaryCount = 0

  if (unpacked) {
    for (const entry of unpacked.entries) {
      if (usedChars >= MAX_TEXT_CHARS || usedTextBytes >= MAX_TEXT_BYTES) break
      if (entry.bytes.length === 0) continue
      const detected = kindOf({ head: entry.bytes.subarray(0, 4096), name: entry.path })
      // Nested zips are only listed, never unpacked
      if (detected.kind === "zip" || /\.zip$/i.test(entry.path)) {
        nestedZipCount++
        continue
      }
      if (
        detected.kind === "text" ||
        detected.kind === "code" ||
        detected.kind === "table" ||
        detected.kind === "html" ||
        detected.kind === "svg"
      ) {
        const decoded = decodeTextBytes(entry.bytes)
        if (decoded && decoded.trim()) {
          const section = `--- ${entry.path} ---\n${decoded.trimEnd()}`
          textSections.push(section)
          usedChars += section.length + 2
          usedTextBytes += jsonStringBytes(section)
        }
      } else {
        unreadBinaryCount++
      }
    }
  }

  if (nestedZipCount > 0) {
    missing.push(`Nested zip ${nestedZipCount === 1 ? "archive was" : "archives were"} listed only and not unpacked.`)
  }
  if (unreadBinaryCount > 0) {
    missing.push(`${unreadBinaryCount} non-text ${unreadBinaryCount === 1 ? "file" : "files"} inside the zip ${unreadBinaryCount === 1 ? "was" : "were"} listed only.`)
  }
  if (keptEntries.length === 0) {
    missing.push("This zip archive is empty.")
  }

  const text = capText(textSections.join("\n\n"), missing)
  return finalize({
    kind: "zip",
    text,
    entries: keptEntries,
    ...(entriesTruncated ? { total: info.total } : {}),
    missing,
  })
}
