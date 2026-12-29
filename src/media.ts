/** Files people send: kept at TerraScale Files, or in a folder without it. */
import { mkdirSync } from "node:fs"
import { copyFile, link, open, rename, rm, stat } from "node:fs/promises"
import { kindOfFile } from "./file-kind.ts"
import { ATTACHMENT_MAX_BYTES, MOST } from "./limits.ts"
import { MediaUnavailable, mediaBucketRead, mediaFilesRead } from "./media-read.ts"
import { get, home, lookupMedia, newId, remove, save, terrascale } from "./store.ts"
import type { Media } from "./types.ts"
import { deferVoiceSTT, type VoiceMedia } from "./voice-intent.ts"
import { recordingWords } from "./voice-results.ts"
import { decodeWav } from "./wav.ts"

export { MOST }
const dir = `${home}/media`
mkdirSync(dir, { recursive: true, mode: 0o700 })
// TerraScale takes no "-" in the name of a bucket.
const BUCKET = "ichor_media"

/** What a file is, by its first bytes. What a sender calls it only says whether a container holds sound or pictures.
 *  Nothing comes back for what Ichor does not take, such as HTML and SVG. */
export function sniff(b: Uint8Array, said = ""): string | undefined {
  const has = (at: number, text: string) => Buffer.from(b.subarray(at, at + text.length)).toString("latin1") === text
  const sound = (kind: string) => `${said.startsWith("audio/") ? "audio" : "video"}/${kind}`
  if (has(0, "\x89PNG\r\n\x1a\n")) return "image/png"
  if (has(0, "\xff\xd8\xff")) return "image/jpeg"
  if (has(0, "GIF87a") || has(0, "GIF89a")) return "image/gif"
  if (has(0, "RIFF") && has(8, "WEBP")) return "image/webp"
  if (has(0, "RIFF") && has(8, "WAVE")) return "audio/wav"
  if (has(4, "ftyp")) {
    if (has(8, "avif")) return "image/avif"
    if (has(8, "heic") || has(8, "heix") || has(8, "mif1")) return "image/heic"
    if (has(8, "M4A ")) return "audio/mp4"
    return has(8, "qt  ") ? "video/quicktime" : sound("mp4")
  }
  if (has(0, "\x1a\x45\xdf\xa3")) return sound("webm")
  if (has(0, "OggS")) return said.startsWith("video/") ? "video/ogg" : "audio/ogg"
  if (has(0, "fLaC")) return "audio/flac"
  if (has(0, "ID3") || (b[0] === 0xff && [0xfb, 0xf3, 0xf2].includes(b[1]!))) return "audio/mpeg"
  if (b[0] === 0xff && (b[1] === 0xf1 || b[1] === 0xf9)) return "audio/aac"
  if (has(0, "%PDF-")) return "application/pdf"
  if (b.some(c => c < 32 && c !== 9 && c !== 10 && c !== 12 && c !== 13 && c !== 27)) return
  let text: string
  // `stream` forgives a letter that the end of the part cuts in two.
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(b, { stream: true }) } catch { return }
  return /^\s*(<!--[\s\S]*?-->\s*)*<(!doctype|html|head|body|script|svg|\?xml)/i.test(text) ? undefined : "text/plain"
}
const shown = /^(image\/(png|jpeg|gif|webp|avif|heic)|audio\/(wav|mp4|webm|ogg|flac|mpeg|aac)|video\/(mp4|webm|ogg|quicktime)|text\/plain)$/

export class TooBig extends Error { constructor(limit = MOST) { super(`A file may be at most ${limit / 1048576} MB.`) } }

let made: Promise<void> | undefined
function bucket() {
  made ??= terrascale!.files().createBucket(BUCKET, mediaBucketRead).then(r => {
    if (!r.ok && r.error.status !== 409) throw new MediaUnavailable()
  }).catch(e => { made = undefined; throw e instanceof MediaUnavailable ? e : new MediaUnavailable() })
  return made.then(() => terrascale!.files().bucket(BUCKET))
}

const MAX_PEAKS = 64
const MAX_SECONDS = 86_400

/** Computes duration in seconds and up to 64 integer waveform peaks (0..100) from WAV bytes. */
export function wavMetrics(bytes: Uint8Array): { seconds: number; peaks: number[] } | undefined {
  try {
    const { samples, sampleRate } = decodeWav(bytes)
    if (!samples.length || sampleRate <= 0) return undefined
    const seconds = Math.round((samples.length / sampleRate) * 100) / 100
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_SECONDS) return undefined
    const bars = Math.min(MAX_PEAKS, samples.length)
    const peaks: number[] = []
    for (let b = 0; b < bars; b++) {
      const from = Math.floor((b * samples.length) / bars)
      const to = Math.max(from + 1, Math.floor(((b + 1) * samples.length) / bars))
      let peak = 0
      for (let i = from; i < to; i++) {
        const v = Math.abs(samples[i]!)
        if (v > peak) peak = v
      }
      peaks.push(Math.max(0, Math.min(100, Math.round(peak * 100))))
    }
    return { seconds, peaks }
  } catch {
    return undefined
  }
}

/** Parses optional checked `seconds` and comma-separated `peaks` (at most 64 integers 0..100) query values. */
export function parseAudioQuery(q: URLSearchParams): { seconds?: number; peaks?: number[] } {
  const out: { seconds?: number; peaks?: number[] } = {}
  const rawSec = q.get("seconds")
  if (rawSec !== null && /^\d{1,5}(?:\.\d{1,3})?$/.test(rawSec.trim())) {
    const n = Number(rawSec.trim())
    if (Number.isFinite(n) && n > 0 && n <= MAX_SECONDS) out.seconds = Math.round(n * 100) / 100
  }
  const rawPeaks = q.get("peaks")
  if (rawPeaks !== null && rawPeaks.trim()) {
    const parts = rawPeaks.trim().split(",")
    if (parts.length >= 1 && parts.length <= MAX_PEAKS) {
      const parsed: number[] = []
      let ok = true
      for (const p of parts) {
        const s = p.trim()
        if (!/^\d{1,3}(?:\.\d+)?$/.test(s)) { ok = false; break }
        const n = Number(s)
        if (!Number.isFinite(n) || n < 0 || n > 100) { ok = false; break }
        parsed.push(Math.round(n))
      }
      if (ok) out.peaks = parsed
    }
  }
  return out
}

type Meta = { name: string; by: string; project?: string; seconds?: number; peaks?: number[]; voiceDone?: boolean; voiceMode?: string | null; take?: string; of?: string }

async function store(id: string, part: string, size: number, said: string, x: Meta): Promise<VoiceMedia> {
  if (!size) throw new Error("That file is empty.")
  const name = x.name.replace(/^.*[/\\]/, "").replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 200).toWellFormed() || "file"
  const file = Bun.file(part)
  const head = await file.slice(0, 4096).bytes()
  const sniffed = sniff(head, said)
  const detected = await kindOfFile(
    head,
    name,
    sniffed ?? said,
    (start, length) => file.slice(start, Math.min(size, start + length)).bytes(),
    size,
  )
  const type = detected.type
  let wav: Uint8Array | undefined
  let seconds: number | undefined
  let peaks: number[] | undefined
  if (type === "audio/wav" && size <= MOST) {
    const bytes = await file.bytes()
    if (x.voiceDone && x.take) wav = bytes
    const metrics = wavMetrics(bytes)
    if (metrics) { seconds = metrics.seconds; peaks = metrics.peaks }
  }
  if (type.startsWith("audio/")) {
    if (seconds === undefined && x.seconds !== undefined) seconds = x.seconds
    if (peaks === undefined && x.peaks !== undefined) peaks = x.peaks
  }
  if (terrascale) {
    const put = await (await bucket()).put(id, file, { contentType: type })
    if (!put.ok) { console.error("TerraScale Files took no file:", put.error.code); throw new Error("The file could not be stored. Try again.") }
  } else await rename(part, `${dir}/${id}`)
  // Decide after the transfer, before consulting a take cache or publishing the document.
  const audio = type.startsWith("audio/")
  const skipVoiceSTT = audio && (x.voiceMode === "audio" ||
    (x.voiceMode !== "later" && deferVoiceSTT(x.project ? get("project", x.project) : undefined)))
  const words = !skipVoiceSTT && wav && x.take ? recordingWords(x.by, x.project, x.take, wav) : undefined
  return save("media", {
    id, name, type, size, by: x.by, at: Date.now(), project: x.project,
    kind: detected.kind,
    ...(detected.odd !== undefined && { odd: detected.odd }),
    ...(detected.macros && { macros: true }),
    ...(words && { words }),
    ...(audio && (x.voiceDone || x.voiceMode === "audio") && { voice: true }),
    ...(skipVoiceSTT && { skipVoiceSTT }),
    ...(seconds !== undefined && { seconds }),
    ...(peaks !== undefined && { peaks }),
    ...(x.of && { of: x.of }),
  }) as Media
}

/** Only for a closed, locked upload. Keep the resumable path until its receipt is saved. */
export async function finishAttachment(id: string, path: string, expected: number, said: string, x: Meta): Promise<VoiceMedia> {
  const { size } = await stat(path)
  if (size > ATTACHMENT_MAX_BYTES) throw new TooBig(ATTACHMENT_MAX_BYTES)
  if (size !== expected || !/^\w+$/.test(id)) throw new Error("The upload is incomplete.")
  const existing = get("media", id)
  if (existing) {
    if (existing.by !== x.by || existing.project !== x.project || existing.size !== size) throw new Error("Invalid upload.")
    return existing
  }
  if (terrascale) return store(id, path, size, said, x)
  // Stage a second name on the same filesystem for store's atomic rename.
  const stage = `${dir}/${newId()}.part`
  try {
    try {
      await link(path, stage)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e
      await copyFile(path, stage)
    }
    return await store(id, stage, size, said, x)
  } finally { await rm(stage, { force: true }) }
}

/** Takes the body of a request. It goes to a file first, so the size holds and the type is known before anything keeps it. */
export async function upload(r: Request, x: Meta): Promise<VoiceMedia> {
  if (Number(r.headers.get("content-length") ?? 0) > MOST) throw new TooBig()
  const id = newId(), part = `${dir}/${id}.part`
  let size = 0
  try {
    const file = await open(part, "w", 0o600)
    try {
      if (r.body) for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
        if ((size += chunk.byteLength) > MOST) throw new TooBig()
        await file.write(chunk)
      }
    } finally { await file.close() }
    return await store(id, part, size, r.headers.get("content-type") ?? "", x)
  } finally { await rm(part, { force: true }) }
}

/** Keeps bytes that Ichor already has, with the same checks and storage as an upload. */
export async function keep(data: Uint8Array, x: Meta & { type?: string }): Promise<Media> {
  if (data.byteLength > MOST) throw new TooBig()
  const id = newId(), part = `${dir}/${id}.part`
  try {
    const file = await open(part, "w", 0o600)
    try {
      for (let at = 0; at < data.byteLength;) at += (await file.write(data, at)).bytesWritten
    } finally { await file.close() }
    return await store(id, part, data.byteLength, x.type ?? "", x)
  } finally { await rm(part, { force: true }) }
}

const unavailable = (e: unknown): never => { throw e instanceof MediaUnavailable ? e : new MediaUnavailable() }

/** The bytes from `start` to `end`, both included. */
async function bytes(m: Media, range?: { start: number; end: number }): Promise<BodyInit | undefined> {
  // The id may come from the shared documents: it must never lead out of the folder.
  if (!/^\w+$/.test(m.id)) return
  if (terrascale) {
    const b = await bucket().catch(unavailable)
    const r = await b.get(m.id, { ...mediaFilesRead, ...(range && { range }) }).catch(unavailable)
    if (r.ok) return r.data.body ?? undefined
    if (r.error.status !== 404) throw new MediaUnavailable()
    // What was stored before there was TerraScale is still in the folder.
  }
  const file = Bun.file(`${dir}/${m.id}`)
  if (await file.exists()) return range ? file.slice(range.start, range.end + 1) : file
}

/** Answers a download. It is sent so that a browser never runs anything in it. */
export async function serve(m: Media, asked: string | null, download = false): Promise<Response> {
  const part = asked?.match(/^bytes=(\d*)-(\d*)$/)
  let range: { start: number; end: number } | undefined
  if (part && (part[1] || part[2])) {
    const start = part[1] ? Number(part[1]) : Math.max(0, m.size - Number(part[2]))
    const end = part[1] && part[2] ? Math.min(Number(part[2]), m.size - 1) : m.size - 1
    if (start > end || start >= m.size) return new Response(null, { status: 416, headers: { "content-range": `bytes */${m.size}` } })
    range = { start, end }
  }
  const body = await bytes(m, range)
  if (body === undefined) return new Response("This file is gone.", { status: 404 })
  const safeType = shown.test(m.type)
  const inline = safeType && !download
  const name = encodeURIComponent(m.name.toWellFormed()).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16)}`)
  return new Response(body, {
    status: range ? 206 : 200,
    headers: {
      "content-type": safeType ? (m.type === "text/plain" ? "text/plain; charset=utf-8" : m.type) : m.type === "application/pdf" ? m.type : "application/octet-stream",
      // A sandboxed PDF does not open in a browser, so it is saved instead.
      "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${name}`,
      "content-security-policy": "default-src 'none'; img-src 'self'; media-src 'self'; sandbox",
      "x-content-type-options": "nosniff", "accept-ranges": "bytes", "cache-control": "private, max-age=31536000, immutable",
      ...(range && { "content-range": `bytes ${range.start}-${range.end}/${m.size}` }),
    },
  })
}

/** A stored file with its bytes, for what Ichor passes on to agents. */
export async function read(id: string): Promise<{ doc: Media; bytes: Uint8Array } | undefined> {
  const found = await lookupMedia(id)
  if (found.status === "unavailable") throw new MediaUnavailable()
  if (found.status !== "found") return
  const doc = found.doc
  if (doc.size > MOST) return
  const body = await bytes(doc)
  if (body === undefined) return
  try {
    return { doc, bytes: new Uint8Array(await new Response(body).arrayBuffer()) }
  } catch {
    throw new MediaUnavailable()
  }
}
/** Removes a stored media document and its bytes. */
export async function drop(id: string): Promise<void> {
  if (!/^\w+$/.test(id)) return
  remove("media", id)
  if (terrascale) await (await bucket()).delete(id).catch(() => {})
  await rm(`${dir}/${id}`, { force: true })
}
