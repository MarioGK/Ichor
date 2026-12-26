/** Shared constants and types for browser-side video preparation without pulling in film.ts on first load. */

export const DIRECT_AUDIO_LIMIT = 25_000_000

export type FilmStill = { at: number; blob: Blob }

export type PreparedFilm = {
  stills: FilmStill[]
  sound?: Blob[]
  missing: string[]
  length?: number
  silent?: boolean
}

export type PrepareFilmOpts = {
  /** Max file size (bytes) where MP4/WebM lets the server transcribe directly. Default 25 MB. */
  directAudioLimit?: number
  /** Max duration (seconds) of each extracted 16 kHz mono WAV part. Default 240 s (~7.68 MB). */
  wavPartSeconds?: number
  /** Max number of low-res scan steps across the video. Default 96. */
  maxSteps?: number
  /** Max wall-clock time (ms) for extracting stills before returning what was found. Default 25000. */
  maxMs?: number
  /** Max stills to return. Default 8. */
  maxStills?: number
  /** Max long side (px) for output JPEG stills. Default 1024. */
  maxSide?: number
}

export type FilmStep = {
  phase: "sound" | "stills" | "done"
  done: number
  total: number
  label: string
}
