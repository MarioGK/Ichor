/**
 * Restoring voice takes: resuming unfinished takes from IndexedDB on next page load,
 * and restoring a recently dropped recording within the 10 s undo window.
 */
import { Cutter } from "../cut.ts"
import { appendMedia, appendPcm, isMemoryOnly, listTakes, MEMORY_ONLY_NOTE, readMedia, readPcm, removeTake } from "../keep.ts"
import { chooseRecording, floatToInt16, SAMPLE_RATE } from "../wav.ts"
import {
  buildSnapshot,
  holdTabLock,
  isLockedByOtherTab,
  notify,
  persistTakeMeta,
  releaseTabLock,
  state,
} from "./store.ts"
import { cleanTarget, type PieceRecord, type TakeRecord, UNDO_WINDOW_MS, type Voice } from "./types.ts"
import { pump, reconcileState } from "./upload.ts"

export function ensureLoaded(person: string) {
  if (!person || state.loadedPersons.has(person) || state.loadingPersons.has(person)) return
  const task = loadPersonTakes(person).finally(() => {
    state.loadingPersons.delete(person)
  })
  state.loadingPersons.set(person, task)
}

async function loadPersonTakes(person: string): Promise<void> {
  const storedList = await listTakes(person)
  let changed = false

  for (const st of storedList) {
    if (state.takes.has(st.id) || st.textHandled) continue
    if (st.failed && st.pieces.every(p => p.done)) continue
    // If another live tab currently owns this take (recording or uploading), do not steal or delete it.
    if (await isLockedByOtherTab(st.id)) continue
    holdTabLock(st.id)

    const [pcm, media] = await Promise.all([readPcm(st.id, st.recordingOnly), readMedia(st.id)])
    if (state.takes.has(st.id)) continue

    const pieces: PieceRecord[] = (st.recordingOnly ? [] : st.pieces)
      .filter(p => p.done || pcm.length > p.startSample)
      .map(p => ({
        n: p.n,
        startSample: p.startSample,
        endSample: Math.min(pcm.length, p.endSample),
        overlapped: p.overlapped,
        rawText: p.text,
        lang: p.lang,
        done: p.done,
        failed: p.failed,
        inFlight: false,
        tries: 0,
        nextTryAt: 0,
        samples: !p.done && pcm.length > p.startSample
          ? pcm.subarray(p.startSample, Math.min(pcm.length, p.endSample))
          : undefined,
      }))

    // Cut any uncut audio saved before a reload/crash.
    if (!st.recordingOnly && !st.whole && !st.finished && pcm.length > 0) {
      const tailStart = pieces.length > 0 ? pieces[pieces.length - 1]!.endSample : 0
      if (pcm.length > tailStart) {
        const cutter = new Cutter()
        cutter.wait()
        const tail = pcm.subarray(tailStart)
        const { pieces: mid } = cutter.push(tail)
        const end = cutter.flush()
        for (const cut of [...mid, ...end]) {
          pieces.push({
            n: pieces.length,
            startSample: tailStart + cut.startSample,
            endSample: tailStart + cut.endSample,
            overlapped: cut.overlapped,
            samples: cut.samples,
            done: false,
            inFlight: false,
            tries: 0,
            nextTryAt: 0,
          })
        }
      }
    }

    const mediaBlob = media.length > 0
      ? new Blob(media.map(m => m.data), { type: (st.mediaType || media[0]!.type || "audio/webm").split(";")[0]! })
      : undefined
    const chosen = chooseRecording({
      whole: st.whole,
      pcm: pcm.length > 0 ? pcm : undefined,
      media: mediaBlob,
      mediaType: st.mediaType || media[0]?.type,
      since: st.since,
      seconds: st.seconds,
    })
    const recording = chosen.blob
    const name = chosen.name || st.mediaName
    const mediaType = chosen.type || st.mediaType
    const peaks = chosen.peaks

    // Nothing usable was saved before the crash: remove orphan record.
    if (!recording && pieces.length === 0) {
      releaseTabLock(st.id)
      void removeTake(st.id)
      continue
    }

    const seconds = chosen.seconds ?? Math.max(st.seconds, Math.floor(pcm.length / SAMPLE_RATE))
    const rec: TakeRecord = {
      id: st.id,
      person: st.person,
      field: st.field,
      target: cleanTarget(st.target),
      state: "ending",
      since: st.since,
      seconds,
      recordingOnly: st.recordingOnly,
      whole: st.whole,
      resumed: true,
      quiet: false,
      finalWhy: st.why,
      storageNote: isMemoryOnly() ? MEMORY_ONLY_NOTE : undefined,
      name,
      recording,
      peaks,
      mediaType,
      pieces,
      rawSamples: Math.max(st.rawSamples, pcm.length),
      pcmSeq: Math.ceil(pcm.length / SAMPLE_RATE),
      mediaSeq: media.length,
      finished: true,
      recordingReady: true,
      snapshot: null as unknown as Voice,
    }
    rec.snapshot = buildSnapshot(rec)
    state.takes.set(rec.id, rec)
    reconcileState(rec)
    void persistTakeMeta(rec)
    changed = true
  }

  state.loadedPersons.add(person)
  if (changed) {
    notify()
    pump()
  }
}

export function undo(): boolean {
  if (!state.dropped) return false
  const snap = state.dropped
  state.dropped = null
  if (state.undoTimer) {
    clearTimeout(state.undoTimer)
    state.undoTimer = undefined
  }
  if (Date.now() - snap.at >= UNDO_WINDOW_MS) return false

  const rec = snap.rec
  // Re-cut any uncut tail of PCM captured before drop().
  if (!rec.recordingOnly && !rec.whole && snap.pcm.length > 0) {
    const tailStart = rec.pieces.length > 0 ? rec.pieces[rec.pieces.length - 1]!.endSample : 0
    if (snap.pcm.length > tailStart) {
      const cutter = new Cutter()
      cutter.wait()
      const tail = snap.pcm.subarray(tailStart)
      const { pieces: mid } = cutter.push(tail)
      const end = cutter.flush()
      for (const cut of [...mid, ...end]) {
        rec.pieces.push({
          n: rec.pieces.length,
          startSample: tailStart + cut.startSample,
          endSample: tailStart + cut.endSample,
          overlapped: cut.overlapped,
          samples: cut.samples,
          done: false,
          inFlight: false,
          tries: 0,
          nextTryAt: 0,
        })
      }
    }
  }

  for (const p of rec.pieces) {
    p.inFlight = false
    p.nextTryAt = 0
  }

  const snapMediaBlob = snap.media.length > 0
    ? new Blob(snap.media.map(m => m.data), { type: (rec.mediaType || snap.media[0]!.type || "audio/webm").split(";")[0]! })
    : undefined
  const chosenUndo = chooseRecording({
    whole: rec.whole,
    pcm: snap.pcm.length > 0 ? snap.pcm : undefined,
    media: snapMediaBlob,
    mediaType: rec.mediaType || snap.media[0]?.type,
    since: rec.since,
    seconds: rec.seconds,
  })
  if (chosenUndo.blob) {
    rec.recording = chosenUndo.blob
    rec.name = chosenUndo.name
    rec.mediaType = chosenUndo.type
    if (chosenUndo.seconds !== undefined && chosenUndo.seconds > 0) rec.seconds = chosenUndo.seconds
    rec.peaks = chosenUndo.peaks
  }

  rec.finished = true
  rec.recordingReady = true
  rec.state = "ending"
  rec.quiet = false
  rec.early = undefined
  rec.snapshot = buildSnapshot(rec)
  state.takes.set(rec.id, rec)
  holdTabLock(rec.id)

  // Re-persist to IndexedDB so a reload won't lose the restored take.
  if (snap.pcm.length > 0) {
    void appendPcm(rec.id, 0, floatToInt16(snap.pcm))
  }
  for (let i = 0; i < snap.media.length; i++) {
    const m = snap.media[i]!
    void appendMedia(rec.id, i, m.data, m.type)
  }
  void persistTakeMeta(rec)

  reconcileState(rec)
  pump()
  return true
}
