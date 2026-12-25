/**
 * Checks src/kinds.ts against every sample in deploy/tests/samples/files/ and synthetic edge cases:
 * spoofed HTML/SVG/MZ files, scripts, binaries, archives, old Office, random bytes, UTF-16 and
 * windows-1252 CSV, empty/long names, browser-runnable MIME exclusion, and browser bundling.
 */
import { readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { kindOf, label, PDF_PATH, type Kind, type Readable } from "../../src/kinds.ts"
import { sniff } from "../../src/media.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const RUNNABLE = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "text/xml",
  "application/xml",
  "text/javascript",
  "application/javascript",
  "application/x-javascript",
  "text/ecmascript",
  "application/ecmascript",
  "text/css",
  "text/xsl",
  "application/xslt+xml",
  "application/x-shockwave-flash",
])

const seenTypes = new Set<string>()
function checkKind(input: Parameters<typeof kindOf>[0]) {
  const res = kindOf(input)
  const baseType = res.type.toLowerCase().split(";", 1)[0]!.trim()
  seenTypes.add(baseType)
  need(!RUNNABLE.has(baseType), `Runnable browser type returned for ${input.name || "<empty>"}: ${res.type}`)
  need(
    !baseType.includes("html") && !baseType.includes("svg") && !baseType.includes("javascript")
      && !baseType.includes("ecmascript") && !baseType.endsWith("+xml")
      && baseType !== "text/xml" && baseType !== "application/xml",
    `Unsafe type returned for ${input.name || "<empty>"}: ${res.type}`,
  )
  return res
}

/** Reads entry names from a ZIP central directory without external dependencies. */
function zipEntries(buf: Uint8Array): string[] {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break }
  }
  need(eocd >= 0, "Invalid zip: missing EOCD")
  const total = view.getUint16(eocd + 10, true)
  let at = view.getUint32(eocd + 16, true)
  const utf8 = new TextDecoder("utf-8")
  const latin1 = new TextDecoder("latin1")
  const names: string[] = []
  for (let n = 0; n < total; n++) {
    need(view.getUint32(at, true) === 0x02014b50, "Invalid zip central directory header")
    const flags = view.getUint16(at + 8, true)
    const nameLen = view.getUint16(at + 28, true)
    const extraLen = view.getUint16(at + 30, true)
    const commentLen = view.getUint16(at + 32, true)
    const raw = buf.subarray(at + 46, at + 46 + nameLen)
    names.push((flags & 0x800 ? utf8 : latin1).decode(raw))
    at += 46 + nameLen + extraLen + commentLen
  }
  return names
}

const enc = new TextEncoder()
const root = join(import.meta.dir, "..", "..")
const sampleDir = join(import.meta.dir, "samples", "files")

// 1. Every sample in deploy/tests/samples/files/files.json
type SampleSpec = { file: string; kind: Kind; codeWord: string; where: string; how: string }
const manifest = JSON.parse(readFileSync(join(sampleDir, "files.json"), "utf8")) as SampleSpec[]
need(manifest.length >= 7, `Expected at least 7 samples in files.json, got ${manifest.length}`)

for (const s of manifest) {
  const full = join(sampleDir, s.file)
  const size = statSync(full).size
  need(size > 0 && size < 60 * 1024, `${s.file} size ${size} must be between 1 and 60 KB`)
  const data = new Uint8Array(readFileSync(full))
  const head = data.subarray(0, 4096)
  const isZipFile = head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04
  const entries = isZipFile ? zipEntries(data) : undefined
  const sniffed = sniff(head)

  const got = checkKind({ head, name: s.file, type: sniffed, entries })
  need(got.kind === s.kind, `${s.file}: expected kind ${s.kind}, got ${got.kind}`)
  need(!got.odd, `${s.file}: expected no odd message, got ${got.odd}`)
  need(!got.macros, `${s.file}: expected no macros`)

  // Pre-upload browser check (no entries, no sniffed type)
  const preUpload = checkKind({ head, name: s.file })
  need(preUpload.kind === s.kind, `${s.file} (without entries): expected ${s.kind}, got ${preUpload.kind}`)

  if (s.file === "bundle.zip") {
    need(entries?.includes("notes/"), "bundle.zip must contain folder notes/")
    need(entries?.includes("notes/café-résumé.txt"), "bundle.zip must contain UTF-8 entry notes/café-résumé.txt")
  }
}

// 2. Spoofed HTML, SVG, MZ
{
  const html = enc.encode("<!DOCTYPE html><html><body><script>alert(1)</script></body></html>")
  const r1 = checkKind({ head: html, name: "photo.png", type: "text/html" })
  need(r1.kind === "html" && r1.type === "text/plain", `HTML as photo.png: got ${JSON.stringify(r1)}`)
  need(Boolean(r1.odd), "HTML as photo.png must have odd")

  const r1b = checkKind({ head: enc.encode("<!-- hi -->\n<script>alert(1)</script>"), name: "photo.png" })
  need(r1b.kind === "html" && r1b.type === "text/plain" && Boolean(r1b.odd), `Script HTML as photo.png: got ${JSON.stringify(r1b)}`)

  const svg = enc.encode('<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
  const r2 = checkKind({ head: svg, name: "pic.jpg", type: "image/svg+xml" })
  need(r2.kind === "svg" && r2.type === "text/plain", `SVG as pic.jpg: got ${JSON.stringify(r2)}`)
  need(Boolean(r2.odd), "SVG as pic.jpg must have odd")

  const svgRaw = enc.encode('<svg viewBox="0 0 10 10"><circle r="4"/></svg>')
  const r2b = checkKind({ head: svgRaw, name: "pic.jpg" })
  need(r2b.kind === "svg" && r2b.type === "text/plain" && Boolean(r2b.odd), `Raw SVG as pic.jpg: got ${JSON.stringify(r2b)}`)

  const mz = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00])
  const r3 = checkKind({ head: mz, name: "report.pdf", type: "application/pdf" })
  need(r3.kind === "program" && r3.type === "application/octet-stream", `MZ as report.pdf: got ${JSON.stringify(r3)}`)
  need(Boolean(r3.odd), "MZ as report.pdf must have odd")
}

// 3. Programs: #! script, ELF, Mach-O, endings
{
  const sh = enc.encode("#!/bin/sh\necho hello\n")
  const rSh = checkKind({ head: sh, name: "deploy.sh", type: sniff(sh) })
  need(rSh.kind === "program" && rSh.type === "text/plain" && !rSh.odd, `Shebang .sh: got ${JSON.stringify(rSh)}`)

  const rNoExt = checkKind({ head: sh, name: "run" })
  need(rNoExt.kind === "program" && rNoExt.type === "text/plain" && !rNoExt.odd, `Shebang no ext: got ${JSON.stringify(rNoExt)}`)

  const rPy = checkKind({ head: enc.encode("#!/usr/bin/env python3\nprint(1)\n"), name: "tool.py" })
  need(rPy.kind === "program" && rPy.type === "text/plain" && !rPy.odd, `Shebang .py: got ${JSON.stringify(rPy)}`)

  const elf = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0x00, 0x00])
  const rElf = checkKind({ head: elf, name: "mytool" })
  need(rElf.kind === "program" && rElf.type === "application/octet-stream" && !rElf.odd, `ELF: got ${JSON.stringify(rElf)}`)

  const macho = new Uint8Array([0xcf, 0xfa, 0xed, 0xfe, 0x07, 0x00, 0x00, 0x01])
  const rMach = checkKind({ head: macho, name: "macbin" })
  need(rMach.kind === "program" && rMach.type === "application/octet-stream", `Mach-O: got ${JSON.stringify(rMach)}`)

  const zipHead = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])
  for (const ext of ["apk", "jar"]) {
    const r = checkKind({ head: zipHead, name: `app.${ext}`, entries: ["META-INF/MANIFEST.MF"] })
    need(r.kind === "program" && r.type === "application/octet-stream" && !r.odd, `${ext}: got ${JSON.stringify(r)}`)
  }
  for (const ext of ["bat", "cmd", "ps1", "sh"]) {
    const r = checkKind({ head: enc.encode("echo hi\n"), name: `run.${ext}` })
    need(r.kind === "program" && r.type === "text/plain" && !r.odd, `${ext}: got ${JSON.stringify(r)}`)
  }
  const randBin = new Uint8Array([0x00, 0x11, 0x22, 0x33, 0x81, 0x8d, 0x90, 0xff])
  for (const ext of ["exe", "msi", "com", "dmg", "deb", "rpm", "appimage"]) {
    const r = checkKind({ head: randBin, name: `pkg.${ext}` })
    need(r.kind === "program" && r.type === "application/octet-stream" && !r.odd, `${ext}: got ${JSON.stringify(r)}`)
  }
}

// 4. Archives (gz, 7z, rar, xz, bz2, tar) & Old Office & OOXML macros / fake docx / OpenDocument
{
  const gz = Bun.gzipSync(enc.encode("compressed payload"))
  const rGz = checkKind({ head: gz, name: "backup.tar.gz" })
  need(rGz.kind === "archive" && rGz.type === "application/octet-stream" && !rGz.odd, `gz: got ${JSON.stringify(rGz)}`)

  const r7z = checkKind({ head: new Uint8Array([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04]), name: "a.7z" })
  need(r7z.kind === "archive" && r7z.type === "application/octet-stream" && !r7z.odd, `7z: got ${JSON.stringify(r7z)}`)

  const rRar = checkKind({ head: new Uint8Array([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]), name: "a.rar" })
  need(rRar.kind === "archive" && rRar.type === "application/octet-stream" && !rRar.odd, `rar: got ${JSON.stringify(rRar)}`)

  const rXz = checkKind({ head: new Uint8Array([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]), name: "a.xz" })
  need(rXz.kind === "archive" && rXz.type === "application/octet-stream" && !rXz.odd, `xz: got ${JSON.stringify(rXz)}`)

  const rBz2 = checkKind({ head: enc.encode("BZh91AY&SY"), name: "a.bz2" })
  need(rBz2.kind === "archive" && rBz2.type === "application/octet-stream" && !rBz2.odd, `bz2: got ${JSON.stringify(rBz2)}`)

  const tar = new Uint8Array(512)
  tar.set(enc.encode("file.txt"), 0)
  tar.set(enc.encode("ustar\0"), 257)
  const rTar = checkKind({ head: tar, name: "a.tar" })
  need(rTar.kind === "archive" && rTar.type === "application/octet-stream" && !rTar.odd, `tar: got ${JSON.stringify(rTar)}`)

  const oldDoc = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00])
  const rOld = checkKind({ head: oldDoc, name: "legacy.doc" })
  need(rOld.kind === "oldoffice" && rOld.type === "application/octet-stream" && !rOld.odd, `old doc: got ${JSON.stringify(rOld)}`)

  const rMsi = checkKind({ head: oldDoc, name: "installer.msi" })
  need(rMsi.kind === "program" && rMsi.type === "application/octet-stream" && !rMsi.odd, `OLE2 msi: got ${JSON.stringify(rMsi)}`)

  const zipHead = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])
  const rMacro = checkKind({
    head: zipHead,
    name: "report.docm",
    entries: ["[Content_Types].xml", "word/document.xml", "word/vbaProject.bin"],
  })
  need(rMacro.kind === "word" && rMacro.macros === true && !rMacro.odd, `docm macros: got ${JSON.stringify(rMacro)}`)

  const rFakeDocxZip = checkKind({ head: zipHead, name: "fake.docx", entries: ["readme.txt"] })
  need(rFakeDocxZip.kind === "zip" && Boolean(rFakeDocxZip.odd), `Plain zip named fake.docx: got ${JSON.stringify(rFakeDocxZip)}`)

  const rFakeDocxText = checkKind({ head: enc.encode("just text"), name: "fake.docx" })
  need(rFakeDocxText.kind === "text" && Boolean(rFakeDocxText.odd), `Text named fake.docx: got ${JSON.stringify(rFakeDocxText)}`)

  const rOdt = checkKind({ head: zipHead, name: "letter.odt", entries: ["mimetype", "content.xml", "META-INF/manifest.xml"] })
  need(rOdt.kind === "zip" && rOdt.type === "application/zip" && !rOdt.odd, `ODT: got ${JSON.stringify(rOdt)}`)
}

// 5. Random bytes (must NOT be mistaken for text!)
{
  let seed = 0x12345678
  const rand = new Uint8Array(512)
  for (let i = 0; i < rand.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    rand[i] = (seed >>> 24) & 0xff
  }
  // Ensure prefix doesn't accidentally match a 2-byte magic signature
  rand[0] = 0x99
  rand[1] = 0x00
  const rRand = checkKind({ head: rand, name: "blob.bin" })
  need(rRand.kind === "unknown" && rRand.type === "application/octet-stream" && !rRand.odd, `Random bytes: got ${JSON.stringify(rRand)}`)

  const rRandCsv = checkKind({ head: rand, name: "fake.csv" })
  need(rRandCsv.kind === "unknown" && rRandCsv.type === "application/octet-stream" && Boolean(rRandCsv.odd),
    `Random bytes named fake.csv: got ${JSON.stringify(rRandCsv)}`)

  // High-byte binary without NULs must also not be mistaken for windows-1252
  const highBin = new Uint8Array(64)
  for (let i = 0; i < highBin.length; i++) highBin[i] = 0xa0 + (i % 90)
  const rHigh = checkKind({ head: highBin, name: "data.csv" })
  need(rHigh.kind === "unknown" && rHigh.type === "application/octet-stream", `High-byte binary: got ${JSON.stringify(rHigh)}`)
}

// 6. UTF-16 (LE & BE with BOM) and windows-1252 CSV / text / code
{
  function encodeUtf16LeBom(s: string): Uint8Array {
    const out = new Uint8Array(2 + s.length * 2)
    out[0] = 0xff; out[1] = 0xfe
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i)
      out[2 + i * 2] = c & 0xff
      out[3 + i * 2] = (c >>> 8) & 0xff
    }
    return out
  }
  function encodeUtf16BeBom(s: string): Uint8Array {
    const out = new Uint8Array(2 + s.length * 2)
    out[0] = 0xfe; out[1] = 0xff
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i)
      out[2 + i * 2] = (c >>> 8) & 0xff
      out[3 + i * 2] = c & 0xff
    }
    return out
  }

  const csvLe = encodeUtf16LeBom("name,city\r\nAda,Zürich\r\n")
  const rLe = checkKind({ head: csvLe, name: "export.csv" })
  need(rLe.kind === "table" && rLe.type === "application/octet-stream" && !rLe.odd, `UTF-16LE CSV: got ${JSON.stringify(rLe)}`)

  const csvBe = encodeUtf16BeBom("name,city\nAda,Zürich\n")
  const rBe = checkKind({ head: csvBe, name: "export.tsv" })
  need(rBe.kind === "table" && rBe.type === "application/octet-stream" && !rBe.odd, `UTF-16BE TSV: got ${JSON.stringify(rBe)}`)

  // Windows-1252 CSV: "item,price,city\r\ncafé,€10,São Paulo\r\n"
  const winCsv = new Uint8Array([
    ...enc.encode("item,price,city\r\ncaf"), 0xe9, ...enc.encode(","), 0x80, ...enc.encode("10,S"), 0xe3, ...enc.encode("o Paulo\r\n"),
  ])
  need(sniff(winCsv) === undefined, "sniff() should reject non-UTF-8 windows-1252 bytes")
  const rWinCsv = checkKind({ head: winCsv, name: "excel-export.csv" })
  need(rWinCsv.kind === "table" && rWinCsv.type === "application/octet-stream" && !rWinCsv.odd, `win-1252 CSV: got ${JSON.stringify(rWinCsv)}`)

  const winTxt = new Uint8Array([...enc.encode("R"), 0xe9, ...enc.encode("sum"), 0xe9, ...enc.encode(" "), 0x97, ...enc.encode(" notes\n")])
  const rWinTxt = checkKind({ head: winTxt, name: "notes.txt" })
  need(rWinTxt.kind === "text" && rWinTxt.type === "application/octet-stream" && !rWinTxt.odd, `win-1252 txt: got ${JSON.stringify(rWinTxt)}`)

  const winCode = new Uint8Array([...enc.encode("// caf"), 0xe9, ...enc.encode("\nconst x = 1;\n")])
  const rWinCode = checkKind({ head: winCode, name: "app.js" })
  need(rWinCode.kind === "code" && rWinCode.type === "application/octet-stream" && !rWinCode.odd, `win-1252 js: got ${JSON.stringify(rWinCode)}`)
}

// 7. Empty name, very long name, harmless differences, XML
{
  const rEmptyText = checkKind({ head: enc.encode("plain text without a name"), name: "" })
  need(rEmptyText.kind === "text" && rEmptyText.type === "text/plain" && !rEmptyText.odd, `Empty name text: got ${JSON.stringify(rEmptyText)}`)

  const pngHead = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const rEmptyPng = checkKind({ head: pngHead, name: "" })
  need(rEmptyPng.kind === "picture" && rEmptyPng.type === "image/png" && !rEmptyPng.odd, `Empty name PNG: got ${JSON.stringify(rEmptyPng)}`)

  const longTs = `${"a".repeat(10_000)}.ts`
  const rLongTs = checkKind({ head: enc.encode("export const ok = true\n"), name: longTs })
  need(rLongTs.kind === "code" && rLongTs.type === "text/plain" && !rLongTs.odd, `Long .ts: got ${JSON.stringify(rLongTs)}`)

  const longPng = `${"b".repeat(10_000)}.png`
  const rLongOdd = checkKind({ head: enc.encode("<html><body>hi</body></html>"), name: longPng })
  need(rLongOdd.kind === "html" && rLongOdd.type === "text/plain" && Boolean(rLongOdd.odd), `Long spoofed .png: got ${JSON.stringify(rLongOdd)}`)

  // Harmless differences must produce no odd
  const jpegHead = new Uint8Array([0xff, 0xd8, 0xff, 0xe0])
  need(!checkKind({ head: jpegHead, name: "shot.jpg" }).odd, "jpg must not be odd")
  need(!checkKind({ head: jpegHead, name: "shot.jpeg" }).odd, "jpeg must not be odd")
  need(!checkKind({ head: enc.encode("# Title\n"), name: "README.md" }).odd, "md must not be odd")
  need(!checkKind({ head: enc.encode("INFO started\n"), name: "app.log" }).odd, "log must not be odd")
  need(!checkKind({ head: enc.encode("fn main() {}\n"), name: "hello.customlang" }).odd, "unknown ext code must not be odd")

  // XML stays text/plain, never application/xml or text/xml
  const rXml = checkKind({ head: enc.encode('<?xml version="1.0"?><root/>'), name: "feed.xml", type: "application/xml" })
  need(rXml.kind === "code" && rXml.type === "text/plain" && !rXml.odd, `XML: got ${JSON.stringify(rXml)}`)
}

// 8. Labels, PDF_PATH, Readable type check
{
  need(PDF_PATH === "/pdf-6.4.299/", `Unexpected PDF_PATH: ${PDF_PATH}`)
  const allKinds: Kind[] = [
    "picture", "sound", "video", "pdf", "word", "excel", "powerpoint",
    "oldoffice", "table", "code", "html", "svg", "text", "zip", "archive", "program", "unknown",
  ]
  for (const k of allKinds) {
    const l = label(k)
    need(typeof l === "string" && l.trim().length > 0, `Missing label for ${k}`)
  }
  need(label("html") === "Web page", `Unexpected html label: ${label("html")}`)
  need(label("unknown") === "File", `Unexpected unknown label: ${label("unknown")}`)
  const sampleReadable: Readable = { kind: "text", text: "ok", missing: [] }
  need(sampleReadable.kind === "text", "Readable shape check")
}

// 9. Purity and browser bundling check for src/kinds.ts
{
  const srcPath = join(root, "src", "kinds.ts")
  const src = readFileSync(srcPath, "utf8")
  need(!/\bfrom\s+["'](?:node:|bun\b)/.test(src), "src/kinds.ts must not import from node: or bun")
  need(!/\bBuffer\b/.test(src), "src/kinds.ts must not reference Buffer")

  const built = await Bun.build({ entrypoints: [srcPath], target: "browser" })
  need(built.success, `Bun.build target browser failed: ${built.logs.map(l => l.message).join("; ")}`)
  need(built.outputs.length === 1, `Expected 1 browser bundle output, got ${built.outputs.length}`)
  const bundleCode = await built.outputs[0]!.text()
  need(bundleCode.includes("/pdf-6.4.299/"), "Browser bundle missing PDF_PATH")
}

console.log(`All kinds checks passed (${manifest.length} samples, ${seenTypes.size} safe MIME types checked, browser bundle ok).`)
