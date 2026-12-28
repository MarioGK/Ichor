/**
 * One attachment pipeline for every file entering a composer:
 * look (4 KB magic bytes + kind + size) -> prepare photo -> resumable upload -> video stills & words.
 * Files run one after the other per chat, cancel cleanly at every step, and hold reloads while active.
 */
import { kindOf, type Kind } from "../kinds.ts"
import { ATTACHMENT_MAX_BYTES, MOST } from "../limits.ts"
import type { Film } from "../types.ts"
import { svgOrHtmlKind } from "./filecard.tsx"
import { nameFor } from "./filename.tsx"
import { DIRECT_AUDIO_LIMIT, type PreparedFilm } from "./film-limits.ts"
import { savedFilm } from "./film-refresh.ts"
import { getLoadedUpload, loadFilm, loadPhoto, loadUpload } from "./media-chunks.ts"
import { parseKind, type Target } from "./outbox.ts"
import { sniffPhoto } from "./photo-sniff.ts"
import { isConstrainedNetwork } from "./rtt.ts"
import { tooLargeMessage } from "./upload-limits.ts"
import type { Uploaded, UploadState, UploadTarget } from "./upload.ts"
import { clearLargeAudioHearing, needsBrowserWords, transcribeLargeAudio } from "./voice-message.tsx"
import "./attach.css"

export type AttachFile = {
  key: string
  name: string
  type: string
  size: number
  id?: string
  kind?: Kind
  odd?: string
  macros?: boolean
  /** True only once prepare, upload, and (for videos) stills/words are finished. */
  ready: boolean
  part: number
  /** True while a dropped or picked folder is still being zipped in the browser. */
  packing?: boolean
  /** Plain human status while in progress. */
  label?: string
  /** Quiet note on a ready video when stills or words are missing. */
  quiet?: string
  /** Object URL for a prepared displayable picture, sound or video. Never HEIC before conversion, never SVG/HTML. */
  preview?: string
  previewKind?: "picture" | "video" | "sound"
  seconds?: number
  peaks?: number[]
  takeId?: string
  voicePending?: boolean
  wordsStatus?: string
  wordsFailed?: string
  /** Plain error sentence when a step failed. */
  error?: string
  /** Whether a "Try again" button can help. */
  retry?: boolean
  /** Prepared displayable image File (for Mark without re-fetching). */
  blob?: File
  /** Original File before preparation (for Try again). */
  source?: File
  /** Destination workspace (for Try again). */
  target?: Target
  /** Marked copies are already rendered upright at full quality and skip photo preparation. */
  skipPrepare?: boolean
  /** Raw filename and fallback stem for nameless pasted/shared files. */
  rawName?: string
  stem?: string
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
export const attachActive = () => runningCount > 0 || (getLoadedUpload()?.active() ?? false)

// Remembers already-stored videos across a "Try again" if the lazy video chunk failed or timed out after upload.
const uploadedVideos = new WeakMap<File, { targetKey: string; media: Uploaded }>()

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException("Aborted", "AbortError"))
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      v => { signal.removeEventListener("abort", onAbort); resolve(v) },
      e => { signal.removeEventListener("abort", onAbort); reject(e) },
    )
  })
}

function ascii(b: Uint8Array, at: number, len: number): string {
  if (at < 0 || at + len > b.length) return ""
  let s = ""
  for (let i = 0; i < len; i++) s += String.fromCharCode(b[at + i]!)
  return s
}

function mimeForNameless(initial: { kind: Kind; type: string }, said: string): string {
  if (initial.kind === "html") return "text/html"
  if (initial.kind === "svg") return "image/svg+xml"
  const cleanSaid = (said || "").toLowerCase().split(";", 1)[0]!.trim()
  if (
    (initial.kind === "text" || initial.kind === "zip" || initial.kind === "unknown")
    && cleanSaid
    && cleanSaid !== "application/octet-stream"
    && !cleanSaid.startsWith("image/")
    && !cleanSaid.startsWith("video/")
    && !cleanSaid.startsWith("audio/")
  ) {
    return cleanSaid
  }
  return initial.kind !== "unknown" ? initial.type : cleanSaid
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
  rawName?: string
  stem?: string
  skipPrepare?: boolean
  speechEnabled: () => boolean
  patch: (x: Partial<AttachFile>) => void
  onError: (why: string, retry: boolean) => void
  heard?: (text?: string) => void
}

/** Starts one file through the serialized pipeline and returns a `stop()` function that cancels any step. */
export function startAttach(args: RunAttachArgs): () => void {
  const { chat, target, name, rawName, stem, skipPrepare, speechEnabled, patch, onError, heard } = args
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
      // 1. Look: check size before reading, sniffing, converting or uploading any file (including photos and videos).
      if (source.size === 0) {
        onError("That file is empty.", false)
        return
      }
      if (source.size > ATTACHMENT_MAX_BYTES) {
        const earlyName = (rawName !== undefined ? rawName : name).trim() || "file"
        onError(tooLargeMessage(source.size, source.type, earlyName), false)
        return
      }

      let head: Uint8Array
      try {
        head = new Uint8Array(await source.slice(0, 4096).arrayBuffer())
      } catch {
        if (cancelled) return
        onError("This file could not be read. Pick it again.", false)
        return
      }
      if (cancelled) return

      const said = source.type || "application/octet-stream"
      const trimmedRaw = (rawName !== undefined ? rawName : name).trim()
      const initial = kindOf({ head, name: trimmedRaw || "file", type: said })
      const resolvedName = trimmedRaw || nameFor(mimeForNameless(initial, said), stem ?? "file")
      const detected = trimmedRaw ? initial : kindOf({ head, name: resolvedName, type: said })
      const initialBlocked = svgOrHtmlKind({ name: resolvedName, type: detected.type, kind: detected.kind })

      patch({
        name: resolvedName,
        type: detected.type || said,
        kind: detected.kind,
        ...(detected.odd ? { odd: detected.odd } : {}),
        ...(detected.macros ? { macros: true } : {}),
      })

      const photoMime = initialBlocked ? undefined : sniffPhoto(head)
      const video = !initialBlocked && !photoMime && isVideoFile(head, source)
      const skipPhotoDecode = Boolean(photoMime && !skipPrepare && source.size > MOST)

      let workFile = source
      let uploadName = resolvedName

      if (skipPrepare && photoMime && photoMime !== "image/heic" && source.size <= MOST) {
        patch({ kind: "picture", preview: setPreview(workFile), previewKind: "picture", blob: workFile, type: photoMime })
      } else if (video && source.size <= MOST) {
        patch({ kind: "video", preview: setPreview(workFile), previewKind: "video" })
      } else if (!initialBlocked && detected.kind === "sound" && head.length && source.size <= MOST) {
        patch({ preview: setPreview(workFile), previewKind: "sound" })
      }

      // 2. Prepare photo: resize upright, strip location, convert HEIC on demand (only up to MOST to avoid decoding huge files into RAM).
      if (photoMime && !skipPrepare && !skipPhotoDecode) {
        patch({ label: "Making the photo smaller", part: 0.08 })
        let photoMod
        try {
          photoMod = await raceAbort(loadPhoto(), ac.signal)
        } catch {
          if (cancelled || ac.signal.aborted) return
          onError("Could not load the photo tools. Check the connection and try again.", true)
          return
        }
        if (cancelled) return

        let prepared
        try {
          prepared = await photoMod.preparePhoto(source, ac.signal)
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
        uploadName = workFile.name || resolvedName
        const preparedMime = workFile.type || photoMime
        if (workFile.size > ATTACHMENT_MAX_BYTES) {
          onError(tooLargeMessage(workFile.size, preparedMime, uploadName), false)
          return
        }

        if (isDisplayableImage(preparedMime)) {
          patch({
            name: uploadName,
            type: preparedMime,
            size: workFile.size,
            kind: "picture",
            preview: setPreview(workFile),
            previewKind: "picture",
            blob: workFile,
          })
        } else {
          patch({ name: uploadName, type: preparedMime, size: workFile.size, kind: "picture" })
        }
      }

      if (cancelled) return

      // 3. Upload via resumable /media/up.
      const uploadTarget: UploadTarget = { project: target.project, name: uploadName }
      const targetKey = `p:${target.project ?? ""}`
      const priorVideo = video ? uploadedVideos.get(source) : undefined

      let media: Uploaded
      if (priorVideo && priorVideo.targetKey === targetKey) {
        media = priorVideo.media
      } else {
        patch({ label: progressText(0, workFile.size), part: 0 })

        let uploadMod
        try {
          uploadMod = await raceAbort(loadUpload(), ac.signal)
        } catch {
          if (cancelled || ac.signal.aborted) return
          onError("Could not load the upload tools. Check the connection and try again.", true)
          return
        }
        if (cancelled) return

        const handle = uploadMod.send(workFile, uploadTarget, {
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
                label: progressText(s.total, s.total),
              })
            }
          },
        })
        stopUpload = () => handle.stop()

        try {
          media = await handle.done
        } catch (e) {
          stopUpload = undefined
          if (cancelled || (e instanceof uploadMod.UploadError && e.cancelled)) return
          const why = e instanceof Error && e.message ? e.message : "The upload failed. Try again."
          const retry = e instanceof uploadMod.UploadError ? e.retry : true
          onError(why, retry)
          return
        }
        stopUpload = undefined
        if (cancelled) return
      }

      // Let server-detected kind, odd, and macros win; never keep a preview for SVG, HTML, or non-media files.
      const finalKind = parseKind(media.kind) ?? detected.kind
      const finalOdd = typeof media.odd === "string" && media.odd.trim() ? media.odd : undefined
      const finalMacros = media.macros === true ? true : undefined
      const finalBlocked = svgOrHtmlKind({ name: media.name, type: media.type, kind: finalKind })
      const keepPreview = !finalBlocked && !skipPhotoDecode && (finalKind === "picture" || finalKind === "video" || finalKind === "sound")
      if (!keepPreview && previewUrl) {
        URL.revokeObjectURL(previewUrl)
        previewUrl = undefined
      }

      // Publishing ready synchronously releases a queued send. Wait for the final
      // piece to be stored first, including the time the browser takes to decode.
      const largeAudioSkipped = Boolean(speechEnabled() && finalKind === "sound" && workFile.size > MOST)
      if (speechEnabled() && needsBrowserWords(media) && workFile.size <= MOST) {
        const result = await transcribeLargeAudio(media.id, source, {
          signal: ac.signal,
          onProgress: p => patch({ wordsStatus: p.text }),
        })
        if (cancelled) {
          void clearLargeAudioHearing(media.id)
          return
        }
        patch({ wordsStatus: undefined })
        if (!result.ok) {
          await clearLargeAudioHearing(media.id)
          onError(result.error || "The words are missing. Try again.", true)
          return
        }
      }

      // A voice recording through /media/up still delivers its transcribed text.
      if (!media.skipVoiceSTT && media.type.startsWith("audio/") && heard) {
        heard(media.text)
      }

      if (!media.type.startsWith("video/")) {
        const readyQuiet = skipPhotoDecode
          ? "Over 50 MB · sent without resizing or location check"
          : largeAudioSkipped
            ? "Over 50 MB · no spoken words"
            : undefined
        patch({
          id: media.id,
          name: media.name,
          type: media.type,
          size: media.size,
          kind: finalKind,
          ...(finalKind === "sound" && { seconds: media.seconds, peaks: media.peaks }),
          odd: finalOdd,
          macros: finalMacros,
          part: 1,
          ready: true,
          label: undefined,
          quiet: readyQuiet,
          error: undefined,
          retry: undefined,
          stop: undefined,
          source: undefined,
          target: undefined,
          heard: undefined,
          ...(!keepPreview ? { preview: undefined, previewKind: undefined, blob: undefined } : {}),
        })
        return
      }

      // Videos above MOST skip browser decoding and full-file audio extraction to protect memory.
      if (workFile.size > MOST) {
        patch({
          id: media.id,
          name: media.name,
          type: media.type,
          size: media.size,
          kind: finalKind ?? "video",
          odd: finalOdd,
          macros: finalMacros,
          part: 1,
          ready: true,
          label: undefined,
          quiet: "Over 50 MB · no stills or words",
          error: undefined,
          retry: undefined,
          stop: undefined,
          source: undefined,
          target: undefined,
          heard: undefined,
        })
        return
      }

      // 4. Video: extract stills in the browser and transcribe words (bounded so a hanging speech service never stalls forever).
      uploadedVideos.set(source, { targetKey, media })
      patch({
        id: media.id,
        name: media.name,
        type: media.type,
        size: media.size,
        kind: finalKind ?? "video",
        odd: finalOdd,
        macros: finalMacros,
        part: 0.35,
        label: "Looking at the video",
      })

      let filmMod
      try {
        filmMod = await raceAbort(loadFilm(), ac.signal)
      } catch {
        if (cancelled || ac.signal.aborted) return
        onError("Could not load the video tools. Check the connection and try again.", true)
        return
      }
      if (cancelled) return

      let preparedFilm: PreparedFilm
      try {
        preparedFilm = await filmMod.prepareFilm(workFile, ac.signal)
      } catch {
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
      let quiet: string | undefined = "No stills or words"
      const filmDeadline = new AbortController()
      let timedOut = false
      const onParentAbort = () => filmDeadline.abort()
      ac.signal.addEventListener("abort", onParentAbort, { once: true })
      const deadlineMs = isConstrainedNetwork() ? 120_000 : CLIENT_FILM_DEADLINE_MS
      const deadlineTimer = setTimeout(() => {
        timedOut = true
        filmDeadline.abort()
      }, deadlineMs)

      try {
        finalMedia = await filmMod.sendFilm(media.id, preparedFilm, filmDeadline.signal, step => {
          if (cancelled) return
          if (step.phase === "sound") {
            const frac = 0.7 + 0.22 * (step.done / Math.max(1, step.total))
            patch({ part: frac, label: "Listening to the words" })
          } else if (step.phase === "stills") {
            patch({ part: 0.92, label: serverTranscribes ? "Listening to the words" : "Looking at the video" })
          }
        })
        quiet = filmQuietNote(finalMedia.film)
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
            finalMedia = await filmMod.sendFilm(media.id, fallback, fbAc.signal)
            quiet = filmQuietNote(finalMedia.film)
          } catch {
            if (cancelled) return
            if (fbAc.signal.aborted) {
              // The upload is safe. Only report missing parts confirmed by the live document.
              quiet = filmQuietNote(await savedFilm(media.id, ac.signal))
            }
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
      uploadedVideos.delete(source)

      patch({
        id: finalMedia.id,
        name: finalMedia.name,
        type: finalMedia.type,
        size: finalMedia.size,
        kind: parseKind(finalMedia.kind) ?? finalKind ?? "video",
        odd: typeof finalMedia.odd === "string" && finalMedia.odd.trim() ? finalMedia.odd : finalOdd,
        macros: finalMedia.macros === true ? true : finalMacros,
        part: 1,
        ready: true,
        label: undefined,
        quiet,
        error: undefined,
        retry: undefined,
        stop: undefined,
        source: undefined,
        target: undefined,
        heard: undefined,
      })
    } finally {
      runningCount = Math.max(0, runningCount - 1)
      if (cancelled && previewUrl) URL.revokeObjectURL(previewUrl)
    }
  })

  return stop
}
