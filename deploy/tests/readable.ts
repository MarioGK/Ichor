/**
 * End-to-end verification of src/zip.ts and src/readable.ts:
 * - Every sample in deploy/tests/samples/files/files.json (code words, dates, formula result,
 *   slide order + speaker notes, multi-line CSV, UTF-8 zip, password-protected PDF).
 * - Synthetic edge cases: bad zips (../, absolute, backslash, drive, control char, symlink,
 *   FIFO, case-insensitive duplicate, file+folder conflict), zip bomb, lying header, encrypted zip,
 *   EOCD comment, data descriptor, CP437 name, cheap names(tail, readRange), nested zip,
 *   half-cut docx, docx with DOCTYPE, xlsx with 1904 dates + inline strings + 1,000,000 rows claimed,
 *   pptx with reversed slide order, blank/image-only PDF, UTF-16 & windows-1252 & semicolon/tab CSV,
 *   script source and non-opened kinds (oldoffice, archive, binary programs).
 * - Process isolation: parent timer stays responsive, max 2 concurrent workers, child env holds
 *   no secret keys (verified via /proc/<pid>/environ), memory limit via /proc/<pid>/statm,
 *   no files written outside temp dir, no leftover worker processes, and timing/RSS on largest sample.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deflateRawSync } from "node:zlib"
import type { Kind } from "../../src/kinds.ts"
import { isTransient, readable } from "../../src/readable.ts"
import { list as listZip, names as zipNames, unpack as unpackZip } from "../../src/zip.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const enc = new TextEncoder()

// ---------------------------------------------------------------------------
// Minimal synthetic ZIP builder for adversarial & edge-case tests
// ---------------------------------------------------------------------------

type RawZipSpec = {
  name: string | Uint8Array
  data: Uint8Array
  method?: 0 | 8
  flags?: number
  versionMadeBy?: number
  extAttr?: number
  overrideCompSize?: number
  overrideUncompSize?: number
  overrideCrc?: number
  dataDescriptor?: boolean
  rawCompressed?: Uint8Array
}

function buildZip(specs: RawZipSpec[], comment = ""): Uint8Array {
  const localParts: Uint8Array[] = []
  const cdParts: Uint8Array[] = []
  let offset = 0

  for (const s of specs) {
    const nameBytes = typeof s.name === "string" ? enc.encode(s.name) : s.name
    const method = s.method ?? 8
    const flags = (s.flags ?? (typeof s.name === "string" ? 0x0800 : 0)) | (s.dataDescriptor ? 0x0008 : 0)
    const comp = s.rawCompressed ?? (method === 8 ? new Uint8Array(deflateRawSync(s.data)) : s.data)
    const realCrc = (Bun.hash.crc32(s.data) >>> 0)
    const crc = s.overrideCrc ?? realCrc
    const compSize = s.overrideCompSize ?? comp.length
    const uncompSize = s.overrideUncompSize ?? s.data.length
    const versionMadeBy = s.versionMadeBy ?? (3 << 8 | 20)
    const extAttr = s.extAttr ?? (0o100644 << 16)

    const local = new Uint8Array(30 + nameBytes.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, flags, true)
    lv.setUint16(8, method, true)
    lv.setUint32(14, s.dataDescriptor ? 0 : crc, true)
    lv.setUint32(18, s.dataDescriptor ? 0 : compSize, true)
    lv.setUint32(22, s.dataDescriptor ? 0 : uncompSize, true)
    lv.setUint16(26, nameBytes.length, true)
    lv.setUint16(28, 0, true)
    local.set(nameBytes, 30)

    localParts.push(local, comp)
    let entryTotal = local.length + comp.length

    if (s.dataDescriptor) {
      const dd = new Uint8Array(16)
      const dv = new DataView(dd.buffer)
      dv.setUint32(0, 0x08074b50, true)
      dv.setUint32(4, crc, true)
      dv.setUint32(8, compSize, true)
      dv.setUint32(12, uncompSize, true)
      localParts.push(dd)
      entryTotal += dd.length
    }

    const cd = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(cd.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, versionMadeBy, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, flags, true)
    cv.setUint16(10, method, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, compSize, true)
    cv.setUint32(24, uncompSize, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint32(38, extAttr, true)
    cv.setUint32(42, offset, true)
    cd.set(nameBytes, 46)
    cdParts.push(cd)

    offset += entryTotal
  }

  const cdOffset = offset
  let cdSize = 0
  for (const p of cdParts) cdSize += p.length

  const commentBytes = enc.encode(comment)
  const eocd = new Uint8Array(22 + commentBytes.length)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, specs.length, true)
  ev.setUint16(10, specs.length, true)
  ev.setUint32(12, cdSize, true)
  ev.setUint32(16, cdOffset, true)
  ev.setUint16(20, commentBytes.length, true)
  eocd.set(commentBytes, 22)

  const totalLen = offset + cdSize + eocd.length
  const out = new Uint8Array(totalLen)
  let pos = 0
  for (const p of [...localParts, ...cdParts, eocd]) {
    out.set(p, pos)
    pos += p.length
  }
  return out
}

// ---------------------------------------------------------------------------
// Process inspection helpers (/proc on Linux)
// ---------------------------------------------------------------------------

function findChildWorkers(): { pid: number; environ: string; rssBytes: number }[] {
  const found: { pid: number; environ: string; rssBytes: number }[] = []
  let entries: string[]
  try {
    entries = readdirSync("/proc")
  } catch {
    return found
  }
  const myPid = process.pid
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue
    const pid = Number(e)
    if (pid === myPid) continue
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
      const closeParen = stat.lastIndexOf(")")
      if (closeParen < 0) continue
      const fields = stat.slice(closeParen + 2).split(" ")
      const ppid = Number(fields[1])
      if (ppid !== myPid) continue
      const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8")
      if (!cmdline.includes("readable.ts") || !cmdline.includes("--worker")) continue
      let environ = ""
      try { environ = readFileSync(`/proc/${pid}/environ`, "utf8") } catch {}
      let rssBytes = 0
      try {
        const statm = readFileSync(`/proc/${pid}/statm`, "utf8").trim().split(/\s+/)
        rssBytes = Number(statm[1]) * 4096
      } catch {}
      found.push({ pid, environ, rssBytes })
    } catch {
      // process exited
    }
  }
  return found
}

// ---------------------------------------------------------------------------
// Setup isolated temp workspace & parent responsiveness timer
// ---------------------------------------------------------------------------

const parentDir = mkdtempSync(join(tmpdir(), "ichor-readable-parent-"))
const workDir = mkdtempSync(join(parentDir, "work-"))
const beforeParentEntries = new Set(readdirSync(parentDir))

let timerTicks = 0
let maxTickGapMs = 0
let lastTick = performance.now()
const heartbeat = setInterval(() => {
  const now = performance.now()
  const gap = now - lastTick
  if (gap > maxTickGapMs) maxTickGapMs = gap
  lastTick = now
  timerTicks++
}, 15)

const sampleDir = join(import.meta.dir, "samples", "files")
type SampleSpec = { file: string; kind: Kind; codeWord: string; where: string; how: string }
const manifest = JSON.parse(readFileSync(join(sampleDir, "files.json"), "utf8")) as SampleSpec[]

let largestSampleName = ""
let largestSampleBytes = 0
let largestSampleMs = 0
let largestSamplePeakRssBytes = 0
let observedChildEnvKeys: string[] = []

try {
  // 1. Check all samples from deploy/tests/samples/files/files.json
  need(manifest.length >= 8, `Expected at least 8 samples in files.json (including locked.pdf), got ${manifest.length}`)

  for (const s of manifest) {
    const full = join(sampleDir, s.file)
    const size = statSync(full).size
    if (size > largestSampleBytes) {
      largestSampleBytes = size
      largestSampleName = s.file
    }
  }

  for (const s of manifest) {
    const full = join(sampleDir, s.file)
    const isLargest = s.file === largestSampleName
    let peakRss = 0
    const poll = isLargest
      ? setInterval(() => {
          for (const w of findChildWorkers()) {
            if (w.rssBytes > peakRss) peakRss = w.rssBytes
          }
        }, 10)
      : undefined

    const t0 = performance.now()
    const res = await readable(full, s.kind, s.file)
    const dt = performance.now() - t0
    if (poll) clearInterval(poll)
    if (isLargest) {
      largestSampleMs = dt
      largestSamplePeakRssBytes = peakRss
    }

    need(res.kind === s.kind, `${s.file}: expected kind ${s.kind}, got ${res.kind}`)
    if (s.file === "locked.pdf") {
      need(res.text === "", `locked.pdf should have empty text, got ${res.text}`)
      need(
        res.missing.some(m => /password/i.test(m)),
        `locked.pdf should report password in missing, got ${JSON.stringify(res.missing)}`,
      )
      continue
    }

    need(res.text.includes(s.codeWord), `${s.file}: missing code word ${s.codeWord} in text`)
    need(res.missing.length === 0, `${s.file}: expected no missing notes, got ${JSON.stringify(res.missing)}`)

    if (s.file === "brief.docx") {
      need(res.text.includes("# Release Checklist"), "brief.docx missing heading")
      need(res.text.includes("- Confirm packaging limits"), "brief.docx missing list item")
      need(res.text.includes("| Stage | Status |"), "brief.docx missing table")
    }

    if (s.file === "budget.xlsx") {
      need(res.sheets && res.sheets.length === 2, "budget.xlsx should have 2 sheets")
      need(res.sheets[0]!.name === "Summary" && res.sheets[1]!.name === "Details", "budget.xlsx sheet names mismatch")
      const summaryText = res.sheets[0]!.rows.map(r => r.join("|")).join("\n")
      need(summaryText.includes("2026-04-15"), `budget.xlsx date 46127 not formatted as 2026-04-15: ${summaryText}`)
      need(summaryText.includes("2026-04-20"), `budget.xlsx date 46132 not formatted as 2026-04-20: ${summaryText}`)
      need(!summaryText.includes("46127"), "budget.xlsx leaked raw Excel date serial 46127")
      need(summaryText.includes("165"), "budget.xlsx missing SUM formula stored result 165")
      need(summaryText.includes("TRUE") && summaryText.includes("FALSE"), "budget.xlsx missing boolean TRUE/FALSE")
    }

    if (s.file === "deck.pptx") {
      need(res.pages === 2, `deck.pptx expected 2 pages, got ${res.pages}`)
      const s1 = res.text.indexOf("Quarterly Demo")
      const n1 = res.text.indexOf("Opening slide speaker note.")
      const s2 = res.text.indexOf("Key Points")
      const n2 = res.text.indexOf("VELVET-HARBOR-83")
      need(s1 >= 0 && n1 > s1 && s2 > n1 && n2 > s2, "deck.pptx slides and notes not in true order")
    }

    if (s.file === "guide.pdf") {
      need(res.pages === 2, `guide.pdf expected 2 pages, got ${res.pages}`)
      need(res.text.includes("Field Guide Overview"), "guide.pdf missing page 1 text")
    }

    if (s.file === "orders.csv") {
      need(res.sheets && res.sheets.length === 1, "orders.csv expected 1 sheet")
      const rows = res.sheets[0]!.rows
      need(rows.length === 3, `orders.csv expected 3 rows, got ${rows.length}`)
      need(rows[1]![1] === "Desk, Oak", `orders.csv quoted comma failed: ${rows[1]![1]}`)
      need(rows[1]![2] === 'Ships "flat-packed" with bolts', `orders.csv escaped quotes failed: ${rows[1]![2]}`)
      need(rows[2]![2]!.includes("\nCode word: SAFFRON-QUARTZ-19"), "orders.csv multi-line quoted cell failed")
    }

    if (s.file === "bundle.zip") {
      need(res.entries && res.entries.length === 3, `bundle.zip expected 3 entries, got ${res.entries?.length}`)
      need(res.entries.some(e => e.path === "notes/café-résumé.txt" && !e.bad), "bundle.zip UTF-8 entry missing")
    }
  }

  // 2. Direct src/zip.ts checks: bad paths, symlinks, special files, duplicates, file+folder conflicts,
  //    EOCD comment, data descriptor, CP437 names, zip bomb, lying headers, encrypted zip, cheap names()
  {
    const badZip = buildZip([
      { name: "ok.txt", data: enc.encode("safe content") },
      { name: "../escape.txt", data: enc.encode("escaped") },
      { name: "/etc/passwd", data: enc.encode("abs") },
      { name: "dir\\win.txt", data: enc.encode("backslash") },
      { name: "C:drive.txt", data: enc.encode("drive") },
      { name: "ctrl\x07name.txt", data: enc.encode("ctrl") },
      { name: "link.txt", data: enc.encode("/etc/hosts"), extAttr: 0o120777 << 16 },
      { name: "pipe.fifo", data: new Uint8Array(0), extAttr: 0o010644 << 16 },
      { name: "Same.txt", data: enc.encode("first") },
      { name: "same.txt", data: enc.encode("second") },
      { name: "clash", data: enc.encode("as file") },
      { name: "clash/inside.txt", data: enc.encode("as folder") },
    ], "Trailing comment with decoy PK\x05\x06 signature inside!")

    const listed = listZip(badZip)
    const byPath = new Map(listed.map(e => [e.path, e]))
    need(!byPath.get("ok.txt")?.bad, "ok.txt should be valid")
    need(Boolean(byPath.get("../escape.txt")?.bad), "../escape.txt must be bad")
    need(Boolean(byPath.get("/etc/passwd")?.bad), "/etc/passwd must be bad")
    need(Boolean(byPath.get("dir\\win.txt")?.bad), "dir\\win.txt must be bad")
    need(Boolean(byPath.get("C:drive.txt")?.bad), "C:drive.txt must be bad")
    need(Boolean(byPath.get("ctrl\x07name.txt")?.bad), "control char entry must be bad")
    need(Boolean(byPath.get("link.txt")?.bad), "symlink entry must be bad")
    need(Boolean(byPath.get("pipe.fifo")?.bad), "FIFO special file must be bad")
    need(Boolean(byPath.get("same.txt")?.bad), "case-insensitive duplicate must be bad")
    need(Boolean(byPath.get("clash")?.bad), "file+folder conflict (file) must be bad")
    need(Boolean(byPath.get("clash/inside.txt")?.bad), "file+folder conflict (child) must be bad")

    const unpacked = unpackZip(badZip)
    need(unpacked.entries.length === 2, `Expected 2 safe entries (ok.txt, Same.txt), got ${unpacked.entries.length}`)
    need(unpacked.bad.length === 10, `Expected 10 bad entries, got ${unpacked.bad.length}`)

    // Also run badZip through readable()
    const badZipFile = join(workDir, "bad-paths.zip")
    writeFileSync(badZipFile, badZip)
    const badZipRes = await readable(badZipFile, "zip", "bad-paths.zip")
    need(badZipRes.missing.length > 0, "bad-paths.zip should report unsafe entries in missing")
    need(badZipRes.entries!.filter(e => e.bad).length === 10, "bad-paths.zip should flag all 10 bad entries")

    // CP437 name (0x82 -> é) + data descriptor + comment
    const cp437Name = new Uint8Array([0x63, 0x61, 0x66, 0x82, 0x2e, 0x74, 0x78, 0x74]) // "café.txt"
    const cp437Zip = buildZip(
      [{ name: cp437Name, data: enc.encode("bonjour"), flags: 0, dataDescriptor: true }],
      "zip end comment",
    )
    const cp437Unpacked = unpackZip(cp437Zip)
    need(cp437Unpacked.entries.length === 1 && cp437Unpacked.entries[0]!.path === "café.txt",
      `CP437 + data descriptor failed: ${JSON.stringify(cp437Unpacked)}`)

    // Zip bomb (25 MB of zeros compressed to ~25 KB; limit is 20 MB per part)
    const bombPayload = new Uint8Array(25 * 1024 * 1024)
    const bombZip = buildZip([{ name: "bomb.txt", data: bombPayload, method: 8 }])
    need(bombZip.length < 100 * 1024, `Zip bomb should compress small, got ${bombZip.length}`)
    const bombUnpacked = unpackZip(bombZip, { maxEntryBytes: 1024 * 1024, maxTotalBytes: 2 * 1024 * 1024 })
    need(bombUnpacked.entries.length === 0, "Zip bomb must produce 0 unpacked entries")
    need(bombUnpacked.bad.length === 1 && /limit/i.test(bombUnpacked.bad[0]!.reason),
      `Zip bomb bad reason unexpected: ${JSON.stringify(bombUnpacked.bad)}`)

    const bombFile = join(workDir, "bomb.zip")
    writeFileSync(bombFile, bombZip)
    const bombRes = await readable(bombFile, "zip", "bomb.zip")
    need(bombRes.missing.some(m => /limit/i.test(m)), `readable(bomb.zip) missing limit note: ${JSON.stringify(bombRes.missing)}`)
    need(Boolean(bombRes.entries?.[0]?.bad), "readable(bomb.zip) entry should be marked bad")

    // Lying header: claims 10 bytes, actually inflates to 5000 bytes (and another claims 100 MB, inflates to 12 bytes)
    const real5k = enc.encode("A".repeat(5000))
    const real12 = enc.encode("tiny content")
    const lyingZip = buildZip([
      { name: "understated.txt", data: real5k, overrideUncompSize: 10 },
      { name: "overstated.txt", data: real12, overrideUncompSize: 100 * 1024 * 1024 },
    ])
    const lyingUnpacked = unpackZip(lyingZip, { maxEntryBytes: 2048, maxTotalBytes: 4096 })
    need(lyingUnpacked.entries.length === 0, "Lying header zip must unpack 0 entries")
    need(lyingUnpacked.bad.length === 2, `Lying header expected 2 bad, got ${JSON.stringify(lyingUnpacked.bad)}`)
    need(/limit/i.test(lyingUnpacked.bad[0]!.reason), `Understated bomb reason: ${lyingUnpacked.bad[0]!.reason}`)
    need(/header size/i.test(lyingUnpacked.bad[1]!.reason), `Overstated size reason: ${lyingUnpacked.bad[1]!.reason}`)

    const lyingFile = join(workDir, "lying.zip")
    writeFileSync(lyingFile, lyingZip)
    const lyingRes = await readable(lyingFile, "zip", "lying.zip")
    need(lyingRes.missing.some(m => /header size/i.test(m)), `readable(lying.zip) missing: ${JSON.stringify(lyingRes.missing)}`)

    // Encrypted zip
    const encZip = buildZip([{ name: "secret.txt", data: enc.encode("classified"), flags: 0x0801 }])
    const encUnpacked = unpackZip(encZip)
    need(encUnpacked.entries.length === 0 && encUnpacked.bad.length === 1 && /encrypted/i.test(encUnpacked.bad[0]!.reason),
      `Encrypted zip failed: ${JSON.stringify(encUnpacked)}`)

    const encFile = join(workDir, "encrypted.zip")
    writeFileSync(encFile, encZip)
    const encRes = await readable(encFile, "zip", "encrypted.zip")
    need(encRes.missing.some(m => /encrypted/i.test(m)), `readable(encrypted.zip) missing: ${JSON.stringify(encRes.missing)}`)

    // Nested zip: only listed, never unpacked
    const innerZip = buildZip([{ name: "inside.txt", data: enc.encode("NESTED-SECRET-NEVER-READ") }])
    const outerZip = buildZip([
      { name: "outer.txt", data: enc.encode("OUTER-VISIBLE") },
      { name: "nested.zip", data: innerZip, method: 0 },
    ])
    const outerFile = join(workDir, "outer.zip")
    writeFileSync(outerFile, outerZip)
    const outerRes = await readable(outerFile, "zip", "outer.zip")
    need(outerRes.text.includes("nested.zip"), "Nested zip should be listed")
    need(outerRes.text.includes("OUTER-VISIBLE"), "Outer text should be read")
    need(!outerRes.text.includes("NESTED-SECRET-NEVER-READ"), "Nested zip must NOT be unpacked")
    need(outerRes.missing.some(m => /nested zip/i.test(m)), `Nested zip missing note: ${JSON.stringify(outerRes.missing)}`)

    // Cheap names(tail, readRange) simulating a 50 MB zip without reading the whole file
    const fakeBodySize = 50 * 1024 * 1024
    const smallZip = buildZip([
      { name: "alpha.txt", data: enc.encode("a") },
      { name: "dir/beta.txt", data: enc.encode("b") },
    ])
    // Relocate CD & EOCD virtually at offset fakeBodySize
    const sv = new DataView(smallZip.buffer, smallZip.byteOffset, smallZip.byteLength)
    const origEocd = smallZip.length - 22
    const cdSize = sv.getUint32(origEocd + 12, true)
    const origCdOff = sv.getUint32(origEocd + 16, true)
    const cdBytes = smallZip.slice(origCdOff, origCdOff + cdSize)
    const eocdBytes = smallZip.slice(origEocd)
    new DataView(eocdBytes.buffer).setUint32(16, fakeBodySize, true)
    const virtualTotal = fakeBodySize + cdBytes.length + eocdBytes.length
    const tailOnly = new Uint8Array(64)
    tailOnly.set(eocdBytes, tailOnly.length - eocdBytes.length)
    let rangeCalls = 0
    let bytesRead = 0
    const gotNames = await zipNames(
      tailOnly,
      (start, length) => {
        rangeCalls++
        bytesRead += length
        need(start === fakeBodySize && length === cdBytes.length, `Unexpected range read: ${start}+${length}`)
        return cdBytes
      },
      { totalSize: virtualTotal },
    )
    need(rangeCalls === 1 && bytesRead < 1024, `names() should read only central directory, read ${bytesRead}`)
    need(gotNames.length === 2 && gotNames[0] === "alpha.txt" && gotNames[1] === "dir/beta.txt",
      `names() returned wrong entries: ${JSON.stringify(gotNames)}`)
  }

  // 3. Adversarial Office & PDF files
  {
    // Docx cut in half
    const briefBytes = readFileSync(join(sampleDir, "brief.docx"))
    const halfDocx = join(workDir, "half.docx")
    writeFileSync(halfDocx, briefBytes.subarray(0, Math.floor(briefBytes.length / 2)))
    const halfRes = await readable(halfDocx, "word", "half.docx")
    need(halfRes.text === "" && halfRes.missing.some(m => /damaged/i.test(m)),
      `Half-cut docx failed: ${JSON.stringify(halfRes)}`)

    // Docx with a DOCTYPE (XXE attempt)
    const xxeDocxBytes = buildZip([
      {
        name: "word/document.xml",
        data: enc.encode(
          '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><w:document><w:body><w:p><w:r><w:t>&xxe;</w:t></w:r></w:p></w:body></w:document>',
        ),
      },
    ])
    const xxeDocx = join(workDir, "xxe.docx")
    writeFileSync(xxeDocx, xxeDocxBytes)
    const xxeRes = await readable(xxeDocx, "word", "xxe.docx")
    need(xxeRes.text === "" && xxeRes.missing.some(m => /DOCTYPE/i.test(m)),
      `DOCTYPE docx failed: ${JSON.stringify(xxeRes)}`)

    // Docx with 5 standard XML entities, numeric refs, unknown entity (unexpanded), and an embedded picture
    const entDocxBytes = buildZip([
      {
        name: "word/document.xml",
        data: enc.encode(
          '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
          '<w:p><w:r><w:t>&amp;&lt;&gt;&quot;&apos; &#65;&#x42; &unknownEnt;</w:t></w:r><w:r><w:drawing/></w:r></w:p>' +
          '</w:body></w:document>',
        ),
      },
      { name: "word/media/image1.png", data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) },
    ])
    const entDocx = join(workDir, "entities-pic.docx")
    writeFileSync(entDocx, entDocxBytes)
    const entRes = await readable(entDocx, "word", "entities-pic.docx")
    need(entRes.text.includes(`&<>"' AB &unknownEnt;`), `XML entities mismatch: ${entRes.text}`)
    need(entRes.missing.some(m => /picture/i.test(m)), `Embedded picture missing note: ${JSON.stringify(entRes.missing)}`)

    // XLSX with 1904 dates, inline strings, AND 1,000,000 rows claimed
    const millionXlsxBytes = buildZip([
      {
        name: "xl/workbook.xml",
        data: enc.encode(
          '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><workbookPr date1904="1"/><sheets><sheet name="BigSheet" sheetId="1" r:id="rId1"/></sheets></workbook>',
        ),
      },
      {
        name: "xl/_rels/workbook.xml.rels",
        data: enc.encode(
          '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
        ),
      },
      {
        name: "xl/styles.xml",
        data: enc.encode(
          '<?xml version="1.0"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>',
        ),
      },
      {
        name: "xl/worksheets/sheet1.xml",
        data: enc.encode(
          '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:C1000000"/><sheetData>' +
          '<row r="1"><c r="A1" t="inlineStr"><is><t>InlineHello</t></is></c><c r="B1" s="1"><v>366</v></c></row>' +
          '<row r="1000000"><c r="A1000000" t="inlineStr"><is><t>SparseEnd</t></is></c></row>' +
          '</sheetData></worksheet>',
        ),
      },
    ])
    const millionXlsx = join(workDir, "million.xlsx")
    writeFileSync(millionXlsx, millionXlsxBytes)
    const millionRes = await readable(millionXlsx, "excel", "million.xlsx")
    need(millionRes.sheets?.length === 1, "million.xlsx expected 1 sheet")
    need(millionRes.sheets[0]!.rows.length === 2, `million.xlsx must not allocate 1M empty rows, got ${millionRes.sheets[0]!.rows.length}`)
    need(millionRes.sheets[0]!.total === 1_000_000, `million.xlsx total expected 1000000, got ${millionRes.sheets[0]!.total}`)
    need(millionRes.sheets[0]!.rows[0]![0] === "InlineHello", "million.xlsx inline string failed")
    // In 1904 calendar, 1904 is a leap year (366 days), so serial 366 = 1905-01-01!
    need(millionRes.sheets[0]!.rows[0]![1] === "1905-01-01",
      `1904 date serial 366 expected 1905-01-01, got ${millionRes.sheets[0]!.rows[0]![1]}`)
    need(millionRes.missing.some(m => /1,000,000|2,000/i.test(m)),
      `million.xlsx missing row limit note: ${JSON.stringify(millionRes.missing)}`)

    // PPTX with reversed slide order (slide2 listed before slide1 in presentation.xml)
    const reversedPptxBytes = buildZip([
      {
        name: "ppt/presentation.xml",
        data: enc.encode(
          '<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst></p:presentation>',
        ),
      },
      {
        name: "ppt/_rels/presentation.xml.rels",
        data: enc.encode(
          '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/></Relationships>',
        ),
      },
      {
        name: "ppt/slides/slide1.xml",
        data: enc.encode('<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>SECOND_BY_ORDER</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'),
      },
      {
        name: "ppt/slides/slide2.xml",
        data: enc.encode('<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>FIRST_BY_ORDER</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'),
      },
    ])
    const reversedPptx = join(workDir, "reversed.pptx")
    writeFileSync(reversedPptx, reversedPptxBytes)
    const revRes = await readable(reversedPptx, "powerpoint", "reversed.pptx")
    need(
      revRes.text.indexOf("FIRST_BY_ORDER") >= 0 &&
      revRes.text.indexOf("SECOND_BY_ORDER") > revRes.text.indexOf("FIRST_BY_ORDER"),
      `PPTX slide order not respected: ${revRes.text}`,
    )

    // PDF without text (valid 1-page PDF with empty content stream)
    const emptyPdf = [
      "%PDF-1.4",
      "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
      "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
      "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >> endobj",
      "4 0 obj << /Length 0 >> stream",
      "",
      "endstream endobj",
      "xref",
      "0 5",
      "0000000000 65535 f ",
      "0000000009 00000 n ",
      "0000000058 00000 n ",
      "0000000115 00000 n ",
      "0000000202 00000 n ",
      "trailer << /Size 5 /Root 1 0 R >>",
      "startxref",
      "251",
      "%%EOF",
    ].join("\n")
    const blankPdfPath = join(workDir, "scanned.pdf")
    writeFileSync(blankPdfPath, emptyPdf)
    const blankPdfRes = await readable(blankPdfPath, "pdf", "scanned.pdf")
    need(blankPdfRes.text === "" && blankPdfRes.pages === 1, `Blank PDF unexpected: ${JSON.stringify(blankPdfRes)}`)
    need(blankPdfRes.missing.some(m => /no readable text/i.test(m)),
      `Blank PDF missing note: ${JSON.stringify(blankPdfRes.missing)}`)
  }

  // 4. Text encodings (UTF-16LE, windows-1252), semicolon/tab tables, and non-opened kinds
  {
    const utf16Text = "city;note\r\nZürich;\"Line1\nLine2\"\r\n"
    const utf16Bytes = new Uint8Array(2 + utf16Text.length * 2)
    utf16Bytes[0] = 0xff; utf16Bytes[1] = 0xfe
    for (let i = 0; i < utf16Text.length; i++) {
      const c = utf16Text.charCodeAt(i)
      utf16Bytes[2 + i * 2] = c & 0xff
      utf16Bytes[3 + i * 2] = (c >>> 8) & 0xff
    }
    const semiFile = join(workDir, "utf16.csv")
    writeFileSync(semiFile, utf16Bytes)
    const semiRes = await readable(semiFile, "table", "utf16.csv")
    need(semiRes.sheets?.[0]?.rows.length === 2, `UTF-16 semicolon CSV rows: ${JSON.stringify(semiRes.sheets)}`)
    need(semiRes.sheets[0]!.rows[1]![0] === "Zürich" && semiRes.sheets[0]!.rows[1]![1] === "Line1\nLine2",
      `UTF-16 semicolon CSV cells failed: ${JSON.stringify(semiRes.sheets)}`)

    // Windows-1252 TSV: "item\tprice\ncafé\t€10\n"
    const winBytes = new Uint8Array([
      ...enc.encode("item\tprice\ncaf"), 0xe9, 0x09, 0x80, ...enc.encode("10\n"),
    ])
    const winFile = join(workDir, "prices.tsv")
    writeFileSync(winFile, winBytes)
    const winRes = await readable(winFile, "table", "prices.tsv")
    need(winRes.sheets?.[0]?.rows[1]?.[0] === "café" && winRes.sheets?.[0]?.rows[1]?.[1] === "€10",
      `win-1252 TSV failed: ${JSON.stringify(winRes.sheets)}`)

    // The worker gets a temporary path. Only the original name and verified bytes identify a script.
    const temp = join(workDir, "program.tmp")
    const source = "  Write-Output 'café'\r\n\t"
    const le = Buffer.from("\ufeff" + source, "utf16le")
    for (const [name, bytes, expected] of [
      ["run.PS1", le, source],
      ["be.ps1", Buffer.from(le).swap16(), source],
      ["price.cmd", Buffer.from("echo caf\xe9 \x80\r\n", "latin1"), "echo café €\r\n"],
      ["tool", enc.encode("\ufeff#!/bin/sh\necho ü\n"), "#!/bin/sh\necho ü\n"],
      ["blank.sh", enc.encode(" \t\n"), " \t\n"],
    ] as const) {
      writeFileSync(temp, bytes)
      const got = await readable(temp, "program", name)
      need(got.kind === "program" && got.text === expected && !got.missing.length, `${name}: ${JSON.stringify(got)}`)
    }

    const late = "#!/bin/sh\n" + "x".repeat(410_000)
    for (const [name, bytes] of [
      ["text.exe", enc.encode("just printable bytes")],
      ["fake.py", enc.encode("print(42)")],
      ["fake.sh", enc.encode("MZentirely printable")],
      ["fake.cmd", enc.encode("\x7fELFprintable")],
      ["fake.bat", enc.encode("<html>fake script</html>")],
      ["late.sh", enc.encode(late + "\0")],
      ["late", enc.encode(late + "\x01")],
      ["late.ps1", Buffer.from("\ufeff" + late + "\x7f", "utf16le")],
      ["broken.ps1", le.subarray(0, le.length - 1)],
    ] as const) {
      writeFileSync(temp, bytes)
      const got = await readable(temp, "program", name)
      need(got.kind === "program" && !got.text && got.missing.some(m => /script source/i.test(m)), `${name}: unsafe view`)
    }
    writeFileSync(temp, late)
    const cut = await readable(temp, "program", "tool")
    need(cut.text === late.slice(0, 400_000) && cut.missing.some(m => /cut at 400,000/.test(m)), "Script truncation failed")
    truncateSync(temp, 50 * 1024 * 1024 + 1)
    const large = await readable(temp, "program", "tool")
    need(!large.text && large.missing.some(m => /too large/.test(m)), "Script exceeded the upload limit")
    const directory = await readable(workDir, "program", "directory.sh")
    need(!directory.text && directory.missing.some(m => /regular file/.test(m)), "Script reader accepted a directory")

    // Non-opened kinds must always return plain missing, never empty without reason
    const dummyPath = join(workDir, "dummy.bin")
    writeFileSync(dummyPath, new Uint8Array([0xd0, 0xcf, 0x11, 0xe0]))
    for (const [k, fname] of [
      ["oldoffice", "old.doc"],
      ["archive", "pack.7z"],
      ["program", "tool.exe"],
      ["unknown", "mystery.bin"],
    ] as const) {
      const r = await readable(dummyPath, k, fname)
      need(r.text === "" && r.missing.length > 0, `${k} must have plain missing reason`)
    }

    // Truncation limits: >400k text, >2,000 rows & >200 cols table, >2,000 zip entries
    const bigTxt = join(workDir, "big.txt")
    writeFileSync(bigTxt, "x".repeat(420_000))
    const bigTxtRes = await readable(bigTxt, "text", "big.txt")
    need(bigTxtRes.text.length === 400_000, `Expected text cut at 400,000, got ${bigTxtRes.text.length}`)
    need(bigTxtRes.missing.some(m => /400,000|cut/i.test(m)), `Big text missing note: ${JSON.stringify(bigTxtRes.missing)}`)

    const manyColsRow = Array.from({ length: 210 }, (_, i) => `c${i}`).join(",")
    const manyRowsCsv = join(workDir, "many.csv")
    writeFileSync(manyRowsCsv, [manyColsRow, ...Array.from({ length: 2050 }, (_, i) => `r${i},v${i}`)].join("\n"))
    const manyRowsRes = await readable(manyRowsCsv, "table", "many.csv")
    need(manyRowsRes.sheets?.[0]?.rows.length === 2000, `Expected 2000 rows, got ${manyRowsRes.sheets?.[0]?.rows.length}`)
    need(manyRowsRes.sheets?.[0]?.total === 2051, `Expected total 2051, got ${manyRowsRes.sheets?.[0]?.total}`)
    need(manyRowsRes.sheets?.[0]?.rows[0]?.length === 200, `Expected 200 cols, got ${manyRowsRes.sheets?.[0]?.rows[0]?.length}`)
    need(manyRowsRes.missing.some(m => /2,000/i.test(m)) && manyRowsRes.missing.some(m => /200/i.test(m)),
      `Many rows/cols missing notes: ${JSON.stringify(manyRowsRes.missing)}`)

    const manyEntriesZip = buildZip(
      Array.from({ length: 2050 }, (_, i) => ({ name: `f${i}.txt`, data: new Uint8Array(0), method: 0 as const })),
    )
    const manyEntriesFile = join(workDir, "many-entries.zip")
    writeFileSync(manyEntriesFile, manyEntriesZip)
    const manyEntriesRes = await readable(manyEntriesFile, "zip", "many-entries.zip")
    need(manyEntriesRes.entries?.length === 2000 && manyEntriesRes.total === 2050,
      `Many zip entries expected 2000/2050, got ${manyEntriesRes.entries?.length}/${manyEntriesRes.total}`)
    need(manyEntriesRes.missing.some(m => /2,000/i.test(m)), `Many zip entries missing note: ${JSON.stringify(manyEntriesRes.missing)}`)

    // 4b. Output byte-budget protection (must stay below parent 4 MB stdout cap and return usable data):
    //     1) CSV with 2,500 rows and 200 columns
    const wideCells = Array.from({ length: 199 }, (_, c) => `cell_${c}_value`).join(",")
    const wideCsvPath = join(workDir, "wide-2500x200.csv")
    writeFileSync(wideCsvPath, Array.from({ length: 2500 }, (_, r) => `row_${r},${wideCells}`).join("\n"))
    const wideCsvRes = await readable(wideCsvPath, "table", "wide-2500x200.csv")
    need(!isTransient(wideCsvRes), "2500x200 CSV should not fail transiently")
    need(wideCsvRes.text.length > 0, `2500x200 CSV returned empty text: ${JSON.stringify(wideCsvRes.missing)}`)
    need(
      !wideCsvRes.missing.some(m => /too much output/i.test(m)),
      `2500x200 CSV tripped parent output limit: ${JSON.stringify(wideCsvRes.missing)}`,
    )
    need(wideCsvRes.sheets?.length === 1, `2500x200 CSV expected 1 sheet, got ${wideCsvRes.sheets?.length}`)
    const keptCsvRows = wideCsvRes.sheets[0]!.rows.length
    need(keptCsvRows > 0 && keptCsvRows < 2500, `2500x200 CSV expected partial rows, got ${keptCsvRows}`)
    need(wideCsvRes.sheets[0]!.total === 2500, `2500x200 CSV expected total 2500, got ${wideCsvRes.sheets[0]!.total}`)
    need(wideCsvRes.sheets[0]!.rows[0]!.length === 200, `2500x200 CSV expected 200 cols, got ${wideCsvRes.sheets[0]!.rows[0]!.length}`)
    need(
      wideCsvRes.missing.some(m => m.includes(keptCsvRows.toLocaleString("en-US")) && m.includes("2,500")),
      `2500x200 CSV missing should state kept of 2,500 rows, got ${JSON.stringify(wideCsvRes.missing)}`,
    )

    //     2) Excel workbook with many wide sheets sharing one cell byte budget
    const sheetCount = 6
    const excelRowsPerSheet = 450
    const excelCols = 120
    const rowCellsXml = Array.from({ length: excelCols }, (_, c) => `<c t="s"><v>${c % 10}</v></c>`).join("")
    const wsXml =
      '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
      Array.from({ length: excelRowsPerSheet }, (_, r) => `<row r="${r + 1}">${rowCellsXml}</row>`).join("") +
      "</sheetData></worksheet>"
    const ssItems = Array.from({ length: 10 }, (_, i) => `<si><t>wide_excel_val_${i}_abcdef</t></si>`).join("")
    const wideXlsxParts: RawZipSpec[] = [
      {
        name: "xl/workbook.xml",
        data: enc.encode(
          '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
          Array.from({ length: sheetCount }, (_, i) => `<sheet name="Wide${i + 1}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("") +
          "</sheets></workbook>",
        ),
      },
      {
        name: "xl/_rels/workbook.xml.rels",
        data: enc.encode(
          '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          Array.from({ length: sheetCount }, (_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("") +
          "</Relationships>",
        ),
      },
      {
        name: "xl/sharedStrings.xml",
        data: enc.encode(`<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${ssItems}</sst>`),
      },
      ...Array.from({ length: sheetCount }, (_, i) => ({
        name: `xl/worksheets/sheet${i + 1}.xml`,
        data: enc.encode(wsXml),
      })),
    ]
    const wideXlsxPath = join(workDir, "many-wide-sheets.xlsx")
    writeFileSync(wideXlsxPath, buildZip(wideXlsxParts))
    const wideXlsxRes = await readable(wideXlsxPath, "excel", "many-wide-sheets.xlsx")
    need(!isTransient(wideXlsxRes), "Wide Excel should not fail transiently")
    need(wideXlsxRes.text.length > 0, `Wide Excel returned empty text: ${JSON.stringify(wideXlsxRes.missing)}`)
    need(
      !wideXlsxRes.missing.some(m => /too much output/i.test(m)),
      `Wide Excel tripped parent output limit: ${JSON.stringify(wideXlsxRes.missing)}`,
    )
    need(wideXlsxRes.sheets?.length === sheetCount, `Wide Excel expected ${sheetCount} sheets, got ${wideXlsxRes.sheets?.length}`)
    const totalExcelKept = wideXlsxRes.sheets.reduce((n, s) => n + s.rows.length, 0)
    need(totalExcelKept > 0 && totalExcelKept < sheetCount * excelRowsPerSheet,
      `Wide Excel expected budget-trimmed rows across sheets, got ${totalExcelKept}`)
    const cutSheet = wideXlsxRes.sheets.find(s => s.rows.length < excelRowsPerSheet)
    need(cutSheet && cutSheet.total === excelRowsPerSheet,
      `Wide Excel cut sheet should keep total=${excelRowsPerSheet}, got ${JSON.stringify(cutSheet && { name: cutSheet.name, rows: cutSheet.rows.length, total: cutSheet.total })}`)
    need(
      wideXlsxRes.missing.some(m => m.includes(cutSheet.name) && m.includes(String(excelRowsPerSheet))),
      `Wide Excel missing should report kept of ${excelRowsPerSheet} rows: ${JSON.stringify(wideXlsxRes.missing)}`,
    )

    //     3) Long ZIP entry list with very long UTF-8 paths (exceeds 4 MB if unbounded)
    const longPathPrefix = `${"日本語ディレクトリ/".repeat(45)}` // ~1,200 UTF-8 bytes per path
    const longZip = buildZip(
      Array.from({ length: 1800 }, (_, i) => ({
        name: `${longPathPrefix}entry_${i}.txt`,
        data: new Uint8Array(0),
        method: 0 as const,
      })),
    )
    const longZipPath = join(workDir, "long-names.zip")
    writeFileSync(longZipPath, longZip)
    const longZipRes = await readable(longZipPath, "zip", "long-names.zip")
    need(!isTransient(longZipRes), "Long ZIP list should not fail transiently")
    need(longZipRes.text.length > 0, `Long ZIP list returned empty text: ${JSON.stringify(longZipRes.missing)}`)
    need(
      !longZipRes.missing.some(m => /too much output/i.test(m)),
      `Long ZIP list tripped parent output limit: ${JSON.stringify(longZipRes.missing)}`,
    )
    need(
      longZipRes.entries && longZipRes.entries.length > 0 && longZipRes.entries.length < 1800,
      `Long ZIP list expected partial entries, got ${longZipRes.entries?.length}`,
    )
    need(longZipRes.total === 1800, `Long ZIP list expected total 1800, got ${longZipRes.total}`)
    need(
      longZipRes.missing.some(m => m.includes("1,800")),
      `Long ZIP list missing should mention total 1,800: ${JSON.stringify(longZipRes.missing)}`,
    )

    //     4) Text with characters that expand heavily in JSON (\x1b -> \u001b = 6 bytes) and UTF-8 (3-byte CJK)
    const expandingTextPath = join(workDir, "expanding.txt")
    writeFileSync(expandingTextPath, "\x1b".repeat(400_000))
    const expandingTextRes = await readable(expandingTextPath, "text", "expanding.txt")
    need(!isTransient(expandingTextRes), "Expanding text should not fail transiently")
    need(expandingTextRes.text.length > 0 && expandingTextRes.text.length < 400_000,
      `Expanding text expected byte-budget cut, got ${expandingTextRes.text.length}`)
    need(
      expandingTextRes.missing.some(m => /cut/i.test(m)) && !expandingTextRes.missing.some(m => /too much output/i.test(m)),
      `Expanding text missing note unexpected: ${JSON.stringify(expandingTextRes.missing)}`,
    )

    //     5) CSV combining expanding UTF-8/JSON characters in both text and sheets
    const expandingCsvRow = Array.from({ length: 120 }, () => `"中\\""\x1b`).join(",")
    const expandingCsvPath = join(workDir, "expanding.csv")
    writeFileSync(expandingCsvPath, Array.from({ length: 2200 }, () => expandingCsvRow).join("\n"))
    const expandingCsvRes = await readable(expandingCsvPath, "table", "expanding.csv")
    need(!isTransient(expandingCsvRes), "Expanding CSV should not fail transiently")
    need(expandingCsvRes.text.length > 0, "Expanding CSV returned empty text")
    need(
      expandingCsvRes.sheets?.[0] && expandingCsvRes.sheets[0].rows.length > 0 && expandingCsvRes.sheets[0].total === 2200,
      `Expanding CSV sheets unexpected: ${JSON.stringify(expandingCsvRes.sheets?.[0] && { rows: expandingCsvRes.sheets[0].rows.length, total: expandingCsvRes.sheets[0].total })}`,
    )
    need(
      !expandingCsvRes.missing.some(m => /too much output/i.test(m)),
      `Expanding CSV tripped parent output limit: ${JSON.stringify(expandingCsvRes.missing)}`,
    )
  }

  // 5. Child process isolation: env holds NO secret key, concurrency <= 2, memory limit works
  {
    const FAKE_SECRET = "SUPER_SECRET_DO_NOT_LEAK_42"
    process.env.ICHOR_TEST_FAKE_KEY = FAKE_SECRET
    process.env.OPENAI_API_KEY = `sk-${FAKE_SECRET}`
    process.env.TS_KEY = `ts-${FAKE_SECRET}`

    let observedChildEnv = ""
    let maxConcurrentSeen = 0
    const sampler = setInterval(() => {
      const workers = findChildWorkers()
      if (workers.length > maxConcurrentSeen) maxConcurrentSeen = workers.length
      for (const w of workers) {
        if (w.environ && !observedChildEnv) observedChildEnv = w.environ
      }
    }, 5)

    const guidePath = join(sampleDir, "guide.pdf")
    const results = await Promise.all([
      readable(guidePath, "pdf", "guide.pdf"),
      readable(guidePath, "pdf", "guide.pdf"),
      readable(guidePath, "pdf", "guide.pdf"),
      readable(guidePath, "pdf", "guide.pdf"),
    ])
    clearInterval(sampler)

    delete process.env.ICHOR_TEST_FAKE_KEY
    delete process.env.OPENAI_API_KEY
    delete process.env.TS_KEY

    for (const r of results) {
      need(r.text.includes("CEDAR-BEACON-54"), "Concurrent PDF read failed")
    }
    need(observedChildEnv.length > 0, "Failed to observe running child worker /proc/<pid>/environ")
    const childEnvEntries = observedChildEnv.split("\0").filter(Boolean)
    observedChildEnvKeys = childEnvEntries.map(entry => entry.split("=", 1)[0]!)
    need(!observedChildEnv.includes(FAKE_SECRET), `Child env leaked secret key!`)
    need(!observedChildEnv.includes("ICHOR_TEST_FAKE_KEY"), "Child env leaked ICHOR_TEST_FAKE_KEY")
    need(!observedChildEnv.includes("OPENAI_API_KEY"), "Child env leaked OPENAI_API_KEY")
    need(!observedChildEnv.includes("TS_KEY"), "Child env leaked TS_KEY")
    const allowedEnvKeys = new Set(["PATH", "TMPDIR", "LANG", "LC_ALL", "TZ"])
    for (const k of observedChildEnvKeys) {
      need(allowedEnvKeys.has(k), `Unexpected env var passed to child worker: ${k}`)
    }
    need(maxConcurrentSeen <= 2, `Expected at most 2 concurrent workers, saw ${maxConcurrentSeen}`)

    // Memory limit check: 1 MB cap must kill pdf worker cleanly and return transient plain missing
    const memLimited = await readable(guidePath, "pdf", "guide.pdf", { maxRssBytes: 1 * 1024 * 1024 })
    need(memLimited.text === "" && memLimited.missing.some(m => /memory/i.test(m)),
      `Memory limit did not stop child cleanly: ${JSON.stringify(memLimited)}`)
    need(isTransient(memLimited), "Memory-killed result must be marked transient")
  }

  // 6. Verify no files escaped workDir, parent timer stayed alive, and zero child processes remain
  {
    const afterParentEntries = readdirSync(parentDir)
    need(
      afterParentEntries.length === beforeParentEntries.size &&
      afterParentEntries.every(e => beforeParentEntries.has(e)),
      `Unexpected files appeared outside workDir: ${JSON.stringify(afterParentEntries)}`,
    )

    need(timerTicks >= 5, `Parent event loop timer barely ticked (${timerTicks} ticks)`)
    const leftovers = findChildWorkers()
    need(leftovers.length === 0, `Leftover child worker processes found: ${JSON.stringify(leftovers.map(l => l.pid))}`)
  }

  const peakMb = (largestSamplePeakRssBytes / (1024 * 1024)).toFixed(1)
  console.log(
    `All readable checks passed (${manifest.length} samples + adversarial zips/Office/PDF/encodings/isolation; ` +
    `largest sample ${largestSampleName} (${largestSampleBytes} B): ${largestSampleMs.toFixed(0)} ms, peak RSS ${peakMb} MB; ` +
    `child env keys [${observedChildEnvKeys.join(",")}] with 0 secret keys leaked; ` +
    `parent timer ticked ${timerTicks} times, max gap ${maxTickGapMs.toFixed(0)} ms; 0 leftover workers).`,
  )
} finally {
  clearInterval(heartbeat)
  rmSync(parentDir, { recursive: true, force: true })
}
