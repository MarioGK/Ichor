/**
 * One attachment pipeline for every file entering a composer:
 * look (magic bytes + size) -> prepare photo -> resumable upload -> video stills & words.
 * Files run one after the other per chat, cancel cleanly at every step, and hold reloads while active.
 */
import { MOST } from "../limits.ts"
import type { Film } from "../types.ts"
import { DIRECT_AUDIO_LIMIT, prepareFilm, sendFilm, type PreparedFilm } from "./film.ts"
import type { Target } from "./outbox.ts"
import { preparePhoto, sniffPhoto } from "./photo.ts"
import { active as uploadActive, send as uploadSend, tooLargeMessage, UploadError, type UploadState, type UploadTarget } from "./upload.ts"
import "./attach.css"

export type AttachFile = {
  key: string
  name: string
  type: string
  size: number
  id?: string
  /** True only once prepare, upload, and (for videos) stills/words are finished. */
  ready: boolean
  part: number
  /** Plain human status while in progress. */
  label?: string
  /** Quiet note on a ready video when stills or words are missing. */
  quiet?: string
  /** Object URL for a prepared displayable picture or video. Never HEIC before conversion, never SVG/HTML. */
  preview?: string
  /** Plain error sentence when a step failed. */
  error?: string
  /** Whether a "Try again" button can help. */
  retry?: boolean
  /** Prepared displayable image File (for Mark without re-fetching). */
  blob?: File
  /** Original File before preparation (for Try again). */
  source?: File
  /** Destination room or workspace (for Try again). */
  target?: Target
  /** Marked copies are already rendered upright at full quality and skip photo preparation. */
  skipPrepare?: boolean
  /** Callback for audio recordings to deliver transcribed text. */
  heard?: (text?: string) => void
  /** Cancels any active or queued step for this file. */
  stop?: () => void
}

/** Raster formats that browsers display safely inside <img> and that Picture/Mark accept. */
export const isDisplayableImage = (type: string) => /^image\/(png|jpeg|gif|webp|avif)$/.test(type)

const HEIF_OR_AVIF_OR_M4A = new Set(["avif", "avis", "heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1", "M4A "])
const CLIENT_FILM_DEADLINE_MS = 35_000
const FALLBACK_STILLS_TIMEOUT_MS = 10_000

let runningCount = 0
export const attachActive = () => runningCount > 0 || uploadActive()

function ascii(b: Uint8Array, at: number, len: number): string {
  if (at < 0 || at + len > b.length) return ""
  let s = ""
  for (let i = 0; i < len; i++) s += String.fromCharCode(b[at + i]!)
  return s
}

/** Matches video containers by magic bytes (with audio/ excluded so voice recordings stay audio). */
function isVideoFile(head: Uint8Array, file: File): boolean {
  const mime = (file.type || "").split(";")[0]!.trim().toLowerCase()
  if (mime.startsWith("audio/")) return false
  if (head.length >= 12 && ascii(head, 4, 4) === "ftyp") {
    const brand = ascii(head, 8, 4)
    if (!HEIF_OR_AVIF_OR_M4A.has(brand)) return true
  }
  if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
    return true
  }
  if (head.length >= 4 && ascii(head, 0, 4) === "OggS") {
    return mime.startsWith("video/") || /\.ogv$/i.test(file.name)
  }
  return mime.startsWith("video/")
}

/** Plain byte progress text, e.g. "12 of 48 MB" or "420 of 850 KB". */
export function progressText(sent: number, total: number): string {
  const clamped = Math.max(0, Math.min(sent, total))
  if (total >= 1024 * 1024) {
    const fmt = (n: number) => {
      const v = n / (1024 * 1024)
      if (total >= 10 * 1024 * 1024) return String(Math.round(v))
      return v >= 10 || Math.abs(v - Math.round(v)) < 0.05 ? String(Math.round(v)) : v.toFixed(1)
    }
    return `${fmt(clamped)} of ${fmt(total)} MB`
  }
  if (total >= 1024) {
    return `${Math.round(clamped / 1024)} of ${Math.max(1, Math.round(total / 1024))} KB`
  }
  return `${clamped} of ${total} B`
}

/** Quiet summary shown on a ready video in the tray when stills or spoken words are missing. */
export function filmQuietNote(film?: Film): string | undefined {
  if (!film?.missing?.length) return undefined
  const noStills = film.stills.length === 0
  const noWords = !film.words && film.missing.some(m => /word|speech|transcrib|sound/i.test(m))
  if (noStills && noWords) return "No stills or words"
  if (noStills) return "No stills"
  if (noWords) return "No spoken words"
  return film.missing[0]
}

// Per-chat FIFO queue so files added together run one after the other.
const queues = new Map<string, Promise<void>>()

function enqueueWork(chat: string, fn: () => Promise<void>) {
  const prev = queues.get(chat) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  queues.set(chat, next)
  void next.finally(() => {
    if (queues.get(chat) === next) queues.delete(chat)
  })
}

export type RunAttachArgs = {
  chat: string
  target: Target
  file: Blob
  name: string
  skipPrepare?: boolean
  speechEnabled: () => boolean
  patch: (x: Partial<AttachFile>) => void
  onError: (why: string, retry: boolean) => void
  heard?: (text?: string) => void
}

/** Starts one file through the serialized pipeline and returns a `stop()` function that cancels any step. */
export function startAttach(args: RunAttachArgs): () => void {
  const { chat, target, name, skipPrepare, speechEnabled, patch, onError, heard } = args
  const source = args.file instanceof File
    ? args.file
    : new File([args.file], name, { type: args.file.type || "application/octet-stream" })

  let cancelled = false
  const ac = new AbortController()
  let stopUpload: (() => void) | undefined

  const stop = () => {
    if (cancelled) return
    cancelled = true
    ac.abort()
    stopUpload?.()
    stopUpload = undefined
  }

  enqueueWork(chat, async () => {
    if (cancelled) return
    runningCount++
    let previewUrl: string | undefined
    const setPreview = (blob: Blob) => {
      if (previewUrl) URL.revokeObjectURL(previewUrl)
      previewUrl = URL.createObjectURL(blob)
      return previewUrl
    }

    try {
      // 1. Look: sniff magic bytes and judge size before sending anything.
      if (source.size === 0) {
        onError("That file is empty.", false)
        return
      }

      let head: Uint8Array
      try {
        head = new Uint8Array(await source.slice(0, 512).arrayBuffer())
      } catch {
        if (cancelled) return
        onError("This file could not be read. Pick it again.", false)
        return
      }
      if (cancelled) return

      const photoMime = sniffPhoto(head)
      const video = !photoMime && isVideoFile(head, source)

      // Videos and other non-photo files (and marked copies) are judged before any work or upload.
      if (!photoMime || skipPrepare) {
        if (source.size > MOST) {
          onError(tooLargeMessage(source.size, source.type, name), false)
          return
        }
      }

      let workFile = source

      if (skipPrepare && photoMime && photoMime !== "image/heic") {
        patch({ preview: setPreview(workFile), blob: workFile, type: photoMime })
      } else if (video) {
        patch({ preview: setPreview(workFile) })
      }

      // 2. Prepare photo: resize upright, strip location, convert HEIC on demand.
      if (photoMime && !skipPrepare) {
        patch({ label: "Making the photo smaller", part: 0.08 })
        let prepared
        try {
          prepared = await preparePhoto(source, ac.signal)
        } catch (e) {
          if (cancelled || ac.signal.aborted) return
          onError(e instanceof Error && e.message ? e.message : "This photo could not be opened here. Send it as JPEG.", false)
          return
        }
        if (cancelled) return

        if (prepared.note) {
          onError(prepared.note, /too long/i.test(prepared.note))
          return
        }

        workFile = prepared.file
        const preparedMime = workFile.type || photoMime
        if (workFile.size > MOST) {
          onError(tooLargeMessage(workFile.size, preparedMime, workFile.name), false)
          return
        }

        if (isDisplayableImage(preparedMime)) {
          patch({
            name: workFile.name,
            type: preparedMime,
            size: workFile.size,
            preview: setPreview(workFile),
            blob: workFile,
          })
        } else {
          patch({ name: workFile.name, type: preparedMime, size: workFile.size })
        }
      }

      if (cancelled) return

      // 3. Upload via resumable /media/up. A room upload sends only `room` so guests are never rejected on `project`.
      const uploadTarget: UploadTarget = target.room
        ? { room: target.room, name: workFile.name }
        : { project: target.project, name: workFile.name }

      patch({ label: progressText(0, workFile.size), part: 0 })

      const handle = uploadSend(workFile, uploadTarget, {
        onState(s: UploadState) {
          if (cancelled) return
          if (s.state === "up") {
            const frac = s.total > 0 ? Math.min(0.99, s.sent / s.total) : 0
            patch({ part: frac, label: progressText(s.sent, s.total) })
          } else if (s.state === "wait") {
            const frac = s.total > 0 ? Math.min(0.99, s.sent / s.total) : 0
            patch({ part: frac, label: "Waits for the connection, then goes on" })
          } else if (s.state === "storing") {
            patch({
              part: 0.99,
              label: workFile.type.startsWith("audio/") && speechEnabled()
                ? "Listening to the words"
                : progressText(s.total, s.total),
            })
          }
        },
      })
      stopUpload = () => handle.stop()

      let media
      try {
        media = await handle.done
      } catch (e) {
        stopUpload = undefined
        if (cancelled || (e instanceof UploadError && e.cancelled)) return
        const why = e instanceof Error && e.message ? e.message : "The upload failed. Try again."
        const retry = e instanceof UploadError ? e.retry : true
        onError(why, retry)
        return
      }
      stopUpload = undefined
      if (cancelled) return

      // A voice recording through /media/up still delivers its transcribed text.
      if (media.type.startsWith("audio/") && heard) {
        heard(media.text)
      }

      if (!media.type.startsWith("video/")) {
        patch({
          id: media.id,
          name: media.name,
          type: media.type,
          size: media.size,
          part: 1,
          ready: true,
          label: undefined,
          quiet: undefined,
          error: undefined,
          retry: undefined,
        })
        return
      }

      // 4. Video: extract stills in the browser and transcribe words (bounded so a hanging speech service never stalls forever).
      patch({
        id: media.id,
        name: media.name,
        type: media.type,
        size: media.size,
        part: 0.35,
        label: "Looking at the video",
      })

      let preparedFilm: PreparedFilm
      try {
        preparedFilm = await prepareFilm(workFile, ac.signal)
      } catch (e) {
        if (cancelled || ac.signal.aborted) return
        preparedFilm = {
          stills: [],
          missing: ["The pictures could not be made, because this browser cannot open the video."],
        }
      }
      if (cancelled) return

      const hasSoundParts = (preparedFilm.sound?.length ?? 0) > 0
      const serverTranscribes =
        !preparedFilm.silent &&
        !hasSoundParts &&
        (media.type === "video/mp4" || media.type === "video/webm") &&
        workFile.size <= DIRECT_AUDIO_LIMIT &&
        speechEnabled()

      patch({
        part: 0.7,
        label: hasSoundParts || serverTranscribes ? "Listening to the words" : "Looking at the video",
      })

      let finalMedia = media
      let filmSaved = false
      const filmDeadline = new AbortController()
      let timedOut = false
      const onParentAbort = () => filmDeadline.abort()
      ac.signal.addEventListener("abort", onParentAbort, { once: true })
      const deadlineTimer = setTimeout(() => {
        timedOut = true
        filmDeadline.abort()
      }, CLIENT_FILM_DEADLINE_MS)

      try {
        finalMedia = await sendFilm(media.id, preparedFilm, filmDeadline.signal, step => {
          if (cancelled) return
          if (step.phase === "sound") {
            const frac = 0.7 + 0.22 * (step.done / Math.max(1, step.total))
            patch({ part: frac, label: "Listening to the words" })
          } else if (step.phase === "stills") {
            patch({ part: 0.92, label: serverTranscribes ? "Listening to the words" : "Looking at the video" })
          }
        })
        filmSaved = true
      } catch {
        if (cancelled || ac.signal.aborted) return
        if (timedOut) {
          // Speech hung past the client limit: send stills right away without speech and tell the God what is missing.
          const fallback: PreparedFilm = {
            stills: preparedFilm.stills,
            length: preparedFilm.length,
            silent: true,
            missing: [...preparedFilm.missing, "The speech service took too long, so there are no spoken words."],
          }
          const fbAc = new AbortController()
          const fbTimer = setTimeout(() => fbAc.abort(), FALLBACK_STILLS_TIMEOUT_MS)
          const fbAbort = () => fbAc.abort()
          ac.signal.addEventListener("abort", fbAbort, { once: true })
          try {
            finalMedia = await sendFilm(media.id, fallback, fbAc.signal)
            filmSaved = true
          } catch {
            // Video itself is already stored; continue with a quiet missing note.
          } finally {
            clearTimeout(fbTimer)
            ac.signal.removeEventListener("abort", fbAbort)
          }
        }
      } finally {
        clearTimeout(deadlineTimer)
        ac.signal.removeEventListener("abort", onParentAbort)
      }

      if (cancelled) return

      const quiet = filmSaved
        ? filmQuietNote(finalMedia.film)
        : "No stills or words"

      patch({
        id: finalMedia.id,
        name: finalMedia.name,
        type: finalMedia.type,
        size: finalMedia.size,
        part: 1,
        ready: true,
        label: undefined,
        quiet,
        error: undefined,
        retry: undefined,
      })
    } finally {
      runningCount = Math.max(0, runningCount - 1)
      if (cancelled && previewUrl) URL.revokeObjectURL(previewUrl)
    }
  })

  return stop
}
