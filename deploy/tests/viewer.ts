/**
 * Verification for the file viewer (`src/web/viewer.tsx`, `src/web/viewer.css`,
 * `src/web/filename.tsx`, `src/web/pdfview.ts`, `src/web/csv.ts`).
 *
 * - Always runs pure unit checks (filename truncation & `nameFor`, CSV/TSV parser,
 *   `inferKind`, Bun.build pdf.js non-bundling, CSS variable purity, static DOM safety).
 * - With `ICHOR_PAGE=1`, launches headless Chromium against `serveModule` under Ichor's
 *   exact Content-Security-Policy and verifies all file kinds, script non-execution,
 *   lazy pdf.js loading, 60-col × 5,000-row virtualized table, 60-page PDF canvas memory
 *   freeing, 200-letter name, empty sheet, 404/429/500/offline, Escape/Back/Close/focus/hash,
 *   and responsive 360px / 390px / 1440px touch-target & overflow rules.
 * - Without `ICHOR_PAGE=1` (as in `bun run check`), prints plainly that browser checks
 *   were skipped and exits with 0.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { deflateRawSync } from "node:zlib"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { PDF_PATH, type Kind, type Readable } from "../../src/kinds.ts"
import { readable } from "../../src/readable.ts"
import { detectDelimiter, parseDelimited } from "../../src/web/csv.ts"
import { FileName, nameFor, splitName } from "../../src/web/filename.tsx"
import { inferKind } from "../../src/web/viewer.tsx"
import { findChromium, launchPage, serveModule, type Page } from "../page-kit.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const REPO = resolve(import.meta.dir, "../..")
const SAMPLES_DIR = join(import.meta.dir, "samples", "files")
const PDFJS_DIR = join(REPO, "node_modules", "pdfjs-dist")

type SampleSpec = { file: string; kind: Kind; codeWord: string; where: string; how: string }
const MANIFEST = JSON.parse(readFileSync(join(SAMPLES_DIR, "files.json"), "utf8")) as SampleSpec[]

// ---------------------------------------------------------------------------
// 1. Pure unit & static checks (always run)
// ---------------------------------------------------------------------------

let unitChecks = 0
const check = (ok: unknown, what: string) => { need(ok, what); unitChecks++ }

// 1a. filename.tsx: splitName, FileName SSR, nameFor
{
  const longName = `${"a".repeat(195)}.docx`
  const parts = splitName(longName)
  check(parts.head + parts.tail === longName, "splitName must preserve every character of a 200-char name")
  check(parts.tail.endsWith(".docx"), `splitName tail must keep .docx visible, got ${parts.tail}`)

  const html = renderToStaticMarkup(createElement(FileName, { name: longName }))
  check(html.includes(`title="${longName}"`), "FileName must set full name as title")
  check(html.includes(`class="sr-only"`) && html.includes(`>${longName}<`), "FileName must expose full name for screen readers")
  check(html.includes(`class="filename-tail"`) && html.includes(".docx"), "FileName must render visible tail ending")

  const noExt = splitName("MakefileWithoutAnyExtensionAtAll")
  check(noExt.head + noExt.tail === "MakefileWithoutAnyExtensionAtAll" && noExt.tail.length > 0, "splitName handles names without dots")

  check(
    nameFor("application/vnd.openxmlformats-officedocument.wordprocessingml.document", "report") === "report.docx",
    "nameFor maps Word OpenXML MIME to .docx (not .vnd...)",
  )
  check(
    nameFor("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "sheet") === "sheet.xlsx",
    "nameFor maps Excel OpenXML MIME to .xlsx",
  )
  check(
    nameFor("application/vnd.openxmlformats-officedocument.presentationml.presentation", "slides") === "slides.pptx",
    "nameFor maps PowerPoint OpenXML MIME to .pptx",
  )
  check(nameFor("application/vnd.ms-word.document.macroEnabled.12", "macro") === "macro.docm", "nameFor maps macro Word to .docm")
  check(nameFor("application/pdf", "guide") === "guide.pdf", "nameFor maps PDF")
  check(nameFor("application/pdf", "guide.pdf") === "guide.pdf", "nameFor does not duplicate matching extension")
  check(nameFor("application/octet-stream", "blob") === "blob", "nameFor does not append .octet-stream")
  check(nameFor("application/vnd.unknown.vendor-format", "item") === "item", "nameFor never appends .vnd...")
  check(nameFor("text/plain; charset=utf-8", "note") === "note.txt", "nameFor handles MIME parameters")
  check(nameFor("image/jpeg", "photo") === "photo.jpg", "nameFor maps image/jpeg to .jpg")
}

// 1b. csv.ts: RFC 4180 quotes, embedded newlines, semicolon, TSV, and 5,000 × 60 speed
{
  const ordersText = readFileSync(join(SAMPLES_DIR, "orders.csv"), "utf8")
  const parsedOrders = parseDelimited(ordersText, { name: "orders.csv" })
  check(parsedOrders.delimiter === ",", "orders.csv uses comma delimiter")
  check(parsedOrders.rows.length === 3, `orders.csv must have 3 rows, got ${parsedOrders.rows.length}`)
  check(parsedOrders.rows[1]?.[2]?.includes('"flat-packed"') ?? false, "orders.csv unescapes doubled quotes")
  check(parsedOrders.rows[2]?.[2]?.includes("\nCode word: SAFFRON-QUARTZ-19") ?? false, "orders.csv preserves embedded newlines")

  const semi = parseDelimited('name;note;amount\n"Alpha;One";"Line 1\nLine 2";42\nBeta;Plain;7\n')
  check(semi.delimiter === ";", `semicolon CSV must detect ';', got ${JSON.stringify(semi.delimiter)}`)
  check(semi.rows.length === 3 && semi.rows[1]?.[0] === "Alpha;One" && semi.rows[1]?.[1] === "Line 1\nLine 2", "semicolon CSV parses quoted cells")

  check(detectDelimiter("a\tb\n1\t2\n", "data.tsv") === "\t", "TSV extension picks tab")
  check(parseDelimited("").rows.length === 0, "empty CSV produces 0 rows")

  const bigRows: string[] = [Array.from({ length: 60 }, (_, c) => `Col_${c + 1}`).join(",")]
  for (let r = 1; r <= 5000; r++) {
    bigRows.push(Array.from({ length: 60 }, (_, c) => (r === 5000 && c === 59 ? "BIG-TAIL-5000" : `R${r}C${c + 1}`)).join(","))
  }
  const t0 = performance.now()
  const bigParsed = parseDelimited(bigRows.join("\n"))
  const dt = performance.now() - t0
  check(bigParsed.rows.length === 5001 && bigParsed.cols === 60, `big CSV expected 5001x60, got ${bigParsed.rows.length}x${bigParsed.cols}`)
  check(bigParsed.rows[5000]?.[59] === "BIG-TAIL-5000", "big CSV final cell preserved")
  check(dt < 3000, `5,000x60 CSV parse took too long (${dt.toFixed(0)}ms)`)
}

// 1c. inferKind without explicit kind
{
  check(inferKind({ id: "1", name: "calc.ts", type: "text/plain", size: 10 }) === "code", "inferKind detects .ts as code")
  check(inferKind({ id: "2", name: "orders.csv", type: "text/plain", size: 10 }) === "table", "inferKind detects .csv as table")
  check(inferKind({ id: "3", name: "guide.pdf", type: "application/pdf", size: 10 }) === "pdf", "inferKind detects PDF")
  check(inferKind({ id: "4", name: "brief.docx", type: "application/octet-stream", size: 10 }) === "word", "inferKind detects .docx")
  check(inferKind({ id: "5", name: "budget.xlsx", type: "application/octet-stream", size: 10 }) === "excel", "inferKind detects .xlsx")
  check(inferKind({ id: "6", name: "deck.pptx", type: "application/octet-stream", size: 10 }) === "powerpoint", "inferKind detects .pptx")
  check(inferKind({ id: "7", name: "bundle.zip", type: "application/zip", size: 10 }) === "zip", "inferKind detects .zip")
  check(inferKind({ id: "8", name: "page.html", type: "text/plain", size: 10 }) === "html", "inferKind detects .html")
  check(inferKind({ id: "9", name: "icon.svg", type: "text/plain", size: 10 }) === "svg", "inferKind detects .svg")
  check(inferKind({ id: "10", name: "tool.exe", type: "application/octet-stream", size: 10 }) === "program", "inferKind detects .exe")
  check(inferKind({ id: "11", name: "raw.bin", type: "application/octet-stream", size: 10 }) === "unknown", "inferKind detects unknown")
}

// 1d. CSS variable purity & static DOM safety
{
  const css = readFileSync(join(REPO, "src/web/viewer.css"), "utf8")
  check(!/#[0-9a-fA-F]{3,8}\b/.test(css), "viewer.css must use only CSS variables, found hex color")
  check(!/\b(?:rgb|rgba|hsl|hsla)\s*\(/.test(css), "viewer.css must use only CSS variables, found rgb/hsl")

  for (const rel of ["src/web/viewer.tsx", "src/web/filename.tsx", "src/web/pdfview.ts", "src/web/csv.ts"]) {
    const src = readFileSync(join(REPO, rel), "utf8")
    check(!src.includes("dangerouslySetInnerHTML"), `${rel}: forbidden dangerouslySetInnerHTML`)
    check(!/\.\s*(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(src), `${rel}: forbidden raw HTML injection`)
    check(!/<(?:iframe|object|embed)\b/i.test(src), `${rel}: forbidden iframe/object/embed`)
    check(!/\bcreateObjectURL\b/.test(src), `${rel}: must not create object URLs for untrusted files`)
  }
}

// 1e. Bun.build bundle check: pdf.js must NOT be pulled into the main bundle
{
  const built = await Bun.build({
    entrypoints: [join(REPO, "src/web/viewer.tsx")],
    target: "browser",
  })
  check(built.success, `Bun.build failed on viewer.tsx: ${built.logs.map(l => l.message).join("; ")}`)
  let totalJs = ""
  for (const out of built.outputs) {
    if (out.path.endsWith(".js")) totalJs += await out.text()
  }
  check(!totalJs.includes("pdfjs_internal_id_"), "Bun.build must not bundle pdfjs-dist into viewer bundle")
  check(!totalJs.includes("PDFDocumentLoadingTask"), "Bun.build must not bundle pdf.js internals")
}

if (process.env.ICHOR_PAGE !== "1") {
  console.log(`All ${unitChecks} viewer unit checks passed. Page checks were not run (set ICHOR_PAGE=1 to run browser checks).`)
  process.exit(0)
}

// ---------------------------------------------------------------------------
// 2. Headless Chromium browser checks (ICHOR_PAGE=1)
// ---------------------------------------------------------------------------

function resolveChromium(): string | undefined {
  const fromEnv = process.env.ICHOR_CHROME?.trim()
  if (fromEnv && existsSync(fromEnv)) return fromEnv
  try {
    const nix = readdirSync("/nix/store")
      .filter(name => /-chromium-/.test(name))
      .sort()
    for (let i = nix.length - 1; i >= 0; i--) {
      const candidate = join("/nix/store", nix[i]!, "bin", "chromium")
      if (existsSync(candidate)) return candidate
    }
  } catch {
    // /nix/store absent
  }
  return findChromium()
}

/** Generates a valid N-page PDF 1.4 document with visible Helvetica text on every page. */
function makeMultiPagePdf(pageCount: number): Uint8Array {
  const enc = new TextEncoder()
  const objects: string[] = []
  const pageIds: number[] = []
  // Obj 1: Catalog, Obj 2: Pages, Obj 3: Helvetica Font
  objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n")
  objects.push("") // placeholder for Pages (obj 2)
  objects.push("3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n")

  for (let p = 1; p <= pageCount; p++) {
    const pageObjId = 4 + (p - 1) * 2
    const contentObjId = pageObjId + 1
    pageIds.push(pageObjId)
    const stream = `0 0 0 rg\nBT\n/F1 28 Tf\n72 700 Td\n(Long PDF Page ${p} of ${pageCount}) Tj\nET\n0.1 0.1 0.1 rg\n72 620 460 18 re f\n`
    objects.push(
      `${pageObjId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjId} 0 R >>\nendobj\n`,
    )
    objects.push(
      `${contentObjId} 0 obj\n<< /Length ${enc.encode(stream).length} >>\nstream\n${stream}endstream\nendobj\n`,
    )
  }

  objects[1] = `2 0 obj\n<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(" ")}] /Count ${pageCount} >>\nendobj\n`

  const chunks: Uint8Array[] = [enc.encode("%PDF-1.4\n")]
  const offsets: number[] = [0]
  let pos = chunks[0]!.length

  for (const obj of objects) {
    offsets.push(pos)
    const b = enc.encode(obj)
    chunks.push(b)
    pos += b.length
  }

  const xrefPos = pos
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i < offsets.length; i++) {
    xref += `${String(offsets[i]!).padStart(10, "0")} 00000 n \n`
  }
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`
  chunks.push(enc.encode(xref))

  const total = chunks.reduce((s, c) => s + c.length, 0)
  const out = new Uint8Array(total)
  let at = 0
  for (const c of chunks) { out.set(c, at); at += c.length }
  return out
}

/** Builds a small synthetic ZIP containing a path-traversal entry (`../escape.txt`) and a normal file. */
function makeBadZip(): Uint8Array {
  const enc = new TextEncoder()
  const specs = [
    { name: "../escape.txt", data: enc.encode("should never unpack") },
    { name: "ok.txt", data: enc.encode("safe note inside zip") },
  ]
  const localParts: Uint8Array[] = []
  const cdParts: Uint8Array[] = []
  let offset = 0
  for (const s of specs) {
    const nb = enc.encode(s.name)
    const comp = new Uint8Array(deflateRawSync(s.data))
    const crc = Bun.hash.crc32(s.data) >>> 0
    const local = new Uint8Array(30 + nb.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, 0x0800, true)
    lv.setUint16(8, 8, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, comp.length, true)
    lv.setUint32(22, s.data.length, true)
    lv.setUint16(26, nb.length, true)
    local.set(nb, 30)
    localParts.push(local, comp)

    const cd = new Uint8Array(46 + nb.length)
    const cv = new DataView(cd.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, (3 << 8) | 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(10, 8, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, comp.length, true)
    cv.setUint32(24, s.data.length, true)
    cv.setUint16(28, nb.length, true)
    cv.setUint32(38, 0o100644 << 16, true)
    cv.setUint32(42, offset, true)
    cd.set(nb, 46)
    cdParts.push(cd)
    offset += local.length + comp.length
  }
  const cdSize = cdParts.reduce((s, c) => s + c.length, 0)
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, specs.length, true)
  ev.setUint16(10, specs.length, true)
  ev.setUint32(12, cdSize, true)
  ev.setUint32(16, offset, true)
  const all = [...localParts, ...cdParts, eocd]
  const out = new Uint8Array(all.reduce((s, c) => s + c.length, 0))
  let at = 0
  for (const c of all) { out.set(c, at); at += c.length }
  return out
}

function serveBytesWithRange(bytes: Uint8Array, rangeHeader: string | null, contentType: string, downloadName?: string): Response {
  const headers: Record<string, string> = {
    "content-type": contentType,
    "accept-ranges": "bytes",
    "cache-control": "no-store",
  }
  if (downloadName) {
    headers["content-disposition"] = `attachment; filename="${downloadName.replace(/"/g, "")}"`
  }
  const m = rangeHeader?.match(/^bytes=(\d*)-(\d*)$/)
  if (m && (m[1] || m[2])) {
    const start = m[1] ? Number(m[1]) : Math.max(0, bytes.length - Number(m[2]))
    const end = m[1] && m[2] ? Math.min(Number(m[2]), bytes.length - 1) : bytes.length - 1
    if (start > end || start >= bytes.length) {
      return new Response(null, { status: 416, headers: { "content-range": `bytes */${bytes.length}` } })
    }
    return new Response(bytes.subarray(start, end + 1) as unknown as BodyInit, {
      status: 206,
      headers: { ...headers, "content-range": `bytes ${start}-${end}/${bytes.length}` },
    })
  }
  return new Response(bytes as unknown as BodyInit, { headers })
}

const chromeBin = resolveChromium()
if (!chromeBin) {
  console.error("Browser checks requested (ICHOR_PAGE=1), but no Chromium executable was found (checked ICHOR_CHROME, /nix/store, and Playwright cache).")
  process.exit(1)
}

const tmpDir = mkdtempSync(join(tmpdir(), "ichor-viewer-test-"))
const shotsDir = process.env.ICHOR_SHOTS ? (process.env.ICHOR_SHOTS === "1" ? join(homedir(), "ichor", "shots") : resolve(process.env.ICHOR_SHOTS)) : undefined
if (shotsDir) mkdirSync(shotsDir, { recursive: true })

type Fixture = {
  id: string
  name: string
  type: string
  kind?: Kind
  bytes: Uint8Array
  view?: Readable
  odd?: string
  macros?: boolean
}

let server: Awaited<ReturnType<typeof serveModule>> | undefined
let page: Page | undefined

try {
  // Build real /view answers using readable() from src/readable.ts
  const fixtures = new Map<string, Fixture>()
  const enc = new TextEncoder()

  const mimeForSample: Record<string, string> = {
    "brief.docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "budget.xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "deck.pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "guide.pdf": "application/pdf",
    "locked.pdf": "application/pdf",
    "orders.csv": "text/plain",
    "calc.ts": "text/plain",
    "bundle.zip": "application/zip",
  }

  for (const s of MANIFEST) {
    const full = join(SAMPLES_DIR, s.file)
    const bytes = new Uint8Array(readFileSync(full))
    const view = await readable(full, s.kind, s.file)
    fixtures.set(s.file, {
      id: s.file,
      name: s.file,
      type: mimeForSample[s.file] ?? "application/octet-stream",
      kind: s.kind,
      bytes,
      view,
    })
  }

  // Bad zip via real readable()
  const badZipBytes = makeBadZip()
  const badZipPath = join(tmpDir, "bad.zip")
  writeFileSync(badZipPath, badZipBytes)
  const badZipView = await readable(badZipPath, "zip", "bad.zip")
  fixtures.set("bad-zip", { id: "bad-zip", name: "bad.zip", type: "application/zip", kind: "zip", bytes: badZipBytes, view: badZipView })

  // Malicious HTML and SVG
  const evilHtmlBytes = enc.encode('<!doctype html><html><body><script>window.__pwned="html"</script><img src=x onerror="window.__pwned=\'img\'"><p>HTML-GUARD-11</p></body></html>')
  fixtures.set("evil-html", { id: "evil-html", name: "evil.html", type: "text/plain", kind: "html", bytes: evilHtmlBytes })

  const evilSvgBytes = enc.encode('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" onload="window.__pwned=\'svg\'"><script>window.__pwned="svg-script"</script><text>SVG-GUARD-22</text></svg>')
  fixtures.set("evil-svg", { id: "evil-svg", name: "evil.svg", type: "text/plain", kind: "svg", bytes: evilSvgBytes })

  // Large 700 KB UTF-8 text file to verify ~500 KB Range request
  const longTextLine = "LONG-TEXT-HEAD-77 ".padEnd(99, ".") + "\n"
  const longTextBytes = enc.encode(longTextLine.repeat(7200))
  fixtures.set("long-text", { id: "long-text", name: "journal.txt", type: "text/plain", kind: "text", bytes: longTextBytes })

  // Non-text/plain encoded file (UTF-16LE) taken from /view
  const utf16Text = "Decoded from view: UTF16-BEACON-33"
  const utf16Buf = new Uint8Array(2 + utf16Text.length * 2)
  utf16Buf[0] = 0xff; utf16Buf[1] = 0xfe
  for (let i = 0; i < utf16Text.length; i++) {
    utf16Buf[2 + i * 2] = utf16Text.charCodeAt(i) & 0xff
    utf16Buf[3 + i * 2] = utf16Text.charCodeAt(i) >> 8
  }
  const utf16Path = join(tmpDir, "utf16.txt")
  writeFileSync(utf16Path, utf16Buf)
  const utf16View = await readable(utf16Path, "text", "utf16.txt")
  fixtures.set("utf16-text", { id: "utf16-text", name: "utf16.txt", type: "application/octet-stream", kind: "text", bytes: utf16Buf, view: utf16View })

  // Semicolon CSV
  const semiCsvBytes = enc.encode('Region;Notes;Total\n"North;East";"Multi\nLine";900\nSouth;SEMI-WORD-44;300\n')
  fixtures.set("semi-csv", { id: "semi-csv", name: "sales.csv", type: "text/plain", kind: "table", bytes: semiCsvBytes })

  // 60 columns × 5,000 rows CSV
  const bigLines: string[] = [Array.from({ length: 60 }, (_, c) => `Col_${c + 1}`).join(",")]
  for (let r = 1; r <= 5000; r++) {
    bigLines.push(Array.from({ length: 60 }, (_, c) => (r === 5000 && c === 59 ? "BIG-TAIL-5000" : `R${r}C${c + 1}`)).join(","))
  }
  const bigCsvBytes = enc.encode(bigLines.join("\n"))
  fixtures.set("big-csv", { id: "big-csv", name: "big-grid.csv", type: "text/plain", kind: "table", bytes: bigCsvBytes })

  // Empty sheet workbook
  fixtures.set("empty-excel", {
    id: "empty-excel",
    name: "empty.xlsx",
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    kind: "excel",
    bytes: new Uint8Array([0x50, 0x4b, 0x05, 0x06]),
    view: {
      kind: "excel",
      text: "",
      sheets: [
        { name: "Blank", rows: [] },
        { name: "Filled", rows: [["Key", "Val"], ["Code", "EMPTY-TAB-55"]] },
      ],
      missing: [],
    },
  })

  // 60-page PDF
  const pdf60Bytes = makeMultiPagePdf(60)
  fixtures.set("pdf-60", { id: "pdf-60", name: "sixty.pdf", type: "application/pdf", kind: "pdf", bytes: pdf60Bytes })

  // Damaged PDF
  fixtures.set("damaged-pdf", { id: "damaged-pdf", name: "broken.pdf", type: "application/pdf", kind: "pdf", bytes: enc.encode("%PDF-1.4\nNOT A VALID PDF BODY") })

  // Fixed reader responses keep the viewer checks independent of script detection.
  const scripts = [
    ["clean.py", "#!/usr/bin/env python3\nif True:\n    print('café')"],
    ["launch", "#!/bin/sh\n\techo launch"],
    ["clean.sh", "echo clean"],
    ["clean.bat", "@echo off\r\necho batch"],
    ["clean.cmd", "@echo command"],
    ["clean.ps1", "Write-Output '雪'"],
  ] as const
  const sourceNote = "Only the beginning of the script is shown."
  for (const [name, start] of scripts) {
    const text = [
      start,
      '  </code></pre><script>window.__pwned="script"</script>',
      '  <img src="/program-probe" onerror="window.__pwned=1">',
      '  &lt;em&gt; &amp; ![probe](/program-probe)',
      "x".repeat(600),
      "",
    ].join("\n")
    const utf16 = name === "clean.ps1"
    fixtures.set(name, {
      id: name, name, kind: "program",
      type: utf16 ? "application/octet-stream" : "text/plain",
      bytes: utf16 ? Buffer.from("\uFEFF" + text, "utf16le") : enc.encode(text),
      view: { kind: "program", text, missing: [sourceNote] },
    })
  }

  // Program with odd + macros
  fixtures.set("program-exe", {
    id: "program-exe",
    name: "invoice.pdf",
    type: "application/octet-stream",
    kind: "program",
    bytes: new Uint8Array([0x4d, 0x5a, 0x90, 0x00]),
    view: { kind: "program", text: "", missing: ["This program is binary."] },
    odd: "Named as a PDF, but it is a program.",
    macros: true,
  })

  // 200-letter filename
  const longFileName = `${"a".repeat(195)}.docx`
  const briefFix = fixtures.get("brief.docx")!
  fixtures.set("long-name", {
    id: "long-name",
    name: longFileName,
    type: briefFix.type,
    kind: "word",
    bytes: briefFix.bytes,
    view: briefFix.view,
  })

  // Create minimal browser test harness entry importing real style.css + viewer.tsx + live.ts
  const harnessPath = join(tmpDir, "harness.tsx")
  writeFileSync(
    harnessPath,
    `import { createRoot } from "react-dom/client"
import ${JSON.stringify(join(REPO, "src/web/style.css"))}
import { holds } from ${JSON.stringify(join(REPO, "src/web/live.ts"))}
import { closeFile, Files, openFile, type ViewerFile } from ${JSON.stringify(join(REPO, "src/web/viewer.tsx"))}

declare global {
  interface Window {
    __openFile: (f: ViewerFile) => void
    __closeFile: () => void
    __holdsCount: () => number
    __cspViolations: string[]
    __appEscCount: number
    __pwned?: string
  }
}

window.__cspViolations = []
document.addEventListener("securitypolicyviolation", e => {
  window.__cspViolations.push(e.violatedDirective + ": " + e.blockedURI)
})

window.__appEscCount = 0
// Mirror src/web/app.tsx's bubble-phase Escape listener
addEventListener("keydown", e => {
  if (e.key === "Escape" && !e.defaultPrevented) {
    window.__appEscCount++
  }
})

window.__openFile = openFile
window.__closeFile = closeFile
window.__holdsCount = () => holds.size

function Harness() {
  return (
    <div style={{ padding: 20, minHeight: "140vh" }}>
      <h1>Viewer Harness</h1>
      <button id="open-trigger" type="button">Open file</button>
      <Files />
    </div>
  )
}

createRoot(document.getElementById("app")!).render(<Harness />)
`,
  )

  const pdfRequests: string[] = []
  const rangeRequests: { id: string; range: string | null }[] = []
  const programViews = new Set<string>()
  let probeRequests = 0
  let failProgramView = true
  let slowAborted = false

  server = await serveModule({
    entry: harnessPath,
    title: "Ichor Viewer Test",
    async fetch(req, url) {
      if (url.pathname === "/program-probe") {
        probeRequests++
        return new Response("Unexpected request", { status: 404 })
      }
      // Serve pdf.js static assets at PDF_PATH
      if (url.pathname.startsWith(PDF_PATH)) {
        pdfRequests.push(url.pathname)
        const rel = decodeURIComponent(url.pathname.slice(PDF_PATH.length))
        if (rel.includes("..") || rel.includes("\0")) return new Response("Bad path", { status: 400 })
        let disk = ""
        if (rel === "pdf.min.mjs") disk = join(PDFJS_DIR, "build", "pdf.min.mjs")
        else if (rel === "pdf.worker.min.mjs") disk = join(PDFJS_DIR, "build", "pdf.worker.min.mjs")
        else if (rel.endsWith("_nowasm_fallback.js")) disk = join(PDFJS_DIR, "wasm", rel)
        else if (rel.startsWith("cmaps/")) disk = join(PDFJS_DIR, rel)
        else if (rel.startsWith("standard_fonts/")) disk = join(PDFJS_DIR, rel)
        if (disk && existsSync(disk) && statSync(disk).isFile()) {
          const ct = disk.endsWith(".mjs") || disk.endsWith(".js")
            ? "application/javascript; charset=utf-8"
            : disk.endsWith(".bcmap")
              ? "application/octet-stream"
              : "application/octet-stream"
          return new Response(Bun.file(disk), { headers: { "content-type": ct, "cache-control": "no-store" } })
        }
        return new Response("Not found", { status: 404 })
      }

      if (url.pathname.startsWith("/media/")) {
        const rest = url.pathname.slice("/media/".length)
        const isView = rest.endsWith("/view")
        const id = decodeURIComponent(isView ? rest.slice(0, -"/view".length) : rest)

        if (id === "missing-404") return new Response("Not found", { status: 404 })
        if (id === "rate-429") return new Response("Too many requests", { status: 429 })
        if (id === "err-500") return new Response("Server error", { status: 500 })
        if (id === "slow-cancel") {
          await new Promise<void>(resolveWait => {
            const timer = setTimeout(resolveWait, 10_000)
            req.signal.addEventListener("abort", () => {
              slowAborted = true
              clearTimeout(timer)
              resolveWait()
            }, { once: true })
          })
          return new Response("slow done", { headers: { "content-type": "text/plain; charset=utf-8" } })
        }

        const fix = fixtures.get(id)
        if (!fix) return new Response("Not found", { status: 404 })

        if (isView) {
          if (fix.kind === "program") programViews.add(id)
          if (id === "clean.py" && failProgramView) return new Response("Unavailable", { status: 503 })
          if (!fix.view) return new Response("No view", { status: 404 })
          return new Response(JSON.stringify(fix.view), {
            headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
          })
        }

        const rangeHeader = req.headers.get("range")
        rangeRequests.push({ id, range: rangeHeader })
        const dl = url.searchParams.get("download") === "1"
        const ct = dl
          ? "application/octet-stream"
          : fix.type === "text/plain"
            ? "text/plain; charset=utf-8"
            : fix.type
        return serveBytesWithRange(fix.bytes, rangeHeader, ct, dl ? fix.name : undefined)
      }

      return undefined
    },
  })

  try {
    page = await launchPage({ viewport: "desktop", theme: "dark", chromeBin })
  } catch (err) {
    console.error(`Browser checks requested (ICHOR_PAGE=1), but Chromium failed to start: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }

  let browserChecks = 0
  const bCheck = (ok: unknown, what: string) => { need(ok, what); browserChecks++ }

  await page.goto(`${server.url}/#w/p1/chat`)
  await page.waitFor(`typeof window.__openFile === "function"`, { label: "harness ready" })

  const openFixture = async (id: string, omitKind = false) => {
    const f = fixtures.get(id)!
    const payload = {
      id: f.id,
      name: f.name,
      type: f.type,
      size: f.bytes.length,
      ...(!omitKind && f.kind ? { kind: f.kind } : {}),
      ...(f.odd ? { odd: f.odd } : {}),
      ...(f.macros ? { macros: f.macros } : {}),
    }
    await page!.eval(`window.__openFile(${JSON.stringify(payload)})`)
    await page!.waitFor(`!!document.querySelector('[role="dialog"]')`, { label: `dialog open for ${id}` })
  }

  const dialogText = () => page!.eval<string>(`document.querySelector('[role="dialog"]')?.innerText ?? ""`)

  const checkLayoutAndTargets = async (labelCtx: string) => {
    const res = await page!.eval<{
      scrollW: number
      innerW: number
      smallButtons: { text: string; h: number; w: number }[]
    }>(`(() => {
      const dlg = document.querySelector('[role="dialog"]');
      const small = [];
      for (const el of dlg ? dlg.querySelectorAll('button, a.button') : []) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        if (r.height < 43.5) small.push({ text: (el.innerText || el.getAttribute('aria-label') || '').trim(), h: Math.round(r.height), w: Math.round(r.width) });
      }
      return { scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth, smallButtons: small };
    })()`)
    bCheck(res.scrollW <= res.innerW, `${labelCtx}: horizontal overflow (scrollWidth=${res.scrollW} > innerWidth=${res.innerW})`)
    bCheck(res.smallButtons.length === 0, `${labelCtx}: buttons shorter than 44px: ${JSON.stringify(res.smallButtons)}`)
  }

  // --- 2a. Non-PDF samples (must NEVER request pdf.js) ---

  // Code sample (omit kind to test inferKind in browser too!)
  await openFixture("calc.ts", true)
  await page.waitFor(`(document.querySelector('[role="dialog"]')?.innerText ?? "").includes("COPPER-PRISM-65")`, { label: "calc.ts codeword" })
  bCheck(true, "calc.ts shows COPPER-PRISM-65")
  const hasMonoCode = await page.eval<boolean>(`!!document.querySelector('[role="dialog"] pre.vf-code code')`)
  bCheck(hasMonoCode, "calc.ts renders inside monospace pre.vf-code")

  // Capture desktop dark code shot if requested
  if (shotsDir) {
    await page.setViewport({ width: 1440, height: 900, scale: 2 })
    await page.setTheme("dark")
    await Bun.sleep(100)
    await page.shot(join(shotsDir, "viewer-code-1440-dark.png"))
    await page.setTheme("light")
    await Bun.sleep(100)
    await page.shot(join(shotsDir, "viewer-code-1440-light.png"))
    await page.setTheme("dark")
  }

  // CSV sample (RFC 4180 quotes + embedded newline)
  await openFixture("orders.csv")
  await page.waitFor(`(document.querySelector('[role="dialog"]')?.innerText ?? "").includes("SAFFRON-QUARTZ-19")`, { label: "orders.csv codeword" })
  bCheck(true, "orders.csv shows SAFFRON-QUARTZ-19")
  bCheck((await dialogText()).includes("Showing 2 of 2 rows"), "orders.csv shows row count")

  // Semicolon CSV
  await openFixture("semi-csv")
  await page.waitFor(`(document.querySelector('[role="dialog"]')?.innerText ?? "").includes("SEMI-WORD-44")`, { label: "semi-csv codeword" })
  bCheck((await page.eval<number>(`document.querySelectorAll('[role="dialog"] table thead th').length`)) === 3, "semicolon CSV parses 3 columns")

  // Excel sample (two sheets: Summary + Details)
  await openFixture("budget.xlsx")
  await page.waitFor(`(document.querySelector('[role="dialog"]')?.innerText ?? "").includes("Hosting")`, { label: "budget.xlsx Summary sheet" })
  bCheck(true, "budget.xlsx shows Summary sheet")
  await page.eval(`(() => {
    const tabs = [...document.querySelectorAll('[role="dialog"] [role="tab"]')];
    tabs.find(t => t.textContent?.trim() === "Details")?.click();
  })()`)
  await page.waitFor(`(document.querySelector('[role="dialog"]')?.innerText ?? "").includes("COBALT-COMPASS-72")`, { label: "budget.xlsx Details sheet" })
  bCheck(true, "budget.xlsx Details tab shows COBALT-COMPASS-72")

  if (shotsDir) {
    await page.eval(`(() => {
      const tabs = [...document.querySelectorAll('[role="dialog"] [role="tab"]')];
      tabs.find(t => t.textContent?.trim() === "Summary")?.click();
    })()`)
    await Bun.sleep(100)
    await page.setViewport({ width: 1440, height: 900, scale: 2 })
    await page.setTheme("dark")
    await page.shot(join(shotsDir, "viewer-table-1440-dark.png"))
    await page.setTheme("light")
    await page.shot(join(shotsDir, "viewer-table-1440-light.png"))
    await page.setTheme("dark")
  }

  // Word sample
  await openFixture("brief.docx")
  await page.waitFor(`(document.querySelector('[role="dialog"]')?.innerText ?? "").includes("AMBER-LANTERN-41")`, { label: "brief.docx codeword" })
  bCheck(true, "brief.docx shows AMBER-LANTERN-41")

  // PowerPoint sample
  await openFixture("deck.pptx")
  await page.waitFor(`(document.querySelector('[role="dialog"]')?.innerText ?? "").includes("VELVET-HARBOR-83")`, { label: "deck.pptx codeword" })
  bCheck(true, "deck.pptx shows VELVET-HARBOR-83")

  // Zip sample
  await openFixture("bundle.zip")
  await page.waitFor(`(document.querySelector('[role="dialog"]')?.innerText ?? "").includes("INDIGO-ANCHOR-96")`, { label: "bundle.zip codeword" })
  bCheck((await dialogText()).includes("notes/café-résumé.txt"), "bundle.zip lists UTF-8 entry")
  bCheck(true, "bundle.zip shows INDIGO-ANCHOR-96")

  // Bad zip
  await openFixture("bad-zip")
  await page.waitFor(`!!document.querySelector('[role="dialog"] .vf-zip-bad')`, { label: "bad-zip warning" })
  bCheck((await dialogText()).includes("../escape.txt"), "bad-zip lists and marks bad entry with reason")

  // Long text (~700 KB) uses Range request & says there is more
  await openFixture("long-text")
  await page.waitFor(`(document.querySelector('[role="dialog"]')?.innerText ?? "").includes("LONG-TEXT-HEAD-77")`, { label: "long-text head" })
  bCheck(rangeRequests.some(r => r.id === "long-text" && r.range?.startsWith("bytes=0-")), "long-text fetched with Range header")
  bCheck((await dialogText()).includes("Showing the first"), "long-text says when there is more")

  // Non-text/plain encoded text taken from /view
  await openFixture("utf16-text")
  await page.waitFor(`(document.querySelector('[role="dialog"]')?.innerText ?? "").includes("UTF16-BEACON-33")`, { label: "utf16-text from /view" })
  bCheck(true, "UTF-16 text read via /view")

  // HTML & SVG with scripts must leave no mark
  await openFixture("evil-html")
  await page.waitFor(`(document.querySelector('[role="dialog"]')?.innerText ?? "").includes("HTML-GUARD-11")`, { label: "evil-html text" })
  bCheck((await page.eval(`window.__pwned`)) === undefined, "HTML script did not execute")
  bCheck((await page.eval<number>(`document.querySelectorAll('iframe').length`)) === 0, "HTML rendered without iframe")

  await openFixture("evil-svg")
  await page.waitFor(`(document.querySelector('[role="dialog"]')?.innerText ?? "").includes("SVG-GUARD-22")`, { label: "evil-svg text" })
  bCheck((await page.eval(`window.__pwned`)) === undefined, "SVG script did not execute")
  bCheck((await page.eval<boolean>(`![...document.querySelectorAll('svg')].some(s => (s.textContent ?? '').includes('SVG-GUARD-22'))`)), "SVG not mounted as live SVG")

  const checkProgram = async (id: string) => {
    const f = fixtures.get(id)!
    bCheck(programViews.has(id), `${id} requested /view`)
    bCheck(await page!.eval<boolean>(`(() => {
      const dlg = document.querySelector('.vf-sheet');
      const link = dlg.querySelector('a.vf-download');
      return dlg.querySelector('.vf-kind[data-warn="true"]')?.innerText === 'Program'
        && [...dlg.querySelectorAll('.vf-banner[role="alert"]')].some(el => el.innerText.includes('Not run'))
        && link?.getAttribute('href') === ${JSON.stringify(`/media/${id}?download=1`)}
        && link.download === ${JSON.stringify(f.name)};
    })()`), `${id} keeps Program, Not run and the original download`)
  }

  // A failed reader request must never fall back to the raw text/plain file.
  await openFixture("clean.py")
  await page.waitFor(`document.querySelector('.vf-state[role="alert"] button')?.textContent === "Try again"`, { label: "program retry" })
  await checkProgram("clean.py")
  bCheck(await page.eval(`!document.querySelector('.vf-body pre, .vf-prose')`), "No source on reader failure")
  failProgramView = false
  await page.eval(`document.querySelector('.vf-state[role="alert"] button').click()`)
  await page.waitFor(`document.querySelector('pre.vf-code > code')?.textContent.startsWith("#!/usr/bin/env python3")`, { label: "program retry recovered" })

  await openFixture("program-exe")
  await page.waitFor(`document.querySelector('.vf-state p')?.textContent === "This program is binary."`, { label: "binary fallback" })
  await checkProgram("program-exe")
  const progText = await dialogText()
  bCheck(progText.includes("Named as a PDF, but it is a program.") && progText.includes("macros"), "Binary keeps mismatch and macro warnings")
  bCheck(progText.split("This program is binary.").length === 2, "Binary reader note appears once")
  bCheck(await page.eval(`!document.querySelector('.vf-body code, .vf-prose, .vf-doc') && !!document.querySelector('.vf-state a[download]')`), "Binary offers download without source")

  // Empty sheet
  await openFixture("empty-excel")
  await page.waitFor(`(document.querySelector('[role="dialog"]')?.innerText ?? "").includes("This sheet is empty.")`, { label: "empty sheet message" })
  bCheck(true, "Empty sheet says so clearly")

  // Assert pdf.js was NOT requested before any PDF was opened
  bCheck(pdfRequests.length === 0, `pdf.js must not be requested before opening a PDF, saw: ${JSON.stringify(pdfRequests)}`)

  // --- 2b. 60-column × 5,000-row virtualized table ---
  await openFixture("big-csv")
  await page.waitFor(`(document.querySelector('[role="dialog"]')?.innerText ?? "").includes("5,000")`, { label: "big-csv loaded" })
  const initialDomRows = await page.eval<number>(`document.querySelectorAll('[role="dialog"] tbody tr:not(.vf-spacer)').length`)
  bCheck(initialDomRows > 0 && initialDomRows < 100, `big-csv must virtualize rows, rendered ${initialDomRows}`)
  bCheck((await dialogText()).includes("60 columns"), "big-csv shows 60 columns")
  await page.eval(`(() => {
    const w = document.querySelector('[role="dialog"] .vf-table-wrap');
    if (w) { w.scrollTop = w.scrollHeight; w.scrollLeft = w.scrollWidth; }
  })()`)
  await page.waitFor(`(document.querySelector('[role="dialog"]')?.innerText ?? "").includes("BIG-TAIL-5000")`, { label: "big-csv scrolled to tail" })
  bCheck(true, "big-csv scrolls cleanly to row 5,000 col 60")

  // --- 2c. PDF viewer: lazy pdf.js load, dark pixels on both pages, zoom, pinch, password, damaged, 60-page memory ---
  await openFixture("guide.pdf")
  await page.waitFor(`(() => {
    const p = document.querySelector('[role="dialog"] .vf-pdf-page[data-page="1"][data-drawn="true"]');
    const c = p?.querySelector('canvas');
    return !!c && c.width > 0 && c.height > 0;
  })()`, { timeout: 15_000, label: "guide.pdf page 1 canvas" })

  bCheck(pdfRequests.some(p => p.endsWith("/pdf.min.mjs")), "pdf.min.mjs requested when PDF opened")
  bCheck(pdfRequests.some(p => p.endsWith("/pdf.worker.min.mjs")), "pdf.worker.min.mjs requested when PDF opened")
  bCheck(!pdfRequests.some(p => p.endsWith(".wasm")), `no .wasm files may be requested, saw ${JSON.stringify(pdfRequests)}`)

  const countDarkPixels = async (pageNum: number) => page!.eval<number>(`(() => {
    const c = document.querySelector('[role="dialog"] .vf-pdf-page[data-page="${pageNum}"] canvas');
    if (!c || c.width === 0 || c.height === 0) return 0;
    const ctx = c.getContext('2d');
    const data = ctx.getImageData(0, 0, c.width, c.height).data;
    let dark = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] > 200 && data[i] < 120 && data[i + 1] < 120 && data[i + 2] < 120) dark++;
    }
    return dark;
  })()`)

  // Ensure page 1 has dark pixels
  const p1Dark = await countDarkPixels(1)
  bCheck(p1Dark > 50, `guide.pdf page 1 must draw dark text pixels, got ${p1Dark}`)

  // Scroll to page 2 and ensure page 2 draws dark pixels too
  await page.eval(`(() => {
    const vp = document.querySelector('[role="dialog"] .vf-pdf-viewport');
    const p2 = document.querySelector('[role="dialog"] .vf-pdf-page[data-page="2"]');
    if (vp && p2) vp.scrollTop = p2.offsetTop;
  })()`)
  await page.waitFor(`(() => {
    const p = document.querySelector('[role="dialog"] .vf-pdf-page[data-page="2"][data-drawn="true"]');
    const c = p?.querySelector('canvas');
    return !!c && c.width > 0 && c.height > 0;
  })()`, { timeout: 15_000, label: "guide.pdf page 2 canvas" })
  const p2Dark = await countDarkPixels(2)
  bCheck(p2Dark > 50, `guide.pdf page 2 must draw dark text pixels, got ${p2Dark}`)

  // Scroll back to page 1 for desktop PDF screenshots and zoom button test
  await page.eval(`(() => { const vp = document.querySelector('[role="dialog"] .vf-pdf-viewport'); if (vp) vp.scrollTop = 0; })()`)
  await Bun.sleep(120)
  if (shotsDir) {
    await page.setViewport({ width: 1440, height: 900, scale: 2 })
    await page.setTheme("dark")
    await Bun.sleep(150)
    await page.shot(join(shotsDir, "viewer-pdf-1440-dark.png"))
    await page.setTheme("light")
    await Bun.sleep(100)
    await page.shot(join(shotsDir, "viewer-pdf-1440-light.png"))
    await page.setTheme("dark")
  }

  // Zoom button check
  await page.eval(`document.querySelector('[role="dialog"] button[aria-label="Zoom in"]')?.click()`)
  await page.waitFor(`(document.querySelector('[role="dialog"] button[aria-label="Reset zoom"]')?.textContent ?? "").includes("125%")`, { label: "PDF zoom in button" })
  bCheck(true, "PDF zoom in button updates zoom to 125%")

  // Password-protected PDF
  await openFixture("locked.pdf")
  await page.waitFor(`/password/i.test(document.querySelector('[role="dialog"]')?.innerText ?? "")`, { timeout: 15_000, label: "locked.pdf message" })
  bCheck(true, "locked.pdf shows plain password sentence")

  // Damaged PDF
  await openFixture("damaged-pdf")
  await page.waitFor(`/damaged|could not be opened/i.test(document.querySelector('[role="dialog"]')?.innerText ?? "")`, { timeout: 15_000, label: "damaged-pdf message" })
  bCheck(true, "damaged-pdf shows plain damaged sentence")

  // 60-page PDF canvas memory recycling check
  await openFixture("pdf-60")
  await page.waitFor(`(() => {
    const p = document.querySelector('[role="dialog"] .vf-pdf-page[data-page="1"][data-drawn="true"]');
    const c = p?.querySelector('canvas');
    return !!c && c.width > 0 && c.height > 0;
  })()`, { timeout: 15_000, label: "pdf-60 page 1 canvas" })

  const activeCanvasStats = () => page!.eval<{ active: number; total: number; p1: number; p30: number; p60: number }>(`(() => {
    const all = [...document.querySelectorAll('[role="dialog"] .vf-pdf-page canvas')];
    const active = all.filter(c => c.width > 0 && c.height > 0).length;
    const wOf = p => {
      const c = document.querySelector('[role="dialog"] .vf-pdf-page[data-page="' + p + '"] canvas');
      return c ? c.width : -1;
    };
    return { active, total: all.length, p1: wOf(1), p30: wOf(30), p60: wOf(60) };
  })()`)

  const s1 = await activeCanvasStats()
  bCheck(s1.total === 60 && s1.active > 0 && s1.active <= 6 && s1.p1 > 0 && s1.p60 === 0, `60-page PDF initial canvases: ${JSON.stringify(s1)}`)

  // Scroll to page 30 -> page 30 draws, page 1 freed (width === 0)
  await page.eval(`(() => {
    const vp = document.querySelector('[role="dialog"] .vf-pdf-viewport');
    const p30 = document.querySelector('[role="dialog"] .vf-pdf-page[data-page="30"]');
    if (vp && p30) vp.scrollTop = p30.offsetTop;
  })()`)
  await page.waitFor(`(() => {
    const p = document.querySelector('[role="dialog"] .vf-pdf-page[data-page="30"][data-drawn="true"]');
    const c = p?.querySelector('canvas');
    return !!c && c.width > 0 && c.height > 0;
  })()`, { timeout: 15_000, label: "pdf-60 page 30 canvas" })
  const s30 = await activeCanvasStats()
  bCheck(s30.active > 0 && s30.active <= 6 && s30.p30 > 0 && s30.p1 === 0 && s30.p60 === 0, `60-page PDF mid canvases: ${JSON.stringify(s30)}`)

  // Scroll to page 60 -> page 60 draws, page 30 freed
  await page.eval(`(() => {
    const vp = document.querySelector('[role="dialog"] .vf-pdf-viewport');
    const p60 = document.querySelector('[role="dialog"] .vf-pdf-page[data-page="60"]');
    if (vp && p60) vp.scrollTop = p60.offsetTop;
  })()`)
  await page.waitFor(`(() => {
    const p = document.querySelector('[role="dialog"] .vf-pdf-page[data-page="60"][data-drawn="true"]');
    const c = p?.querySelector('canvas');
    return !!c && c.width > 0 && c.height > 0;
  })()`, { timeout: 15_000, label: "pdf-60 page 60 canvas" })
  const s60 = await activeCanvasStats()
  bCheck(s60.active > 0 && s60.active <= 6 && s60.p60 > 0 && s60.p30 === 0, `60-page PDF end canvases: ${JSON.stringify(s60)}`)

  // --- 2d. Error states (404, 429, 500, offline + Try again) and cancellation ---
  await page.eval(`window.__openFile({ id: "missing-404", name: "gone.txt", type: "text/plain", size: 12, kind: "text" })`)
  await page.waitFor(`(document.querySelector('[role="dialog"]')?.innerText ?? "").includes("This file is gone.")`, { label: "404 message" })
  bCheck(!(await page.eval<boolean>(`(document.querySelector('[role="dialog"]')?.innerText ?? "").includes("Try again")`)), "404 has no Try again button")

  await page.eval(`window.__openFile({ id: "rate-429", name: "busy.txt", type: "text/plain", size: 12, kind: "text" })`)
  await page.waitFor(`/too many requests/i.test(document.querySelector('[role="dialog"]')?.innerText ?? "")`, { label: "429 message" })
  bCheck((await dialogText()).includes("Try again"), "429 offers Try again")

  await page.eval(`window.__openFile({ id: "err-500", name: "fail.txt", type: "text/plain", size: 12, kind: "text" })`)
  await page.waitFor(`/server/i.test(document.querySelector('[role="dialog"]')?.innerText ?? "")`, { label: "500 message" })
  bCheck((await dialogText()).includes("Try again"), "500 offers Try again")

  // Offline -> Try again recovers when back online
  await page.setNetwork("offline")
  await openFixture("calc.ts")
  await page.waitFor(`/no connection/i.test(document.querySelector('[role="dialog"]')?.innerText ?? "")`, { label: "offline message" })
  bCheck(true, "Offline shows plain no-connection message")
  await page.setNetwork("online")
  await page.eval(`(() => {
    const btns = [...document.querySelectorAll('[role="dialog"] button')];
    btns.find(b => b.textContent?.trim() === "Try again")?.click();
  })()`)
  await page.waitFor(`(document.querySelector('[role="dialog"]')?.innerText ?? "").includes("COPPER-PRISM-65")`, { label: "Try again recovery" })
  bCheck(true, "Try again recovers once connection returns")

  // Cancellation: switching away from a slow request aborts it
  slowAborted = false
  await page.eval(`window.__openFile({ id: "slow-cancel", name: "slow.txt", type: "text/plain", size: 9, kind: "text" })`)
  await Bun.sleep(100)
  await openFixture("calc.ts")
  await page.waitFor(`(document.querySelector('[role="dialog"]')?.innerText ?? "").includes("COPPER-PRISM-65")`, { label: "switched from slow to calc.ts" })
  await Bun.sleep(100)
  bCheck(slowAborted, "Switching files aborts previous in-flight request")

  // --- 2e. Escape, Back, Close, Focus trap & restore, hash preservation, holds ---
  await page.eval(`window.__closeFile()`)
  await page.waitFor(`!document.querySelector('[role="dialog"]')`, { label: "dialog closed before focus test" })
  await Bun.sleep(60)
  await page.eval(`location.hash = "#w/p1/chat"; window.__appEscCount = 0;`)
  await Bun.sleep(40)
  const baseHolds = await page.eval<number>(`window.__holdsCount()`)
  const baseHistLen = await page.eval<number>(`history.length`)

  // 1) Escape closes only the viewer, restores focus, keeps hash, does not fire app Escape
  await page.eval(`document.getElementById("open-trigger")?.focus()`)
  await openFixture("calc.ts")
  await page.waitFor(`!!document.querySelector('[role="dialog"]')?.contains(document.activeElement)`, { label: "focus enters dialog" })
  bCheck((await page.eval<number>(`window.__holdsCount()`)) === baseHolds + 1, "holds registers viewer while open")
  bCheck((await page.eval<string>(`document.body.style.overflow`)) === "hidden", "body scroll locked while viewer open")

  // Tab stays inside dialog
  for (let i = 0; i < 6; i++) {
    await page.press("Tab")
    const inside = await page.eval<boolean>(`!!document.querySelector('[role="dialog"]')?.contains(document.activeElement)`)
    bCheck(inside, `Tab step ${i + 1} stays inside viewer dialog`)
  }

  await page.press("Escape")
  await page.waitFor(`!document.querySelector('[role="dialog"]')`, { label: "Escape closes viewer" })
  await page.waitFor(`document.activeElement?.id === "open-trigger"`, { label: "Escape restores focus" })
  bCheck((await page.eval<number>(`window.__appEscCount`)) === 0, "Escape does not leak to app-level Escape handler")
  bCheck((await page.eval<string>(`location.hash`)) === "#w/p1/chat", "Escape leaves location.hash intact")
  bCheck((await page.eval<number>(`window.__holdsCount()`)) === baseHolds, "holds released after close")

  // 2) Close button closes viewer, restores focus, pops history entry
  await page.eval(`document.getElementById("open-trigger")?.focus()`)
  await openFixture("calc.ts")
  await page.eval(`document.querySelector('[role="dialog"] button[aria-label="Close"]')?.click()`)
  await page.waitFor(`!document.querySelector('[role="dialog"]')`, { label: "Close button closes viewer" })
  await page.waitFor(`document.activeElement?.id === "open-trigger"`, { label: "Close restores focus" })
  await Bun.sleep(60)
  bCheck((await page.eval<string>(`location.hash`)) === "#w/p1/chat", "Close leaves location.hash intact")
  bCheck((await page.eval<number>(`history.length`)) <= baseHistLen + 1, "Close pops viewer history entry")

  // 3) Browser Back closes only the viewer and restores focus
  await page.eval(`document.getElementById("open-trigger")?.focus()`)
  await openFixture("calc.ts")
  await page.eval(`history.back()`)
  await page.waitFor(`!document.querySelector('[role="dialog"]')`, { label: "Back closes viewer" })
  await page.waitFor(`document.activeElement?.id === "open-trigger"`, { label: "Back restores focus" })
  bCheck((await page.eval<string>(`location.hash`)) === "#w/p1/chat", "Back leaves location.hash intact")

  // 4) Changed hash while open is NOT lost when closing with Close button
  await openFixture("calc.ts")
  await page.eval(`location.hash = "#w/p2/board"`)
  await Bun.sleep(40)
  await page.eval(`document.querySelector('[role="dialog"] button[aria-label="Close"]')?.click()`)
  await page.waitFor(`!document.querySelector('[role="dialog"]')`, { label: "Close after hash change" })
  await Bun.sleep(60)
  bCheck((await page.eval<string>(`location.hash`)) === "#w/p2/board", "Changed hash is not lost when closing viewer")

  // --- 2f. Responsive layout & touch targets at 360px, 390px (touch) and 1440px (desktop), dark & light ---
  const viewports: { name: string; vp: Parameters<Page["setViewport"]>[0] }[] = [
    { name: "360px touch", vp: { width: 360, height: 780, scale: 3, mobile: true, touch: true } },
    { name: "390px touch", vp: "phone" },
    { name: "1440px desktop", vp: { width: 1440, height: 900, scale: 2, mobile: false, touch: false } },
  ]

  for (const { name: vpName, vp } of viewports) {
    await page.setViewport(vp)

    // 200-letter filename check
    await openFixture("long-name")
    await page.waitFor(`(document.querySelector('[role="dialog"]')?.innerText ?? "").includes("AMBER-LANTERN-41")`, { label: `long-name at ${vpName}` })
    await checkLayoutAndTargets(`long-name (${vpName})`)
    const tailOk = await page.eval<boolean>(`(() => {
      const tail = document.querySelector('[role="dialog"] .filename-tail');
      const wrap = document.querySelector('[role="dialog"] .filename');
      if (!tail || !wrap) return false;
      const r = tail.getBoundingClientRect();
      return tail.textContent?.endsWith('.docx') && wrap.getAttribute('title')?.length === 200 && r.right <= window.innerWidth + 1;
    })()`)
    bCheck(tailOk, `200-letter filename keeps .docx visible within viewport at ${vpName}`)

    // Code
    await openFixture("calc.ts")
    await page.waitFor(`(document.querySelector('[role="dialog"]')?.innerText ?? "").includes("COPPER-PRISM-65")`, { label: `calc.ts at ${vpName}` })
    await checkLayoutAndTargets(`calc.ts (${vpName})`)
    if (shotsDir && vpName === "390px touch") {
      await page.setTheme("dark")
      await Bun.sleep(100)
      await page.shot(join(shotsDir, "viewer-code-390-dark.png"))
      await page.setTheme("light")
      await Bun.sleep(100)
      await page.shot(join(shotsDir, "viewer-code-390-light.png"))
      await page.setTheme("dark")
    }

    for (const [id] of scripts) {
      const ctx = `${id} at ${vpName}`
      const source = JSON.stringify(fixtures.get(id)!.view!.text)
      await openFixture(id)
      await page.waitFor(`document.querySelector('pre.vf-code > code')?.textContent === ${source}`, { label: `literal source for ${ctx}` })
      await checkProgram(id)
      bCheck(await page.eval(`(() => {
        const code = document.querySelector('pre.vf-code > code');
        return getComputedStyle(code).fontFamily.includes('monospace')
          && code.childElementCount === 0
          && !document.querySelector('.vf-body script, .vf-body img, .vf-body iframe, .vf-body [onerror]')
          && document.querySelector('.vf-banner[role="status"]')?.textContent === ${JSON.stringify(sourceNote)}
          && document.querySelector('.vf-wrap-btn')?.textContent === 'Wrap lines';
      })()`), `${ctx} shows monospace text, reader note and wrap control without live markup`)
      await page.eval(`document.querySelector('.vf-wrap-btn').click()`)
      await page.waitFor(`document.querySelector('.vf-wrap-btn')?.getAttribute('aria-pressed') === 'true'`, { label: `wrap ${ctx}` })
      bCheck(await page.eval(`(() => {
        const pre = document.querySelector('pre.vf-code');
        const code = pre.querySelector('code');
        return code.textContent === ${source} && getComputedStyle(code).whiteSpace === 'pre-wrap'
          && pre.scrollWidth <= pre.clientWidth && pre.parentElement.scrollWidth <= pre.parentElement.clientWidth;
      })()`), `${ctx} wraps without clipping or changing the source`)
      await checkLayoutAndTargets(ctx)
    }

    // 60×5000 table
    await openFixture("big-csv")
    await page.waitFor(`(document.querySelector('[role="dialog"]')?.innerText ?? "").includes("5,000")`, { label: `big-csv at ${vpName}` })
    await checkLayoutAndTargets(`big-csv (${vpName})`)
    if (shotsDir && vpName === "390px touch") {
      await openFixture("budget.xlsx")
      await page.waitFor(`(document.querySelector('[role="dialog"]')?.innerText ?? "").includes("Hosting")`, { label: "budget.xlsx phone shot" })
      await page.setTheme("dark")
      await Bun.sleep(100)
      await page.shot(join(shotsDir, "viewer-table-390-dark.png"))
      await page.setTheme("light")
      await Bun.sleep(100)
      await page.shot(join(shotsDir, "viewer-table-390-light.png"))
      await page.setTheme("dark")
    }

    // PDF
    await openFixture("guide.pdf")
    await page.waitFor(`(() => {
      const p = document.querySelector('[role="dialog"] .vf-pdf-page[data-page="1"][data-drawn="true"]');
      const c = p?.querySelector('canvas');
      return !!c && c.width > 0 && c.height > 0;
    })()`, { timeout: 15_000, label: `guide.pdf at ${vpName}` })
    await checkLayoutAndTargets(`guide.pdf (${vpName})`)
    if (vpName === "390px touch") {
      if (shotsDir) {
        await page.setTheme("dark")
        await Bun.sleep(150)
        await page.shot(join(shotsDir, "viewer-pdf-390-dark.png"))
        await page.setTheme("light")
        await Bun.sleep(100)
        await page.shot(join(shotsDir, "viewer-pdf-390-light.png"))
        await page.setTheme("dark")
      }
      // Two-finger pinch zoom test on phone viewport
      await page.pinch([[160, 420], [230, 420]], [[90, 420], [300, 420]], { steps: 6, delayMs: 12 })
      await page.waitFor(`(() => {
        const txt = document.querySelector('[role="dialog"] button[aria-label="Reset zoom"]')?.textContent ?? "";
        const n = parseInt(txt, 10);
        return Number.isFinite(n) && n > 110;
      })()`, { timeout: 5_000, label: "two-finger pinch zoom" })
      bCheck(true, "Two-finger pinch zooms PDF on touch phone")
    }
  }

  bCheck(!rangeRequests.some(r => fixtures.get(r.id)?.kind === "program"), "No program requested raw bytes")
  bCheck(probeRequests === 0, "Script markup made no resource requests")
  bCheck((await page.eval(`window.__pwned`)) === undefined, "No script or event handler executed")

  // Zero CSP violations across the entire session
  const violations = await page.eval<string[]>(`window.__cspViolations`)
  bCheck(violations.length === 0, `CSP violations occurred: ${JSON.stringify(violations)}`)

  console.log(`All ${unitChecks} unit checks and ${browserChecks} browser checks passed in Chromium under Ichor's CSP.`)
} finally {
  if (page) await page.close().catch(() => {})
  if (server) server.close()
  rmSync(tmpDir, { recursive: true, force: true })
}
