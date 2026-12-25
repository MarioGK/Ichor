/**
 * Tests for browser folder zipping (src/web/folder.ts):
 * - 250 files in nested folders with readEntries capped at 100 per call, synchronous DataTransfer capture,
 *   UTF-8 filenames (bit 11), method 0 (stored), CRC-32, in-test ZIP readback and `unzip -t`
 * - Loose files dropped alongside folders all arrive; fallback to data.files when webkitGetAsEntry is missing
 * - picked() with webkitRelativePath (mixed with loose files) and canPickFolder() media/capability checks
 * - Pre-read limits: > 2,000 files and > 50 MB report real count/size with zero content reads
 * - Empty folders (including nested empty subfolders), unreadable files (entry.file and arrayBuffer failures),
 *   and malformed DataTransfer never throw
 * - Real folder drop in headless Chromium via CDP Input.dispatchDragEvent when Chromium is available
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { join } from "node:path"
import { MAX_FILES, MOST, canPickFolder, dropped, picked } from "../../src/web/folder.ts"
import { findChromium } from "../logo-shots.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const dec = new TextDecoder("utf-8", { fatal: true })
const enc = new TextEncoder()

// Independent CRC-32 for verifying zip entries in the test without importing src/zip.ts.
const TEST_CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let j = 0; j < 8; j++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    t[i] = c >>> 0
  }
  return t
})()

function testCrc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i++) c = (c >>> 8) ^ TEST_CRC_TABLE[(c ^ bytes[i]!) & 0xff]!
  return (c ^ 0xffffffff) >>> 0
}

type ZipEntry = { name: string; bytes: Uint8Array; crc: number; flags: number; method: number }

/** Minimal stored-zip reader for tests (reads EOCD -> Central Directory -> Local Headers and verifies CRC-32). */
function readZip(raw: Uint8Array): ZipEntry[] {
  const v = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  let eocd = -1
  for (let i = raw.byteLength - 22; i >= Math.max(0, raw.byteLength - 65557); i--) {
    if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break }
  }
  need(eocd >= 0, "ZIP missing EOCD signature.")
  const total = v.getUint16(eocd + 10, true)
  const cdSize = v.getUint32(eocd + 12, true)
  const cdOffset = v.getUint32(eocd + 16, true)
  need(cdOffset + cdSize <= eocd, `Central directory out of bounds (${cdOffset}+${cdSize} > ${eocd}).`)

  const out: ZipEntry[] = []
  let pos = cdOffset
  for (let i = 0; i < total; i++) {
    need(v.getUint32(pos, true) === 0x02014b50, `Bad central directory signature at ${pos}.`)
    const flags = v.getUint16(pos + 8, true)
    const method = v.getUint16(pos + 10, true)
    const crc = v.getUint32(pos + 16, true)
    const compSize = v.getUint32(pos + 20, true)
    const uncompSize = v.getUint32(pos + 24, true)
    const nameLen = v.getUint16(pos + 28, true)
    const extraLen = v.getUint16(pos + 30, true)
    const commentLen = v.getUint16(pos + 32, true)
    const localOff = v.getUint32(pos + 42, true)
    const name = dec.decode(raw.subarray(pos + 46, pos + 46 + nameLen))
    pos += 46 + nameLen + extraLen + commentLen

    need(method === 0, `Entry "${name}" is not stored (method=${method}).`)
    need((flags & 0x0800) !== 0, `Entry "${name}" missing UTF-8 flag bit 11 (flags=0x${flags.toString(16)}).`)
    need(compSize === uncompSize, `Entry "${name}" size mismatch (${compSize} vs ${uncompSize}).`)

    need(v.getUint32(localOff, true) === 0x04034b50, `Bad local header signature for "${name}".`)
    const lFlags = v.getUint16(localOff + 6, true)
    const lMethod = v.getUint16(localOff + 8, true)
    const lCrc = v.getUint32(localOff + 14, true)
    const lComp = v.getUint32(localOff + 18, true)
    const lUncomp = v.getUint32(localOff + 22, true)
    const lNameLen = v.getUint16(localOff + 26, true)
    const lExtraLen = v.getUint16(localOff + 28, true)
    const lName = dec.decode(raw.subarray(localOff + 30, localOff + 30 + lNameLen))
    need(lName === name, `Local/CD name mismatch: "${lName}" vs "${name}".`)
    need(lFlags === flags && lMethod === 0 && lCrc === crc && lComp === compSize && lUncomp === uncompSize,
      `Local/CD header mismatch for "${name}".`)

    const dataStart = localOff + 30 + lNameLen + lExtraLen
    const bytes = raw.slice(dataStart, dataStart + uncompSize)
    const actualCrc = testCrc32(bytes)
    need(actualCrc === crc, `CRC mismatch for "${name}": got 0x${actualCrc.toString(16)}, header 0x${crc.toString(16)}.`)
    out.push({ name, bytes, crc, flags, method })
  }
  need(pos === cdOffset + cdSize, "Central directory length mismatch.")
  return out
}

const unzipBin = Bun.which("unzip")
const tmp = mkdtempSync("/tmp/ichor-folder-test-")

function verifyUnzip(zipBytes: Uint8Array, label: string) {
  if (!unzipBin) return
  const path = join(tmp, `${label}.zip`)
  writeFileSync(path, zipBytes)
  const res = Bun.spawnSync([unzipBin, "-t", path], { stdout: "pipe", stderr: "pipe" })
  const out = new TextDecoder().decode(res.stdout) + new TextDecoder().decode(res.stderr)
  need(res.exitCode === 0, `unzip -t failed for ${label}: exit ${res.exitCode}\n${out}`)
}

// --- Mock FileSystemEntry & DataTransfer helpers ---

type MockEntry = {
  isFile: boolean
  isDirectory: boolean
  name: string
  file?: (ok: (f: File) => void, fail?: (e: unknown) => void) => void
  createReader?: () => { readEntries: (ok: (entries: MockEntry[]) => void, fail?: (e: unknown) => void) => void }
}

function mockFileEntry(name: string, file: File | Error, onFileCall?: () => void): MockEntry {
  return {
    isFile: true,
    isDirectory: false,
    name,
    file(ok, fail) {
      onFileCall?.()
      queueMicrotask(() => {
        if (file instanceof Error) fail?.(file)
        else ok(file)
      })
    },
  }
}

function mockDirEntry(name: string, children: MockEntry[], batchSize = 100, stats?: { calls: number }): MockEntry {
  return {
    isFile: false,
    isDirectory: true,
    name,
    createReader() {
      let at = 0
      return {
        readEntries(ok) {
          if (stats) stats.calls++
          const slice = children.slice(at, at + batchSize)
          at += slice.length
          queueMicrotask(() => ok(slice))
        },
      }
    },
  }
}

function mockDataTransfer(
  rawItems: Array<{ kind?: string; entry?: MockEntry | null; file?: File | null; omitGetAsEntry?: boolean }>,
  rawFiles: File[] = [],
) {
  const items: any[] = rawItems.map(x => {
    const obj: any = {
      kind: x.kind ?? "file",
      getAsFile: () => x.file ?? null,
    }
    if (!x.omitGetAsEntry) obj.webkitGetAsEntry = () => x.entry ?? null
    return obj
  })
  const files: File[] = [...rawFiles]
  const dt = { items, files } as unknown as DataTransfer
  return {
    dt,
    /** Simulates browser clearing DataTransfer right after the synchronous drop event tick. */
    wipe() {
      items.length = 0
      files.length = 0
    },
  }
}

function makeUnreadableFile(name: string, relPath?: string): File {
  const f = new File(["unreadable"], name, { type: "text/plain" })
  if (relPath !== undefined) Object.defineProperty(f, "webkitRelativePath", { value: relPath, configurable: true })
  f.arrayBuffer = () => Promise.reject(new DOMException("Permission denied", "NotReadableError"))
  return f
}

function makeSizedMockFile(name: string, fakeSize: number, counter: { reads: number }, relPath?: string): File {
  const obj: any = {
    name,
    size: fakeSize,
    type: "application/octet-stream",
    lastModified: Date.now(),
    webkitRelativePath: relPath ?? "",
    arrayBuffer() { counter.reads++; return Promise.resolve(new ArrayBuffer(0)) },
    bytes() { counter.reads++; return Promise.resolve(new Uint8Array(0)) },
    text() { counter.reads++; return Promise.resolve("") },
    stream() { counter.reads++; return new ReadableStream({ start(c) { c.close() } }) },
    slice() { counter.reads++; return new Blob([]) },
  }
  return obj as File
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false
  return true
}

function withRelativePath(file: File, rel: string): File {
  Object.defineProperty(file, "webkitRelativePath", { value: rel, configurable: true })
  return file
}

try {
  // 1. 250 files in nested folders with readEntries returning at most 100 at a time + UTF-8 + sync capture
  {
    const expected = new Map<string, Uint8Array>()
    const rootChildren: MockEntry[] = []

    // 120 files in root (forces 2 non-empty batches + 1 empty batch = 3 readEntries calls)
    for (let i = 0; i < 120; i++) {
      const name = `root-${String(i).padStart(3, "0")}.txt`
      const data = enc.encode(`root file ${i} — line\n`)
      expected.set(name, data)
      rootChildren.push(mockFileEntry(name, new File([data], name, { type: "text/plain" })))
    }

    // 110 files in nested folder `docs` (also forces >100 batching)
    const docsChildren: MockEntry[] = []
    for (let i = 0; i < 110; i++) {
      const name = `doc-${String(i).padStart(3, "0")}.md`
      const data = enc.encode(`# Doc ${i}\nBody ${i * 7}\n`)
      expected.set(`docs/${name}`, data)
      docsChildren.push(mockFileEntry(name, new File([data], name, { type: "text/markdown" })))
    }

    // 20 files in deeper nested folder `docs/deep` including UTF-8 name, 0-byte file, and full binary bytes
    const deepChildren: MockEntry[] = []
    const utf8Name = "café-日本語-🚀.txt"
    const utf8Data = enc.encode("Olá mundo — こんにちは — UTF-8 ok!")
    expected.set(`docs/deep/${utf8Name}`, utf8Data)
    deepChildren.push(mockFileEntry(utf8Name, new File([utf8Data], utf8Name, { type: "text/plain" })))

    const emptyData = new Uint8Array(0)
    expected.set("docs/deep/empty.txt", emptyData)
    deepChildren.push(mockFileEntry("empty.txt", new File([emptyData], "empty.txt")))

    const binData = new Uint8Array(256)
    for (let i = 0; i < 256; i++) binData[i] = i
    expected.set("docs/deep/all-bytes.bin", binData)
    deepChildren.push(mockFileEntry("all-bytes.bin", new File([binData], "all-bytes.bin")))

    for (let i = 0; i < 17; i++) {
      const name = `leaf-${i}.json`
      const data = enc.encode(JSON.stringify({ i, ok: true }))
      expected.set(`docs/deep/${name}`, data)
      deepChildren.push(mockFileEntry(name, new File([data], name, { type: "application/json" })))
    }

    need(expected.size === 250, `Expected 250 test files, constructed ${expected.size}.`)
    const rootStats = { calls: 0 }
    const docsStats = { calls: 0 }
    docsChildren.push(mockDirEntry("deep", deepChildren, 100))
    rootChildren.push(mockDirEntry("docs", docsChildren, 100, docsStats))

    const rootDir = mockDirEntry("project-pack", rootChildren, 100, rootStats)
    const { dt, wipe } = mockDataTransfer([{ entry: rootDir }])

    // Call dropped() and immediately wipe DataTransfer before any await to verify synchronous capture.
    const promise = dropped(dt)
    wipe()
    const res = await promise

    need(res.notes.length === 0, `Expected no notes for 250-file folder, got: ${JSON.stringify(res.notes)}`)
    need(res.files.length === 1, `Expected 1 zip file, got ${res.files.length}`)
    need(rootStats.calls >= 3, `Expected >=3 readEntries calls on root, got ${rootStats.calls}`)
    need(docsStats.calls >= 3, `Expected >=3 readEntries calls on docs, got ${docsStats.calls}`)

    const zipFile = res.files[0]!
    need(zipFile.name === "project-pack.zip", `Bad zip name: ${zipFile.name}`)
    need(zipFile.type === "application/zip", `Bad zip type: ${zipFile.type}`)

    const zipBytes = new Uint8Array(await zipFile.arrayBuffer())
    const entries = readZip(zipBytes)
    need(entries.length === 250, `Expected 250 zip entries, got ${entries.length}`)

    const seen = new Set<string>()
    for (const e of entries) {
      need(!seen.has(e.name), `Duplicate entry in zip: ${e.name}`)
      seen.add(e.name)
      const want = expected.get(e.name)
      need(want !== undefined, `Unexpected entry in zip: ${e.name}`)
      need(bytesEqual(e.bytes, want), `Byte mismatch for entry: ${e.name}`)
    }
    need(seen.has(`docs/deep/${utf8Name}`), "UTF-8 filename did not survive zipping.")
    verifyUnzip(zipBytes, "nested-250")
  }

  // 2. Loose files dropped together with multiple folders (+ non-file string item ignored)
  {
    const loose1 = new File(["loose one"], "notes.txt", { type: "text/plain" })
    const loose2 = new File([new Uint8Array([1, 2, 3, 4])], "icon.bin", { type: "application/octet-stream" })
    const folderA = mockDirEntry("alpha", [
      mockFileEntry("a.txt", new File(["from alpha"], "a.txt")),
    ])
    const folderB = mockDirEntry("beta", [
      mockDirEntry("sub", [mockFileEntry("b.txt", new File(["from beta"], "b.txt"))]),
    ])
    const { dt, wipe } = mockDataTransfer([
      { entry: mockFileEntry("notes.txt", loose1) },
      { kind: "string", entry: null, file: null },
      { entry: folderA },
      { entry: mockFileEntry("icon.bin", loose2) },
      { entry: folderB },
    ])
    const p = dropped(dt)
    wipe()
    const res = await p

    need(res.notes.length === 0, `Unexpected notes: ${JSON.stringify(res.notes)}`)
    need(res.files.map(f => f.name).join(",") === "notes.txt,alpha.zip,icon.bin,beta.zip",
      `Unexpected file list: ${res.files.map(f => f.name).join(",")}`)
    need(await res.files[0]!.text() === "loose one", "Loose file 1 content changed.")
    need(bytesEqual(new Uint8Array(await res.files[2]!.arrayBuffer()), new Uint8Array([1, 2, 3, 4])), "Loose file 2 content changed.")

    const aEntries = readZip(new Uint8Array(await res.files[1]!.arrayBuffer()))
    need(aEntries.length === 1 && aEntries[0]!.name === "a.txt" && dec.decode(aEntries[0]!.bytes) === "from alpha", "alpha.zip content wrong.")
    const bEntries = readZip(new Uint8Array(await res.files[3]!.arrayBuffer()))
    need(bEntries.length === 1 && bEntries[0]!.name === "sub/b.txt" && dec.decode(bEntries[0]!.bytes) === "from beta", "beta.zip content wrong.")
  }

  // 3. Fallback to data.files when webkitGetAsEntry is missing
  {
    const f1 = new File(["plain 1"], "one.txt", { type: "text/plain" })
    const f2 = new File(["plain 2"], "two.txt", { type: "text/plain" })

    const noItemsDt = { files: [f1, f2] } as unknown as DataTransfer
    const r1 = await dropped(noItemsDt)
    need(r1.notes.length === 0 && r1.files.length === 2 && r1.files[0]!.name === "one.txt" && r1.files[1]!.name === "two.txt",
      "Fallback without items failed.")

    const { dt: noMethodDt } = mockDataTransfer(
      [{ omitGetAsEntry: true, file: f1 }, { omitGetAsEntry: true, file: f2 }],
      [f1, f2],
    )
    const r2 = await dropped(noMethodDt)
    need(r2.notes.length === 0 && r2.files.length === 2 && r2.files[0]!.name === "one.txt" && r2.files[1]!.name === "two.txt",
      "Fallback without webkitGetAsEntry failed.")
  }

  // 4. picked() with webkitRelativePath (folder + UTF-8 + loose file + array-like FileList)
  {
    const f1 = withRelativePath(new File(["hello"], "readme.md"), "kit/readme.md")
    const f2 = withRelativePath(new File(["über-東京"], "über-東京.txt"), "kit/sub/über-東京.txt")
    const loose = new File(["standalone"], "solo.txt")
    const fakeFileList = {
      0: f1,
      1: loose,
      2: f2,
      length: 3,
      item: (i: number) => [f1, loose, f2][i] ?? null,
    } as unknown as FileList

    const res = await picked(fakeFileList)
    need(res.notes.length === 0, `Unexpected notes in picked(): ${JSON.stringify(res.notes)}`)
    need(res.files.map(f => f.name).join(",") === "kit.zip,solo.txt", `Unexpected picked files: ${res.files.map(f => f.name).join(",")}`)
    need(res.files[0]!.type === "application/zip", "picked() zip missing application/zip type.")

    const zipBytes = new Uint8Array(await res.files[0]!.arrayBuffer())
    const entries = readZip(zipBytes)
    need(entries.length === 2, `Expected 2 entries in kit.zip, got ${entries.length}`)
    need(entries[0]!.name === "readme.md" && dec.decode(entries[0]!.bytes) === "hello", "kit.zip entry 0 mismatch.")
    need(entries[1]!.name === "sub/über-東京.txt" && dec.decode(entries[1]!.bytes) === "über-東京", "kit.zip UTF-8 entry mismatch.")
    verifyUnzip(zipBytes, "picked-kit")
  }

  // 5. Too many files (> 2,000) in dropped() and picked(), with ZERO content reads
  {
    const count = MAX_FILES + 5
    const counter = { reads: 0 }
    let entryFileCalls = 0
    const children: MockEntry[] = []
    for (let i = 0; i < count; i++) {
      children.push(mockFileEntry(`f${i}.txt`, makeSizedMockFile(`f${i}.txt`, 10, counter), () => { entryFileCalls++ }))
    }
    const { dt } = mockDataTransfer([{ entry: mockDirEntry("huge-count", children, 100) }])
    const rDrop = await dropped(dt)
    need(rDrop.files.length === 0, "Expected no zip for >2000 files.")
    need(rDrop.notes.length === 1, `Expected 1 note for >2000 files, got ${rDrop.notes.length}`)
    need(rDrop.notes[0]!.includes("2,005") && rDrop.notes[0]!.includes("2,000"),
      `Note missing real count/limit: ${rDrop.notes[0]}`)
    need(entryFileCalls === 0 && counter.reads === 0,
      `Expected 0 reads for >2000 files, got entryFileCalls=${entryFileCalls}, reads=${counter.reads}`)

    const pickedList: File[] = []
    for (let i = 0; i < MAX_FILES + 1; i++) {
      pickedList.push(makeSizedMockFile(`p${i}.txt`, 10, counter, `many/p${i}.txt`))
    }
    const rPick = await picked(pickedList)
    need(rPick.files.length === 0 && rPick.notes.length === 1, "Expected 1 note for picked >2000 files.")
    need(rPick.notes[0]!.includes("2,001"), `Picked note missing real count: ${rPick.notes[0]}`)
    need(counter.reads === 0, `Expected 0 content reads in picked >2000, got ${counter.reads}`)
  }

  // 6. Too large (> 50 MB) without reading ANY content (count reads = 0)
  {
    const counter = { reads: 0 }
    const twentyMb = 20 * 1024 * 1024
    const bigDir = mockDirEntry("heavy", [
      mockFileEntry("a.bin", makeSizedMockFile("a.bin", twentyMb, counter)),
      mockFileEntry("b.bin", makeSizedMockFile("b.bin", twentyMb, counter)),
      mockFileEntry("c.bin", makeSizedMockFile("c.bin", twentyMb, counter)),
    ])
    const { dt } = mockDataTransfer([{ entry: bigDir }])
    const rDrop = await dropped(dt)
    need(rDrop.files.length === 0, "Expected no zip for >50 MB folder.")
    need(rDrop.notes.length === 1, `Expected 1 note for >50 MB, got ${rDrop.notes.length}`)
    need(rDrop.notes[0]!.includes("60 MB") && rDrop.notes[0]!.includes("50 MB"),
      `Note missing real size/limit: ${rDrop.notes[0]}`)
    need(counter.reads === 0, `Expected 0 content reads for >50 MB dropped folder, got ${counter.reads}`)

    // Boundary just over 50 MB (MOST + 1 byte) in picked()
    const rPick = await picked([makeSizedMockFile("edge.bin", MOST + 1, counter, "edge/edge.bin")])
    need(rPick.files.length === 0 && rPick.notes.length === 1, "Expected 1 note for MOST+1 picked folder.")
    need(rPick.notes[0]!.includes("50.1 MB") && rPick.notes[0]!.includes("50 MB"),
      `Boundary size note unclear: ${rPick.notes[0]}`)
    need(counter.reads === 0, `Expected 0 content reads for >50 MB picked folder, got ${counter.reads}`)
  }

  // 7. Empty folder (both bare empty and nested empty subfolder)
  {
    const empty1 = mockDirEntry("nothing-here", [])
    const empty2 = mockDirEntry("only-sub", [mockDirEntry("inner", [])])
    const { dt } = mockDataTransfer([{ entry: empty1 }, { entry: empty2 }])
    const res = await dropped(dt)
    need(res.files.length === 0, "Expected no files for empty folders.")
    need(res.notes.length === 2, `Expected 2 empty-folder notes, got ${JSON.stringify(res.notes)}`)
    need(res.notes[0]!.includes("nothing-here") && /empty/i.test(res.notes[0]!), `Bad empty note 1: ${res.notes[0]}`)
    need(res.notes[1]!.includes("only-sub") && /empty/i.test(res.notes[1]!), `Bad empty note 2: ${res.notes[1]}`)
  }

  // 8. Unreadable files (entry.file error, arrayBuffer rejection, loose unreadable, throwing DataTransfer)
  {
    const dirWithBadEntry = mockDirEntry("mixed", [
      mockFileEntry("good.txt", new File(["kept"], "good.txt")),
      mockFileEntry("secret.txt", new Error("EACCES")),
      mockFileEntry("locked.txt", makeUnreadableFile("locked.txt")),
    ])
    const { dt } = mockDataTransfer([
      { entry: dirWithBadEntry },
      { entry: mockFileEntry("broken-loose.txt", new Error("EACCES")) },
    ])
    const res = await dropped(dt)
    need(res.files.length === 1 && res.files[0]!.name === "mixed.zip", `Expected mixed.zip, got ${res.files.map(f => f.name)}`)
    const entries = readZip(new Uint8Array(await res.files[0]!.arrayBuffer()))
    need(entries.length === 1 && entries[0]!.name === "good.txt" && dec.decode(entries[0]!.bytes) === "kept",
      "Readable sibling should survive unreadable files.")
    need(res.notes.length === 3, `Expected 3 unreadable notes, got ${JSON.stringify(res.notes)}`)
    need(res.notes.some(n => n.includes("secret.txt")), `Missing note for secret.txt: ${JSON.stringify(res.notes)}`)
    need(res.notes.some(n => n.includes("locked.txt")), `Missing note for locked.txt: ${JSON.stringify(res.notes)}`)
    need(res.notes.some(n => n.includes("broken-loose.txt")), `Missing note for broken-loose.txt: ${JSON.stringify(res.notes)}`)

    // Unreadable file in picked()
    const rPick = await picked([
      withRelativePath(new File(["ok"], "ok.txt"), "pick-mix/ok.txt"),
      makeUnreadableFile("denied.txt", "pick-mix/denied.txt"),
    ])
    need(rPick.files.length === 1 && rPick.files[0]!.name === "pick-mix.zip", "picked() should zip readable siblings.")
    need(rPick.notes.length === 1 && rPick.notes[0]!.includes("denied.txt"), `Bad picked unreadable note: ${JSON.stringify(rPick.notes)}`)

    // Throwing DataTransfer must never throw into the drop handler
    const badDt = {
      get items() { throw new Error("boom") },
      get files() { throw new Error("boom") },
    } as unknown as DataTransfer
    const rBad = await dropped(badDt)
    need(rBad.files.length === 0 && rBad.notes.length === 1, `Throwing DataTransfer should return a note, got ${JSON.stringify(rBad)}`)
  }

  // 9. canPickFolder() capability checks
  {
    const g = globalThis as Record<string, unknown>
    const prevWin = g.window
    const prevDoc = g.document
    try {
      delete g.window
      delete g.document
      need(canPickFolder() === false, "canPickFolder() must be false without window/document.")

      let lastQuery = ""
      let matchResult = true
      let hasWebkitDir = true
      g.window = {
        matchMedia(q: string) { lastQuery = q; return { matches: matchResult } },
      }
      g.document = {
        createElement(tag: string) {
          need(tag === "input", `Expected input element, got ${tag}`)
          return hasWebkitDir ? { webkitdirectory: false } : {}
        },
      }
      need(canPickFolder() === true, "canPickFolder() should be true with mouse + webkitdirectory.")
      need(lastQuery === "(hover: hover) and (pointer: fine)", `Unexpected media query: ${lastQuery}`)

      matchResult = false
      need(canPickFolder() === false, "canPickFolder() must be false without fine hover pointer.")

      matchResult = true
      hasWebkitDir = false
      need(canPickFolder() === false, "canPickFolder() must be false without webkitdirectory.")
    } finally {
      if (prevWin === undefined) delete g.window; else g.window = prevWin
      if (prevDoc === undefined) delete g.document; else g.document = prevDoc
    }
  }

  // 10. Real Chromium CDP Input.dispatchDragEvent folder drop (when Chromium is available)
  let cdpVerified = false
  const chromeBin = findChromium()
  if (chromeBin) {
    const freePort = (): Promise<number> => new Promise((ok, fail) => {
      const s = createServer()
      s.unref()
      s.on("error", fail)
      s.listen(0, "127.0.0.1", () => {
        const addr = s.address()
        const port = typeof addr === "object" && addr ? addr.port : 0
        s.close(err => err ? fail(err) : ok(port))
      })
    })

    const dropDir = join(tmp, "real-folder")
    mkdirSync(join(dropDir, "nested"), { recursive: true })
    writeFileSync(join(dropDir, "hello.txt"), "hello from disk")
    writeFileSync(join(dropDir, "nested", "café-日本語.txt"), "utf8 from disk — こんにちは")
    const binBytes = new Uint8Array([0, 1, 2, 127, 128, 254, 255])
    writeFileSync(join(dropDir, "nested", "bytes.bin"), binBytes)
    const loosePath = join(tmp, "loose-disk.txt")
    writeFileSync(loosePath, "loose from disk")

    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, "../../src/web/folder.ts")],
      target: "browser",
      format: "esm",
    })
    need(built.success && built.outputs.length > 0, `Bun.build failed: ${built.logs.map(l => l.message).join("; ")}`)
    const folderJs = await built.outputs[0]!.text()

    const html = `<!doctype html>
<html><body style="margin:0">
<div id="zone" style="width:300px;height:300px">drop</div>
<script type="module">
import { dropped, canPickFolder } from "/folder.js";
window.__canPick = canPickFolder();
const zone = document.getElementById("zone");
zone.addEventListener("dragover", e => { e.preventDefault(); });
zone.addEventListener("drop", e => {
  e.preventDefault();
  const promise = dropped(e.dataTransfer);
  window.__dropPromise = promise.then(async res => {
    const files = [];
    for (const f of res.files) {
      const bytes = new Uint8Array(await f.arrayBuffer());
      let bin = "";
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      files.push({ name: f.name, type: f.type, size: f.size, b64: btoa(bin) });
    }
    window.__dropResult = { files, notes: res.notes };
  });
});
window.__ready = true;
</script>
</body></html>`

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url)
        if (u.pathname === "/folder.js") return new Response(folderJs, { headers: { "content-type": "text/javascript; charset=utf-8" } })
        return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } })
      },
    })

    const cdpPort = await freePort()
    const profileDir = join(tmp, "chrome-profile")
    mkdirSync(profileDir, { recursive: true })
    let chrome: ReturnType<typeof Bun.spawn> | undefined
    let ws: WebSocket | undefined
    try {
      chrome = Bun.spawn([
        chromeBin,
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--no-first-run",
        "--no-default-browser-check",
        `--user-data-dir=${profileDir}`,
        `--remote-debugging-port=${cdpPort}`,
        "about:blank",
      ], {
        stdout: "pipe",
        stderr: "pipe",
        // deploy/tests.ts clears LANG/LC_ALL; give Chromium a UTF-8 locale so non-ASCII filenames open on Linux.
        env: { ...process.env, LANG: process.env.LANG || "C.UTF-8", LC_ALL: process.env.LC_ALL || "C.UTF-8" },
      })

      let wsUrl = ""
      for (let i = 0; i < 120; i++) {
        try {
          const pages = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json() as { type: string; webSocketDebuggerUrl?: string }[]
          const target = pages.find(p => p.type === "page" && p.webSocketDebuggerUrl)
          if (target?.webSocketDebuggerUrl) { wsUrl = target.webSocketDebuggerUrl; break }
        } catch {}
        await Bun.sleep(50)
      }
      need(wsUrl, "Chromium CDP target did not appear.")

      ws = new WebSocket(wsUrl)
      let nextId = 1
      const pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>()
      ws.onmessage = ev => {
        const msg = JSON.parse(String(ev.data))
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id)!
          pending.delete(msg.id)
          if (msg.error) p.fail(new Error(`${msg.error.code}: ${msg.error.message}`))
          else p.ok(msg.result)
        }
      }
      await new Promise<void>((ok, fail) => {
        ws!.onopen = () => ok()
        ws!.onerror = () => fail(new Error("CDP WebSocket error"))
      })
      const cdp = (method: string, params: Record<string, unknown> = {}) => new Promise<any>((ok, fail) => {
        const id = nextId++
        pending.set(id, { ok, fail })
        ws!.send(JSON.stringify({ id, method, params }))
      })
      const evaluate = async <T = any>(expression: string): Promise<T> => {
        const res = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
        if (res.exceptionDetails) throw new Error(`Page eval failed: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description ?? ""}`)
        return res.result?.value as T
      }

      await cdp("Page.enable")
      await cdp("Runtime.enable")
      await cdp("Page.navigate", { url: `http://127.0.0.1:${server.port}/` })

      for (let i = 0; i < 100; i++) {
        if (await evaluate<boolean>("Boolean(window.__ready)")) break
        await Bun.sleep(40)
      }
      need(await evaluate<boolean>("Boolean(window.__ready)"), "Test page did not become ready.")
      need(
        await evaluate<boolean>(
          `window.__canPick === (window.matchMedia("(hover: hover) and (pointer: fine)").matches && ("webkitdirectory" in document.createElement("input")))`,
        ),
        "canPickFolder() did not match Chromium media/webkitdirectory capability.",
      )

      const dragData = { items: [], files: [dropDir, loosePath], dragOperationsMask: 1 }
      await cdp("Input.dispatchDragEvent", { type: "dragEnter", x: 100, y: 100, data: dragData })
      await cdp("Input.dispatchDragEvent", { type: "dragOver", x: 100, y: 100, data: dragData })
      await cdp("Input.dispatchDragEvent", { type: "drop", x: 100, y: 100, data: dragData })

      let dropRes: { files: Array<{ name: string; type: string; size: number; b64: string }>; notes: string[] } | undefined
      for (let i = 0; i < 100; i++) {
        dropRes = await evaluate("window.__dropResult")
        if (dropRes) break
        await Bun.sleep(50)
      }
      need(dropRes, "Timed out waiting for CDP drop result.")
      need(dropRes.notes.length === 0, `Unexpected CDP drop notes: ${JSON.stringify(dropRes.notes)}`)
      need(dropRes.files.length === 2, `Expected 2 files from CDP drop, got ${JSON.stringify(dropRes.files.map(f => f.name))}`)

      const zipInfo = dropRes.files.find(f => f.name === "real-folder.zip")
      const looseInfo = dropRes.files.find(f => f.name === "loose-disk.txt")
      need(zipInfo && zipInfo.type === "application/zip", `Missing real-folder.zip in CDP drop: ${JSON.stringify(dropRes.files.map(f => f.name))}`)
      need(looseInfo, "Missing loose-disk.txt in CDP drop.")
      need(Buffer.from(looseInfo.b64, "base64").toString("utf8") === "loose from disk", "CDP loose file content mismatch.")

      const cdpZipBytes = new Uint8Array(Buffer.from(zipInfo.b64, "base64"))
      const cdpEntries = readZip(cdpZipBytes)
      const byName = new Map(cdpEntries.map(e => [e.name, e.bytes]))
      need(cdpEntries.length === 3, `Expected 3 entries in CDP zip, got ${cdpEntries.length}: ${[...byName.keys()].join(", ")}`)
      need(dec.decode(byName.get("hello.txt")!) === "hello from disk", "CDP zip hello.txt mismatch.")
      need(dec.decode(byName.get("nested/café-日本語.txt")!) === "utf8 from disk — こんにちは", "CDP zip UTF-8 entry mismatch.")
      need(bytesEqual(byName.get("nested/bytes.bin")!, binBytes), "CDP zip binary entry mismatch.")
      verifyUnzip(cdpZipBytes, "cdp-real-folder")
      cdpVerified = true
    } finally {
      try { ws?.close() } catch {}
      try { chrome?.kill() } catch {}
      try { await chrome?.exited } catch {}
      server.stop(true)
    }
  }

  const extras = [
    unzipBin ? "unzip -t verified" : "unzip not installed",
    cdpVerified ? "Chromium CDP real-folder drop verified" : "Chromium CDP drop not tried (no working Chromium)",
  ].join("; ")
  console.log(`All folder.ts checks passed (250 nested files across 100-entry batches, UTF-8, CRC-32, loose+folder drop, fallback, picked, canPickFolder, >2000 files, >50 MB with 0 reads, empty folder, unreadable files; ${extras}).`)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
