/**
 * Upload queue, early preview, speaking-order reconciliation, retry backoff,
 * and quota coalescing (joinWaiting) for POST /voice.
 */
import { fetchTimeoutMs, isConstrainedNetwork } from "../../rtt.ts"
import { readPcm } from "../keep.ts"
import { encodeWav, SAMPLE_RATE } from "../wav.ts"
import { flushSessionPcm } from "./audio.ts"
import { persistTakeMeta, quotaBack, quotaUsed, state, touch } from "./store.ts"
import {
  type ActiveSession,
  clampWavSamples,
  EARLY_COOLDOWN_429_MS,
  EARLY_DELAY_MS,
  FETCH_TIMEOUT_MS,
  MAX_IN_FLIGHT,
  MAX_WAV_SAMPLES,
  type PieceRecord,
  type TakeRecord,
  WHY_AWAY,
  WHY_BUSY,
  WHY_NETWORK,
  WHY_OFFLINE,
} from "./types.ts"

/**
 * While the service is used up, neighbouring pieces that still wait become one of at most 20 s, so
 * that fewer requests are needed later. The new piece is the unbroken stretch of the kept sound
 * from the start of the first to the end of the last: every sample once, silence between included.
 */
function joinWaiting(rec: TakeRecord) {
  if (rec.whole || rec.state === "failed") return
  const waits = (p: PieceRecord) => !p.done && !p.inFlight
  const maxSamples = isConstrainedNetwork() ? Math.round(SAMPLE_RATE * 10) : MAX_WAV_SAMPLES
  let joined = false
  for (let i = 0; i + 1 < rec.pieces.length;) {
    const a = rec.pieces[i]!, b = rec.pieces[i + 1]!
    if (!waits(a) || !waits(b) || b.endSample - a.startSample > maxSamples) { i++; continue }
    a.endSample = b.endSample
    a.samples = undefined
    a.tries = Math.max(a.tries, b.tries)
    a.nextTryAt = Math.max(a.nextTryAt, b.nextTryAt)
    rec.pieces.splice(i + 1, 1)
    joined = true
  }
  if (!joined) return
  rec.pieces.forEach((p, n) => { p.n = n })
  rec.early = undefined
  touch(rec)
  // One record, one write: a reload finds either the old cut or the new one.
  void persistTakeMeta(rec)
}

function previousLang(rec: TakeRecord, beforeN: number): string | undefined {
  for (let i = beforeN - 1; i >= 0; i--) {
    const p = rec.pieces[i]
    if (p?.lang) return p.lang
  }
  return undefined
}

function voiceUrl(rec: TakeRecord, n: number, early: boolean, lang?: string): string {
  const params = new URLSearchParams()
  params.set("take", rec.id)
  params.set("n", String(n))
  params.set("early", early ? "1" : "0")
  if (lang) params.set("lang", lang)
  if (rec.target.project) params.set("project", rec.target.project)
  if (rec.target.questChat) params.set("questChat", rec.target.questChat)
  return `/voice?${params.toString()}`
}

export function hasQueuedRealPieces(): boolean {
  for (const t of state.takes.values()) {
    if (t.whole) continue
    for (const p of t.pieces) {
      if (!p.done && !p.inFlight) return true
    }
  }
  return false
}

function parseRetrySeconds(res: Response, body: Record<string, unknown> | undefined): number {
  if (typeof body?.retry === "number" && Number.isFinite(body.retry) && body.retry > 0) {
    return body.retry
  }
  const hdr = res.headers.get("retry-after")
  if (hdr) {
    const secs = Number(hdr)
    if (Number.isFinite(secs) && secs > 0) return secs
    const at = Date.parse(hdr)
    if (Number.isFinite(at)) {
      const diff = (at - Date.now()) / 1000
      if (diff > 0) return diff
    }
  }
  return 0
}

function backoffMs(tries: number): number {
  const base = Math.min(30_000, 1_500 * 2 ** Math.max(0, tries - 1))
  return Math.round(base * (0.85 + Math.random() * 0.3))
}

function scheduleRetry(at: number) {
  if (state.retryTimer) {
    clearTimeout(state.retryTimer)
    state.retryTimer = undefined
  }
  const delay = Math.max(50, at - Date.now())
  state.retryTimer = setTimeout(() => {
    state.retryTimer = undefined
    pump()
  }, delay)
}

export function clearRetryTimerIfIdle() {
  if (!state.retryTimer) return
  for (const t of state.takes.values()) {
    if (!t.whole && t.pieces.some(p => !p.done)) return
  }
  clearTimeout(state.retryTimer)
  state.retryTimer = undefined
}

export function reconcileState(rec: TakeRecord) {
  if (!state.takes.has(rec.id)) return
  if (rec.state === "asking" || rec.state === "on") return
  if (!rec.finished || !rec.recordingReady) return

  if (rec.recordingOnly || rec.whole) {
    const offline = rec.recordingOnly && typeof navigator !== "undefined" && navigator.onLine === false
    rec.state = offline ? "waits" : "done"
    rec.why = offline ? "Recording saved. Upload resumes when you reconnect." : rec.finalWhy
    touch(rec)
    void persistTakeMeta(rec)
    return
  }

  const allDone = rec.pieces.every(p => p.done)
  if (allDone) {
    rec.early = undefined
    const failures = rec.pieces.filter(p => p.failed)
    const successes = rec.pieces.filter(p => p.rawText?.trim())
    if (failures.length > 0 && successes.length === 0) {
      rec.state = "failed"
      rec.why = failures[0]!.failed
    } else if (failures.length > 0) {
      // Partial permanent failure: keep delivered words and surface the error.
      rec.state = "failed"
      rec.why = failures[0]!.failed
    } else {
      rec.state = "done"
      rec.why = rec.finalWhy
    }
    touch(rec)
    void persistTakeMeta(rec)
    clearRetryTimerIfIdle()
    return
  }

  const now = Date.now()
  const anyWaiting = rec.pieces.some(p => !p.done && !p.inFlight && (p.nextTryAt > now || p.tries > 0))
  const offline = typeof navigator !== "undefined" && navigator.onLine === false
  if (anyWaiting || offline || (state.usedUntil && rec.pieces.some(p => !p.done && !p.inFlight))) {
    rec.state = "waits"
    if (offline && !rec.why) rec.why = WHY_OFFLINE
  } else {
    rec.state = "ending"
  }
  touch(rec)
}

export function pump() {
  if (!state.takes.size) {
    clearRetryTimerIfIdle()
    return
  }

  const now = Date.now()
  if (state.usedUntil > now) for (const t of state.takes.values()) joinWaiting(t)
  const offline = typeof navigator !== "undefined" && navigator.onLine === false
  if (offline) {
    for (const t of state.takes.values()) {
      if (!t.whole && t.finished && t.pieces.some(p => !p.done)) {
        t.why = WHY_OFFLINE
        reconcileState(t)
      }
    }
    return
  }

  const ordered = [...state.takes.values()].sort((a, b) => a.since - b.since || a.id.localeCompare(b.id))
  let earliestWait = Infinity
  if (state.usedUntil > now) {
    const pending = ordered.filter(t => !t.whole && t.state !== "failed" && t.pieces.some(p => !p.done))
    for (const t of pending) if (t.finished) reconcileState(t)
    if (pending.length) scheduleRetry(state.usedUntil)
    else clearRetryTimerIfIdle()
    return
  }
  // After a 429, probe with 1 in-flight piece until a 200 succeeds so we don't re-trigger rate limits.
  const limit = state.recovering429 || state.usedUntil ? 1 : MAX_IN_FLIGHT

  while (state.inFlightCount < limit) {
    let picked: { rec: TakeRecord; piece: PieceRecord } | undefined

    search: for (const rec of ordered) {
      if (rec.recordingOnly || rec.whole || rec.state === "failed") continue
      for (const piece of rec.pieces) {
        if (piece.done || piece.inFlight) continue
        const readyAt = Math.max(piece.nextTryAt, state.globalRetryUntil)
        if (readyAt <= now) {
          picked = { rec, piece }
          break
        }
        if (readyAt < earliestWait) earliestWait = readyAt
        // After a used-up quota the oldest piece tries first, and no other overtakes it.
        if (state.usedUntil) break search
      }
      if (picked) break
    }

    if (!picked) break
    void sendPiece(picked.rec, picked.piece)
  }

  if (earliestWait < Infinity) {
    scheduleRetry(earliestWait)
  } else {
    clearRetryTimerIfIdle()
  }
}

async function sendPiece(rec: TakeRecord, piece: PieceRecord) {
  if (!state.takes.has(rec.id) || piece.done || piece.inFlight) return

  piece.inFlight = true
  state.inFlightCount++
  const controller = new AbortController()
  piece.abort = controller
  const timer = setTimeout(() => controller.abort(), Math.max(FETCH_TIMEOUT_MS, fetchTimeoutMs(FETCH_TIMEOUT_MS)))

  const sentAt = Date.now()
  try {
    let samples = piece.samples
    if (!samples) {
      // The sound of a joined piece is read from what is kept, which must hold all that was heard.
      if (state.active?.rec === rec) void flushSessionPcm(state.active)
      const full = await readPcm(rec.id)
      const start = Math.max(0, Math.min(piece.startSample, full.length))
      const end = Math.max(start, Math.min(piece.endSample, full.length))
      samples = full.subarray(start, end)
      piece.samples = samples
    }

    if (!state.takes.has(rec.id)) return

    const wav = encodeWav(clampWavSamples(samples), SAMPLE_RATE)
    const lang = previousLang(rec, piece.n)
    const url = voiceUrl(rec, piece.n, false, lang) + "&start=" + piece.startSample

    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "audio/wav" },
      body: wav,
      signal: controller.signal,
    })

    if (!state.takes.has(rec.id)) return

    let body: Record<string, unknown> | undefined
    try { body = await res.json() as Record<string, unknown> } catch {}

    if (res.ok) {
      state.recovering429 = false
      quotaBack(sentAt)
      piece.rawText = typeof body?.text === "string" ? body.text.trim() : ""
      piece.lang = typeof body?.lang === "string" && body.lang.trim() ? body.lang.trim() : undefined
      piece.done = true
      piece.samples = undefined
      if (rec.early && rec.early.n === piece.n) rec.early = undefined
      // Clear transient retry notice once pieces succeed again.
      if (rec.why === WHY_OFFLINE || rec.why === WHY_BUSY || rec.why === WHY_AWAY || rec.why === WHY_NETWORK) {
        rec.why = undefined
      }
      touch(rec)
      void persistTakeMeta(rec)
      reconcileState(rec)
      return
    }

    const wrong = typeof body?.wrong === "string" && body.wrong.trim() ? body.wrong.trim() : ""

    // Permanent client / auth / size refusals: do not retry this way.
    if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 413) {
      const msg = wrong || (
        res.status === 401 ? "Sign in again to turn speech into text." :
        res.status === 403 ? "You are not allowed to use speech to text here." :
        res.status === 413 ? "That speech piece was too large." :
        "Ichor could not read that speech piece."
      )
      piece.done = true
      piece.failed = msg
      piece.samples = undefined
      if (res.status === 401 || res.status === 403) {
        for (const other of rec.pieces) {
          if (!other.done) {
            other.done = true
            other.failed = msg
            other.samples = undefined
            other.abort?.abort()
          }
        }
      }
      rec.why = msg
      touch(rec)
      void persistTakeMeta(rec)
      reconcileState(rec)
      return
    }

    // Retryable status (429, 503, 500, 502, 504, etc.)
    piece.tries++
    const retrySec = parseRetrySeconds(res, body)
    if (res.status === 429 && body?.used === true) {
      quotaUsed(retrySec)
      piece.nextTryAt = state.usedUntil
      rec.why = undefined
      return
    }
    const delay = retrySec > 0 ? Math.max(500, retrySec * 1000) : backoffMs(piece.tries)
    const retryAt = Date.now() + delay
    piece.nextTryAt = retryAt
    if (res.status === 429) {
      state.last429At = Date.now()
      state.recovering429 = true
      state.globalRetryUntil = Math.max(state.globalRetryUntil, retryAt)
      rec.why = wrong || WHY_BUSY
    } else if (res.status === 503) {
      rec.why = wrong || WHY_AWAY
    } else {
      rec.why = wrong || WHY_NETWORK
    }
  } catch {
    if (!state.takes.has(rec.id)) return
    piece.tries++
    const offline = typeof navigator !== "undefined" && navigator.onLine === false
    piece.nextTryAt = Date.now() + backoffMs(piece.tries)
    rec.why = offline ? WHY_OFFLINE : WHY_NETWORK
  } finally {
    clearTimeout(timer)
    piece.abort = undefined
    piece.inFlight = false
    state.inFlightCount = Math.max(0, state.inFlightCount - 1)
    // A retry only counts as waiting once its request is no longer in flight.
    if (!piece.done) reconcileState(rec)
    pump()
  }
}

export async function sendEarlyPreview(sess: ActiveSession) {
  if (state.active !== sess || sess.stopping || sess.rec.recordingOnly || sess.rec.whole || sess.earlyInFlight) return
  if (state.usedUntil || state.inFlightCount > 0 || hasQueuedRealPieces()) return
  const now = Date.now()
  if (now - state.last429At < EARLY_COOLDOWN_429_MS || now < state.globalRetryUntil) return
  if (typeof navigator !== "undefined" && navigator.onLine === false) return
  if (isConstrainedNetwork()) return

  const prev = sess.cutter.preview()
  if (!prev || prev.durationMs < EARLY_DELAY_MS) return

  const pieceIndex = sess.rec.pieces.length
  sess.earlyInFlight = true
  sess.previewed = true
  sess.cutter.wait()
  const controller = new AbortController()
  sess.earlyAbort = controller
  const timer = setTimeout(() => controller.abort(), Math.max(FETCH_TIMEOUT_MS, fetchTimeoutMs(FETCH_TIMEOUT_MS)))

  try {
    const wav = encodeWav(clampWavSamples(prev.samples), SAMPLE_RATE)
    const lang = previousLang(sess.rec, pieceIndex)
    const url = voiceUrl(sess.rec, pieceIndex, true, lang)

    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "audio/wav" },
      body: wav,
      signal: controller.signal,
    })

    let body: Record<string, unknown> | undefined
    try { body = await res.json() as Record<string, unknown> } catch {}

    // A used-up quota counts even when the recording has already stopped.
    if (res.status === 429 && body?.used === true) {
      quotaUsed(parseRetrySeconds(res, body))
      pump()
      return
    }
    if (state.active !== sess || sess.stopping || !state.takes.has(sess.rec.id)) return

    if (res.status === 429) {
      state.last429At = Date.now()
      const retrySec = parseRetrySeconds(res, body)
      if (retrySec > 0) state.globalRetryUntil = Math.max(state.globalRetryUntil, Date.now() + retrySec * 1000)
      return
    }
    if (!res.ok) return

    // Only apply if the real piece at `pieceIndex` has not already finished.
    const existing = sess.rec.pieces[pieceIndex]
    if (existing?.done) return

    const text = typeof body?.text === "string" ? body.text.trim() : ""
    const outLang = typeof body?.lang === "string" && body.lang.trim() ? body.lang.trim() : undefined
    if (!text) return

    sess.rec.early = { n: pieceIndex, text, lang: outLang, overlapped: prev.overlapped }
    touch(sess.rec)
  } catch {
    // Early previews are best-effort; never fail or retry a take on early preview error.
  } finally {
    clearTimeout(timer)
    if (sess.earlyAbort === controller) sess.earlyAbort = undefined
    sess.earlyInFlight = false
  }
}
