/** Dictation on the server: the word list of the owner, the pieces of speech and their finished text, and recordings whose text
 *  comes later because the speech service was away or used up. Nothing of it is in `main.ts` but its addresses. */
import { createHash } from "node:crypto"
import { belongs, NOT_HERE } from "./access.ts"
import { session, tooMany, type Me } from "./auth.ts"
import { defaults } from "./elastic.ts"
import { wish } from "./god.ts"
import { hide, looksSecret } from "./secret.ts"
import { makeRight, transcribe, transcribePiece, vocabulary, VOICE_PIECE_MAX, VoiceBadError, VoiceRetryError, VoiceTooBigError } from "./speech.ts"
import { all, get, save } from "./store.ts"
import type { Media, Message } from "./types.ts"
import { fold, type Part, type Word } from "./words.ts"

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

export function addWord(x: Record<string, unknown>) {
  const word = line(x.word, 80)
  const heard = x.heard === undefined ? [] : typeof x.heard === "string" ? [line(x.heard, 80)] : list(x.heard, 20, h => line(h, 80))
  const entry = cleanWordEntry({ word, heard })
  const cur = get("settings", "main") ?? { id: "main" as const, rent: { ...defaults } }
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
  if (!cur?.words?.length) return
  const next = cur.words.filter(e => fold(e.word) !== key)
  if (next.length !== cur.words.length) save("settings", { ...cur, id: "main", words: next })
}


// --- The text of a recording that came later ---

const MISSES = 3
function together(before: string, more: string): string {
  const a = before.trim(), b = more.trim()
  if (!b) return before
  if (!a) return b.slice(0, 20_000)
  return fold(a).includes(fold(b)) ? before : `${a}\n\n${b}`.slice(0, 20_000)
}

/**
 * Brings the words to the message that carries the recording. While the God has not read it they stand in that message; after that
 * the God gets them once as a new note. False when the message itself has not arrived yet.
 */
export function deliverText(media: string, raw: string): boolean {
  const text = hide(raw).trim().slice(0, 20_000), carry = all("message").filter(m => m.media?.includes(media))
  if (!carry.length) return false
  if (text) for (const m of carry) {
    const p = get("project", m.project)
    const read = !!p && [p.reading ?? [], ...Object.values(p.turns ?? {}).map(t => t.notes)].some(notes => notes.includes(m.id))
    if (m.note && p && !p.archived && (read || m.note !== "open" || (m.missed ?? 0) >= MISSES)) {
      wish(p, { id: createHash("sha256").update(`late-voice:${m.id}:${media}:${p.id}`).digest("hex").slice(0, 24), text, by: m.by })
      continue
    }
    const next = together(m.text, text)
    if (next !== m.text) save("message", { ...m, text: next } as Message)
  }
  return true
}

/** A message whose recording has its text already takes it along. */
export function withText(words: string, media: readonly string[], me: Pick<Me, "id" | "owner">): string {
  for (const m of media) {
    const doc = get("media", m)
    if (!doc?.voice?.text || (!me.owner && doc.by !== me.id)) continue
    words = together(words, doc.voice.text)
    save("media", { ...doc, voice: undefined })
  }
  return words
}

// Persistent late background transcriptions for audio uploaded with voice=later.
// Open jobs live on the Media document (`media.voice`), resume after restart, run oldest first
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
  if (cur?.voice) save("media", { ...cur, voice: undefined })
}

function scheduleLateVoice(file: Media, opts: { me: Me; project?: string }) {
  const cur = get("media", file.id) ?? file
  save("media", {
    ...cur,
    voice: {
      by: opts.me.id,
      owner: opts.me.owner,
      ...(opts.project && { project: opts.project }),
      since: Date.now(),
    },
  })
  wakeLateVoice()
}

export function wakeLateVoice() {
  if (ending() || lateRunning) return
  if (lateTimer) { clearTimeout(lateTimer); lateTimer = undefined }
  void runLateVoice()
}

async function runLateVoice() {
  if (lateRunning || ending()) return
  lateRunning = true
  try {
    while (!ending()) {
      const now = Date.now()
      const withVoice = all("media").filter(m => !!m.voice)
      for (const m of withVoice) {
        if (now - m.voice!.since >= LATE_VOICE_MAX_AGE) clearLateVoice(m.id)
      }

      const open = all("media")
        .filter(m => m.voice && !m.voice.text)
        .sort((a, b) => a.voice!.since - b.voice!.since || a.id.localeCompare(b.id))
      if (!open.length) break

      const target = open[0]!
      const waitUntil = lateNext.get(target.id) ?? 0
      if (waitUntil > Date.now()) {
        const delay = Math.min(waitUntil - Date.now(), 60 * 60_000)
        lateTimer = setTimeout(() => { lateTimer = undefined; wakeLateVoice() }, delay)
        break
      }

      const job = target.voice!
      const owner = job.owner ?? (get("user", job.by)?.role === "owner" || job.by === "owner")
      const me: Me = { id: job.by, owner, session: "" }
      const opts = { me, project: job.project }

      try {
        const raw = await transcribe(target.id, opts)
        if (ending()) break
        const trimmed = raw.trim()
        if (!trimmed) {
          clearLateVoice(target.id)
          continue
        }
        const tidied = await makeRight([{ text: trimmed }], opts).then(r => r.text, () => trimmed)
        if (ending()) break
        const text = hide(tidied || trimmed).trim().slice(0, 20_000)
        if (!text) {
          clearLateVoice(target.id)
          continue
        }
        const latest = get("media", target.id)
        if (!latest?.voice) continue
        if (deliverText(target.id, text)) {
          clearLateVoice(target.id)
        } else {
          lateTries.delete(target.id)
          lateNext.delete(target.id)
          save("media", { ...latest, voice: { ...latest.voice, text } })
        }
      } catch (e) {
        if (ending()) break
        if (e instanceof VoiceBadError || (e instanceof Error && e.message === "That is no recording.")) {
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
      const more = all("media").some(m => m.voice && !m.voice.text && (lateNext.get(m.id) ?? 0) <= Date.now())
      if (more) queueMicrotask(() => wakeLateVoice())
    }
  }
}

// --- Addresses ---

async function readBytes(r: Request, max: number): Promise<Uint8Array> {
  if (Number(r.headers.get("content-length") ?? 0) > max) throw new VoiceTooBigError("A speech piece may be at most 700 KB.")
  if (!r.body) return new Uint8Array(0)
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength
    if (total > max) throw new VoiceTooBigError("A speech piece may be at most 700 KB.")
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
    longer(15)
    const bytes = await readBytes(r, VOICE_PIECE_MAX)
    return Response.json(await transcribePiece(bytes, { me, take, n, early: earlyRaw === "1", lang: langRaw || undefined, project, signal: r.signal }))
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

/** A recording that was sent as a file: `later` means that the page asks for its text when it can be had. */
export async function recorded(file: Media, me: Me, project: string | undefined, mode: string | null): Promise<Response> {
  if (mode === "done") return Response.json(file)
  if (mode === "later") { scheduleLateVoice(file, { me, project }); return Response.json(file) }
  // The recording is kept, whether or not the speech service can read it.
  const heard = await transcribe(file.id, { me, project }).catch((e: unknown) => { console.error("Voice:", e instanceof Error ? e.message : e); return undefined })
  return Response.json({ ...file, text: heard })
}

/** What the page is told when something of this went wrong. */
export function failed(e: unknown): Response | undefined {
  if (e instanceof VoiceTooBigError) return wrong(413, e.message)
  if (e instanceof VoiceBadError) return wrong(400, e.message)
  if (e instanceof VoiceRetryError) return Response.json({ wrong: e.message, retry: e.retry, ...(e.used && { used: true }) }, { status: e.status, headers: { "retry-after": String(e.retry) } })
}

export function start(isEnding: () => boolean) { ending = isEnding; wakeLateVoice() }
