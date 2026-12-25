/** Files people send: kept at TerraScale Files, or in a folder without it. And turning speech into text. */
import { mkdirSync } from "node:fs"
import { open, rename, rm } from "node:fs/promises"
import { MOST } from "./limits.ts"
import { get, home, newId, remove, save, secret, terrascale } from "./store.ts"
import type { Media } from "./types.ts"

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

export class TooBig extends Error { override message = "A file may be at most 50 MB." }

let made: Promise<void> | undefined
function bucket() {
  made ??= terrascale!.files().createBucket(BUCKET).then(r => {
    if (!r.ok && r.error.status !== 409) throw new Error(`TerraScale Files does not give a bucket: ${r.error.code}`)
  }).catch(e => { made = undefined; throw e })
  return made.then(() => terrascale!.files().bucket(BUCKET))
}

type Meta = { name: string; by: string; project?: string; room?: string; of?: string }

async function store(id: string, part: string, size: number, said: string, x: Meta): Promise<Media> {
  if (!size) throw new Error("That file is empty.")
  const type = sniff(await Bun.file(part).slice(0, 4096).bytes(), said)
  if (!type) throw new Error("Ichor takes pictures, sound, video, plain text and PDF files.")
  if (terrascale) {
    const put = await (await bucket()).put(id, Bun.file(part), { contentType: type })
    if (!put.ok) { console.error("TerraScale Files took no file:", put.error.code); throw new Error("The file could not be stored. Try again.") }
  } else await rename(part, `${dir}/${id}`)
  const name = x.name.replace(/^.*[/\\]/, "").replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 200).toWellFormed() || "file"
  return save("media", { id, name, type, size, by: x.by, at: Date.now(), project: x.project, room: x.room, ...(x.of && { of: x.of }) }) as Media
}

/** Takes the body of a request. It goes to a file first, so the size holds and the type is known before anything keeps it. */
export async function upload(r: Request, x: Meta): Promise<Media> {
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

/** The bytes from `start` to `end`, both included. */
async function bytes(m: Media, range?: { start: number; end: number }): Promise<BodyInit | undefined> {
  // The id may come from the shared documents: it must never lead out of the folder.
  if (!/^\w+$/.test(m.id)) return
  if (terrascale) {
    const r = await (await bucket()).get(m.id, range ? { range } : {})
    if (r.ok) return r.data.body ?? undefined
    if (r.error.status !== 404) throw new Error("TerraScale Files does not answer.")
    // What was stored before there was TerraScale is still in the folder.
  }
  const file = Bun.file(`${dir}/${m.id}`)
  if (await file.exists()) return range ? file.slice(range.start, range.end + 1) : file
}

/** Answers a download. It is sent so that a browser never runs anything in it. */
export async function serve(m: Media, asked: string | null): Promise<Response> {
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
  const inline = shown.test(m.type)
  const name = encodeURIComponent(m.name.toWellFormed()).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16)}`)
  return new Response(body, {
    status: range ? 206 : 200,
    headers: {
      "content-type": inline ? (m.type === "text/plain" ? "text/plain; charset=utf-8" : m.type) : m.type === "application/pdf" ? m.type : "application/octet-stream",
      // A sandboxed PDF does not open in a browser, so it is saved instead.
      "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${name}`,
      "content-security-policy": "default-src 'none'; img-src 'self'; media-src 'self'; sandbox",
      "x-content-type-options": "nosniff", "accept-ranges": "bytes", "cache-control": "private, max-age=3600",
      ...(range && { "content-range": `bytes ${range.start}-${range.end}/${m.size}` }),
    },
  })
}

/** A stored file with its bytes, for what Ichor passes on to agents. */
export async function read(id: string): Promise<{ doc: Media; bytes: Uint8Array } | undefined> {
  const doc = get("media", id)
  const body = doc && await bytes(doc)
  return body === undefined ? undefined : { doc: doc!, bytes: new Uint8Array(await new Response(body).arrayBuffer()) }
}

/** Removes a stored media document and its bytes. */
export async function drop(id: string): Promise<void> {
  if (!/^\w+$/.test(id)) return
  remove("media", id)
  if (terrascale) await (await bucket()).delete(id).catch(() => {})
  await rm(`${dir}/${id}`, { force: true })
}

// --- Voice ---

function speaking(): { url: string; token?: string; model?: string } | undefined {
  try {
    const x = JSON.parse(secret("SPEECH") ?? "")
    if (typeof x.url === "string" && /^https?:\/\//.test(x.url)) return x
  } catch {}
}
export const speech = () => !!speaking()

/** The words of audio or video bytes, through an OpenAI-style speech service. */
export async function transcribeBytes(bytes: Uint8Array, name: string, type: string, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<string> {
  const s = speaking()
  if (!s) throw new Error("No speech service is set up, so the recording stays as sound.")
  if (!/^(audio|video)\//.test(type)) throw new Error("That is no recording.")
  const form = new FormData()
  form.set("model", s.model || "whisper-1")
  form.set("response_format", "json")
  form.set("file", new File([bytes as BlobPart], name, { type }))
  const timeout = AbortSignal.timeout(opts?.timeoutMs ?? 60_000)
  const signal = opts?.signal ? AbortSignal.any([timeout, opts.signal]) : timeout
  for (let n = 0; ; n++) {
    const r = await fetch(`${s.url.replace(/\/+$/, "")}/audio/transcriptions`, {
      method: "POST", body: form, redirect: "error", signal,
      headers: s.token ? { authorization: `Bearer ${s.token}` } : {},
    }).catch(e => {
      if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) throw new Error("The speech service took too long.")
      throw new Error("The speech service could not be reached.")
    })
    if (r.status === 429 && n < 3) { await Bun.sleep(Math.min(15, Math.max(1, Number(r.headers.get("retry-after")) || 1)) * 1000); continue }
    if (!r.ok) throw new Error(r.status === 401 || r.status === 403 ? "The speech service rejected the key." : `The speech service failed with status ${r.status}.`)
    const text = (await r.json().catch(() => ({})) as { text?: unknown }).text
    if (typeof text !== "string") throw new Error("The speech service answered without text.")
    return text.trim().slice(0, 20_000)
  }
}

/** The words of a recording, through an OpenAI-style speech service. */
export async function transcribe(id: string): Promise<string> {
  if (!speaking()) throw new Error("No speech service is set up, so the recording stays as sound.")
  const got = await read(id)
  if (!got || !/^(audio|video)\//.test(got.doc.type)) throw new Error("That is no recording.")
  return transcribeBytes(got.bytes, got.doc.name, got.doc.type)
}
