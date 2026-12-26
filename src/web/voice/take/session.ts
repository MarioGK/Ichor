/**
 * Recording session controls: starting a session, stopping, dropping (with 10 s undo snapshot),
 * marking transcript handled, and consuming/deleting a take.
 */
import { makeId, type Target } from "../../outbox.ts"
import { Cutter } from "../cut.ts"
import { isMemoryOnly, MEMORY_ONLY_NOTE, removeTake } from "../keep.ts"
import {
  acquireWakeLock,
  attachWorklet,
  clearSessionTimersAndListeners,
  flushSessionPcm,
  releaseWakeLock,
  startMediaRecorder,
  stopStreamTracks,
  teardownAudioGraph,
} from "./audio.ts"
import {
  abortActiveWithFailure,
  cancelInterruption,
  finishSession,
  handleInterruption,
  switchToWholeFallback,
} from "./lifecycle.ts"
import {
  buildSnapshot,
  emitLevel,
  holdTabLock,
  notify,
  persistTakeMeta,
  releaseTabLock,
  state,
  touch,
} from "./store.ts"
import {
  type ActiveSession,
  cleanTarget,
  concatFloat32,
  DEFAULT_MAX_SECONDS,
  EARLY_COOLDOWN_429_MS,
  EARLY_DELAY_MS,
  EARLY_PAUSE_MS,
  FLUSH_INTERVAL_MS,
  mapMicError,
  QUIET_MS,
  type TakeRecord,
  TICK_INTERVAL_MS,
  UNDO_WINDOW_MS,
  type Voice,
  WHY_ALL_ZERO,
  WHY_HTTPS,
  WHY_INTERRUPTED,
  WHY_LIMIT,
  WHY_QUIET,
  WHY_TRACK_ENDED,
  WHY_UNSUPPORTED,
} from "./types.ts"
import { clearRetryTimerIfIdle, hasQueuedRealPieces, pump, sendEarlyPreview } from "./upload.ts"

export async function startSession(
  x: { field: string; person: string; target: Target; most?: number; recordingOnly?: boolean },
  requestMic: () => Promise<MediaStream>,
): Promise<void> {
  if (state.active) {
    if (state.active.rec.field === x.field && (state.active.rec.state === "asking" || state.active.rec.state === "on")) return
    stop()
  }

  const now = Date.now()
  const mostSec = Math.max(1, x.most ?? DEFAULT_MAX_SECONDS)
  const target = cleanTarget(x.target)

  // Clear any stale failed take on the same field before starting fresh.
  for (const [id, t] of state.takes) {
    if (t.field === x.field && t.state === "failed") state.takes.delete(id)
  }

  const createFailed = (why: string) => {
    const rec: TakeRecord = {
      id: makeId(now),
      person: x.person,
      field: x.field,
      target,
      state: "failed",
      since: now,
      seconds: 0,
      whole: false,
      resumed: false,
      quiet: false,
      why,
      pieces: [],
      rawSamples: 0,
      pcmSeq: 0,
      mediaSeq: 0,
      finished: true,
      recordingReady: true,
      snapshot: null as unknown as Voice,
    }
    rec.snapshot = buildSnapshot(rec)
    state.takes.set(rec.id, rec)
    notify()
  }

  if (typeof window !== "undefined" && window.isSecureContext === false) {
    createFailed(WHY_HTTPS)
    return
  }
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    createFailed(WHY_UNSUPPORTED)
    return
  }

  // Safari on iPhone: create and resume AudioContext synchronously inside the tap gesture
  // BEFORE awaiting microphone permission, and do NOT force 16000 Hz on the AudioContext.
  let ctx: AudioContext | undefined
  const AudioCtx = typeof window !== "undefined"
    ? (window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
    : undefined
  if (AudioCtx) {
    try {
      ctx = new AudioCtx()
      void ctx.resume().catch(() => {})
    } catch {
      ctx = undefined
    }
  }

  const gen = ++state.startGen
  const rec: TakeRecord = {
    id: makeId(now),
    person: x.person,
    field: x.field,
    target,
    state: "asking",
    since: now,
    seconds: 0,
    recordingOnly: x.recordingOnly,
    whole: false,
    resumed: false,
    quiet: false,
    storageNote: isMemoryOnly() ? MEMORY_ONLY_NOTE : undefined,
    pieces: [],
    rawSamples: 0,
    pcmSeq: 0,
    mediaSeq: 0,
    finished: false,
    recordingReady: false,
    snapshot: null as unknown as Voice,
  }
  rec.snapshot = buildSnapshot(rec)

  const sess: ActiveSession = {
    gen,
    rec,
    mostSec,
    cutter: new Cutter(),
    ctx,
    pcmAll: [],
    pcmPending: [],
    mediaBlobs: [],
    mediaBuffers: [],
    mediaWritePromises: [],
    recorderStopped: false,
    recorderFailed: false,
    gotWorkletFrame: false,
    allSamplesZero: true,
    lastHeardAt: now,
    previewed: false,
    earlyInFlight: false,
    cleanupListeners: [],
    stopping: false,
  }

  state.active = sess
  state.takes.set(rec.id, rec)
  holdTabLock(rec.id)
  notify()

  let stream: MediaStream
  try {
    stream = await requestMic()
  } catch (err) {
    teardownAudioGraph(sess)
    if (state.active !== sess || gen !== state.startGen) return
    state.active = null
    rec.state = "failed"
    rec.why = mapMicError(err)
    rec.finished = true
    rec.recordingReady = true
    touch(rec)
    return
  }

  // If stop() or drop() ran while permission dialog was open, immediately release everything.
  if (state.active !== sess || gen !== state.startGen || sess.stopping) {
    stopStreamTracks(stream)
    teardownAudioGraph(sess)
    return
  }

  sess.stream = stream
  rec.since = Date.now()
  sess.lastHeardAt = rec.since
  rec.state = "on"

  startMediaRecorder(sess, stream)

  const workletResult = await attachWorklet(sess, stream, gen, {
    onPieces: () => pump(),
    onLimit: why => { void finishSession(sess, why) },
    onFallback: () => switchToWholeFallback(sess),
    onInterrupt: why => handleInterruption(sess, why),
    onResume: () => cancelInterruption(sess),
  })
  if (workletResult === "cancelled") return
  if (!workletResult) {
    if (sess.recorder) {
      rec.whole = true
    } else {
      abortActiveWithFailure(sess, WHY_UNSUPPORTED)
      return
    }
  }

  // Monitor audio track interruptions (headset unplugged, phone call mute, OS revoked).
  for (const track of stream.getAudioTracks()) {
    const onEnded = () => {
      if (state.active === sess && !sess.stopping) void finishSession(sess, WHY_TRACK_ENDED)
    }
    const onMute = () => handleInterruption(sess, WHY_INTERRUPTED)
    const onUnmute = () => cancelInterruption(sess)
    track.addEventListener("ended", onEnded)
    track.addEventListener("mute", onMute)
    track.addEventListener("unmute", onUnmute)
    sess.cleanupListeners.push(() => {
      track.removeEventListener("ended", onEnded)
      track.removeEventListener("mute", onMute)
      track.removeEventListener("unmute", onUnmute)
    })
  }

  // Persist immediately on pagehide (closing tab / locking screen) and guard bfcache.
  if (typeof window !== "undefined") {
    const onPageHide = () => {
      void flushSessionPcm(sess)
      handleInterruption(sess, WHY_INTERRUPTED)
    }
    const onPageShow = () => cancelInterruption(sess)
    window.addEventListener("pagehide", onPageHide)
    window.addEventListener("pageshow", onPageShow)
    sess.cleanupListeners.push(() => {
      window.removeEventListener("pagehide", onPageHide)
      window.removeEventListener("pageshow", onPageShow)
    })
  }

  // Periodic durability flush (< 1 s) and status tick (seconds, quiet check, early=1, max time).
  sess.flushTimer = setInterval(() => {
    void flushSessionPcm(sess)
  }, FLUSH_INTERVAL_MS)

  sess.tickTimer = setInterval(() => {
    if (state.active !== sess || sess.stopping) return
    const tNow = Date.now()
    const elapsedSec = Math.floor((tNow - rec.since) / 1000)

    if (elapsedSec >= sess.mostSec) {
      void finishSession(sess, WHY_LIMIT)
      return
    }

    let changed = false
    if (elapsedSec !== rec.seconds) {
      rec.seconds = elapsedSec
      changed = true
    }

    // Quiet / all-zero mic warning after 5 s with no speech.
    if (!rec.whole && sess.gotWorkletFrame && !rec.quiet && tNow - sess.lastHeardAt >= QUIET_MS) {
      rec.quiet = true
      rec.why = sess.allSamplesZero ? WHY_ALL_ZERO : WHY_QUIET
      changed = true
    }

    if (changed) touch(rec)

    // One early preview, only for the opening words: every later request is a real piece.
    if (
      !rec.recordingOnly && !rec.whole &&
      !sess.previewed &&
      !state.usedUntil &&
      rec.pieces.length === 0 &&
      !sess.earlyInFlight &&
      state.inFlightCount === 0 &&
      !hasQueuedRealPieces() &&
      !state.recovering429 &&
      tNow - state.last429At >= EARLY_COOLDOWN_429_MS &&
      tNow >= state.globalRetryUntil &&
      sess.cutter.activeDurationMs() >= EARLY_DELAY_MS &&
      sess.cutter.pauseMs() < EARLY_PAUSE_MS
    ) {
      void sendEarlyPreview(sess)
    }
  }, TICK_INTERVAL_MS)

  touch(rec)
  void persistTakeMeta(rec)
  void acquireWakeLock(sess)
}

export function stop(): void {
  const sess = state.active
  if (!sess) return

  // Stopped while permission prompt was still open: cancel cleanly with no ghost take.
  if (sess.rec.state === "asking") {
    state.startGen++
    state.active = null
    clearSessionTimersAndListeners(sess)
    releaseWakeLock(sess)
    teardownAudioGraph(sess)
    stopStreamTracks(sess.stream)
    state.takes.delete(sess.rec.id)
    notify()
    return
  }

  void finishSession(sess)
}

export function drop(): void {
  const sess = state.active
  if (!sess) return

  const wasAsking = sess.rec.state === "asking"
  state.startGen++
  sess.stopping = true
  state.active = null

  clearSessionTimersAndListeners(sess)
  releaseWakeLock(sess)
  teardownAudioGraph(sess)
  if (sess.recorder) {
    sess.recorder.ondataavailable = null
    sess.recorder.onstop = null
    sess.recorder.onerror = null
    if (sess.recorder.state !== "inactive") {
      try { sess.recorder.stop() } catch {}
    }
    sess.recorder = undefined
  }
  stopStreamTracks(sess.stream)
  emitLevel(0)

  const rec = sess.rec
  for (const p of rec.pieces) p.abort?.abort()
  state.takes.delete(rec.id)
  releaseTabLock(rec.id)
  void removeTake(rec.id)

  // Save snapshot for 10 s undo() if recording actually captured audio.
  const pcm = concatFloat32(sess.pcmAll)
  if (!wasAsking && (pcm.length > 0 || sess.mediaBuffers.length > 0 || sess.mediaBlobs.length > 0 || rec.pieces.length > 0)) {
    const media = [...sess.mediaBuffers]
    if (state.undoTimer) clearTimeout(state.undoTimer)
    state.dropped = { rec, pcm, media, at: Date.now() }
    state.undoTimer = setTimeout(() => {
      state.undoTimer = undefined
      state.dropped = null
    }, UNDO_WINDOW_MS)
  }

  clearRetryTimerIfIdle()
  notify()
}

/** Keep the audio, but don't insert this transcript again after reload. */
export function markTextHandled(id: string): void {
  const rec = state.takes.get(id)
  if (rec?.state !== "done") return
  rec.textHandled = true
  void persistTakeMeta(rec)
}

export function taken(id: string): void {
  if (state.active && state.active.rec.id === id) {
    const sess = state.active
    state.startGen++
    sess.stopping = true
    state.active = null
    clearSessionTimersAndListeners(sess)
    releaseWakeLock(sess)
    teardownAudioGraph(sess)
    if (sess.recorder && sess.recorder.state !== "inactive") {
      try { sess.recorder.stop() } catch {}
    }
    stopStreamTracks(sess.stream)
    emitLevel(0)
  }

  const rec = state.takes.get(id)
  if (rec) {
    for (const p of rec.pieces) p.abort?.abort()
    state.takes.delete(id)
  }
  releaseTabLock(id)
  if (state.dropped?.rec.id === id) {
    state.dropped = null
    if (state.undoTimer) { clearTimeout(state.undoTimer); state.undoTimer = undefined }
  }
  void removeTake(id)
  clearRetryTimerIfIdle()
  notify()
}
