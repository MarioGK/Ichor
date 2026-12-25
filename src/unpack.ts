/**
 * Isolated ZIP unpacker child process for bringing safe archive entries to agents.
 * Runs unpack() of src/zip.ts in a clean-environment child with the same concurrency (2),
 * timeout (~20 s), RSS (~500 MB via /proc/<pid>/statm), and output caps as src/readable.ts.
 * Never imports src/store.ts and never throws for a bad, damaged, or hostile archive.
 */
import { readFileSync, statSync } from "node:fs"
import { dirname, parse, resolve } from "node:path"
import { inspect as inspectZip, unpack as unpackZip, type BadEntry, type ZipEntry } from "./zip.ts"

export type SafeUnpackOptions = {
  maxFiles?: number
  maxEntryBytes?: number
  maxTotalBytes?: number
  timeoutMs?: number
  maxRssBytes?: number
}

export type SafeUnpackEntry = {
  path: string
  bytes: Uint8Array
  size: number
}

export type SafeUnpackResult = {
  ok: boolean
  entries: SafeUnpackEntry[]
  list: ZipEntry[]
  bad: BadEntry[]
  total: number
  listTruncated?: boolean
  overLimit?: string
  error?: string
  timedOut?: boolean
}

export type ZipCountPeek = {
  files: number
  total: number
  exact: boolean
  overLimit?: string
}

type WireHeader = {
  ok: boolean
  entries: { path: string; size: number }[]
  list: ZipEntry[]
  bad: BadEntry[]
  total: number
  listTruncated?: boolean
  overLimit?: string
  error?: string
}

const MAX_CONCURRENT = 2
const DEFAULT_TIMEOUT_MS = 20_000
const DEFAULT_MAX_RSS_BYTES = 500 * 1024 * 1024
const MEM_POLL_MS = 20
const DEFAULT_MAX_FILES = 200
const DEFAULT_MAX_ENTRY_BYTES = 20 * 1024 * 1024
const DEFAULT_MAX_TOTAL_BYTES = 20 * 1024 * 1024
const MAX_INSPECT_ENTRIES = 2_000
const MAX_FILE_BYTES = 64 * 1024 * 1024
const MAX_HEADER_BYTES = 2 * 1024 * 1024
const MAX_STDOUT_BYTES = 24 * 1024 * 1024
const MAX_STDERR_BYTES = 64 * 1024

const SIG_EOCD = 0x06054b50
const SIG_ZIP64_LOCATOR = 0x07064b50
const SIG_ZIP64_EOCD = 0x06064b50
const SIG_CD = 0x02014b50
const MAX_PEEK_TAIL_BYTES = 65_535 + 22
const MAX_PEEK_CD_BYTES = 512 * 1024
const MAX_PEEK_HEADERS = MAX_INSPECT_ENTRIES

/**
 * Cheap, bounded look at the end of a zip (EOCD + bounded central-directory header walk)
 * that never decompresses anything and is never trusted to allow unsafe unpacking.
 * Returns undefined for malformed or non-zip data so the isolated worker can handle it.
 */
export function peekZipFileCount(bytes: Uint8Array, maxFiles = DEFAULT_MAX_FILES): ZipCountPeek | undefined {
  if (bytes.length < 22) return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const minPos = Math.max(0, bytes.length - MAX_PEEK_TAIL_BYTES)
  let eocdPos = -1
  for (let i = bytes.length - 22; i >= minPos; i--) {
    if (view.getUint32(i, true) === SIG_EOCD) {
      const commentLen = view.getUint16(i + 20, true)
      if (i + 22 + commentLen === bytes.length) {
        eocdPos = i
        break
      }
    }
  }
  if (eocdPos < 0) return undefined

  const diskNum = view.getUint16(eocdPos + 4, true)
  const cdDisk = view.getUint16(eocdPos + 6, true)
  let totalEntries = view.getUint16(eocdPos + 10, true)
  let cdSize = view.getUint32(eocdPos + 12, true)
  let cdOffset = view.getUint32(eocdPos + 16, true)
  const needsZip64 =
    diskNum === 0xffff || cdDisk === 0xffff || totalEntries === 0xffff
    || cdSize === 0xffffffff || cdOffset === 0xffffffff

  let usedZip64 = false
  if (eocdPos >= 20 && view.getUint32(eocdPos - 20, true) === SIG_ZIP64_LOCATOR) {
    const loc = eocdPos - 20
    const z64Disk = view.getUint32(loc + 4, true)
    const z64OffBig = view.getBigUint64(loc + 8, true)
    const totalDisks = view.getUint32(loc + 16, true)
    if (z64Disk !== 0 || totalDisks > 1 || z64OffBig > BigInt(Number.MAX_SAFE_INTEGER)) return undefined
    const z64Off = Number(z64OffBig)
    if (z64Off + 56 <= bytes.length && view.getUint32(z64Off, true) === SIG_ZIP64_EOCD) {
      const totBig = view.getBigUint64(z64Off + 32, true)
      const szBig = view.getBigUint64(z64Off + 40, true)
      const offBig = view.getBigUint64(z64Off + 48, true)
      if (
        totBig > BigInt(Number.MAX_SAFE_INTEGER)
        || szBig > BigInt(Number.MAX_SAFE_INTEGER)
        || offBig > BigInt(Number.MAX_SAFE_INTEGER)
      ) {
        return undefined
      }
      totalEntries = Number(totBig)
      cdSize = Number(szBig)
      cdOffset = Number(offBig)
      usedZip64 = true
    } else if (needsZip64) {
      return undefined
    }
  }
  if (!usedZip64 && (diskNum !== 0 || cdDisk !== 0)) return undefined

  if (cdSize === 0 && totalEntries === 0) {
    return { files: 0, total: 0, exact: true }
  }
  if (cdOffset > bytes.length || cdOffset + cdSize > bytes.length) return undefined

  const end = cdOffset + cdSize
  const scanEnd = Math.min(end, cdOffset + MAX_PEEK_CD_BYTES)
  let pos = cdOffset
  let scanned = 0
  let files = 0

  while (pos + 46 <= scanEnd && scanned < MAX_PEEK_HEADERS) {
    if (view.getUint32(pos, true) !== SIG_CD) return undefined
    const versionMadeBy = view.getUint16(pos + 4, true)
    const nameLen = view.getUint16(pos + 28, true)
    const extraLen = view.getUint16(pos + 30, true)
    const commentLen = view.getUint16(pos + 32, true)
    const extAttr = view.getUint32(pos + 38, true)
    const next = pos + 46 + nameLen + extraLen + commentLen
    if (next > end) return undefined

    const endsWithSlash = nameLen > 0 && bytes[pos + 46 + nameLen - 1] === 0x2f
    const hostOs = versionMadeBy >> 8
    const unixType = (extAttr >>> 16) & 0o170000
    const isDir =
      endsWithSlash
      || ((hostOs === 3 || hostOs === 19) && unixType === 0o040000)
      || (hostOs === 0 && (extAttr & 0x10) !== 0)

    scanned++
    if (!isDir) files++
    pos = next
  }

  const exact = pos === end
  const total = exact ? scanned : Math.max(scanned, totalEntries)
  if (files > maxFiles) {
    const overLimit = exact
      ? `Not unpacked: zip has ${files.toLocaleString("en-US")} files (limit is ${maxFiles} files); only the list is shown.`
      : `Not unpacked: zip has over ${maxFiles.toLocaleString("en-US")} files (limit is ${maxFiles} files); only the list is shown.`
    return { files, total, exact, overLimit }
  }
  if (!exact && scanned >= MAX_PEEK_HEADERS) {
    const overLimit = `Not unpacked: zip has ${total.toLocaleString("en-US")} entries (limit is ${maxFiles} files); only the list is shown.`
    return { files, total, exact: false, overLimit }
  }
  return { files, total, exact }
}

// ---------------------------------------------------------------------------
// Parent-side concurrency pool, clean environment, and /proc/<pid>/statm RSS
// ---------------------------------------------------------------------------

let activeWorkers = 0
let spawnedWorkers = 0
const waitQueue: (() => void)[] = []

/** Total number of unpack worker child processes started in this parent process. */
export function unpackWorkerCount(): number {
  return spawnedWorkers
}

function acquireSlot(): Promise<void> {
  if (activeWorkers < MAX_CONCURRENT) {
    activeWorkers++
    return Promise.resolve()
  }
  return new Promise(res => {
    waitQueue.push(() => {
      activeWorkers++
      res()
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

function fail(error: string, timedOut?: boolean): SafeUnpackResult {
  return { ok: false, entries: [], list: [], bad: [], total: 0, error, ...(timedOut ? { timedOut: true } : {}) }
}

function parseWire(buf: Uint8Array): SafeUnpackResult {
  if (buf.length < 4) return fail("Unpack worker returned an empty result.")
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const headerLen = view.getUint32(0, false)
  if (headerLen === 0 || headerLen > MAX_HEADER_BYTES || 4 + headerLen > buf.length) {
    return fail("Unpack worker returned an invalid header.")
  }
  let header: WireHeader
  try {
    header = JSON.parse(new TextDecoder("utf-8").decode(buf.subarray(4, 4 + headerLen))) as WireHeader
  } catch {
    return fail("Unpack worker returned unreadable metadata.")
  }
  if (!header || typeof header !== "object" || !Array.isArray(header.entries) || !Array.isArray(header.list) || !Array.isArray(header.bad)) {
    return fail("Unpack worker returned a malformed result.")
  }
  const entries: SafeUnpackEntry[] = []
  let pos = 4 + headerLen
  for (const meta of header.entries) {
    if (typeof meta.path !== "string" || typeof meta.size !== "number" || meta.size < 0 || pos + meta.size > buf.length) {
      return fail("Unpack worker returned truncated entry data.")
    }
    entries.push({
      path: meta.path,
      size: meta.size,
      bytes: buf.subarray(pos, pos + meta.size),
    })
    pos += meta.size
  }
  if (pos !== buf.length) {
    return fail("Unpack worker returned trailing bytes.")
  }
  return {
    ok: Boolean(header.ok),
    entries,
    list: header.list,
    bad: header.bad,
    total: typeof header.total === "number" ? header.total : header.list.length,
    ...(header.listTruncated ? { listTruncated: true } : {}),
    ...(header.overLimit ? { overLimit: header.overLimit } : {}),
    ...(header.error ? { error: header.error } : {}),
  }
}

async function unpackOnce(
  absFile: string,
  maxFiles: number,
  maxEntryBytes: number,
  maxTotalBytes: number,
  timeoutMs: number,
  maxRssBytes: number,
): Promise<SafeUnpackResult> {
  const workerCwd = parse(import.meta.filename).root || dirname(import.meta.dir)

  await acquireSlot()
  try {
    let proc: ReturnType<typeof Bun.spawn>
    try {
      proc = Bun.spawn(
        [process.execPath, "--no-install", "--no-env-file", import.meta.filename, "--worker"],
        {
          cwd: workerCwd,
          stdin: new TextEncoder().encode(JSON.stringify({ file: absFile, maxFiles, maxEntryBytes, maxTotalBytes })),
          stdout: "pipe",
          stderr: "pipe",
          env: buildChildEnv(),
        },
      )
      spawnedWorkers++
    } catch {
      return fail("Could not start the zip unpacker process.")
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
      const maxOut = Math.min(MAX_STDOUT_BYTES, maxTotalBytes + MAX_HEADER_BYTES + 1024 * 1024)

      const [outRes, , exitCode] = await Promise.all([
        readStreamBounded(stdoutStream, maxOut, () => killHard("output")),
        readStreamBounded(stderrStream, MAX_STDERR_BYTES),
        proc.exited,
      ])

      if (killReason === "timeout") {
        return fail("Unpacking this zip took too long and was stopped.", true)
      }
      if (killReason === "memory") {
        return fail("Unpacking this zip used too much memory and was stopped.")
      }
      if (killReason === "output" || outRes.overflow) {
        return fail("Unpacking this zip exceeded the output size limit and was stopped.")
      }
      if (exitCode !== 0 || outRes.data.length === 0) {
        return fail("This zip could not be unpacked because the worker stopped unexpectedly.")
      }
      return parseWire(outRes.data)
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

/**
 * Unpacks a zip file inside an isolated child process with clean env, concurrency cap,
 * wall-clock timeout, and RSS memory limit. Retries once only if killed for time. Never throws.
 */
export async function unpackSafe(file: string, opts?: SafeUnpackOptions): Promise<SafeUnpackResult> {
  const maxFiles = opts?.maxFiles ?? DEFAULT_MAX_FILES
  const maxEntryBytes = opts?.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES
  const maxTotalBytes = opts?.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxRssBytes = opts?.maxRssBytes ?? DEFAULT_MAX_RSS_BYTES
  const absFile = resolve(file)

  const first = await unpackOnce(absFile, maxFiles, maxEntryBytes, maxTotalBytes, timeoutMs, maxRssBytes)
  if (!first.timedOut) return first
  return unpackOnce(absFile, maxFiles, maxEntryBytes, maxTotalBytes, timeoutMs, maxRssBytes)
}

// ---------------------------------------------------------------------------
// Child worker implementation
// ---------------------------------------------------------------------------

function formatMb(bytes: number): string {
  const mb = bytes / (1024 * 1024)
  return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(1)} MB`
}

function encodeWire(header: WireHeader, payloads: Uint8Array[]): Uint8Array {
  // Trim list/bad if the JSON header itself would exceed MAX_HEADER_BYTES
  let headerBytes = new TextEncoder().encode(JSON.stringify(header))
  while (headerBytes.byteLength > MAX_HEADER_BYTES && (header.list.length > 1 || header.bad.length > 1)) {
    if (header.list.length > 1) {
      header.list = header.list.slice(0, Math.floor(header.list.length / 2))
      header.listTruncated = true
    }
    if (header.bad.length > 20) {
      header.bad = header.bad.slice(0, Math.floor(header.bad.length / 2))
    }
    headerBytes = new TextEncoder().encode(JSON.stringify(header))
  }
  let payloadLen = 0
  for (const p of payloads) payloadLen += p.byteLength
  const out = new Uint8Array(4 + headerBytes.byteLength + payloadLen)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, headerBytes.byteLength, false)
  out.set(headerBytes, 4)
  let pos = 4 + headerBytes.byteLength
  for (const p of payloads) {
    out.set(p, pos)
    pos += p.byteLength
  }
  return out
}

function unpackInWorker(
  file: string,
  maxFiles: number,
  maxEntryBytes: number,
  maxTotalBytes: number,
): { header: WireHeader; payloads: Uint8Array[] } {
  let st: ReturnType<typeof statSync>
  try {
    st = statSync(file)
  } catch {
    return { header: { ok: false, entries: [], list: [], bad: [], total: 0, error: "This zip file could not be opened on disk." }, payloads: [] }
  }
  if (!st.isFile()) {
    return { header: { ok: false, entries: [], list: [], bad: [], total: 0, error: "This path is not a regular file." }, payloads: [] }
  }
  if (st.size > MAX_FILE_BYTES) {
    return { header: { ok: false, entries: [], list: [], bad: [], total: 0, error: "This zip file is too large to unpack." }, payloads: [] }
  }

  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(readFileSync(file))
  } catch {
    return { header: { ok: false, entries: [], list: [], bad: [], total: 0, error: "This zip file could not be read from disk." }, payloads: [] }
  }

  let info: ReturnType<typeof inspectZip>
  try {
    info = inspectZip(bytes, MAX_INSPECT_ENTRIES)
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Invalid zip archive."
    return { header: { ok: false, entries: [], list: [], bad: [], total: 0, error: msg }, payloads: [] }
  }

  if (info.truncated) {
    const bad: BadEntry[] = info.entries
      .filter(e => e.bad)
      .map(e => ({ path: e.path, size: e.size, reason: e.bad! }))
    return {
      header: {
        ok: true,
        entries: [],
        list: info.entries,
        bad,
        total: info.total,
        listTruncated: true,
        overLimit: `Not unpacked: zip has ${info.total.toLocaleString("en-US")} entries (limit is ${maxFiles} files); only the list is shown.`,
      },
      payloads: [],
    }
  }

  const peek = peekZipFileCount(bytes, maxFiles)
  if (peek?.overLimit) {
    const bad: BadEntry[] = info.entries
      .filter(e => e.bad)
      .map(e => ({ path: e.path, size: e.size, reason: e.bad! }))
    return {
      header: {
        ok: true,
        entries: [],
        list: info.entries,
        bad,
        total: info.total,
        overLimit: peek.overLimit,
      },
      payloads: [],
    }
  }

  let unpacked: ReturnType<typeof unpackZip>
  try {
    unpacked = unpackZip(bytes, {
      maxEntries: MAX_INSPECT_ENTRIES,
      maxEntryBytes,
      maxTotalBytes,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Invalid zip archive."
    return { header: { ok: false, entries: [], list: info.entries, bad: [], total: info.total, error: msg }, payloads: [] }
  }

  const badByPath = new Map<string, string>()
  for (const b of unpacked.bad) {
    if (!badByPath.has(b.path)) badByPath.set(b.path, b.reason)
  }
  const list: ZipEntry[] = info.entries.map(e => {
    const bad = e.bad ?? badByPath.get(e.path)
    return bad ? { path: e.path, size: e.size, bad } : { path: e.path, size: e.size }
  })

  let realBytes = 0
  for (const e of unpacked.entries) realBytes += e.bytes.byteLength

  const sizeOver = realBytes > maxTotalBytes
    || Boolean(unpacked.truncated && /size limit/i.test(unpacked.truncated))
    || unpacked.bad.some(b => /unpacked size limit/i.test(b.reason))

  if (sizeOver) {
    return {
      header: {
        ok: true,
        entries: [],
        list,
        bad: unpacked.bad,
        total: info.total,
        overLimit: `Not unpacked: zip exceeds the ${formatMb(maxTotalBytes)} unpacked size limit; only the list is shown.`,
      },
      payloads: [],
    }
  }

  if (unpacked.entries.length > maxFiles) {
    return {
      header: {
        ok: true,
        entries: [],
        list,
        bad: unpacked.bad,
        total: info.total,
        overLimit: `Not unpacked: zip has ${unpacked.entries.length.toLocaleString("en-US")} files (limit is ${maxFiles} files); only the list is shown.`,
      },
      payloads: [],
    }
  }

  return {
    header: {
      ok: true,
      entries: unpacked.entries.map(e => ({ path: e.path, size: e.bytes.byteLength })),
      list,
      bad: unpacked.bad,
      total: info.total,
    },
    payloads: unpacked.entries.map(e => e.bytes),
  }
}

async function runWorker(): Promise<void> {
  let req: { file?: string; maxFiles?: number; maxEntryBytes?: number; maxTotalBytes?: number } = {}
  try {
    const raw = await new Response(Bun.stdin.stream()).text()
    req = JSON.parse(raw) as typeof req
  } catch {
    await Bun.write(Bun.stdout, encodeWire({ ok: false, entries: [], list: [], bad: [], total: 0, error: "Invalid unpack request." }, []))
    return
  }
  try {
    const res = unpackInWorker(
      req.file ?? "",
      req.maxFiles ?? DEFAULT_MAX_FILES,
      req.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES,
      req.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES,
    )
    await Bun.write(Bun.stdout, encodeWire(res.header, res.payloads))
  } catch {
    await Bun.write(Bun.stdout, encodeWire({ ok: false, entries: [], list: [], bad: [], total: 0, error: "This zip could not be unpacked." }, []))
  }
}

if (import.meta.main && process.argv[2] === "--worker") {
  await runWorker()
}
