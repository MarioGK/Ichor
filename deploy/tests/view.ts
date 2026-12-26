/**
 * End-to-end tests for src/view.ts, Media optional fields, and what a member gets of them:
 * - Every sample in deploy/tests/samples/files/files.json returns its code word through view().
 * - Disk cache at ${home}/media-view/<id>.json (dir 0700, file 0600); second call starts no reader.
 * - Two concurrent calls read only once.
 * - A killed reader (real SIGKILL, memory cap, and timeout) is marked transient and not cached.
 * - No temporary files remain in ${home}/media-view/.
 * - Legacy Media documents without `kind` work (including ZIP/Office kind detection).
 * - Invalid IDs are refused without touching disk.
 * - kindOfFile() classifies virtual large ZIPs/Office files reading only the end of the file.
 * - a member gets `kind`, `odd`, `macros` on and stays backward-compatible.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deflateRawSync } from "node:zlib"
import type { Kind } from "../../src/kinds.ts"
import type { Media } from "../../src/types.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const homeDir = mkdtempSync(join(tmpdir(), "ichor-view-test-"))
process.env.ICHOR_HOME = homeDir
process.env.ICHOR_EMPTY = "1"
delete process.env.TS_KEY

function findChildWorkers(): number[] {
  const pids: number[] = []
  let entries: string[]
  try {
    entries = readdirSync("/proc")
  } catch {
    return pids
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
      const ppid = Number(stat.slice(closeParen + 2).split(" ")[1])
      if (ppid !== myPid) continue
      const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8")
      if (cmdline.includes("readable.ts") && cmdline.includes("--worker")) {
        pids.push(pid)
      }
    } catch {
      // process exited
    }
  }
  return pids
}

function buildSimpleZip(entries: { name: string; data: Uint8Array }[]): Uint8Array {
  const enc = new TextEncoder()
  const locals: Uint8Array[] = []
  const cds: Uint8Array[] = []
  let offset = 0
  for (const e of entries) {
    const nameBytes = enc.encode(e.name)
    const comp = new Uint8Array(deflateRawSync(e.data))
    const crc = (Bun.hash.crc32(e.data) >>> 0)
    const local = new Uint8Array(30 + nameBytes.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, 0x0800, true)
    lv.setUint16(8, 8, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, comp.length, true)
    lv.setUint32(22, e.data.length, true)
    lv.setUint16(26, nameBytes.length, true)
    local.set(nameBytes, 30)
    locals.push(local, comp)

    const cd = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(cd.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, (3 << 8) | 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(10, 8, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, comp.length, true)
    cv.setUint32(24, e.data.length, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint32(38, 0o100644 << 16, true)
    cv.setUint32(42, offset, true)
    cd.set(nameBytes, 46)
    cds.push(cd)

    offset += local.length + comp.length
  }
  const cdOffset = offset
  let cdSize = 0
  for (const p of cds) cdSize += p.length
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, entries.length, true)
  ev.setUint16(10, entries.length, true)
  ev.setUint32(12, cdSize, true)
  ev.setUint32(16, cdOffset, true)

  const out = new Uint8Array(offset + cdSize + eocd.length)
  let pos = 0
  for (const p of [...locals, ...cds, eocd]) {
    out.set(p, pos)
    pos += p.length
  }
  return out
}

try {
  const store = await import("../../src/store.ts")
  await import("../../src/media.ts")
  const { isTransient, workerCount } = await import("../../src/readable.ts")
  const shared = await import("../../src/shared.ts")
  const { kindOfFile, view } = await import("../../src/view.ts")

  need(store.home === homeDir, `Expected store.home=${homeDir}, got ${store.home}`)
  const mediaDir = join(homeDir, "media")
  const viewDir = join(homeDir, "media-view")

  const storeRawMedia = (
    id: string,
    name: string,
    bytes: Uint8Array,
    opts?: { type?: string; kind?: Kind; odd?: string; macros?: boolean; project?: string },
  ): Media => {
    writeFileSync(join(mediaDir, id), bytes, { mode: 0o600 })
    const doc: Media = {
      id,
      name,
      type: opts?.type ?? "application/octet-stream",
      size: bytes.byteLength,
      by: "owner",
      at: Date.now(),
      ...(opts?.project !== undefined && { project: opts.project }),
      ...(opts?.kind !== undefined && { kind: opts.kind }),
      ...(opts?.odd !== undefined && { odd: opts.odd }),
      ...(opts?.macros !== undefined && { macros: opts.macros }),
    }
    store.save("media", doc)
    return doc
  }

  // 1. Every sample in deploy/tests/samples/files/files.json gives its code word through view(),
  //    cache folder is 0700, cache files are 0600, and second call starts no reader.
  const sampleDir = join(import.meta.dir, "samples", "files")
  type SampleSpec = { file: string; kind: Kind; codeWord: string }
  const manifest = JSON.parse(readFileSync(join(sampleDir, "files.json"), "utf8")) as SampleSpec[]
  need(manifest.length >= 8, `Expected at least 8 samples, got ${manifest.length}`)

  const sampleDocs: { spec: SampleSpec; doc: Media }[] = []
  for (let i = 0; i < manifest.length; i++) {
    const s = manifest[i]!
    const bytes = new Uint8Array(readFileSync(join(sampleDir, s.file)))
    const doc = storeRawMedia(`sample_${i}`, s.file, bytes, { kind: s.kind })
    sampleDocs.push({ spec: s, doc })
  }

  need((statSync(viewDir).mode & 0o777) === 0o700, `media-view dir mode should be 0700, got ${(statSync(viewDir).mode & 0o777).toString(8)}`)

  for (const { spec, doc } of sampleDocs) {
    const before = workerCount()
    const first = await view(doc)
    need(workerCount() === before + 1, `${spec.file}: first view() should start 1 worker`)
    need(first.kind === spec.kind, `${spec.file}: expected kind ${spec.kind}, got ${first.kind}`)
    need(!isTransient(first), `${spec.file}: normal view() result must not be transient`)

    if (spec.file === "locked.pdf") {
      need(first.text === "" && first.missing.some(m => /password/i.test(m)),
        `locked.pdf unexpected view result: ${JSON.stringify(first)}`)
    } else {
      need(first.text.includes(spec.codeWord), `${spec.file}: missing code word ${spec.codeWord}`)
      need(first.missing.length === 0, `${spec.file}: unexpected missing ${JSON.stringify(first.missing)}`)
    }

    const cachePath = join(viewDir, `${doc.id}.json`)
    need(existsSync(cachePath), `${spec.file}: cache file ${cachePath} was not created`)
    need((statSync(cachePath).mode & 0o777) === 0o600,
      `${spec.file}: cache file mode should be 0600, got ${(statSync(cachePath).mode & 0o777).toString(8)}`)

    // Remove raw media file on one sample to prove the second call reads strictly from disk cache
    if (spec.file === "brief.docx") {
      rmSync(join(mediaDir, doc.id), { force: true })
    }

    const beforeSecond = workerCount()
    const second = await view(doc)
    need(workerCount() === beforeSecond, `${spec.file}: second view() must start 0 readers`)
    need(JSON.stringify(second) === JSON.stringify(first), `${spec.file}: cached result differed from first call`)
  }

  // Replace pre-script cache entries once, including for binaries which still have no source.
  for (const [id, source, binary] of [
    ["cached_script", "#!/usr/bin/env python3\nprint(42)\n", false],
    ["cached_binary", "MZprintable binary", true],
  ] as const) {
    const doc = storeRawMedia(id, "clean.py", new TextEncoder().encode(source), { kind: "program" })
    const path = join(viewDir, `${id}.json`)
    const obsolete = "Programs are kept as files and are never opened or run."
    writeFileSync(path, JSON.stringify({ kind: "program", text: "", missing: [obsolete] }), { mode: 0o600 })
    const before = workerCount()
    const [first, concurrent] = await Promise.all([view(doc), view(doc)])
    need(first.kind === "program" && first.text === (binary ? "" : source), `${id}: wrong program view`)
    need(binary ? first.missing.length > 0 && !first.missing.includes(obsolete) : !first.missing.length, `${id}: stale refusal`)
    need(concurrent === first && workerCount() === before + 1, `${id}: expected one shared refresh`)
    need((statSync(path).mode & 0o777) === 0o600, `${id}: insecure replacement cache`)
    need(JSON.stringify(await view(doc)) === JSON.stringify(first) && workerCount() === before + 1, `${id}: cache miss`)
  }

  // 2. Two calls at once read only once
  {
    const guideBytes = new Uint8Array(readFileSync(join(sampleDir, "guide.pdf")))
    const doc = storeRawMedia("concurrent_pdf", "guide.pdf", guideBytes, { kind: "pdf", type: "application/pdf" })
    const before = workerCount()
    const [r1, r2] = await Promise.all([view(doc), view(doc)])
    need(workerCount() === before + 1, `Two concurrent view() calls started ${workerCount() - before} workers, expected 1`)
    need(r1.text.includes("CEDAR-BEACON-54") && r2.text.includes("CEDAR-BEACON-54"), "Concurrent view() missing code word")
    need(existsSync(join(viewDir, `${doc.id}.json`)), "Concurrent view() did not write cache")
  }

  // 3. A killed reader is not kept (real SIGKILL, memory limit, and timeout)
  {
    const guideBytes = new Uint8Array(readFileSync(join(sampleDir, "guide.pdf")))

    // 3a. Real SIGKILL of child worker
    const sigkillDoc = storeRawMedia("killed_sigkill", "guide.pdf", guideBytes, { kind: "pdf", type: "application/pdf" })
    let killedPid = 0
    const killer = setInterval(() => {
      for (const pid of findChildWorkers()) {
        try {
          process.kill(pid, "SIGKILL")
          killedPid = pid
          break
        } catch {
          // already exited
        }
      }
    }, 5)
    const killedRes = await view(sigkillDoc)
    clearInterval(killer)
    need(killedPid > 0, "Failed to find and SIGKILL the worker child process")
    need(killedRes.text === "" && killedRes.missing.length > 0, `Killed worker returned unexpected result: ${JSON.stringify(killedRes)}`)
    need(isTransient(killedRes), "SIGKILLed reader result must be marked transient")
    need(!existsSync(join(viewDir, `${sigkillDoc.id}.json`)), "SIGKILLed reader result must NOT be cached on disk")

    // Next normal call succeeds and caches
    const recovered = await view(sigkillDoc)
    need(recovered.text.includes("CEDAR-BEACON-54") && !isTransient(recovered), "Retry after SIGKILL failed")
    need(existsSync(join(viewDir, `${sigkillDoc.id}.json`)), "Retry after SIGKILL did not write cache")

    // 3b. Memory-killed reader is not kept
    const memDoc = storeRawMedia("killed_mem", "guide.pdf", guideBytes, { kind: "pdf", type: "application/pdf" })
    const memRes = await view(memDoc, { maxRssBytes: 1 * 1024 * 1024 })
    need(memRes.text === "" && isTransient(memRes), `Memory-killed reader not transient: ${JSON.stringify(memRes)}`)
    need(!existsSync(join(viewDir, `${memDoc.id}.json`)), "Memory-killed result must NOT be cached")

    // 3c. Timed-out reader is not kept
    const timeDoc = storeRawMedia("killed_timeout", "guide.pdf", guideBytes, { kind: "pdf", type: "application/pdf" })
    const timeRes = await view(timeDoc, { timeoutMs: 1 })
    need(timeRes.text === "" && isTransient(timeRes), `Timed-out reader not transient: ${JSON.stringify(timeRes)}`)
    need(!existsSync(join(viewDir, `${timeDoc.id}.json`)), "Timed-out result must NOT be cached")
  }

  // 4. Legacy Media documents without `kind` work (including Office ZIP detection via kindOfFile)
  {
    const docxBytes = new Uint8Array(readFileSync(join(sampleDir, "brief.docx")))
    const legacyDocx = storeRawMedia("legacy_docx", "brief.docx", docxBytes, { type: "application/octet-stream" })
    need(legacyDocx.kind === undefined, "Legacy doc must omit kind")
    const docxRes = await view(legacyDocx)
    need(docxRes.kind === "word", `Legacy docx expected kind=word, got ${docxRes.kind}`)
    const docxSpec = manifest.find(s => s.file === "brief.docx")!
    need(docxRes.text.includes(docxSpec.codeWord), `Legacy docx missing code word ${docxSpec.codeWord}: ${docxRes.text}`)

    const csvBytes = new Uint8Array(readFileSync(join(sampleDir, "orders.csv")))
    const legacyCsv = storeRawMedia("legacy_csv", "orders.csv", csvBytes, { type: "text/plain" })
    const csvRes = await view(legacyCsv)
    const csvSpec = manifest.find(s => s.file === "orders.csv")!
    need(csvRes.kind === "table" && csvRes.text.includes(csvSpec.codeWord), "Legacy CSV without kind failed")
  }

  // 5. Invalid IDs are rejected without touching disk or starting a worker
  {
    const before = workerCount()
    for (const badId of ["../escape", "a/b", "", "bad-id", "bad.json"]) {
      const r = await view({ id: badId, name: "x.txt", type: "text/plain", size: 5, by: "owner", at: Date.now() })
      need(r.text === "" && r.missing.length > 0, `Invalid id ${badId} should return missing`)
    }
    need(workerCount() === before, "Invalid IDs must not start any worker")
  }

  // 6. No temporary files are left anywhere in ${home}/media-view/
  {
    const entries = readdirSync(viewDir)
    need(entries.length > 0, "Expected cached json files in media-view")
    for (const entry of entries) {
      need(/^\w+\.json$/.test(entry), `Unexpected leftover temporary file in media-view: ${entry}`)
    }
    need(findChildWorkers().length === 0, "Leftover worker processes remain")
  }

  // 7. kindOfFile() reads only the end of a large ZIP (Office + macros + spoofed docx) and 0 ranges for non-ZIP
  {
    const enc = new TextEncoder()
    const macroDocx = buildSimpleZip([
      { name: "[Content_Types].xml", data: enc.encode("<Types/>") },
      { name: "word/document.xml", data: enc.encode("<doc/>") },
      { name: "word/vbaProject.bin", data: new Uint8Array([1, 2, 3, 4]) },
    ])
    // Relocate CD + EOCD to simulate a 40 MB file without reading the middle
    const fakeBody = 40 * 1024 * 1024
    const viewZip = new DataView(macroDocx.buffer, macroDocx.byteOffset, macroDocx.byteLength)
    const eocdOff = macroDocx.length - 22
    const cdSize = viewZip.getUint32(eocdOff + 12, true)
    const origCdOff = viewZip.getUint32(eocdOff + 16, true)
    const cdBytes = macroDocx.slice(origCdOff, origCdOff + cdSize)
    const eocdBytes = macroDocx.slice(eocdOff)
    new DataView(eocdBytes.buffer).setUint32(16, fakeBody, true)
    const totalSize = fakeBody + cdBytes.length + eocdBytes.length
    const head = macroDocx.slice(0, 64)

    let rangeCalls = 0
    const gotMacro = await kindOfFile(
      head,
      "report.docm",
      "application/octet-stream",
      (start, length) => {
        rangeCalls++
        need(start >= fakeBody - 70_000, `kindOfFile read too early in file: start=${start}`)
        const end = start + length
        const out = new Uint8Array(length)
        const cdStart = fakeBody
        const cdEnd = fakeBody + cdBytes.length
        const eocdStart = cdEnd
        // Copy overlapping CD and EOCD bytes
        for (let i = 0; i < length; i++) {
          const pos = start + i
          if (pos >= cdStart && pos < cdEnd) out[i] = cdBytes[pos - cdStart]!
          else if (pos >= eocdStart && pos < totalSize) out[i] = eocdBytes[pos - eocdStart]!
        }
        need(end <= totalSize, "Read past end of file")
        return out
      },
      totalSize,
    )
    need(rangeCalls === 1, `Expected 1 tail range read for 40 MB zip, got ${rangeCalls}`)
    need(gotMacro.kind === "word" && gotMacro.macros === true && !gotMacro.odd,
      `kindOfFile 40 MB docm unexpected: ${JSON.stringify(gotMacro)}`)

    // Spoofed plain zip named fake.docx
    const plainZip = buildSimpleZip([{ name: "readme.txt", data: enc.encode("hello") }])
    const spoofed = await kindOfFile(
      plainZip.subarray(0, 32),
      "fake.docx",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      (start, length) => plainZip.subarray(start, start + length),
      plainZip.length,
    )
    need(spoofed.kind === "zip" && Boolean(spoofed.odd), `Spoofed docx unexpected: ${JSON.stringify(spoofed)}`)

    // Non-ZIP must make 0 range reads
    let nonZipCalls = 0
    const txtHead = enc.encode("hello world\n")
    const txtRes = await kindOfFile(
      txtHead,
      "notes.txt",
      "text/plain",
      () => {
        nonZipCalls++
        throw new Error("Should not read ranges for non-ZIP")
      },
      txtHead.length,
    )
    need(nonZipCalls === 0 && txtRes.kind === "text", `Non-ZIP kindOfFile unexpected: ${JSON.stringify(txtRes)}`)
  }

  // 8. A member gets the files of their God with kind, odd and macros, older files as they are, and none of another God.
  {
    store.save("user", { id: "u_guest", name: "Guest", email: "", role: "guest", at: 1 })
    for (const id of ["p_shared", "p_other"]) store.save("project", { id, name: id, url: "", branch: "main", rule: "any", servers: [], push: "ask", models: {} as never })
    store.savePeople("p_shared", ["u_guest"], [])
    const guest = (m: Media) => shared.view({ id: "u_guest", owner: false, session: "s_guest" }, "media", m)

    const richMedia: Media = {
      id: "m_rich",
      name: "weird.docx",
      type: "application/zip",
      size: 1234,
      by: "owner",
      at: Date.now(),
      project: "p_shared",
      kind: "word",
      odd: "Named as a Word document, but it is a zip archive.",
      macros: true,
    }
    const gRich = guest(richMedia)
    need(gRich !== undefined, "A member should see a file of their God")
    need(gRich.kind === "word", `A member misses kind: ${JSON.stringify(gRich)}`)
    need(gRich.odd === richMedia.odd, `A member misses odd: ${JSON.stringify(gRich)}`)
    need(gRich.macros === true, `A member misses macros: ${JSON.stringify(gRich)}`)

    const legacyMedia: Media = {
      id: "m_legacy",
      name: "old.txt",
      type: "text/plain",
      size: 42,
      by: "owner",
      at: Date.now(),
      project: "p_shared",
    }
    const gLegacy = guest(legacyMedia)
    need(gLegacy !== undefined && gLegacy.id === "m_legacy" && !("kind" in gLegacy) && !("odd" in gLegacy) && !("macros" in gLegacy),
      `A member gets a wrong legacy media: ${JSON.stringify(gLegacy)}`)

    const forbiddenMedia: Media = { ...richMedia, id: "m_other", project: "p_other" }
    need(guest(forbiddenMedia) === undefined && guest({ ...richMedia, project: undefined }) === undefined, "A member must not see a file of another God, or of none")
  }

  console.log(`All view checks passed (${manifest.length} samples cached 0600 in 0700 dir, concurrent dedup, SIGKILL/mem/timeout not cached, legacy media, kindOfFile, fields for a member).`)
} finally {
  rmSync(homeDir, { recursive: true, force: true })
}
