/**
 * Safe isolated file content reader.
 * All parsing runs in a child process (this file with --worker) with a clean environment,
 * concurrency cap (max 2), wall-clock timeout (~20 s), real RSS memory cap (~500 MB via
 * /proc/<pid>/statm), and bounded IPC output. Never throws for a bad file.
 */
import { existsSync, readFileSync, statSync } from "node:fs"
import { dirname, join, parse, posix, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { MOST } from "./limits.ts"
import { kindOf, scriptSource, type Kind, type Readable } from "./kinds.ts"
import { inspect as inspectZip, unpack as unpackZip } from "./zip.ts"

export type ReadableOptions = {
  timeoutMs?: number
  maxRssBytes?: number
}

const MAX_CONCURRENT = 2
const DEFAULT_TIMEOUT_MS = 20_000
const DEFAULT_MAX_RSS_BYTES = 500 * 1024 * 1024
const MEM_POLL_MS = 20
const MAX_STDOUT_BYTES = 4 * 1024 * 1024
const MAX_CHILD_JSON_BYTES = 3_600_000
const MAX_TEXT_BYTES = 1_500_000
const MAX_SHEETS_BYTES = 2_000_000
const MAX_ENTRIES_BYTES = 2_000_000
const MAX_MISSING_ITEMS = 50
const MAX_STDERR_BYTES = 64 * 1024

const MAX_FILE_BYTES = 64 * 1024 * 1024
const MAX_ZIP_ENTRIES = 2_000
const MAX_ZIP_PART_BYTES = 20 * 1024 * 1024
const MAX_ZIP_TOTAL_BYTES = 50 * 1024 * 1024
const MAX_ROWS = 2_000
const MAX_COLS = 200
const MAX_TEXT_CHARS = 400_000
const MAX_XML_DEPTH = 256
const MAX_XML_NODES = 500_000

// ---------------------------------------------------------------------------
// Parent-side concurrency pool, clean environment, and /proc/<pid>/statm RSS
// ---------------------------------------------------------------------------

let activeWorkers = 0
const waitQueue: (() => void)[] = []

function acquireSlot(): Promise<void> {
  if (activeWorkers < MAX_CONCURRENT) {
    activeWorkers++
    return Promise.resolve()
  }
  return new Promise(resolve => {
    waitQueue.push(() => {
      activeWorkers++
      resolve()
    })
  })
}

function releaseSlot(): void {
  activeWorkers--
  const next = waitQueue.shift()
  if (next) next()
}

function buildChildEnv(): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
  }
  for (const key of ["TMPDIR", "LANG", "LC_ALL", "TZ"] as const) {
    const val = process.env[key]
    if (val) env[key] = val
  }
  return env
}

let cachedPageSize: number | undefined

function pageSize(): number {
  if (cachedPageSize !== undefined) return cachedPageSize
  try {
    const statm = readFileSync("/proc/self/statm", "utf8").trim().split(/\s+/)
    const pages = Number(statm[1])
    const status = readFileSync("/proc/self/status", "utf8")
    const m = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status)
    if (pages > 0 && m) {
      const approx = (Number(m[1]) * 1024) / pages
      let best = 4096
      for (const candidate of [4096, 8192, 16384, 32768, 65536]) {
        if (Math.abs(candidate - approx) < Math.abs(best - approx)) best = candidate
      }
      cachedPageSize = best
      return best
    }
  } catch {
    // Non-Linux or unreadable /proc
  }
  cachedPageSize = 4096
  return 4096
}

function readRssBytes(pid: number): number | undefined {
  try {
    const text = readFileSync(`/proc/${pid}/statm`, "utf8").trim()
    const parts = text.split(/\s+/)
    const resident = Number(parts[1])
    if (!Number.isFinite(resident) || resident < 0) return undefined
    return resident * pageSize()
  } catch {
    return undefined
  }
}

async function readStreamBounded(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  onOverflow?: () => void,
): Promise<{ data: Uint8Array; overflow: boolean }> {
  if (!stream) return { data: new Uint8Array(0), overflow: false }
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let overflow = false
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value || value.length === 0) continue
      if (total + value.length > maxBytes) {
        overflow = true
        onOverflow?.()
        await reader.cancel().catch(() => {})
        break
      }
      chunks.push(value)
      total += value.length
    }
  } catch {
    // Process was likely killed mid-stream
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.length
  }
  return { data: out, overflow }
}

const transientResults = new WeakSet<Readable>()
let spawnedWorkers = 0

/** True when a Readable failed for a passing process reason (timeout, memory, crash, start failure) and should not be cached. */
export function isTransient(res: Readable): boolean {
  return transientResults.has(res)
}

/** Total number of reader child processes started in this parent process. */
export function workerCount(): number {
  return spawnedWorkers
}

function fallback(kind: Kind, reason: string): Readable {
  return { kind, text: "", missing: [reason] }
}

function transientFallback(kind: Kind, reason: string): Readable {
  const res = fallback(kind, reason)
  transientResults.add(res)
  return res
}

function finalize(res: Readable): Readable {
  if (res.kind !== "program" && !res.text.trim() && res.missing.length === 0) {
    res.missing.push("No readable text was found in this file.")
  }
  return res
}

/**
 * Safely reads a file on disk inside an isolated child process and returns a Readable.
 * Never throws for a bad, damaged, encrypted, or hostile file.
 */
export async function readable(
  file: string,
  kind: Kind,
  name: string,
  opts?: ReadableOptions,
): Promise<Readable> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxRssBytes = opts?.maxRssBytes ?? DEFAULT_MAX_RSS_BYTES
  const absFile = resolve(file)
  const workerCwd = parse(import.meta.filename).root || dirname(import.meta.dir)

  await acquireSlot()
  try {
    let proc: ReturnType<typeof Bun.spawn>
    try {
      proc = Bun.spawn(
        [process.execPath, "--no-install", "--no-env-file", import.meta.filename, "--worker"],
        {
          cwd: workerCwd,
          stdin: new TextEncoder().encode(JSON.stringify({ file: absFile, kind, name })),
          stdout: "pipe",
          stderr: "pipe",
          env: buildChildEnv(),
        },
      )
      spawnedWorkers++
    } catch {
      return transientFallback(kind, "Could not start the file reader process.")
    }

    let killReason: "timeout" | "memory" | "output" | undefined
    const killHard = (reason: "timeout" | "memory" | "output") => {
      if (!killReason) killReason = reason
      try {
        proc.kill(9)
      } catch {
        // already exited
      }
    }

    const timer = setTimeout(() => killHard("timeout"), timeoutMs)
    const memTimer = setInterval(() => {
      const rss = readRssBytes(proc.pid)
      if (rss !== undefined && rss > maxRssBytes) {
        killHard("memory")
      }
    }, MEM_POLL_MS)

    try {
      const stdoutStream = proc.stdout && typeof proc.stdout !== "number" ? proc.stdout : null
      const stderrStream = proc.stderr && typeof proc.stderr !== "number" ? proc.stderr : null

      const [outRes, , exitCode] = await Promise.all([
        readStreamBounded(stdoutStream, MAX_STDOUT_BYTES, () => killHard("output")),
        readStreamBounded(stderrStream, MAX_STDERR_BYTES),
        proc.exited,
      ])

      if (killReason === "timeout") {
        return transientFallback(kind, "Reading this file took too long and was stopped.")
      }
      if (killReason === "memory") {
        return transientFallback(kind, "Reading this file used too much memory and was stopped.")
      }
      if (killReason === "output" || outRes.overflow) {
        return transientFallback(kind, "This file produced too much output and was stopped.")
      }
      if (exitCode !== 0 || outRes.data.length === 0) {
        return transientFallback(kind, "This file could not be read because the reader stopped unexpectedly.")
      }

      try {
        const parsed = JSON.parse(new TextDecoder("utf-8").decode(outRes.data)) as Readable
        if (!parsed || typeof parsed !== "object" || typeof parsed.text !== "string" || !Array.isArray(parsed.missing)) {
          return transientFallback(kind, "This file produced an unreadable result.")
        }
        return finalize(parsed)
      } catch {
        return transientFallback(kind, "This file produced an unreadable result.")
      }
    } finally {
      clearTimeout(timer)
      clearInterval(memTimer)
      try {
        proc.kill(9)
      } catch {
        // already exited
      }
      await proc.exited.catch(() => {})
    }
  } finally {
    releaseSlot()
  }
}

// ---------------------------------------------------------------------------
// Safe tolerant XML reader (5 standard entities + numeric refs, refuses DOCTYPE)
// ---------------------------------------------------------------------------

class DoctypeError extends Error {
  constructor() {
    super("XML contains a disallowed DOCTYPE declaration.")
    this.name = "DoctypeError"
  }
}

type XmlNode = {
  tag: string
  local: string
  attrs: Record<string, string>
  children: (XmlNode | string)[]
}

function decodeXmlEntities(s: string): string {
  if (!s.includes("&")) return s
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (full, body: string) => {
    switch (body) {
      case "amp": return "&"
      case "lt": return "<"
      case "gt": return ">"
      case "quot": return "\""
      case "apos": return "'"
    }
    if (body[0] === "#") {
      const cp = body[1] === "x" || body[1] === "X"
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10)
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        return ""
      }
      return String.fromCodePoint(cp)
    }
    return full
  })
}

function localNameOf(tag: string): string {
  const colon = tag.indexOf(":")
  return colon >= 0 ? tag.slice(colon + 1) : tag
}

function parseXmlAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  let i = 0
  const len = raw.length
  while (i < len) {
    while (i < len && raw.charCodeAt(i) <= 32) i++
    if (i >= len) break
    const nameStart = i
    while (i < len && raw.charCodeAt(i) > 32 && raw[i] !== "=" && raw[i] !== "/") i++
    const name = raw.slice(nameStart, i)
    if (!name) {
      i++
      continue
    }
    while (i < len && raw.charCodeAt(i) <= 32) i++
    if (raw[i] !== "=") {
      attrs[name] = ""
      continue
    }
    i++ // skip '='
    while (i < len && raw.charCodeAt(i) <= 32) i++
    if (i >= len) {
      attrs[name] = ""
      break
    }
    const quote = raw[i]
    if (quote === "\"" || quote === "'") {
      i++
      const valStart = i
      const end = raw.indexOf(quote, i)
      if (end < 0) {
        attrs[name] = decodeXmlEntities(raw.slice(valStart))
        break
      }
      attrs[name] = decodeXmlEntities(raw.slice(valStart, end))
      i = end + 1
    } else {
      const valStart = i
      while (i < len && raw.charCodeAt(i) > 32) i++
      attrs[name] = decodeXmlEntities(raw.slice(valStart, i))
    }
  }
  return attrs
}

function findTagClose(xml: string, from: number): number {
  let quote: string | undefined
  for (let i = from; i < xml.length; i++) {
    const ch = xml[i]
    if (quote) {
      if (ch === quote) quote = undefined
    } else if (ch === "\"" || ch === "'") {
      quote = ch
    } else if (ch === ">") {
      return i
    }
  }
  return -1
}

function parseXml(xml: string): XmlNode {
  const root: XmlNode = { tag: "#root", local: "#root", attrs: {}, children: [] }
  const stack: XmlNode[] = [root]
  let i = 0
  let nodes = 0
  const len = xml.length

  while (i < len) {
    const lt = xml.indexOf("<", i)
    if (lt < 0) {
      const tail = xml.slice(i)
      if (tail) stack[stack.length - 1]!.children.push(decodeXmlEntities(tail))
      break
    }
    if (lt > i) {
      stack[stack.length - 1]!.children.push(decodeXmlEntities(xml.slice(i, lt)))
    }

    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4)
      i = end < 0 ? len : end + 3
      continue
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9)
      const text = end < 0 ? xml.slice(lt + 9) : xml.slice(lt + 9, end)
      if (text) stack[stack.length - 1]!.children.push(text)
      i = end < 0 ? len : end + 3
      continue
    }
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2)
      i = end < 0 ? len : end + 2
      continue
    }
    if (xml[lt + 1] === "!") {
      const head = xml.slice(lt, lt + 12).toUpperCase()
      if (head.startsWith("<!DOCTYPE") || head.startsWith("<!ENTITY")) {
        throw new DoctypeError()
      }
      const end = findTagClose(xml, lt + 2)
      i = end < 0 ? len : end + 1
      continue
    }

    const gt = findTagClose(xml, lt + 1)
    if (gt < 0) break

    const inside = xml.slice(lt + 1, gt).trim()
    i = gt + 1
    if (!inside) continue

    if (inside[0] === "/") {
      const closeTag = inside.slice(1).trim()
      for (let s = stack.length - 1; s >= 1; s--) {
        if (stack[s]!.tag === closeTag || stack[s]!.local === localNameOf(closeTag)) {
          stack.length = s
          break
        }
      }
      continue
    }

    const selfClosing = inside.endsWith("/")
    const body = selfClosing ? inside.slice(0, -1).trimEnd() : inside
    let sp = 0
    while (sp < body.length && body.charCodeAt(sp) > 32) sp++
    const tag = body.slice(0, sp)
    if (!tag) continue
    const attrStr = body.slice(sp)

    nodes++
    if (nodes > MAX_XML_NODES) break

    const node: XmlNode = {
      tag,
      local: localNameOf(tag),
      attrs: attrStr ? parseXmlAttrs(attrStr) : {},
      children: [],
    }
    stack[stack.length - 1]!.children.push(node)
    if (!selfClosing && stack.length < MAX_XML_DEPTH) {
      stack.push(node)
    }
  }

  return root
}

function attrOf(node: XmlNode, local: string): string | undefined {
  if (local in node.attrs) return node.attrs[local]
  const suffix = `:${local}`
  for (const [k, v] of Object.entries(node.attrs)) {
    if (k.endsWith(suffix)) return v
  }
  return undefined
}

function relIdOf(node: XmlNode): string | undefined {
  if ("r:id" in node.attrs) return node.attrs["r:id"]
  for (const [k, v] of Object.entries(node.attrs)) {
    if (k.endsWith(":id")) return v
  }
  return node.attrs["id"]
}

function childElements(node: XmlNode, local?: string): XmlNode[] {
  const out: XmlNode[] = []
  for (const c of node.children) {
    if (typeof c !== "string" && (!local || c.local === local)) out.push(c)
  }
  return out
}

function findFirst(node: XmlNode, local: string): XmlNode | undefined {
  for (const c of node.children) {
    if (typeof c === "string") continue
    if (c.local === local) return c
    const found = findFirst(c, local)
    if (found) return found
  }
  return undefined
}

function findAll(node: XmlNode, local: string, out: XmlNode[] = []): XmlNode[] {
  for (const c of node.children) {
    if (typeof c === "string") continue
    if (c.local === local) out.push(c)
    findAll(c, local, out)
  }
  return out
}

function textContent(node: XmlNode): string {
  let out = ""
  for (const c of node.children) {
    out += typeof c === "string" ? c : textContent(c)
  }
  return out
}

// ---------------------------------------------------------------------------
// Text decoding & truncation helpers
// ---------------------------------------------------------------------------

function decodeTextBytes(bytes: Uint8Array): string | undefined {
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

function jsonStringBytes(s: string): number {
  let total = 2
  for (let i = 0; i < s.length; ) {
    const { step, bytes } = jsonCharBytes(s, i)
    total += bytes
    i += step
  }
  return total
}

function sliceToJsonBudget(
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

function rowJsonBytes(row: string[]): number {
  let total = 3 // "[],"
  for (let i = 0; i < row.length; i++) {
    if (i > 0) total += 1
    total += jsonStringBytes(row[i]!)
  }
  return total
}

function trimRowToBudget(row: string[], budgetBytes: number): { row: string[]; bytes: number } {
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

function capText(text: string, missing: string[], maxJsonBytes = MAX_TEXT_BYTES): string {
  const res = sliceToJsonBudget(text, MAX_TEXT_CHARS, maxJsonBytes)
  if (res.cutByChars) {
    missing.push(`Text was cut at ${res.text.length.toLocaleString("en-US")} characters.`)
  } else if (res.cutByBytes) {
    missing.push(`Text was cut at ${res.text.length.toLocaleString("en-US")} characters to fit the size limit.`)
  }
  return res.text
}

function isOle2(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0
}

function resolveRelPath(basePart: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1)
  const dir = posix.dirname(basePart)
  return posix.normalize(dir === "." ? target : posix.join(dir, target))
}

function parseRels(xml: string, basePart: string): Map<string, { target: string; type: string }> {
  const doc = parseXml(xml)
  const rels = new Map<string, { target: string; type: string }>()
  for (const rel of findAll(doc, "Relationship")) {
    const id = attrOf(rel, "Id")
    const target = attrOf(rel, "Target")
    const type = attrOf(rel, "Type") ?? ""
    const targetMode = attrOf(rel, "TargetMode")
    if (!id || !target || targetMode === "External") continue
    rels.set(id, { target: resolveRelPath(basePart, target), type })
  }
  return rels
}

function unpackOfficeParts(bytes: Uint8Array, missing: string[]): Map<string, Uint8Array> | undefined {
  let res: ReturnType<typeof unpackZip>
  try {
    res = unpackZip(bytes, {
      maxEntries: MAX_ZIP_ENTRIES,
      maxEntryBytes: MAX_ZIP_PART_BYTES,
      maxTotalBytes: MAX_ZIP_TOTAL_BYTES,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Archive is damaged."
    missing.push(`This file is damaged and could not be unpacked (${msg})`)
    return undefined
  }
  if (res.truncated) missing.push(res.truncated)
  if (res.bad.length > 0) {
    const reasons = [...new Set(res.bad.map(b => b.reason))].slice(0, 3).join(" ")
    missing.push(`Skipped ${res.bad.length} unsafe or damaged part${res.bad.length === 1 ? "" : "s"} in the file: ${reasons}`)
  }
  const map = new Map<string, Uint8Array>()
  for (const e of res.entries) {
    map.set(e.path.toLowerCase(), e.bytes)
  }
  return map
}

function partText(parts: Map<string, Uint8Array>, path: string): string | undefined {
  const raw = parts.get(path.toLowerCase())
  if (!raw) return undefined
  return new TextDecoder("utf-8").decode(raw)
}

// ---------------------------------------------------------------------------
// Word (.docx)
// ---------------------------------------------------------------------------

function readWord(bytes: Uint8Array): Readable {
  const missing: string[] = []
  if (isOle2(bytes)) {
    return {
      kind: "word",
      text: "",
      missing: ["This Word file is password-protected or uses an older binary format and could not be read."],
    }
  }
  const parts = unpackOfficeParts(bytes, missing)
  if (!parts) return { kind: "word", text: "", missing }

  const docXml = partText(parts, "word/document.xml")
  if (!docXml) {
    missing.push("This Word document is missing word/document.xml and could not be read.")
    return { kind: "word", text: "", missing }
  }

  try {
    const doc = parseXml(docXml)

    // Heading styles map from word/styles.xml
    const headingStyles = new Map<string, number>()
    const stylesXml = partText(parts, "word/styles.xml")
    if (stylesXml) {
      const stylesDoc = parseXml(stylesXml)
      for (const st of findAll(stylesDoc, "style")) {
        const id = attrOf(st, "styleId")
        if (!id) continue
        const nameNode = findFirst(st, "name")
        const styleName = (nameNode ? attrOf(nameNode, "val") : "") ?? ""
        const m = /^heading\s*([1-6])$/i.exec(styleName) ?? /^Heading([1-6])$/i.exec(id)
        if (m) {
          headingStyles.set(id, Number(m[1]))
        } else if (/^title$/i.test(styleName) || /^title$/i.test(id)) {
          headingStyles.set(id, 1)
        }
      }
    }

    // List numbering formats from word/numbering.xml
    const numFmts = new Map<string, Map<number, string>>()
    const numberingXml = partText(parts, "word/numbering.xml")
    if (numberingXml) {
      const numDoc = parseXml(numberingXml)
      const abstractFmts = new Map<string, Map<number, string>>()
      for (const abs of findAll(numDoc, "abstractNum")) {
        const absId = attrOf(abs, "abstractNumId")
        if (!absId) continue
        const lvls = new Map<number, string>()
        for (const lvl of childElements(abs, "lvl")) {
          const ilvl = Number(attrOf(lvl, "ilvl") ?? "0")
          const fmtNode = findFirst(lvl, "numFmt")
          const fmt = fmtNode ? (attrOf(fmtNode, "val") ?? "decimal") : "decimal"
          lvls.set(ilvl, fmt)
        }
        abstractFmts.set(absId, lvls)
      }
      for (const num of findAll(numDoc, "num")) {
        const numId = attrOf(num, "numId")
        const absNode = findFirst(num, "abstractNumId")
        const absId = absNode ? attrOf(absNode, "val") : undefined
        if (numId && absId && abstractFmts.has(absId)) {
          numFmts.set(numId, abstractFmts.get(absId)!)
        }
      }
    }

    let imageCount = 0
    for (const k of parts.keys()) {
      if (k.startsWith("word/media/")) imageCount++
    }
    if (parts.has("word/vbaproject.bin")) {
      missing.push("This Word document contains macros that were not run or read.")
    }

    const referencedFootnotes: string[] = []
    const referencedEndnotes: string[] = []
    const listCounters = new Map<string, number>()

    function extractInline(node: XmlNode): string {
      let out = ""
      for (const child of node.children) {
        if (typeof child === "string") continue
        switch (child.local) {
          case "pPr":
          case "rPr":
          case "del":
          case "instrText":
          case "fldChar":
          case "Fallback":
            break
          case "t":
            out += textContent(child)
            break
          case "tab":
            out += "\t"
            break
          case "br":
          case "cr":
            out += "\n"
            break
          case "noBreakHyphen":
            out += "-"
            break
          case "footnoteReference": {
            const id = attrOf(child, "id")
            if (id) {
              out += `[^${id}]`
              if (!referencedFootnotes.includes(id)) referencedFootnotes.push(id)
            }
            break
          }
          case "endnoteReference": {
            const id = attrOf(child, "id")
            if (id) {
              out += `[^e${id}]`
              if (!referencedEndnotes.includes(id)) referencedEndnotes.push(id)
            }
            break
          }
          case "drawing":
          case "pict":
          case "imagedata":
            imageCount++
            break
          default:
            out += extractInline(child)
            break
        }
      }
      return out
    }

    function formatParagraph(p: XmlNode): string {
      const raw = extractInline(p).trim()
      if (!raw) return ""
      const pPr = childElements(p, "pPr")[0]
      let headingLevel = 0
      let listPrefix = ""
      if (pPr) {
        const pStyle = childElements(pPr, "pStyle")[0]
        const styleId = pStyle ? attrOf(pStyle, "val") : undefined
        if (styleId && headingStyles.has(styleId)) {
          headingLevel = headingStyles.get(styleId)!
        } else if (styleId && /^Heading([1-6])$/i.test(styleId)) {
          headingLevel = Number(styleId.slice(7))
        }
        if (!headingLevel) {
          const outline = childElements(pPr, "outlineLvl")[0]
          const lvl = outline ? Number(attrOf(outline, "val")) : NaN
          if (Number.isInteger(lvl) && lvl >= 0 && lvl <= 5) {
            headingLevel = lvl + 1
          }
        }
        const numPr = childElements(pPr, "numPr")[0]
        if (numPr && !headingLevel) {
          const numIdNode = childElements(numPr, "numId")[0]
          const ilvlNode = childElements(numPr, "ilvl")[0]
          const numId = numIdNode ? attrOf(numIdNode, "val") : undefined
          const ilvl = Number((ilvlNode ? attrOf(ilvlNode, "val") : undefined) ?? "0")
          if (numId && numId !== "0") {
            const fmt = numFmts.get(numId)?.get(ilvl) ?? "bullet"
            if (fmt !== "none") {
              const indent = "  ".repeat(Math.min(ilvl, 6))
              if (fmt === "bullet") {
                listPrefix = `${indent}- `
              } else {
                const counterKey = `${numId}:${ilvl}`
                const next = (listCounters.get(counterKey) ?? 0) + 1
                listCounters.set(counterKey, next)
                listPrefix = `${indent}${next}. `
              }
            }
          }
        }
      }
      if (headingLevel > 0) return `${"#".repeat(headingLevel)} ${raw}`
      if (listPrefix) return `${listPrefix}${raw}`
      return raw
    }

    function formatTable(tbl: XmlNode): string {
      const rows: string[][] = []
      for (const tr of childElements(tbl, "tr")) {
        const cells: string[] = []
        for (const tc of childElements(tr, "tc")) {
          const cellParts: string[] = []
          for (const child of childElements(tc)) {
            if (child.local === "p") {
              const t = extractInline(child).trim()
              if (t) cellParts.push(t)
            } else if (child.local === "tbl") {
              cellParts.push(formatTable(child))
            }
          }
          cells.push(cellParts.join(" ").replace(/\|/g, "\\|").replace(/\r?\n/g, " "))
        }
        if (cells.length > 0) rows.push(cells)
      }
      if (rows.length === 0) return ""
      const colCount = Math.max(...rows.map(r => r.length))
      const lines: string[] = []
      for (let r = 0; r < rows.length; r++) {
        const padded = rows[r]!.slice()
        while (padded.length < colCount) padded.push("")
        lines.push(`| ${padded.join(" | ")} |`)
        if (r === 0) {
          lines.push(`| ${padded.map(() => "---").join(" | ")} |`)
        }
      }
      return lines.join("\n")
    }

    const blocks: string[] = []
    const body = findFirst(doc, "body") ?? doc
    for (const child of childElements(body)) {
      if (child.local === "p") {
        const line = formatParagraph(child)
        if (line) blocks.push(line)
      } else if (child.local === "tbl") {
        const tbl = formatTable(child)
        if (tbl) blocks.push(tbl)
      } else if (child.local === "sdt") {
        const content = findFirst(child, "sdtContent")
        if (content) {
          for (const inner of childElements(content)) {
            if (inner.local === "p") {
              const line = formatParagraph(inner)
              if (line) blocks.push(line)
            } else if (inner.local === "tbl") {
              const tbl = formatTable(inner)
              if (tbl) blocks.push(tbl)
            }
          }
        }
      }
    }

    // Footnotes
    const footnotesXml = partText(parts, "word/footnotes.xml")
    if (footnotesXml) {
      const fnDoc = parseXml(footnotesXml)
      const fnMap = new Map<string, string>()
      for (const fn of findAll(fnDoc, "footnote")) {
        const type = attrOf(fn, "type")
        if (type === "separator" || type === "continuationSeparator") continue
        const id = attrOf(fn, "id")
        if (!id) continue
        const lines: string[] = []
        for (const p of findAll(fn, "p")) {
          const t = extractInline(p).trim()
          if (t) lines.push(t)
        }
        if (lines.length > 0) fnMap.set(id, lines.join(" "))
      }
      if (fnMap.size > 0) {
        const orderedIds = [
          ...referencedFootnotes.filter(id => fnMap.has(id)),
          ...[...fnMap.keys()].filter(id => !referencedFootnotes.includes(id)),
        ]
        blocks.push(orderedIds.map(id => `[^${id}]: ${fnMap.get(id)!}`).join("\n"))
      }
    }

    // Endnotes
    const endnotesXml = partText(parts, "word/endnotes.xml")
    if (endnotesXml) {
      const enDoc = parseXml(endnotesXml)
      const enMap = new Map<string, string>()
      for (const en of findAll(enDoc, "endnote")) {
        const type = attrOf(en, "type")
        if (type === "separator" || type === "continuationSeparator") continue
        const id = attrOf(en, "id")
        if (!id) continue
        const lines: string[] = []
        for (const p of findAll(en, "p")) {
          const t = extractInline(p).trim()
          if (t) lines.push(t)
        }
        if (lines.length > 0) enMap.set(id, lines.join(" "))
      }
      if (enMap.size > 0) {
        const orderedIds = [
          ...referencedEndnotes.filter(id => enMap.has(id)),
          ...[...enMap.keys()].filter(id => !referencedEndnotes.includes(id)),
        ]
        blocks.push(orderedIds.map(id => `[^e${id}]: ${enMap.get(id)!}`).join("\n"))
      }
    }

    if (imageCount > 0) {
      missing.push("This Word document contains pictures that were not read.")
    }

    const text = capText(blocks.join("\n\n"), missing)
    return finalize({ kind: "word", text, missing })
  } catch (err) {
    if (err instanceof DoctypeError) {
      return {
        kind: "word",
        text: "",
        missing: ["This Word document contains a disallowed XML DOCTYPE declaration and was refused."],
      }
    }
    return {
      kind: "word",
      text: "",
      missing: ["This Word document is damaged and could not be read."],
    }
  }
}

// ---------------------------------------------------------------------------
// Excel (.xlsx)
// ---------------------------------------------------------------------------

type DateFmtKind = "date" | "datetime" | "time" | "other"

const BUILTIN_DATE_IDS = new Set([
  14, 15, 16, 17, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36,
  50, 51, 52, 53, 54, 55, 56, 57, 58, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81,
])
const BUILTIN_TIME_IDS = new Set([18, 19, 20, 21, 45, 46, 47])

function classifyFormatCode(code: string): DateFmtKind {
  // Use first section before ';'
  const first = code.split(";", 1)[0] ?? ""
  // Remove quoted literals, escaped chars, spacing (_x), fills (*x)
  let cleaned = first
    .replace(/"[^"]*"/g, "")
    .replace(/\\./g, "")
    .replace(/_./g, "")
    .replace(/\*./g, "")
  const hasElapsedTime = /\[(h+|m+|s+)\]/i.test(cleaned)
  cleaned = cleaned.replace(/\[[^\]]*\]/g, "")
  if (/general/i.test(cleaned)) return "other"
  const lower = cleaned.toLowerCase()
  const hasYearOrDay = /[yd]/.test(lower)
  const hasTime = hasElapsedTime || /[hs]/.test(lower) || /am\/pm|a\/p/.test(lower)
  const hasMonth = !hasTime && /m/.test(lower)
  const hasDate = hasYearOrDay || hasMonth
  if (hasDate && hasTime) return "datetime"
  if (hasDate) return "date"
  if (hasTime) return "time"
  return "other"
}

function classifyNumFmt(numFmtId: number, custom: Map<number, string>): DateFmtKind {
  const customCode = custom.get(numFmtId)
  if (customCode !== undefined) return classifyFormatCode(customCode)
  if (numFmtId === 22) return "datetime"
  if (BUILTIN_DATE_IDS.has(numFmtId)) return "date"
  if (BUILTIN_TIME_IDS.has(numFmtId)) return "time"
  return "other"
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

function formatExcelDate(serial: number, kind: DateFmtKind, date1904: boolean): string {
  if (!Number.isFinite(serial)) return String(serial)
  let wholeDays = Math.floor(serial)
  const frac = serial - wholeDays
  let totalSec = Math.round(frac * 86400)
  if (totalSec >= 86400) {
    wholeDays += 1
    totalSec -= 86400
  }
  const hh = Math.floor(totalSec / 3600)
  const mm = Math.floor((totalSec % 3600) / 60)
  const ss = totalSec % 60
  const timeStr = `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`

  if (kind === "time" && wholeDays === 0) return timeStr

  let dateStr: string
  if (date1904) {
    const d = new Date(Date.UTC(1904, 0, 1) + wholeDays * 86_400_000)
    dateStr = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
  } else if (wholeDays === 60) {
    dateStr = "1900-02-29"
  } else {
    const epoch = wholeDays >= 61 ? Date.UTC(1899, 11, 30) : Date.UTC(1899, 11, 31)
    const d = new Date(epoch + wholeDays * 86_400_000)
    dateStr = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
  }

  if (kind === "datetime" || (kind === "time" && wholeDays !== 0) || totalSec > 0) {
    return `${dateStr} ${timeStr}`
  }
  return dateStr
}

function parseCellRef(ref: string): { col: number; row: number } | undefined {
  let i = 0
  let col = 0
  while (i < ref.length) {
    const c = ref.charCodeAt(i)
    if (c >= 65 && c <= 90) {
      col = col * 26 + (c - 64)
    } else if (c >= 97 && c <= 122) {
      col = col * 26 + (c - 96)
    } else {
      break
    }
    i++
  }
  if (col === 0) return undefined
  const row = Number(ref.slice(i))
  if (!Number.isInteger(row) || row <= 0) return undefined
  return { col: col - 1, row }
}

function parseDimensionMaxRow(ref: string): number | undefined {
  const parts = ref.split(":")
  const last = parts[parts.length - 1]
  if (!last) return undefined
  return parseCellRef(last)?.row
}

/**
 * Streaming worksheet scanner that refuses DOCTYPE, never allocates arrays from
 * claimed dimensions or sparse row numbers, and enforces row (2,000) and column (200) limits.
 */
function parseWorksheetStreaming(
  xml: string,
  sharedStrings: string[],
  cellStyleFormats: DateFmtKind[],
  date1904: boolean,
  rowBudgetBytes: number,
  allowTrimFirstRow: boolean,
): {
  rows: string[][]
  totalRows: number
  claimedRows: number
  colsTruncated: boolean
  hasDrawing: boolean
  usedRowBytes: number
  budgetHit: boolean
  rowTrimmed: boolean
} {
  const rows: string[][] = []
  let actualRowCount = 0
  let maxRowNum = 0
  let claimedRows = 0
  let colsTruncated = false
  let hasDrawing = false
  let usedRowBytes = 0
  let budgetHit = rowBudgetBytes <= 0
  let rowTrimmed = false

  // State machine for <row> -> <c> -> <v> / <is><t>
  let inRow = false
  let storeRow = false
  let currentRow: string[] = []
  let nextCol = 0

  let inCell = false
  let cellCol = 0
  let cellType = ""
  let cellStyle = -1
  let cellVal = ""
  let cellHasVal = false
  let cellInline = ""

  let inV = false
  let inIs = false
  let inT = false
  let inRPh = false

  let i = 0
  const len = xml.length
  while (i < len) {
    const lt = xml.indexOf("<", i)
    if (lt < 0) break

    if (lt > i && storeRow && inCell) {
      if (inV) {
        cellVal += decodeXmlEntities(xml.slice(i, lt))
        cellHasVal = true
      } else if (inIs && inT && !inRPh) {
        cellInline += decodeXmlEntities(xml.slice(i, lt))
      }
    }

    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4)
      i = end < 0 ? len : end + 3
      continue
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9)
      const txt = end < 0 ? xml.slice(lt + 9) : xml.slice(lt + 9, end)
      if (storeRow && inCell) {
        if (inV) { cellVal += txt; cellHasVal = true }
        else if (inIs && inT && !inRPh) cellInline += txt
      }
      i = end < 0 ? len : end + 3
      continue
    }
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2)
      i = end < 0 ? len : end + 2
      continue
    }
    if (xml[lt + 1] === "!") {
      const head = xml.slice(lt, lt + 12).toUpperCase()
      if (head.startsWith("<!DOCTYPE") || head.startsWith("<!ENTITY")) {
        throw new DoctypeError()
      }
      const end = findTagClose(xml, lt + 2)
      i = end < 0 ? len : end + 1
      continue
    }

    const gt = findTagClose(xml, lt + 1)
    if (gt < 0) break
    const inside = xml.slice(lt + 1, gt).trim()
    i = gt + 1
    if (!inside) continue

    if (inside[0] === "/") {
      const local = localNameOf(inside.slice(1).trim())
      if (local === "v") {
        inV = false
      } else if (local === "t") {
        inT = false
      } else if (local === "rPh") {
        inRPh = false
      } else if (local === "is") {
        inIs = false
      } else if (local === "c") {
        if (storeRow && inCell) {
          let formatted = ""
          if (cellType === "s") {
            const idx = Number(cellVal)
            formatted = Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx]! : ""
          } else if (cellType === "inlineStr") {
            formatted = cellInline
          } else if (cellType === "str" || cellType === "e" || cellType === "d") {
            formatted = cellVal
          } else if (cellType === "b") {
            formatted = cellVal === "1" || cellVal.toLowerCase() === "true" ? "TRUE" : "FALSE"
          } else if (cellHasVal && cellVal !== "") {
            const fmtKind = cellStyle >= 0 && cellStyle < cellStyleFormats.length
              ? cellStyleFormats[cellStyle]!
              : "other"
            const num = Number(cellVal)
            if (fmtKind !== "other" && Number.isFinite(num)) {
              formatted = formatExcelDate(num, fmtKind, date1904)
            } else {
              formatted = cellVal
            }
          }
          if (cellCol < MAX_COLS) {
            while (currentRow.length <= cellCol) currentRow.push("")
            currentRow[cellCol] = formatted
          } else {
            colsTruncated = true
          }
        }
        inCell = false
        inV = false
        inIs = false
        inT = false
        inRPh = false
      } else if (local === "row") {
        if (storeRow && inRow) {
          // Trim trailing empty cells
          while (currentRow.length > 0 && currentRow[currentRow.length - 1] === "") {
            currentRow.pop()
          }
          const cost = rowJsonBytes(currentRow)
          if (usedRowBytes + cost <= rowBudgetBytes) {
            rows.push(currentRow)
            usedRowBytes += cost
          } else if (rows.length === 0 && allowTrimFirstRow && rowBudgetBytes >= 64) {
            const trimmed = trimRowToBudget(currentRow, rowBudgetBytes)
            rows.push(trimmed.row)
            usedRowBytes += trimmed.bytes
            budgetHit = true
            rowTrimmed = true
          } else {
            budgetHit = true
          }
        }
        inRow = false
        storeRow = false
        currentRow = []
      }
      continue
    }

    const selfClosing = inside.endsWith("/")
    const body = selfClosing ? inside.slice(0, -1).trimEnd() : inside
    let sp = 0
    while (sp < body.length && body.charCodeAt(sp) > 32) sp++
    const local = localNameOf(body.slice(0, sp))
    const attrStr = body.slice(sp)

    if (local === "dimension") {
      const attrs = parseXmlAttrs(attrStr)
      if (attrs.ref) {
        const dimRow = parseDimensionMaxRow(attrs.ref)
        if (dimRow && dimRow > claimedRows) claimedRows = dimRow
      }
    } else if (local === "drawing" || local === "picture") {
      hasDrawing = true
    } else if (local === "row") {
      actualRowCount++
      if (attrStr) {
        const attrs = parseXmlAttrs(attrStr)
        const r = Number(attrs.r)
        if (Number.isInteger(r) && r > maxRowNum) maxRowNum = r
      }
      if (!selfClosing) {
        inRow = true
        storeRow = actualRowCount <= MAX_ROWS && !budgetHit
        currentRow = []
        nextCol = 0
      }
    } else if (local === "c" && inRow) {
      if (storeRow && !selfClosing) {
        const attrs = attrStr ? parseXmlAttrs(attrStr) : {}
        const ref = attrs.r ? parseCellRef(attrs.r) : undefined
        cellCol = ref ? ref.col : nextCol
        nextCol = cellCol + 1
        cellType = attrs.t ?? ""
        cellStyle = attrs.s !== undefined ? Number(attrs.s) : -1
        cellVal = ""
        cellHasVal = false
        cellInline = ""
        inCell = true
        inV = false
        inIs = false
        inT = false
        inRPh = false
      }
    } else if (inCell && storeRow && !selfClosing) {
      if (local === "v") inV = true
      else if (local === "is") inIs = true
      else if (local === "t") inT = true
      else if (local === "rPh") inRPh = true
    }
  }

  return {
    rows,
    totalRows: Math.max(actualRowCount, maxRowNum),
    claimedRows: Math.max(claimedRows, maxRowNum, actualRowCount),
    colsTruncated,
    hasDrawing,
    usedRowBytes,
    budgetHit,
    rowTrimmed,
  }
}

function readExcel(bytes: Uint8Array): Readable {
  const missing: string[] = []
  if (isOle2(bytes)) {
    return {
      kind: "excel",
      text: "",
      missing: ["This Excel file is password-protected or uses an older binary format and could not be read."],
    }
  }
  const parts = unpackOfficeParts(bytes, missing)
  if (!parts) return { kind: "excel", text: "", missing }

  const wbXml = partText(parts, "xl/workbook.xml")
  if (!wbXml) {
    missing.push("This Excel workbook is missing xl/workbook.xml and could not be read.")
    return { kind: "excel", text: "", missing }
  }

  try {
    const wbDoc = parseXml(wbXml)
    const wbPr = findFirst(wbDoc, "workbookPr")
    const date1904Attr = wbPr ? attrOf(wbPr, "date1904") : undefined
    const date1904 = date1904Attr === "1" || date1904Attr === "true"

    const relsXml = partText(parts, "xl/_rels/workbook.xml.rels")
    const rels = relsXml ? parseRels(relsXml, "xl/workbook.xml") : new Map<string, { target: string; type: string }>()

    // Shared strings
    const sharedStrings: string[] = []
    const ssXml = partText(parts, "xl/sharedStrings.xml")
    if (ssXml) {
      const ssDoc = parseXml(ssXml)
      for (const si of findAll(ssDoc, "si")) {
        let s = ""
        const collectT = (node: XmlNode) => {
          for (const c of node.children) {
            if (typeof c === "string") continue
            if (c.local === "rPh") continue
            if (c.local === "t") s += textContent(c)
            else collectT(c)
          }
        }
        collectT(si)
        sharedStrings.push(s)
      }
    }

    // Styles & number formats
    const cellStyleFormats: DateFmtKind[] = []
    const stylesXml = partText(parts, "xl/styles.xml")
    if (stylesXml) {
      const stDoc = parseXml(stylesXml)
      const customFmts = new Map<number, string>()
      for (const nf of findAll(stDoc, "numFmt")) {
        const id = Number(attrOf(nf, "numFmtId"))
        const code = attrOf(nf, "formatCode")
        if (Number.isFinite(id) && code !== undefined) customFmts.set(id, code)
      }
      const cellXfs = findFirst(stDoc, "cellXfs")
      if (cellXfs) {
        for (const xf of childElements(cellXfs, "xf")) {
          const id = Number(attrOf(xf, "numFmtId") ?? "0")
          cellStyleFormats.push(classifyNumFmt(id, customFmts))
        }
      }
    }

    let hasMedia = false
    for (const k of parts.keys()) {
      if (k.startsWith("xl/media/")) hasMedia = true
    }
    if (parts.has("xl/vbaproject.bin")) {
      missing.push("This Excel workbook contains macros that were not run or read.")
    }

    const sheets: { name: string; rows: string[][]; total?: number }[] = []
    const textSections: string[] = []
    let remainingSheetBytes = MAX_SHEETS_BYTES
    let totalKeptRows = 0
    let textChars = 0
    let textBytes = 0

    const sheetNodes = findAll(wbDoc, "sheet")
    for (let idx = 0; idx < sheetNodes.length; idx++) {
      const sNode = sheetNodes[idx]!
      const sheetName = attrOf(sNode, "name") ?? `Sheet ${idx + 1}`
      const rid = relIdOf(sNode)
      const target = (rid ? rels.get(rid)?.target : undefined) ?? `xl/worksheets/sheet${idx + 1}.xml`
      const wsXml = partText(parts, target)
      if (!wsXml) {
        missing.push(`Sheet "${sheetName}" could not be found in the workbook.`)
        continue
      }

      const wrapperBytes = jsonStringBytes(sheetName) + 48
      const rowBudget = Math.max(0, remainingSheetBytes - wrapperBytes)
      const parsed = parseWorksheetStreaming(
        wsXml,
        sharedStrings,
        cellStyleFormats,
        date1904,
        rowBudget,
        totalKeptRows === 0,
      )
      if (parsed.hasDrawing) hasMedia = true

      remainingSheetBytes = Math.max(0, remainingSheetBytes - wrapperBytes - parsed.usedRowBytes)
      totalKeptRows += parsed.rows.length

      const reported = Math.max(parsed.claimedRows, parsed.totalRows)
      const exceededRows = parsed.rows.length < reported || parsed.budgetHit
      if (exceededRows) {
        missing.push(
          `Sheet "${sheetName}" shows ${parsed.rows.length.toLocaleString("en-US")} of ${reported.toLocaleString("en-US")} rows.`,
        )
      }
      if (parsed.rowTrimmed) {
        missing.push(`Sheet "${sheetName}" had a very wide row shortened to fit the size limit.`)
      }
      if (parsed.colsTruncated) {
        missing.push(`Sheet "${sheetName}" had columns beyond ${MAX_COLS} that were cut.`)
      }

      sheets.push({
        name: sheetName,
        rows: parsed.rows,
        ...(exceededRows ? { total: reported } : {}),
      })

      if (textChars <= MAX_TEXT_CHARS && textBytes <= MAX_TEXT_BYTES) {
        const lines = [`## ${sheetName}`]
        for (const r of parsed.rows) {
          const line = r.join("\t")
          lines.push(line)
          textChars += line.length + 1
          textBytes += jsonStringBytes(line)
          if (textChars > MAX_TEXT_CHARS || textBytes > MAX_TEXT_BYTES) break
        }
        textSections.push(lines.join("\n"))
      }
    }

    if (hasMedia) {
      missing.push("This Excel workbook contains pictures or drawings that were not read.")
    }

    const text = capText(textSections.join("\n\n"), missing)
    return finalize({ kind: "excel", text, sheets, missing })
  } catch (err) {
    if (err instanceof DoctypeError) {
      return {
        kind: "excel",
        text: "",
        missing: ["This Excel workbook contains a disallowed XML DOCTYPE declaration and was refused."],
      }
    }
    return {
      kind: "excel",
      text: "",
      missing: ["This Excel workbook is damaged and could not be read."],
    }
  }
}

// ---------------------------------------------------------------------------
// PowerPoint (.pptx)
// ---------------------------------------------------------------------------

function extractDrawingParagraph(p: XmlNode): string {
  let out = ""
  for (const c of p.children) {
    if (typeof c === "string") continue
    if (c.local === "r" || c.local === "fld") {
      for (const rc of c.children) {
        if (typeof rc !== "string" && rc.local === "t") out += textContent(rc)
      }
    } else if (c.local === "br") {
      out += "\n"
    } else if (c.local === "tab") {
      out += "\t"
    } else if (c.local === "t") {
      out += textContent(c)
    }
  }
  return out
}

function extractSlideText(doc: XmlNode, skipSlideNumberPlaceholder: boolean): { lines: string[]; hasPic: boolean } {
  const lines: string[] = []
  let hasPic = false

  function walkNode(node: XmlNode): void {
    if (node.local === "pic") {
      hasPic = true
      return
    }
    if (node.local === "sp") {
      if (skipSlideNumberPlaceholder) {
        const ph = findFirst(node, "ph")
        const phType = ph ? attrOf(ph, "type") : undefined
        if (phType === "sldNum" || phType === "sldImg") return
      }
      const txBody = findFirst(node, "txBody")
      if (txBody) {
        for (const p of childElements(txBody, "p")) {
          const t = extractDrawingParagraph(p).trim()
          if (t) lines.push(t)
        }
      }
      return
    }
    if (node.local === "tbl") {
      for (const tr of childElements(node, "tr")) {
        const cells: string[] = []
        for (const tc of childElements(tr, "tc")) {
          const cellLines: string[] = []
          for (const p of findAll(tc, "p")) {
            const t = extractDrawingParagraph(p).trim()
            if (t) cellLines.push(t)
          }
          cells.push(cellLines.join(" "))
        }
        if (cells.some(c => c.length > 0)) lines.push(`| ${cells.join(" | ")} |`)
      }
      return
    }
    for (const c of node.children) {
      if (typeof c !== "string") walkNode(c)
    }
  }

  walkNode(doc)
  return { lines, hasPic }
}

function readPowerPoint(bytes: Uint8Array): Readable {
  const missing: string[] = []
  if (isOle2(bytes)) {
    return {
      kind: "powerpoint",
      text: "",
      missing: ["This PowerPoint file is password-protected or uses an older binary format and could not be read."],
    }
  }
  const parts = unpackOfficeParts(bytes, missing)
  if (!parts) return { kind: "powerpoint", text: "", missing }

  const presXml = partText(parts, "ppt/presentation.xml")
  if (!presXml) {
    missing.push("This PowerPoint presentation is missing ppt/presentation.xml and could not be read.")
    return { kind: "powerpoint", text: "", missing }
  }

  try {
    const presDoc = parseXml(presXml)
    const relsXml = partText(parts, "ppt/_rels/presentation.xml.rels")
    const presRels = relsXml ? parseRels(relsXml, "ppt/presentation.xml") : new Map<string, { target: string; type: string }>()

    const slidePaths: string[] = []
    const sldIdLst = findFirst(presDoc, "sldIdLst")
    if (sldIdLst) {
      for (const sldId of childElements(sldIdLst, "sldId")) {
        const rid = relIdOf(sldId)
        const target = rid ? presRels.get(rid)?.target : undefined
        if (target) slidePaths.push(target)
      }
    }

    let hasMedia = false
    for (const k of parts.keys()) {
      if (k.startsWith("ppt/media/")) hasMedia = true
    }
    if (parts.has("ppt/vbaproject.bin")) {
      missing.push("This PowerPoint presentation contains macros that were not run or read.")
    }

    const sections: string[] = []
    for (let i = 0; i < slidePaths.length; i++) {
      const slidePath = slidePaths[i]!
      const slideXml = partText(parts, slidePath)
      if (!slideXml) {
        missing.push(`Slide ${i + 1} could not be found in the presentation.`)
        continue
      }
      const slideDoc = parseXml(slideXml)
      const slideData = extractSlideText(slideDoc, false)
      if (slideData.hasPic) hasMedia = true

      // Find notes slide via slide's own .rels
      const slideDir = posix.dirname(slidePath)
      const slideBase = posix.basename(slidePath)
      const slideRelsPath = posix.join(slideDir, "_rels", `${slideBase}.rels`)
      const slideRelsXml = partText(parts, slideRelsPath)
      let notesLines: string[] = []
      if (slideRelsXml) {
        const sRels = parseRels(slideRelsXml, slidePath)
        for (const rel of sRels.values()) {
          if (rel.type.endsWith("/notesSlide")) {
            const notesXml = partText(parts, rel.target)
            if (notesXml) {
              const notesDoc = parseXml(notesXml)
              notesLines = extractSlideText(notesDoc, true).lines
            }
            break
          }
        }
      }

      const bodyParts = [`## Slide ${i + 1}`]
      if (slideData.lines.length > 0) bodyParts.push(slideData.lines.join("\n"))
      if (notesLines.length > 0) bodyParts.push(`Notes:\n${notesLines.join("\n")}`)
      sections.push(bodyParts.join("\n\n"))
    }

    if (hasMedia) {
      missing.push("This PowerPoint presentation contains pictures that were not read.")
    }

    const text = capText(sections.join("\n\n"), missing)
    return finalize({ kind: "powerpoint", text, pages: slidePaths.length, missing })
  } catch (err) {
    if (err instanceof DoctypeError) {
      return {
        kind: "powerpoint",
        text: "",
        missing: ["This PowerPoint presentation contains a disallowed XML DOCTYPE declaration and was refused."],
      }
    }
    return {
      kind: "powerpoint",
      text: "",
      missing: ["This PowerPoint presentation is damaged and could not be read."],
    }
  }
}

// ---------------------------------------------------------------------------
// PDF (pdfjs-dist@6.4.299 legacy build, silenced warnings)
// ---------------------------------------------------------------------------

async function readPdf(bytes: Uint8Array): Promise<Readable> {
  const missing: string[] = []
  const origConsole = {
    log: console.log,
    warn: console.warn,
    info: console.info,
    debug: console.debug,
    error: console.error,
  }
  const noop = () => {}
  console.log = noop
  console.warn = noop
  console.info = noop
  console.debug = noop
  console.error = noop

  let task: { promise: Promise<unknown>; destroy(): Promise<void> } | undefined
  let passwordNeeded = false
  try {
    const pdfjsRoot = join(dirname(import.meta.dir), "node_modules", "pdfjs-dist")
    const localEntry = join(pdfjsRoot, "legacy", "build", "pdf.mjs")
    const localWorker = join(pdfjsRoot, "legacy", "build", "pdf.worker.mjs")
    const pdfjs = existsSync(localEntry)
      ? await import(pathToFileURL(localEntry).href) as typeof import("pdfjs-dist/legacy/build/pdf.mjs")
      : await import("pdfjs-dist/legacy/build/pdf.mjs")
    if (existsSync(localWorker)) {
      pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(localWorker).href
    }
    const standardFontDataUrl = join(pdfjsRoot, "standard_fonts") + "/"
    const pdfOpts = {
      data: new Uint8Array(bytes),
      isEvalSupported: false,
      verbosity: 0,
      standardFontDataUrl,
      useSystemFonts: false,
    } as Parameters<typeof pdfjs.getDocument>[0]
    const loadingTask = pdfjs.getDocument(pdfOpts)
    loadingTask.onPassword = (updatePassword: (pw: string | Error) => void) => {
      passwordNeeded = true
      updatePassword(new Error("No password given"))
    }
    task = loadingTask
    const doc = await loadingTask.promise
    const pages = doc.numPages
    const pageTexts: string[] = []
    let charCount = 0
    let cutAtPage = 0

    for (let p = 1; p <= pages; p++) {
      const page = await doc.getPage(p)
      const content = await page.getTextContent()
      let pageOut = ""
      for (const item of content.items) {
        if (!("str" in item)) continue
        const str = item.str
        if (str) {
          if (pageOut.length > 0 && !pageOut.endsWith("\n") && !pageOut.endsWith(" ") && !str.startsWith(" ")) {
            pageOut += " "
          }
          pageOut += str
        }
        if (item.hasEOL) {
          pageOut += "\n"
        }
      }
      const cleaned = pageOut
        .split("\n")
        .map(line => line.trimEnd())
        .join("\n")
        .trim()
      if (cleaned) {
        const block = pages > 1 ? `## Page ${p}\n${cleaned}` : cleaned
        pageTexts.push(block)
        charCount += block.length + 2
        if (charCount > MAX_TEXT_CHARS) {
          cutAtPage = p
          break
        }
      }
    }

    if (cutAtPage > 0 && cutAtPage < pages) {
      missing.push(`PDF text was cut at page ${cutAtPage} of ${pages}.`)
    }
    const text = capText(pageTexts.join("\n\n"), missing)
    if (!text.trim()) {
      missing.push("This PDF has no readable text (it may contain only scanned images).")
    }
    return finalize({ kind: "pdf", text, pages, missing })
  } catch (err: unknown) {
    const errObj = err as { name?: unknown; code?: unknown; message?: unknown } | null | undefined
    const name = typeof errObj?.name === "string" ? errObj.name : ""
    const code = errObj?.code
    const msg = err instanceof Error
      ? err.message
      : typeof errObj?.message === "string"
        ? errObj.message
        : String(err)
    if (passwordNeeded || name === "PasswordException" || code === 1 || code === 2 || /password/i.test(msg)) {
      return {
        kind: "pdf",
        text: "",
        missing: ["This PDF is password-protected and could not be opened."],
      }
    }
    if (name === "ResolveMessage" || code === "ERR_MODULE_NOT_FOUND" || /Cannot find (package|module)/i.test(msg)) {
      return {
        kind: "pdf",
        text: "",
        missing: ["PDF reader dependency pdfjs-dist is not installed."],
      }
    }
    return {
      kind: "pdf",
      text: "",
      missing: ["This PDF is damaged and could not be read."],
    }
  } finally {
    if (task) {
      await task.destroy().catch(() => {})
    }
    console.log = origConsole.log
    console.warn = origConsole.warn
    console.info = origConsole.info
    console.debug = origConsole.debug
    console.error = origConsole.error
  }
}

// ---------------------------------------------------------------------------
// CSV / TSV tables
// ---------------------------------------------------------------------------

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

function readTable(bytes: Uint8Array, name: string): Readable {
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

// ---------------------------------------------------------------------------
// Plain text, code, HTML, SVG
// ---------------------------------------------------------------------------

function readTextKind(bytes: Uint8Array, kind: Kind): Readable {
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

// ---------------------------------------------------------------------------
// ZIP (lists entries, safely unpacks text entries; nested zips are only listed)
// ---------------------------------------------------------------------------

function readZip(bytes: Uint8Array): Readable {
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

// ---------------------------------------------------------------------------
// Worker dispatch
// ---------------------------------------------------------------------------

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

async function runWorker(): Promise<void> {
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

if (import.meta.main && process.argv[2] === "--worker") {
  await runWorker()
}
