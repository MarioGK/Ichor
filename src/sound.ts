/**
 * Pure routing decision for one audio file, model and server:
 * sends sound directly ONLY when a real test on that server proved the model hears sound
 * and the file's type and size fit that provider's limits; otherwise sends words with a short plain reason.
 */
import { splitModel } from "./model-list.ts"

export const MiB = 1024 * 1024
export const MAX_ATTACHMENTS_PER_MESSAGE = 8

export const ANTIGRAVITY_MAX_EACH = 20 * MiB
export const ANTIGRAVITY_MAX_TOTAL = 30 * MiB
export const OTHER_ACP_MAX_TOTAL = 10 * MiB
export const CODEX_MAX_TOTAL = 50 * MiB

const ANTIGRAVITY_MIMES = new Set([
  "audio/aac",
  "audio/x-aac",
  "audio/flac",
  "audio/x-flac",
  "audio/mpeg",
  "audio/mp3",
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/ogg",
  "audio/wav",
  "audio/wave",
  "audio/x-wav",
  "audio/webm",
])

const ANTIGRAVITY_EXTS = new Set([".aac", ".flac", ".mp3", ".mp4", ".m4a", ".ogg", ".wav", ".webm"])
const OTHER_ACP_EXTS = new Set([".wav", ".m4a"])
const OTHER_ACP_MIMES = new Set(["audio/wav", "audio/wave", "audio/x-wav", "audio/mp4", "audio/m4a", "audio/x-m4a"])

export type SoundFileSpec = {
  name: string
  type: string
  size: number
}

export type HearingState = {
  real?: "heard" | "not" | "unknown"
  t3?: boolean
  maker?: boolean
  why?: string
}

export type DecideSoundInput = {
  file: SoundFileSpec
  model: string
  server: string
  hearing?: HearingState
  /** Bytes of audio already chosen as direct sound in this same message. */
  usedBytes?: number
  /** Count of audio attachments already chosen as direct sound in this same message. */
  usedCount?: number
  /** When true (e.g. after a previous non-limit failed sound turn), force words-only. */
  forceWords?: boolean
}

export type SoundDecision = {
  way: "sound" | "words"
  why: string
  /** True when this model/server has not been tested yet and the caller should start a background probe. */
  shouldTry?: boolean
}

function extOf(name: string): string {
  const dot = name.lastIndexOf(".")
  return dot > 0 ? name.slice(dot).toLowerCase() : ""
}

function baseMime(type: string): string {
  return type.split(";")[0]!.trim().toLowerCase()
}

/** Decides whether one audio file should be sent directly as sound or as transcribed words. */
export function decideSound(input: DecideSoundInput): SoundDecision {
  const { hearing, forceWords } = input

  if (forceWords) {
    return { way: "words", why: "Previous sound attempt failed; sending words" }
  }

  if (!hearing || !hearing.real || hearing.real === "unknown") {
    return { way: "words", why: "Model has not been tested for sound yet", shouldTry: true }
  }
  if (hearing.real !== "heard") {
    return { way: "words", why: "Model does not hear sound" }
  }

  return soundLimits(input)
}

export function soundLimits({ file, model, usedBytes = 0, usedCount = 0 }: Pick<DecideSoundInput, "file" | "model" | "usedBytes" | "usedCount">): SoundDecision {
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return { way: "words", why: "Audio file is empty" }
  }
  if (usedCount >= MAX_ATTACHMENTS_PER_MESSAGE) {
    return { way: "words", why: "Too many sound files in one message" }
  }

  const mime = baseMime(file.type)
  const ext = extOf(file.name)
  const { provider } = splitModel(model)

  if (provider === "antigravity") {
    if (!ANTIGRAVITY_MIMES.has(mime)) {
      return { way: "words", why: "Audio format is not supported directly" }
    }
    if (file.size > ANTIGRAVITY_MAX_EACH) {
      return { way: "words", why: "Audio file is over 20 MB" }
    }
    if (usedBytes + file.size > ANTIGRAVITY_MAX_TOTAL) {
      return { way: "words", why: "Total audio in this message is over 30 MB" }
    }
    return { way: "sound", why: "Sent as sound" }
  }

  if (provider === "codex") {
    if (!ANTIGRAVITY_EXTS.has(ext) || !mime.startsWith("audio/")) {
      return { way: "words", why: "Audio format is not supported directly" }
    }
    if (file.size > CODEX_MAX_TOTAL || usedBytes + file.size > CODEX_MAX_TOTAL) {
      return { way: "words", why: "Audio file is over 50 MB" }
    }
    return { way: "sound", why: "Sent as sound" }
  }

  // Other ACP providers accept only .wav and .m4a by name, at most 10 MiB together.
  if (!OTHER_ACP_EXTS.has(ext) || !OTHER_ACP_MIMES.has(mime)) {
    return { way: "words", why: "Only WAV and M4A can be sent directly to this model" }
  }
  if (usedBytes + file.size > OTHER_ACP_MAX_TOTAL) {
    return { way: "words", why: "Audio is over 10 MB for this model" }
  }
  return { way: "sound", why: "Sent as sound" }
}

/** Runs decideSound across a list of audio files in order, enforcing per-message total byte and count caps. */
export function decideSounds(
  files: readonly SoundFileSpec[],
  opts: { model: string; server: string; hearing?: HearingState; forceWords?: boolean },
): SoundDecision[] {
  let usedBytes = 0
  let usedCount = 0
  return files.map(file => {
    const decision = decideSound({
      file,
      model: opts.model,
      server: opts.server,
      hearing: opts.hearing,
      usedBytes,
      usedCount,
      forceWords: opts.forceWords,
    })
    if (decision.way === "sound") {
      usedBytes += file.size
      usedCount++
    }
    return decision
  })
}
