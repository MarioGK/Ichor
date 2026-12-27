/**
 * Browser voice recording and transcription engine.
 * Manages one active recording at a time across the page, cuts speech at pauses,
 * sends 16 kHz mono WAV pieces to POST /voice (max 2 in flight, in-order display,
 * one early preview for the first words, retry with backoff), waits out a used-up quota and
 * joins the waiting pieces meanwhile, keeps raw sound in IndexedDB every second,
 * resumes unfinished takes after reload, and cleans up all browser resources on exit.
 */
import { useEffect, useSyncExternalStore } from "react"
import { ensureLoaded, undo } from "./take/resume.ts"
import { drop, markTextHandled, startSession, stop, taken } from "./take/session.ts"
import { getVoiceForField, getWaitingSnapshot, state, subscribe } from "./take/store.ts"
import type { Target, Voice, VoicePart } from "./take/types.ts"

export type { Target, Voice, VoicePart }
export { drop, markTextHandled, stop, taken, undo }

// Request microphone with speech processing enabled (kept solely in this file per voice-message test).
async function requestMic(): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    })
  } catch (err) {
    if (err instanceof Error && err.name === "OverconstrainedError") {
      return await navigator.mediaDevices.getUserMedia({ audio: true })
    }
    throw err
  }
}

export function start(x: { field: string; person: string; target: Target; most?: number; recordingOnly?: boolean }): Promise<void> {
  return startSession(x, requestMic)
}

export function useVoice(field: string, person?: string): Voice | undefined {
  useEffect(() => {
    if (person) ensureLoaded(person)
  }, [person])
  return useSyncExternalStore(
    subscribe,
    () => getVoiceForField(field, person),
    () => getVoiceForField(field, person),
  )
}

export function waiting(person: string): Voice[] {
  ensureLoaded(person)
  return getWaitingSnapshot(person)
}

export function useWaiting(person: string): Voice[] {
  useEffect(() => {
    ensureLoaded(person)
  }, [person])
  return useSyncExternalStore(
    subscribe,
    () => getWaitingSnapshot(person),
    () => getWaitingSnapshot(person),
  )
}

export function level(listener: (loudness: number) => void): () => void {
  state.levelListeners.add(listener)
  return () => { state.levelListeners.delete(listener) }
}
