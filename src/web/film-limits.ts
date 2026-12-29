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
  directAudioLimit?: number
  wavPartSeconds?: number
  maxSteps?: number
  maxMs?: number
  maxStills?: number
  maxSide?: number
}

export type FilmStep = {
  phase: "sound" | "stills" | "done"
  done: number
  total: number
  label: string
}
