/**
 * Browser audio capture resources: wake lock, PCM durability flushing,
 * MediaRecorder setup/stop, AudioWorklet graph setup/teardown, and stream cleanup.
 */
import { appendMedia, appendPcm, MEMORY_ONLY_NOTE } from "../keep.ts"
import { floatToInt16, SAMPLE_RATE } from "../wav.ts"
import { emitLevel, persistTakeMeta, state, touch } from "./store.ts"
import {
  type ActiveSession,
  concatFloat32,
  pickMediaMime,
  voiceFileName,
  type WakeLockHandle,
  WHY_ALL_ZERO,
  WHY_INTERRUPTED,
  WHY_LIMIT,
  WHY_QUIET,
  WORKLET_NAME,
  WORKLET_URL,
  WORKLET_WATCHDOG_MS,
} from "./types.ts"

// --- Wake Lock ---

export async function acquireWakeLock(sess: ActiveSession) {
  if (state.active !== sess || sess.stopping || typeof navigator === "undefined") return
  if (sess.wakeLock) return
  const nav = navigator as Navigator & { wakeLock?: { request(type: "screen"): Promise<WakeLockHandle> } }
  if (!nav.wakeLock?.request) return
  try {
    const sentinel = await nav.wakeLock.request("screen")
    if (state.active !== sess || sess.stopping) {
      void sentinel.release().catch(() => {})
      return
    }
    sess.wakeLock = sentinel
    sentinel.addEventListener?.("release", () => {
      if (sess.wakeLock === sentinel) sess.wakeLock = undefined
    })
  } catch {
    // Wake Lock can be denied in background tabs or battery saver; ignore quietly.
  }
}

export function releaseWakeLock(sess: ActiveSession) {
  const lock = sess.wakeLock
  sess.wakeLock = undefined
  if (lock) void lock.release().catch(() => {})
}

// --- Durability & Teardown ---

export async function flushSessionPcm(sess: ActiveSession): Promise<void> {
  if (!sess.pcmPending.length) return
  const batch = sess.pcmPending
  sess.pcmPending = []
  const joined = concatFloat32(batch)
  if (!joined.length) return
  const seq = sess.rec.pcmSeq++
  const ok = await appendPcm(sess.rec.id, seq, floatToInt16(joined))
  if (!ok && !sess.rec.storageNote && state.takes.has(sess.rec.id)) {
    sess.rec.storageNote = MEMORY_ONLY_NOTE
    touch(sess.rec)
  }
  await persistTakeMeta(sess.rec)
}

export function teardownAudioGraph(sess: ActiveSession) {
  if (sess.workletWatchdog) {
    clearTimeout(sess.workletWatchdog)
    sess.workletWatchdog = undefined
  }
  if (sess.worklet) {
    sess.worklet.port.onmessage = null
    try { sess.worklet.port.postMessage({ stop: true }) } catch {}
    try { sess.worklet.disconnect() } catch {}
    sess.worklet = undefined
  }
  if (sess.source) {
    try { sess.source.disconnect() } catch {}
    sess.source = undefined
  }
  if (sess.muteGain) {
    try { sess.muteGain.disconnect() } catch {}
    sess.muteGain = undefined
  }
  if (sess.ctx) {
    const ctx = sess.ctx
    sess.ctx = undefined
    if (ctx.state !== "closed") {
      void ctx.close().catch(() => {})
    }
  }
}

export function clearSessionTimersAndListeners(sess: ActiveSession) {
  if (sess.tickTimer) { clearInterval(sess.tickTimer); sess.tickTimer = undefined }
  if (sess.flushTimer) { clearInterval(sess.flushTimer); sess.flushTimer = undefined }
  if (sess.workletWatchdog) { clearTimeout(sess.workletWatchdog); sess.workletWatchdog = undefined }
  if (sess.interruptTimer) { clearTimeout(sess.interruptTimer); sess.interruptTimer = undefined }
  if (sess.earlyAbort) { sess.earlyAbort.abort(); sess.earlyAbort = undefined }
  for (const off of sess.cleanupListeners) {
    try { off() } catch {}
  }
  sess.cleanupListeners = []
}

export function stopStreamTracks(stream?: MediaStream) {
  if (!stream) return
  for (const track of stream.getTracks()) {
    try { track.stop() } catch {}
  }
}

export function stopRecorderGracefully(sess: ActiveSession): Promise<void> {
  const rec = sess.recorder
  if (!rec || rec.state === "inactive") {
    sess.recorderStopped = true
    return Promise.resolve()
  }
  return new Promise<void>(resolve => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(guard)
      sess.recorderStopped = true
      resolve()
    }
    const guard = setTimeout(finish, 1_500)
    const prevStop = rec.onstop
    rec.onstop = ev => {
      try { prevStop?.call(rec, ev) } catch {}
      finish()
    }
    try { rec.stop() } catch { finish() }
  })
}

// --- MediaRecorder & AudioWorklet setup ---

export function startMediaRecorder(sess: ActiveSession, stream: MediaStream) {
  const rec = sess.rec
  if (typeof MediaRecorder !== "undefined") {
    try {
      const mime = pickMediaMime()
      const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream)
      const cleanMime = (recorder.mimeType || mime || "audio/webm").split(";")[0]!
      rec.mediaType = cleanMime
      rec.name = voiceFileName(rec.since, cleanMime)
      sess.recorder = recorder

      recorder.ondataavailable = ev => {
        if (!ev.data || ev.data.size === 0) return
        sess.mediaBlobs.push(ev.data)
        const seq = rec.mediaSeq++
        const type = ev.data.type || cleanMime
        const writeP = ev.data.arrayBuffer().then(async buf => {
          sess.mediaBuffers.push({ data: buf, type })
          const ok = await appendMedia(rec.id, seq, buf, type)
          if (!ok && !rec.storageNote && state.takes.has(rec.id)) {
            rec.storageNote = MEMORY_ONLY_NOTE
            touch(rec)
          }
        }).catch(() => {})
        sess.mediaWritePromises.push(writeP)
      }
      recorder.onerror = () => {
        sess.recorderFailed = true
      }
      recorder.start(1000)
    } catch {
      sess.recorderFailed = true
      sess.recorder = undefined
    }
  } else {
    sess.recorderFailed = true
  }
}

export type WorkletCallbacks = {
  onPieces: () => void
  onLimit: (why: string) => void
  onFallback: () => void
  onInterrupt: (why: string) => void
  onResume: () => void
}

export async function attachWorklet(
  sess: ActiveSession,
  stream: MediaStream,
  gen: number,
  cb: WorkletCallbacks,
): Promise<boolean | "cancelled"> {
  const ctx = sess.ctx
  const rec = sess.rec
  if (ctx && ctx.audioWorklet && typeof ctx.audioWorklet.addModule === "function") {
    try {
      if (ctx.state === "suspended") await ctx.resume().catch(() => {})
      await ctx.audioWorklet.addModule(WORKLET_URL)
      if (state.active !== sess || gen !== state.startGen || sess.stopping) {
        stopStreamTracks(stream)
        if (sess.recorder && sess.recorder.state !== "inactive") {
          try { sess.recorder.stop() } catch {}
        }
        teardownAudioGraph(sess)
        return "cancelled"
      }

      const source = ctx.createMediaStreamSource(stream)
      const worklet = new AudioWorkletNode(ctx, WORKLET_NAME)
      const muteGain = ctx.createGain()
      muteGain.gain.value = 0

      source.connect(worklet)
      worklet.connect(muteGain)
      muteGain.connect(ctx.destination)

      sess.source = source
      sess.worklet = worklet
      sess.muteGain = muteGain

      worklet.port.onmessage = ev => {
        if (state.active !== sess || sess.stopping) return
        const payload = ev.data as { samples?: Float32Array; zero?: boolean } | Float32Array
        const frame = payload instanceof Float32Array ? payload : payload?.samples
        if (!frame || !frame.length) return

        if (!sess.gotWorkletFrame) {
          sess.gotWorkletFrame = true
          if (sess.workletWatchdog) {
            clearTimeout(sess.workletWatchdog)
            sess.workletWatchdog = undefined
          }
        }

        const frameZero = payload instanceof Float32Array ? false : payload?.zero === true
        if (!frameZero) {
          for (let i = 0; i < frame.length; i++) {
            if (frame[i] !== 0) { sess.allSamplesZero = false; break }
          }
        }

        sess.pcmAll.push(frame)
        sess.pcmPending.push(frame)
        rec.rawSamples += frame.length

        const { pieces, info } = sess.cutter.push(frame)
        emitLevel(info.loudness)

        if (info.speech) {
          sess.lastHeardAt = Date.now()
          if (rec.quiet) {
            rec.quiet = false
            if (rec.why === WHY_QUIET || rec.why === WHY_ALL_ZERO) rec.why = undefined
            touch(rec)
          }
        }

        if (!rec.recordingOnly && pieces.length > 0) {
          for (const cut of pieces) {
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
          sess.cutter.wait()
          touch(rec)
          void flushSessionPcm(sess)
          cb.onPieces()
        }

        if (rec.rawSamples / SAMPLE_RATE >= sess.mostSec) {
          cb.onLimit(WHY_LIMIT)
        }
      }

      // If AudioWorklet delivers nothing within 2 s, fall back to MediaRecorder-only mode.
      sess.workletWatchdog = setTimeout(() => {
        sess.workletWatchdog = undefined
        if (state.active === sess && !sess.stopping && !sess.gotWorkletFrame) {
          cb.onFallback()
        }
      }, WORKLET_WATCHDOG_MS)

      // Monitor AudioContext state changes (iOS phone call / lock screen 'interrupted' or 'suspended').
      const onCtxState = () => {
        if (state.active !== sess || sess.stopping || !sess.ctx) return
        const st = sess.ctx.state as string
        if (st === "interrupted" || st === "suspended") {
          void sess.ctx.resume().catch(() => {})
          cb.onInterrupt(WHY_INTERRUPTED)
        } else if (st === "running") {
          cb.onResume()
        }
      }
      ctx.addEventListener("statechange", onCtxState)
      sess.cleanupListeners.push(() => ctx.removeEventListener("statechange", onCtxState))

      return true
    } catch {
      teardownAudioGraph(sess)
      return false
    }
  }
  teardownAudioGraph(sess)
  return false
}
