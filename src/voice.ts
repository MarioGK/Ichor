/** Dictation on the server: the word list of the owner, the pieces of speech and their finished text, and recordings whose text
 *  comes later because the speech service was away or used up. Nothing of it is in `main.ts` but its addresses. */
import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { belongs, NOT_HERE } from "./access.ts"
import { session, tooMany, type Me } from "./auth.ts"
import { defaults } from "./elastic.ts"
import { wish } from "./god.ts"
import { processingLimit, tooLarge } from "./processing-limit.ts"
import { hide, looksSecret } from "./secret.ts"
import { makeRight, MEDIA_PIECE_MAX, PROXY_MAX_BYTES, transcribe, transcribeMediaPiece, transcribePiece, vocabulary, VOICE_PIECE_MAX, VoiceBadError, VoiceRetryError, VoiceTooBigError } from "./speech.ts"
import { all, get, listen, save } from "./store.ts"
import type { LateVoice, Media, Message } from "./types.ts"
import { deferVoiceSTT, type VoiceMedia } from "./voice-intent.ts"
import { rememberPiece } from "./voice-results.ts"
import { joinParts } from "./seam.ts"
import { containsWords } from "./transcript.ts"
import { fold, type Part, type Word } from "./words.ts"

/** True when `Media.voice` holds a pending/deferred late-voice job object rather than a boolean marker. */
export const isLateVoice = (v: Media["voice"]): v is LateVoice => typeof v === "object" && v !== null

// A legacy LateVoice object represents explicit deferred dictation. Automatic retries use hearing alone.
function suppressed(m: VoiceMedia): boolean {
  return tooLarge(m.size) || !!m.skipVoiceSTT || (!isLateVoice(m.voice) && !!m.project && deferVoiceSTT(get("project", m.project)))
}

function recordingOnly(m: VoiceMedia): VoiceMedia {
  if (m.skipVoiceSTT && m.hearing === undefined && !m.hearingParts && !isLateVoice(m.voice)) return m
  const kept: VoiceMedia = { ...m, skipVoiceSTT: true, hearing: undefined, hearingParts: undefined,
    voice: isLateVoice(m.voice) ? true : m.voice }
  return save("media", kept)
}

/** True for non-WAV audio over 25 MB, whose words arrive from browser-cut WAV pieces at POST /media/<id>/words. */
const isBrowserSplitAudio = (m: Pick<Media, "size" | "type">) => {
  const mime = m.type.split(";")[0]!.trim().toLowerCase()
  return m.size > PROXY_MAX_BYTES && mime.startsWith("audio/") && mime !== "audio/wav" && mime !== "audio/wave" && mime !== "audio/x-wav"
}

const no = (why: string): never => { throw new Error(why) }
const wrong = (status: number, why: string) => Response.json({ wrong: why }, { status })
const line = (v: unknown, max: number) => { const s = typeof v === "string" && v.length <= max ? v.trim() : no("That text is missing or too long."); return s && !/[\x00-\x1f\x7f]/.test(s) ? s : no("That needs to be one line of text.") }
const list = <T>(v: unknown, max: number, each: (x: unknown) => T) => Array.isArray(v) && v.length <= max ? v.map(each) : no("That is no list, or too long a one.")
const flag = (v: unknown) => typeof v === "boolean" ? v : no("That is a yes or a no.")
const id = (v: unknown) => typeof v === "string" && /^[\w.-]{1,80}$/.test(v) ? v : no("That is not there.")
const opt = <T>(v: unknown, f: (v: unknown) => T) => v === undefined ? undefined : f(v)

/** Whether Ichor is about to end. Then nothing new begins. */
let ending = () => false

// --- The owner's own words ---

function cleanWordEntry(v: unknown): Word {
  if (!v || typeof v !== "object" || Array.isArray(v)) no("Each word needs a word and a heard list.")
  const o = v as Record<string, unknown>
  const word = line(o.word, 80)
  if (looksSecret(word)) no("Do not put secrets in the word list.")
  const heardRaw = o.heard === undefined ? [] : list(o.heard, 20, h => line(h, 80))
  const key = fold(word)
  const seen = new Set<string>()
  const heard: string[] = []
  for (const h of heardRaw) {
    if (looksSecret(h)) no("Do not put secrets in the word list.")
    const hk = fold(h)
    if (!hk || hk === key || seen.has(hk)) continue
    seen.add(hk)
    heard.push(h)
  }
  return { word, heard }
}

function mergeWords(entries: Word[]): Word[] {
  const byKey = new Map<string, Word>()
  const out: Word[] = []
  for (const e of entries) {
    const k = fold(e.word)
    if (!k) continue
    const prev = byKey.get(k)
    if (prev) {
      const seen = new Set(prev.heard.map(fold))
      for (const h of e.heard) {
        const hk = fold(h)
        if (hk && hk !== k && !seen.has(hk) && prev.heard.length < 20) { seen.add(hk); prev.heard.push(h) }
      }
      continue
    }
    if (out.length >= 200) break
    const copy: Word = { word: e.word, heard: [...e.heard] }
    byKey.set(k, copy)
    out.push(copy)
  }
  return out
}

export function setWords(x: Record<string, unknown>) {
  const words = mergeWords(list(x.words, 200, cleanWordEntry))
  const cur = get("settings", "main") ?? { id: "main" as const, rent: { ...defaults } }
  save("settings", { ...cur, id: "main", words })
}

// The editor sends the entry it showed, or null when adding a new spelling.
// A correction made on another device must survive an older open form.
function checkWord(actual: Word | undefined, expected: unknown) {
  if (expected !== undefined && !isDeepStrictEqual(actual ?? null, expected))
    no("This word changed. Review the saved spelling and try again.")
}

export function addWord(x: Record<string, unknown>) {
  const word = line(x.word, 80)
  const heard = x.heard === undefined ? [] : typeof x.heard === "string" ? [line(x.heard, 80)] : list(x.heard, 20, h => line(h, 80))
  const entry = cleanWordEntry({ word, heard })
  const cur = get("settings", "main") ?? { id: "main" as const, rent: { ...defaults } }
  if (x.expected !== undefined) {
    const words = [...(cur.words ?? [])]
    const key = fold(word)
    if (!key) no("Enter a spelling to save.")
    const index = words.findIndex(w => fold(w.word) === key)
    const prior = words[index]
    checkWord(prior, x.expected)
    if (prior) {
      const heard = [...prior.heard, ...entry.heard.filter(h => !prior.heard.some(a => fold(a) === fold(h)))]
      if (heard.length > 20) no("Each spelling can have up to 20 alternatives.")
      words[index] = { ...prior, heard }
    } else {
      if (words.length >= 200) no("Voice has reached its limit of 200 words.")
      words.push(entry)
    }
    save("settings", { ...cur, id: "main", words })
    return
  }
  const words = mergeWords([...(cur.words ?? []), entry])
  save("settings", { ...cur, id: "main", words })
}

export function setWord(x: Record<string, unknown>) {
  const word = line(x.word, 80)
  const heard = x.heard === undefined ? [] : typeof x.heard === "string" ? [line(x.heard, 80)] : list(x.heard, 20, h => line(h, 80))
  const entry = cleanWordEntry({ word, heard })
  const was = opt(x.was, v => line(v, 80))
  const replace = opt(x.replace, flag) ?? false
  const cur = get("settings", "main") ?? { id: "main" as const, rent: { ...defaults } }
  const existing = [...(cur.words ?? [])]
  if (was !== undefined || replace) {
    const oldKey = fold(was ?? word)
    const newKey = fold(entry.word)
    const idx = existing.findIndex(e => fold(e.word) === oldKey)
    if (x.expected !== undefined) {
      checkWord(existing[idx], x.expected)
      if (idx < 0) no("This word changed. Check the saved list.")
      if (!newKey) no("Enter a spelling to save.")
      if (existing.some((e, i) => i !== idx && fold(e.word) === newKey)) no("That spelling is already saved.")
      existing[idx] = entry
      save("settings", { ...cur, id: "main", words: existing })
      return
    }
    const filtered = existing.filter((e, i) => i === idx || fold(e.word) !== newKey)
    const pos = filtered.findIndex(e => fold(e.word) === oldKey)
    if (pos >= 0) filtered[pos] = entry
    else filtered.push(entry)
    save("settings", { ...cur, id: "main", words: mergeWords(filtered) })
    return
  }
  save("settings", { ...cur, id: "main", words: mergeWords([...existing, entry]) })
}

export function removeWord(x: Record<string, unknown>) {
  const key = fold(line(x.word, 80))
  const cur = get("settings", "main")
  checkWord(cur?.words?.find(e => fold(e.word) === key), x.expected)
  if (!cur?.words?.length) return
  const next = cur.words.filter(e => fold(e.word) !== key)
  if (next.length !== cur.words.length) save("settings", { ...cur, id: "main", words: next })
}


// --- The text of a recording that came later ---

const MISSES = 3
function together(before: string, more: string): string {
  const a = before.trim(), b = more.trim()
  if (!b) return before
  if (containsWords(a, b)) return before
  // Keep the complete words on the attached recording when they cannot fit as editable text.
  const combined = a ? `${a}\n\n${b}` : b
  return combined.length > 20_000 ? before : combined
}

/**
 * Brings the words to the message that carries the recording. While the God has not read it they stand in that message; after that
 * the God gets them once as a new note. False when the message itself has not arrived yet.
 */
export function deliverText(media: string, raw: string): boolean {
  const file = get("media", media)
  if (file && (file.voice === true || suppressed(file))) return false
  const text = hide(raw).trim(), carry = all("message").filter(m => m.media?.includes(media))
  if (!carry.length) return false
  if (text) for (const m of carry) {
    const p = get("project", m.project)
    const read = !!p && [p.reading ?? [], ...Object.values(p.turns ?? {}).map(t => t.notes)].some(notes => notes.includes(m.id))
    if (m.note && p && !p.archived && (read || m.note !== "open" || (m.missed ?? 0) >= MISSES)) {
      // A reply includes the original recording through noteMedia. Reattaching it
      // would make the generated note itself eligible for another late delivery.
      const id = createHash("sha256").update(`late-voice:${m.id}:${media}:${p.id}`).digest("hex").slice(0, 24)
      const re = { message: m.id, project: p.id, from: m.from, by: m.by, text: m.text.slice(0, 200), files: m.media?.length }
      const source = text.length > 20_000
        ? { text: "Read the complete dictation in the original recording.", re }
        : { text, ...(m.ownerOnly && { re }) }
      wish(p, { id, ...source, by: m.by, questChat: m.questChat })
      continue
    }
    const next = together(m.text, text)
    if (next !== m.text) save("message", { ...m, text: next } as Message)
  }
  return true
}

/** Only deferred dictation adds text to a message. A caption never supplies recording words. */
export function withText(words: string, media: readonly string[], me: Pick<Me, "id" | "owner">): string {
  for (const m of media) {
    const doc = get("media", m)
    if (!doc || suppressed(doc)) continue
    if (isLateVoice(doc.voice) && doc.voice.text && (me.owner || doc.by === me.id)) {
      words = together(words, doc.voice.text)
      save("media", { ...doc, words: doc.words || doc.voice.text, voice: undefined, hearing: undefined })
    }
  }
  return words
}

/** Non-blocking wait (up to `maxMs`, default 60 s) for a background transcription (`Media.hearing` / `LateVoice`) to finish. */
export function waitForWords(mediaId: string, maxMs = 60_000): Promise<string | undefined> {
  const cur = get("media", mediaId)
  if (!cur) return Promise.resolve(undefined)
  if (cur.words?.trim()) return Promise.resolve(cur.words.trim())
  if (suppressed(cur)) return Promise.resolve(undefined)
  const pending = typeof cur.hearing === "number" || (isLateVoice(cur.voice) && !cur.voice.text)
  if (!pending || maxMs <= 0) return Promise.resolve(cur.words?.trim() || undefined)
  return new Promise(resolve => {
    let settled = false
    const finish = (val: string | undefined) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      off()
      resolve(val)
    }
    const off = listen(c => {
      if (c.kind !== "media") return
      if ("gone" in c) {
        if (c.gone === mediaId) finish(undefined)
        return
      }
      if (c.doc.id !== mediaId) return
      if (c.doc.words?.trim()) return finish(c.doc.words.trim())
      const stillPending = typeof c.doc.hearing === "number" || (isLateVoice(c.doc.voice) && !c.doc.voice.text)
      if (!stillPending) finish(undefined)
    })
    const timer = setTimeout(() => {
      const latest = get("media", mediaId)
      finish(latest?.words?.trim() || undefined)
    }, maxMs)
  })
}

// Persistent late background transcriptions for audio uploaded with voice=later or interrupted mid-transcription.
// Open jobs live on the Media document (`media.voice` and/or `media.hearing`), resume after restart, run oldest first
// one after the other, wait as long as the speech service says (else 30 s growing to 15 min),
// and expire after 7 days.
const LATE_VOICE_MAX_AGE = 7 * 86_400_000
const LATE_VOICE_MIN_BACKOFF = 30_000
const LATE_VOICE_MAX_BACKOFF = 15 * 60_000

let lateRunning = false
let lateTimer: ReturnType<typeof setTimeout> | undefined
const lateTries = new Map<string, number>()
const lateNext = new Map<string, number>()

function lateBackoffMs(tries: number): number {
  return Math.min(LATE_VOICE_MAX_BACKOFF, LATE_VOICE_MIN_BACKOFF * (2 ** Math.max(0, tries - 1)))
}

function clearLateVoice(mediaId: string) {
  lateTries.delete(mediaId)
  lateNext.delete(mediaId)
  const cur = get("media", mediaId)
  if (!cur) return
  if (isLateVoice(cur.voice) || cur.hearing !== undefined) {
    save("media", {
      ...cur,
      ...(isLateVoice(cur.voice) && { voice: undefined }),
      hearingParts: undefined,
      hearing: undefined,
    })
  }
}

function scheduleLateVoice(file: Media, opts: { me: Me; project?: string }) {
  const cur = get("media", file.id) ?? file
  const now = Date.now()
  save("media", {
    ...cur,
    hearing: cur.hearing ?? now,
    voice: {
      by: opts.me.id,
      owner: opts.me.owner,
      ...(opts.project && { project: opts.project }),
      since: now,
    },
  })
  wakeLateVoice()
}

export function wakeLateVoice() {
  if (ending() || lateRunning) return
  if (lateTimer) { clearTimeout(lateTimer); lateTimer = undefined }
  void runLateVoice()
}

const activeForeground = new Set<string>()

function pendingTimestamp(m: Media): number | undefined {
  if (m.hearing === undefined && !isLateVoice(m.voice)) return undefined
  if (m.words || activeForeground.has(m.id) || m.hearingParts || isBrowserSplitAudio(m) || suppressed(m)) return undefined
  if (isLateVoice(m.voice)) return m.voice.text ? undefined : m.voice.since
  if (typeof m.hearing === "number" && m.type.startsWith("audio/")) return m.hearing
  return undefined
}

async function runLateVoice() {
  if (lateRunning || ending()) return
  lateRunning = true
  try {
    while (!ending()) {
      const now = Date.now()
      for (const m of all("media")) {
        if ((m.hearing !== undefined || m.hearingParts || isLateVoice(m.voice)) && suppressed(m)) {
          recordingOnly(m)
          continue
        }
        if (isBrowserSplitAudio(m) && typeof m.hearing === "number" && now - m.hearing >= MEDIA_PARTS_TTL_MS) {
          clearLateVoice(m.id)
          continue
        }
        const since = isLateVoice(m.voice) ? m.voice.since : (typeof m.hearing === "number" ? m.hearing : undefined)
        if (since !== undefined && now - since >= LATE_VOICE_MAX_AGE) clearLateVoice(m.id)
      }

      const open = all("media")
        .filter(m => pendingTimestamp(m) !== undefined)
        .sort((a, b) => (pendingTimestamp(a)! - pendingTimestamp(b)!) || a.id.localeCompare(b.id))
      if (!open.length) break

      const target = open[0]!
      const since = pendingTimestamp(target)!
      const waitUntil = lateNext.get(target.id) ?? 0
      if (waitUntil > Date.now()) {
        const delay = Math.min(waitUntil - Date.now(), 60 * 60_000)
        lateTimer = setTimeout(() => { lateTimer = undefined; wakeLateVoice() }, delay)
        break
      }

      const lateJob = isLateVoice(target.voice) ? target.voice : undefined
      const by = lateJob?.by ?? target.by
      const project = lateJob?.project ?? target.project
      const owner = lateJob?.owner ?? (get("user", by)?.role === "owner" || by === "owner")
      const me: Me = { id: by, owner, session: "" }
      const opts = { me, project }

      try {
        const raw = await transcribe(target.id, opts)
        if (ending()) break
        const text = hide(raw).trim()
        const latest = get("media", target.id)
        if (!latest || pendingTimestamp(latest) !== since) continue
        if (!text) {
          clearLateVoice(target.id)
          continue
        }
        lateTries.delete(target.id)
        lateNext.delete(target.id)
        // Only a deferred take needs a message edit or a late reply. Keep the proxy
        // original on the recording even when the composer uses tidied dictation.
        if (isLateVoice(latest.voice)) {
          const edited = text.length > 20_000 ? text : await makeRight([{ text }], opts).then(r => r.text || text, () => text)
          if (ending()) break
          if (get("media", target.id) !== latest) continue
          const voice = deliverText(target.id, edited) ? undefined : { ...latest.voice, text: edited }
          save("media", { ...latest, words: text, hearing: undefined, voice })
        } else if (latest.hearing !== undefined) {
          save("media", { ...latest, words: text, hearing: undefined })
        }
      } catch (e) {
        if (ending()) break
        const latest = get("media", target.id)
        if (!latest || pendingTimestamp(latest) !== since) continue
        if (e instanceof VoiceBadError || e instanceof VoiceTooBigError || (e instanceof Error && e.message === "That is no recording.")) {
          console.error("Voice later:", e.message)
          clearLateVoice(target.id)
          continue
        }
        if (e instanceof VoiceRetryError) {
          lateNext.set(target.id, Date.now() + e.retry * 1000)
          continue
        }
        const tries = (lateTries.get(target.id) ?? 0) + 1
        lateTries.set(target.id, tries)
        lateNext.set(target.id, Date.now() + lateBackoffMs(tries))
        console.error("Voice later:", e instanceof Error ? e.message : e)
      }
    }
  } finally {
    lateRunning = false
    if (!ending() && !lateTimer) {
      const more = all("media").some(m => pendingTimestamp(m) !== undefined && (lateNext.get(m.id) ?? 0) <= Date.now())
      if (more) queueMicrotask(() => wakeLateVoice())
    }
  }
}

// --- Addresses ---

async function readBytes(r: Request, max: number): Promise<Uint8Array> {
  const limitLabel = max === VOICE_PIECE_MAX ? "700 KB" : `${Math.round(max / (1024 * 1024))} MB`
  if (Number(r.headers.get("content-length") ?? 0) > max) throw new VoiceTooBigError(`A speech piece may be at most ${limitLabel}.`)
  if (!r.body) return new Uint8Array(0)
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength
    if (total > max) throw new VoiceTooBigError(`A speech piece may be at most ${limitLabel}.`)
    chunks.push(chunk)
  }
  const out = new Uint8Array(total)
  let off = 0
  for (const c of chunks) { out.set(c, off); off += c.byteLength }
  return out
}

async function body(r: Request, max: number): Promise<Record<string, unknown>> {
  if (Number(r.headers.get("content-length") ?? 0) > max) no("That is too much.")
  const x = await r.json().catch(() => no("Send JSON."))
  return x && typeof x === "object" && !Array.isArray(x) ? x as Record<string, unknown> : no("Send a JSON object.")
}

/** `/voice`, `/voice/words` and `/voice/right`. `ours`: the request comes from Ichor's own page. */
export async function route(r: Request, url: URL, ours: boolean, longer: (seconds: number) => void): Promise<Response | undefined> {
  const path = url.pathname
  if (path === "/voice/words" && (r.method === "GET" || r.method === "HEAD")) {
    const sfs = r.headers.get("sec-fetch-site")
    if ((r.headers.has("origin") && !ours) || (sfs && sfs !== "same-origin" && sfs !== "none")) return wrong(403, "Wrong origin.")
    const me = session(r)
    if (!me) return wrong(401, "Sign in first.")
    if (ending()) return wrong(503, "Ichor is restarting.")
    if (tooMany(`voice-words ${me.id}`, me.owner ? 120 : 60)) return wrong(429, "That was too much at once. Wait a moment.")
    const q = url.searchParams, project = q.get("project") ?? undefined
    if (project !== undefined ? !belongs(me, project) : !me.owner) return wrong(403, NOT_HERE)
    return Response.json({ words: vocabulary(me, { project }) })
  }
  if (path === "/voice" && r.method === "POST") {
    if (!ours) return wrong(403, "Wrong origin.")
    const me = session(r)
    if (!me) return wrong(401, "Sign in first.")
    if (ending()) return Response.json({ wrong: "Ichor is restarting.", retry: 2 }, { status: 503, headers: { "retry-after": "2" } })
    if (tooMany(`voice ${me.id}`, me.owner ? 120 : 40)) return Response.json({ wrong: "That was too much at once. Wait a moment.", retry: 5 }, { status: 429, headers: { "retry-after": "5" } })
    const q = url.searchParams, project = q.get("project") ?? undefined
    if (project !== undefined ? !belongs(me, project) : !me.owner) return wrong(403, NOT_HERE)
    const take = q.get("take") ?? ""
    if (!/^[0-9a-f]{24}$/.test(take)) return wrong(400, "Bad take id.")
    const nRaw = q.get("n") ?? ""
    if (!/^\d{1,3}$/.test(nRaw)) return wrong(400, "Bad piece number.")
    const n = Number(nRaw)
    const earlyRaw = q.get("early") ?? "0"
    if (earlyRaw !== "0" && earlyRaw !== "1") return wrong(400, "Bad early flag.")
    const langRaw = q.get("lang") ?? ""
    if (langRaw && !/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?$/.test(langRaw)) return wrong(400, "Bad language hint.")
    const ct = (r.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase()
    if (ct && !["audio/wav", "audio/wave", "audio/x-wav", "application/octet-stream"].includes(ct)) return wrong(400, "Send audio/wav.")
    longer(25)
    const bytes = await readBytes(r, VOICE_PIECE_MAX)
    const result = await transcribePiece(bytes, { me, take, n, early: earlyRaw === "1", lang: langRaw || undefined, project, signal: r.signal })
    if (earlyRaw === "0" && q.has("start")) rememberPiece(me.id, project, take, n, Number(q.get("start")), bytes, result.text)
    return Response.json({ ...result, text: result.text.slice(0, 20_000) })
  }
  if (path === "/voice/right" && r.method === "POST") {
    if (!ours) return wrong(403, "Wrong origin.")
    const me = session(r)
    if (!me) return wrong(401, "Sign in first.")
    if (ending()) return wrong(503, "Ichor is restarting.")
    if (tooMany(`voice-right ${me.id}`, me.owner ? 60 : 20)) return wrong(429, "That was too much at once. Wait a moment.")
    const x = await body(r, 150_000)
    const project = opt(x.project, id)
    if (project !== undefined ? !belongs(me, project) : !me.owner) return wrong(403, NOT_HERE)
    if (!Array.isArray(x.parts) || x.parts.length > 1_000) return wrong(400, "Send at most 1000 parts.")
    let chars = 0
    const parts: Part[] = []
    for (const item of x.parts) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return wrong(400, "Each part must be an object.")
      const p = item as Record<string, unknown>
      if (typeof p.text !== "string") return wrong(400, "Each part needs text.")
      if (p.lang !== undefined && (typeof p.lang !== "string" || p.lang.length > 24)) return wrong(400, "Bad part language.")
      chars += p.text.length
      if (chars > 20_000) return wrong(400, "Dictated text may be at most 20,000 characters.")
      parts.push(p.lang !== undefined ? { text: p.text, lang: p.lang } : { text: p.text })
    }
    longer(15)
    return Response.json(await makeRight(parts, { me, project, signal: r.signal }))
  }
}

// --- Multi-piece browser transcription for non-WAV audio files > 25 MB (POST /media/<id>/words) ---

const MAX_MEDIA_PIECES = 200
const MEDIA_PARTS_TTL_MS = 30 * 60_000
const inFlightPieces = new Set<string>()

/** Handles `POST /media/<id>/words?n=<index>&of=<count>` for browser-cut 16 kHz mono WAV pieces. */
export async function mediaWordsPiece(
  r: Request,
  url: URL,
  mediaId: string,
  ours: boolean,
  longer: (seconds: number) => void,
): Promise<Response> {
  if (!ours) return wrong(403, "Wrong origin.")
  const me = session(r)
  if (!me) return wrong(401, "Sign in first.")
  if (ending()) return Response.json({ wrong: "Ichor is restarting.", retry: 2 }, { status: 503, headers: { "retry-after": "2" } })
  if (tooMany(`media-words ${me.id}`, me.owner ? 240 : 60)) return Response.json({ wrong: "That was too much at once. Wait a moment.", retry: 5 }, { status: 429, headers: { "retry-after": "5" } })

  if (!/^\w+$/.test(mediaId)) return wrong(404, "Nothing here.")
  const m = get("media", mediaId)
  if (!m) return wrong(404, "Nothing here.")
  if (m.project !== undefined ? !belongs(me, m.project) : !me.owner) return wrong(403, NOT_HERE)
  if (m.by !== me.id) return wrong(403, "Only who sent the file can add its words.")
  if (!m.type.startsWith("audio/")) return wrong(400, "That is no audio file.")

  if (tooLarge(m.size)) return wrong(413, processingLimit)
  const blocked = () => {
    const current = get("media", mediaId)
    if (current && suppressed(current)) {
      recordingOnly(current)
      return wrong(409, "This recording is kept without transcription.")
    }
  }
  const denied = blocked()
  if (denied) return denied
  const q = url.searchParams
  if (q.get("failed") === "1") {
    if (m.hearingParts || isBrowserSplitAudio(m)) clearLateVoice(mediaId)
    return Response.json({ ok: true, done: true })
  }
  const nRaw = q.get("n") ?? ""
  const ofRaw = q.get("of") ?? ""
  if (!/^\d{1,3}$/.test(nRaw) || !/^\d{1,3}$/.test(ofRaw)) return wrong(400, "Send piece index n and count of.")
  const n = Number(nRaw)
  const of = Number(ofRaw)
  if (of < 1 || of > MAX_MEDIA_PIECES) return wrong(400, `Piece count must be from 1 to ${MAX_MEDIA_PIECES}.`)
  if (n < 0 || n >= of) return wrong(400, "Piece index is out of range.")
  const overlapRaw = q.get("overlap") ?? "0"
  if (overlapRaw !== "0" && overlapRaw !== "1") return wrong(400, "Bad overlap flag.")
  const overlapped = overlapRaw === "1"

  const ct = (r.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase()
  if (ct && !["audio/wav", "audio/wave", "audio/x-wav", "application/octet-stream"].includes(ct)) return wrong(400, "Send audio/wav.")

  // Persist acknowledged pieces so the browser can continue at the next index after a restart.
  if (m.hearingParts && m.hearingParts.of !== of) return wrong(400, "Piece count does not match earlier pieces.")
  if (isBrowserSplitAudio(m) && m.words) return Response.json({ n, of, done: true, got: of, words: m.words })
  const previous = m.hearingParts?.parts[n]
  if (previous) return Response.json({ n, of, done: false, got: Object.keys(m.hearingParts!.parts).length, text: previous.text })
  const key = `${mediaId}:${n}`
  if (inFlightPieces.has(key)) throw new VoiceRetryError("This piece is still being transcribed.", 2, 503)
  if (!m.hearingParts) save("media", { ...m, hearing: Date.now(), hearingParts: { of, parts: {} } })

  longer(65)
  let text: string
  inFlightPieces.add(key)
  try {
    const bytes = await readBytes(r, MEDIA_PIECE_MAX)
    const stopped = blocked()
    if (stopped) return stopped
    text = (await transcribeMediaPiece(bytes, { me, n, project: m.project, signal: r.signal })).text
  } finally {
    inFlightPieces.delete(key)
  }
  const stopped = blocked()
  if (stopped) return stopped
  const latest = get("media", mediaId)
  if (!latest?.hearingParts || latest.hearingParts.of !== of) return wrong(409, "This upload has ended.")
  const parts = { ...latest.hearingParts.parts, [n]: { text, overlapped } }
  const got = Object.keys(parts).length
  if (got < of) {
    save("media", { ...latest, hearing: Date.now(), hearingParts: { of, parts } })
    return Response.json({ n, of, done: false, got, text })
  }
  const words = hide(joinParts(Array.from({ length: of }, (_, i) => parts[i]!))).trim()
  save("media", { ...latest, ...(words && { words }), hearing: undefined, hearingParts: undefined })
  return Response.json({ n, of, done: true, got, text, words })
}

/** A recording that was sent as a file: `later` means that the page asks for its text when it can be had. */
export async function recorded(file: Media, me: Me, project: string | undefined, mode: string | null): Promise<VoiceMedia & { text?: string }> {
  const current: VoiceMedia = get("media", file.id) ?? file
  if (tooLarge(current.size) || current.skipVoiceSTT || mode === "audio" || (mode !== "later" && suppressed(current))) {
    return recordingOnly(current)
  }
  if (current.words?.trim() || current.hearing !== undefined || isLateVoice(current.voice)) {
    return { ...file, words: current.words, hearing: current.hearing }
  }
  if (mode === "done") {
    // Persist before returning. The boolean marker keeps this out of deferred message delivery.
    const pending = save("media", { ...current, voice: true, hearing: Date.now() })
    wakeLateVoice()
    return pending
  }
  if (mode === "later") { scheduleLateVoice(file, { me, project }); return file }
  // Non-WAV audio files over 25 MB are transcribed via browser-made WAV pieces at POST /media/<id>/words.
  // Register pending hearing right away so words-only recipients wait for the browser transcript.
  if (isBrowserSplitAudio(file)) {
    return save("media", { ...(get("media", file.id) ?? file), hearing: Date.now() }) as Media
  }
  // Mark hearing while transcribing so starting()/agent() can wait if needed and restarts pick it up.
  activeForeground.add(file.id)
  const startAt = Date.now()
  save("media", { ...(get("media", file.id) ?? file), hearing: startAt })
  try {
    const heard = await transcribe(file.id, { me, project })
    const cleanWords = hide(heard).trim()
    const latest = get("media", file.id) ?? file
    if (suppressed(latest)) return recordingOnly(latest)
    const saved = save("media", {
      ...latest,
      ...(cleanWords ? { words: cleanWords } : {}),
      hearing: undefined,
    }) as Media
    return { ...saved, text: cleanWords || undefined }
  } catch (e) {
    if (e instanceof VoiceRetryError) {
      // The worker ignores foreground files. Release it before waking the retry queue.
      activeForeground.delete(file.id)
      // Keep the existing hearing timestamp. A file retry must never become deferred dictation.
      wakeLateVoice()
      return file
    }
    const latest = get("media", file.id)
    if (latest && latest.hearing !== undefined) save("media", { ...latest, hearing: undefined })
    console.error("Voice:", e instanceof Error ? e.message : e)
    return file
  } finally {
    activeForeground.delete(file.id)
  }
}

/** What the page is told when something of this went wrong. */
export function failed(e: unknown): Response | undefined {
  if (e instanceof VoiceTooBigError) return wrong(413, e.message)
  if (e instanceof VoiceBadError) return wrong(400, e.message)
  if (e instanceof VoiceRetryError) return Response.json({ wrong: e.message, retry: e.retry, ...(e.used && { used: true }) }, { status: e.status, headers: { "retry-after": String(e.retry) } })
}

export function start(isEnding: () => boolean) { ending = isEnding; wakeLateVoice() }
