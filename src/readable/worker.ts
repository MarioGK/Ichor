/**
 * Child-process worker dispatch and JSON output budgeting for src/readable.ts --worker.
 */
import { readFileSync, statSync } from "node:fs"
import { scriptSource, type Kind, type Readable } from "../kinds.ts"
import { MOST } from "../limits.ts"
import {
  capText,
  fallback,
  finalize,
  MAX_CHILD_JSON_BYTES,
  MAX_FILE_BYTES,
  MAX_MISSING_ITEMS,
  MAX_TEXT_BYTES,
  MAX_TEXT_CHARS,
  sliceToJsonBudget,
} from "./common.ts"
import { readExcel } from "./excel.ts"
import { readPdf } from "./pdf.ts"
import { readPowerPoint } from "./powerpoint.ts"
import { readTable, readTextKind } from "./text.ts"
import { readWord } from "./word.ts"
import { readZip } from "./zip.ts"

async function parseInWorker(file: string, kind: Kind, name: string): Promise<Readable> {
  if (kind === "oldoffice") {
    return {
      kind,
      text: "",
      missing: ["Old Office binary files (.doc, .xls, .ppt) cannot be read directly. Save as .docx, .xlsx, or .pptx to read them."],
    }
  }
  if (kind === "archive") {
    return {
      kind,
      text: "",
      missing: ["This archive format is not opened automatically."],
    }
  }
  if (kind === "picture") {
    return { kind, text: "", missing: ["Pictures are handled as images rather than extracted as text."] }
  }
  if (kind === "sound") {
    return { kind, text: "", missing: ["Sound files are not transcribed to text here."] }
  }
  if (kind === "video") {
    return { kind, text: "", missing: ["Videos are handled separately rather than extracted as text."] }
  }
  if (kind === "unknown") {
    return { kind, text: "", missing: ["This file format is not recognized and could not be read as text."] }
  }

  let st: ReturnType<typeof statSync>
  try {
    st = statSync(file)
  } catch {
    return { kind, text: "", missing: ["This file could not be opened on disk."] }
  }
  if (!st.isFile()) {
    return { kind, text: "", missing: ["This path is not a regular file."] }
  }
  if (st.size > (kind === "program" ? MOST : MAX_FILE_BYTES)) {
    return { kind, text: "", missing: ["This file is too large to read (limit is 50 MB)."] }
  }

  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(readFileSync(file))
  } catch {
    return { kind, text: "", missing: ["This file could not be read from disk."] }
  }

  switch (kind) {
    case "program": {
      const source = scriptSource(bytes, name)
      if (source === undefined) return fallback(kind, "This program has no readable script source. It was not run.")
      const missing: string[] = []
      return { kind, text: capText(source, missing), missing }
    }
    case "word": return readWord(bytes)
    case "excel": return readExcel(bytes)
    case "powerpoint": return readPowerPoint(bytes)
    case "pdf": return readPdf(bytes)
    case "zip": return readZip(bytes)
    case "table": return readTable(bytes, name)
    case "code":
    case "html":
    case "svg":
    case "text":
      return readTextKind(bytes, kind)
  }
}

function fitReadableJson(res: Readable): string {
  if (res.missing.length > MAX_MISSING_ITEMS) {
    const extra = res.missing.length - MAX_MISSING_ITEMS
    res.missing = [
      ...res.missing.slice(0, MAX_MISSING_ITEMS),
      `And ${extra.toLocaleString("en-US")} more notes omitted to fit the size limit.`,
    ]
  }
  res.missing = res.missing.map(m => (m.length > 500 ? `${m.slice(0, 497)}...` : m))
  let json = JSON.stringify(finalize(res))
  if (Buffer.byteLength(json, "utf8") <= MAX_CHILD_JSON_BYTES) return json

  // Final safety net: tighten text, then sheets/entries, so stdout never trips the parent's 4 MB cap
  if (res.text.length > 0) {
    const shrunk = sliceToJsonBudget(res.text, MAX_TEXT_CHARS, Math.floor(MAX_TEXT_BYTES / 2))
    if (shrunk.cutByBytes || shrunk.cutByChars) {
      res.text = shrunk.text
      res.missing.push("Text was further shortened to fit the size limit.")
    }
    json = JSON.stringify(finalize(res))
    if (Buffer.byteLength(json, "utf8") <= MAX_CHILD_JSON_BYTES) return json
  }

  if (res.sheets) {
    for (let s = res.sheets.length - 1; s >= 0 && Buffer.byteLength(json, "utf8") > MAX_CHILD_JSON_BYTES; s--) {
      const sheet = res.sheets[s]!
      if (sheet.rows.length > 0) {
        const origTotal = sheet.total ?? sheet.rows.length
        sheet.rows = sheet.rows.slice(0, Math.floor(sheet.rows.length / 2))
        sheet.total = origTotal
        json = JSON.stringify(finalize(res))
      }
    }
  }

  if (res.entries && Buffer.byteLength(json, "utf8") > MAX_CHILD_JSON_BYTES) {
    const origTotal = res.total ?? res.entries.length
    while (res.entries.length > 1 && Buffer.byteLength(json, "utf8") > MAX_CHILD_JSON_BYTES) {
      res.entries = res.entries.slice(0, Math.floor(res.entries.length / 2))
      res.total = origTotal
      json = JSON.stringify(finalize(res))
    }
  }

  return json
}

export async function runWorker(): Promise<void> {
  let req: { file?: string; kind?: Kind; name?: string } = {}
  try {
    const raw = await new Response(Bun.stdin.stream()).text()
    req = JSON.parse(raw) as { file?: string; kind?: Kind; name?: string }
  } catch {
    await Bun.write(Bun.stdout, JSON.stringify(fallback("unknown", "Invalid worker request.")))
    return
  }
  const kind: Kind = req.kind ?? "unknown"
  const file = req.file ?? ""
  const name = req.name ?? ""
  try {
    const res = await parseInWorker(file, kind, name)
    await Bun.write(Bun.stdout, fitReadableJson(res))
  } catch {
    await Bun.write(Bun.stdout, JSON.stringify(fallback(kind, "This file could not be read.")))
  }
}
