/**
 * Recording session lifecycle transitions and global browser listeners:
 * online/visibility recovery, fallback to MediaRecorder-only mode, interruption grace timer,
 * and graceful finalization of a recording session.
 */
import { removeTake } from "../keep.ts"
import { chooseRecording } from "../wav.ts"
import {
  acquireWakeLock,
  clearSessionTimersAndListeners,
  flushSessionPcm,
  releaseWakeLock,
  stopRecorderGracefully,
  stopStreamTracks,
  teardownAudioGraph,
} from "./audio.ts"
import { emitLevel, onNotify, persistTakeMeta, state, touch } from "./store.ts"
import {
  type ActiveSession,
  concatFloat32,
  INTERRUPT_GRACE_MS,
  WHY_ALL_ZERO,
  WHY_QUIET,
  WHY_UNSUPPORTED,
} from "./types.ts"
import { pump, reconcileState } from "./upload.ts"

// --- Global online / visibility listeners (only kept alive while active or waiting) ---

function needsGlobalListeners(): boolean {
  if (state.active) return true
  for (const t of state.takes.values()) {
    if (t.state === "ending" || t.state === "waits") return true
  }
  return false
}

const onOnline = () => {
  const now = Date.now()
  state.globalRetryUntil = 0
  for (const t of state.takes.values()) {
    if (t.recordingOnly && t.state === "waits") reconcileState(t)
    for (const p of t.pieces) {
      if (!p.done && !p.inFlight) p.nextTryAt = Math.min(p.nextTryAt, now)
    }
  }
  pump()
}

const onVisibilityChange = () => {
  if (typeof document === "undefined") return
  if (!document.hidden) {
    if (state.active && state.active.rec.state === "on") {
      void acquireWakeLock(state.active)
      if (state.active.ctx && state.active.ctx.state === "suspended") {
        void state.active.ctx.resume().catch(() => {})
      }
    }
    const now = Date.now()
    for (const t of state.takes.values()) {
      if (t.recordingOnly && t.state === "waits" && navigator.onLine) reconcileState(t)
      for (const p of t.pieces) {
        if (!p.done && !p.inFlight) p.nextTryAt = Math.min(p.nextTryAt, now)
      }
    }
    pump()
  } else if (state.active && state.active.rec.state === "on") {
    void flushSessionPcm(state.active)
  }
}

function syncGlobalListeners() {
  if (typeof window === "undefined" || typeof document === "undefined") return
  const need = needsGlobalListeners()
  if (need && !state.globalListenersAttached) {
    state.globalListenersAttached = true
    window.addEventListener("online", onOnline)
    document.addEventListener("visibilitychange", onVisibilityChange)
  } else if (!need && state.globalListenersAttached) {
    state.globalListenersAttached = false
    window.removeEventListener("online", onOnline)
    document.removeEventListener("visibilitychange", onVisibilityChange)
  }
}

onNotify(syncGlobalListeners)

// --- Session state transitions ---

export function switchToWholeFallback(sess: ActiveSession) {
  if (state.active !== sess || sess.stopping || sess.rec.whole) return
  teardownAudioGraph(sess)
  if (!sess.recorder || sess.recorder.state === "inactive") {
    // Neither AudioWorklet nor MediaRecorder could record.
    abortActiveWithFailure(sess, WHY_UNSUPPORTED)
    return
  }
  sess.rec.whole = true
  sess.rec.quiet = false
  if (sess.rec.why === WHY_QUIET || sess.rec.why === WHY_ALL_ZERO) sess.rec.why = undefined
  sess.rec.pieces = []
  sess.rec.early = undefined
  touch(sess.rec)
  void persistTakeMeta(sess.rec)
}

export function abortActiveWithFailure(sess: ActiveSession, why: string) {
  sess.stopping = true
  if (state.active === sess) state.active = null
  clearSessionTimersAndListeners(sess)
  releaseWakeLock(sess)
  teardownAudioGraph(sess)
  if (sess.recorder && sess.recorder.state !== "inactive") {
    try { sess.recorder.stop() } catch {}
  }
  stopStreamTracks(sess.stream)
  emitLevel(0)
  sess.rec.state = "failed"
  sess.rec.why = why
  sess.rec.finished = true
  sess.rec.recordingReady = true
  touch(sess.rec)
  void removeTake(sess.rec.id)
}

export async function finishSession(sess: ActiveSession, reasonWhy?: string) {
  if (sess.stopping) return
  sess.stopping = true
  if (state.active === sess) state.active = null

  const rec = sess.rec
  rec.seconds = Math.max(rec.seconds, Math.floor((Date.now() - rec.since) / 1000))
  if (reasonWhy) rec.finalWhy = reasonWhy
  if (rec.quiet) {
    rec.quiet = false
    if (rec.why === WHY_QUIET || rec.why === WHY_ALL_ZERO) rec.why = undefined
  }
  rec.state = "ending"

  clearSessionTimersAndListeners(sess)
  releaseWakeLock(sess)
  teardownAudioGraph(sess)
  emitLevel(0)

  // Keep the last moment of sound now: a joined piece may be read from it at once.
  void flushSessionPcm(sess)

  // Flush final speech piece immediately so Stop finishes quickly.
  if (!rec.recordingOnly && !rec.whole) {
    const tailPieces = sess.cutter.flush()
    for (const cut of tailPieces) {
      rec.pieces.push({
        n: rec.pieces.length,
        startSample: cut.startSample,
        endSample: cut.endSample,
        overlapped: cut.overlapped,
        samples: cut.samples,
        done: false,
        inFlight: false,
        tries: 0,
        nextTryAt: 0,
      })
    }
  }
  touch(rec)
  pump()

  // Stop MediaRecorder cleanly, wait for its final chunk, then stop mic tracks.
  await stopRecorderGracefully(sess)
  stopStreamTracks(sess.stream)
  if (sess.recorder) {
    sess.recorder.ondataavailable = null
    sess.recorder.onstop = null
    sess.recorder.onerror = null
    sess.recorder = undefined
  }
  await Promise.allSettled(sess.mediaWritePromises)
  await flushSessionPcm(sess)

  if (!state.takes.has(rec.id)) return

  // Build final recording Blob: 16 kHz mono WAV from kept PCM whenever worklet ran; original blob only when whole.
  const allPcm = sess.pcmAll.length > 0 ? concatFloat32(sess.pcmAll) : undefined
  const validMedia = !sess.recorderFailed && sess.mediaBlobs.length > 0 && sess.mediaBlobs.some(b => b.size > 0)
  const mediaBlob = validMedia ? new Blob(sess.mediaBlobs, { type: (rec.mediaType || sess.mediaBlobs[0]!.type || "audio/webm").split(";")[0]! }) : undefined
  const chosen = chooseRecording({
    whole: rec.whole,
    pcm: allPcm,
    media: mediaBlob,
    mediaType: rec.mediaType || sess.mediaBlobs[0]?.type,
    since: rec.since,
    seconds: rec.seconds,
  })
  if (chosen.blob) {
    rec.recording = chosen.blob
    rec.name = chosen.name
    rec.mediaType = chosen.type
    if (chosen.seconds !== undefined && chosen.seconds > 0) rec.seconds = chosen.seconds
    rec.peaks = chosen.peaks
  }

  rec.finished = true
  rec.recordingReady = true
  await persistTakeMeta(rec)
  reconcileState(rec)
  pump()
}

export function handleInterruption(sess: ActiveSession, reason: string) {
  if (state.active !== sess || sess.stopping || sess.interruptTimer) return
  void flushSessionPcm(sess)
  sess.interruptTimer = setTimeout(() => {
    sess.interruptTimer = undefined
    if (state.active === sess && !sess.stopping) {
      void finishSession(sess, reason)
    }
  }, INTERRUPT_GRACE_MS)
}

export function cancelInterruption(sess: ActiveSession) {
  if (sess.interruptTimer) {
    clearTimeout(sess.interruptTimer)
    sess.interruptTimer = undefined
  }
}
