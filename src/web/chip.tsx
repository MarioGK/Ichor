/**
 * Composer attachment chips, file intake checks, magic-byte preview gating, and server metadata parsing.
 * Kept separate from `composer.tsx` so later tray rewrites touch only a minimal surface in the composer.
 */
import { kindOf, label, type Kind } from "../kinds.ts"
import { openViewer, resolveKind, svgOrHtmlKind } from "./filecard.tsx"
import { FileName, nameFor } from "./filename.tsx"
import type { IconName } from "./icons.tsx"
import { parseKind, parseStoredFile, type StoredFile, type Target } from "./outbox.ts"
import { Icon, size } from "./ui.tsx"
import { normalizePeaks, VoicePlayer } from "./voice-message.tsx"
import "./chip.css"

export const MAX_FILES = 10
export const MAX_BYTES = 50 * 1024 * 1024

export type TrayFile = {
  key: string
  name: string
  type: string
  size: number
  id?: string
  kind?: Kind
  odd?: string
  macros?: boolean
  part: number
  preview?: string
  previewKind?: "picture" | "video" | "sound"
  seconds?: number
  peaks?: number[]
  takeId?: string
  voicePending?: boolean
  wordsStatus?: string
  wordsFailed?: string
  packing?: boolean
  error?: string
  stop?: () => void
  /** Kept in memory while uploading or failed so "Try again" never asks the user to choose the file again. */
  file?: Blob
  target?: Target
  heard?: (text?: string) => void
}

export type PlannedFile = {
  file: File
  rawName: string
  name: string
  stem: string
}

export type IntakePlan = {
  accepted: PlannedFile[]
  note: string
}

function joinNames(names: string[]): string {
  if (names.length <= 3) return names.join(", ")
  return `${names.slice(0, 3).join(", ")} and ${names.length - 3} more`
}

/** Validates incoming files against empty, >50 MB and 10-file limits, building a plain notice for anything skipped. */
export function planIncoming(existingCount: number, incoming: Iterable<File>, fallbackStem = "file"): IntakePlan {
  const accepted: PlannedFile[] = []
  const emptyNames: string[] = []
  const tooBigNames: string[] = []
  let leftOut = 0
  let unnamed = 0

  for (const file of incoming) {
    const rawName = typeof file.name === "string" ? file.name.trim() : ""
    let stem = fallbackStem
    let name = rawName
    if (!name) {
      unnamed++
      stem = unnamed === 1 ? fallbackStem : `${fallbackStem}-${unnamed}`
      name = nameFor(file.type, stem)
    }
    if (file.size === 0) {
      emptyNames.push(name)
      continue
    }
    if (file.size > MAX_BYTES) {
      tooBigNames.push(name)
      continue
    }
    if (existingCount + accepted.length >= MAX_FILES) {
      leftOut++
      continue
    }
    accepted.push({ file, rawName, name, stem })
  }

  const parts: string[] = []
  if (tooBigNames.length === 1) {
    parts.push(`${tooBigNames[0]} is over 50 MB and was not attached.`)
  } else if (tooBigNames.length > 1) {
    parts.push(`${joinNames(tooBigNames)} are over 50 MB and were not attached.`)
  }
  if (emptyNames.length === 1) {
    parts.push(`${emptyNames[0]} is empty and was not attached.`)
  } else if (emptyNames.length > 1) {
    parts.push(`${joinNames(emptyNames)} are empty and were not attached.`)
  }
  if (leftOut > 0) {
    parts.push(`A message takes ${MAX_FILES} files at most. ${leftOut === 1 ? "1 file was" : `${leftOut} files were`} left out.`)
  }

  return { accepted, note: parts.join(" ") }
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

export type HeadInspection = {
  name: string
  type: string
  kind: Kind
  odd?: string
  macros?: boolean
  preview?: string
  previewKind?: "picture" | "video" | "sound"
}

/**
 * Inspects the first 4 KB with `kindOf()`.
 * Creates an object URL preview ONLY when magic bytes identify a real raster picture, sound, or video (never SVG or HTML).
 */
export async function inspectHead(file: Blob, rawName: string, fallbackStem = "file"): Promise<HeadInspection> {
  const head = new Uint8Array(await file.slice(0, 4096).arrayBuffer())
  const said = file.type || "application/octet-stream"
  const trimmed = rawName.trim()
  const initial = kindOf({ head, name: trimmed || "file", type: said })
  const name = trimmed || nameFor(mimeForNameless(initial, said), fallbackStem)
  const detected = trimmed ? initial : kindOf({ head, name, type: said })
  const blocked = svgOrHtmlKind({ name, type: detected.type, kind: detected.kind })
  const canPreview = head.length > 0 && !blocked && (detected.kind === "picture" || detected.kind === "video" || detected.kind === "sound")
  return {
    name,
    type: detected.type || said,
    kind: detected.kind,
    ...(detected.odd ? { odd: detected.odd } : {}),
    ...(detected.macros ? { macros: true } : {}),
    ...(canPreview ? { preview: URL.createObjectURL(file), previewKind: detected.kind as "picture" | "video" | "sound" } : {}),
  }
}

/** Validates persisted `files <chat>` entries from localStorage; older entries without kind/odd/macros keep working. */
export function parseTrayFiles(raw: unknown, makeKey: () => string): TrayFile[] {
  if (!Array.isArray(raw)) return []
  const out: TrayFile[] = []
  for (const item of raw) {
    const file = parseStoredFile(item)
    if (!file) continue
    const rawKey = (item as Record<string, unknown>).key
    const key = typeof rawKey === "string" && rawKey ? rawKey : makeKey()
    out.push({ ...file, key, part: 1 })
  }
  return out
}

/** Serializes ready files for localStorage `files <chat>`, preserving validated kind, odd, macros, seconds and peaks. */
export function serializeTrayFiles(files: TrayFile[]): Array<StoredFile & { key: string }> {
  return files
    .filter((f): f is TrayFile & { id: string } => typeof f.id === "string" && f.id.length > 0)
    .map(f => {
      const kind = parseKind(f.kind)
      const odd = typeof f.odd === "string" && f.odd.trim() ? f.odd : undefined
      const macros = f.macros === true ? true : undefined
      const seconds = typeof f.seconds === "number" && Number.isFinite(f.seconds) && f.seconds > 0 ? f.seconds : undefined
      const peaks = normalizePeaks(f.peaks)
      return {
        key: f.key,
        id: f.id,
        name: f.name,
        type: f.type,
        size: f.size,
        ...(kind ? { kind } : {}),
        ...(odd ? { odd } : {}),
        ...(macros ? { macros: true } : {}),
        ...(seconds !== undefined ? { seconds } : {}),
        ...(peaks ? { peaks } : {}),
      }
    })
}

/** Converts ready tray files into `StoredFile` entries for the outbox. */
export function toStoredFiles(files: TrayFile[]): StoredFile[] {
  return files
    .filter((f): f is TrayFile & { id: string } => typeof f.id === "string" && f.id.length > 0 && !f.error)
    .map(f => {
      const kind = parseKind(f.kind)
      const odd = typeof f.odd === "string" && f.odd.trim() ? f.odd : undefined
      const macros = f.macros === true ? true : undefined
      const seconds = typeof f.seconds === "number" && Number.isFinite(f.seconds) && f.seconds > 0 ? f.seconds : undefined
      const peaks = normalizePeaks(f.peaks)
      return {
        id: f.id,
        name: f.name,
        type: f.type,
        size: f.size,
        ...(kind ? { kind } : {}),
        ...(odd ? { odd } : {}),
        ...(macros ? { macros: true } : {}),
        ...(seconds !== undefined ? { seconds } : {}),
        ...(peaks ? { peaks } : {}),
      }
    })
}

/** Rebuilds tray files from an outbox item (`editQueued`), keeping kind, odd, macros, seconds and peaks. */
export function fromOutboxFiles(
  mediaIds: string[] | undefined,
  stored: StoredFile[] | undefined,
  liveMedia: Array<{ id: string; name: string; type: string; size: number; kind?: Kind; odd?: string; macros?: boolean; seconds?: number; peaks?: number[] }>,
  makeKey: () => string,
): TrayFile[] {
  return (mediaIds ?? []).map(id => {
    const info = stored?.find(f => f.id === id) ?? liveMedia.find(x => x.id === id)
    const kind = parseKind(info?.kind)
    const odd = typeof info?.odd === "string" && info.odd.trim() ? info.odd : undefined
    const macros = info?.macros === true ? true : undefined
    const seconds = typeof info?.seconds === "number" && Number.isFinite(info.seconds) && info.seconds > 0 ? info.seconds : undefined
    const peaks = normalizePeaks(info?.peaks)
    return {
      key: makeKey(),
      id,
      name: info?.name ?? "Attached file",
      type: info?.type ?? "application/octet-stream",
      size: typeof info?.size === "number" && Number.isFinite(info.size) ? info.size : 0,
      part: 1,
      ...(kind ? { kind } : {}),
      ...(odd ? { odd } : {}),
      ...(macros ? { macros: true } : {}),
      ...(seconds !== undefined ? { seconds } : {}),
      ...(peaks ? { peaks } : {}),
    }
  })
}

export type UploadOutcome =
  | { ok: true; patch: Partial<TrayFile>; revokePreview: boolean; heard?: string }
  | { ok: false; error: string }

/** Parses the JSON response of `POST /media`, letting server-detected kind, odd, and macros win. */
export function parseUploadResponse(responseText: string, status: number, current?: TrayFile): UploadOutcome {
  let r: Record<string, unknown> | undefined
  try {
    const parsed = JSON.parse(responseText)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) r = parsed as Record<string, unknown>
  } catch {}
  const media = r?.media && typeof r.media === "object" && !Array.isArray(r.media)
    ? r.media as Record<string, unknown>
    : r
  const id = typeof media?.id === "string" && media.id ? media.id : undefined
  if (status >= 300 || !id) {
    const wrong = typeof r?.wrong === "string" ? r.wrong : typeof r?.error === "string" ? r.error : undefined
    return { ok: false, error: wrong ?? (responseText.slice(0, 200) || `Ichor did not take the file (${status}).`) }
  }

  const name = typeof media?.name === "string" && media.name ? media.name : current?.name ?? "file"
  const type = typeof media?.type === "string" && media.type ? media.type : current?.type ?? "application/octet-stream"
  const serverKind = parseKind(media?.kind)
  const kind = serverKind ?? current?.kind
  const odd = typeof media?.odd === "string" && media.odd.trim() ? media.odd : undefined
  const macros = media?.macros === true ? true : undefined
  const seconds = typeof media?.seconds === "number" && Number.isFinite(media.seconds) && media.seconds > 0
    ? media.seconds
    : current?.seconds
  const peaks = normalizePeaks(Array.isArray(media?.peaks) ? (media.peaks as number[]) : undefined) ?? current?.peaks
  const blocked = svgOrHtmlKind({ name, type, kind })
  const keepPreview = !blocked && (kind === "picture" || kind === "video" || kind === "sound")
  const revokePreview = Boolean(current?.preview && !keepPreview)
  const heard = typeof r?.text === "string" ? r.text : typeof media?.text === "string" ? media.text : undefined

  return {
    ok: true,
    revokePreview,
    heard,
    patch: {
      id,
      name,
      type,
      kind,
      odd,
      macros,
      ...(seconds !== undefined ? { seconds } : {}),
      ...(peaks ? { peaks } : {}),
      part: 1,
      voicePending: false,
      error: undefined,
      stop: undefined,
      file: undefined,
      target: undefined,
      heard: undefined,
      ...(revokePreview ? { preview: undefined, previewKind: undefined } : {}),
    },
  }
}

// --- Icons (shared forged set from icons.tsx) ---

const KIND_ICONS: Record<Kind, IconName> = {
  pdf: "file",
  word: "note",
  oldoffice: "file",
  excel: "list",
  table: "list",
  powerpoint: "picture",
  code: "diff",
  html: "diff",
  svg: "picture",
  text: "note",
  zip: "archive",
  archive: "archive",
  program: "alert",
  picture: "picture",
  sound: "sound-on",
  video: "play",
  unknown: "file",
}

function ChipIcon({ kind }: { kind: Kind }) {
  return <Icon name={KIND_ICONS[kind]} size={18} />
}

function FileChip({
  file: f,
  onRemove,
  onRetry,
}: {
  file: TrayFile
  onRemove: (f: TrayFile) => void
  onRetry: (f: TrayFile) => void
}) {
  const blocked = svgOrHtmlKind({ name: f.name, type: f.type, kind: f.kind })
  const kind = resolveKind({ name: f.name, type: f.type, kind: f.kind })
  const kindWord = label(kind, f.name)
  const isReady = Boolean(f.id && !f.error)
  const isPacking = Boolean(f.packing && !f.id && !f.error)
  const isVoicePending = Boolean(f.voicePending && !f.id && !f.error)
  const isUploading = !f.id && !f.error && !isPacking && !isVoicePending
  const isProgram = kind === "program"
  const hasWarn = isProgram || Boolean(f.macros) || Boolean(f.odd)
  const pct = Math.max(0, Math.min(100, Math.round(f.part * 100)))

  // Previews ONLY for genuine raster pictures, sound, or video (magic-byte verified on upload, never SVG or HTML after reload).
  const mediaUrl = isReady ? `/media/${encodeURIComponent(f.id!)}` : undefined
  const imgSrc = !blocked && kind === "picture"
    ? (f.preview && f.previewKind === "picture" ? f.preview : mediaUrl)
    : undefined
  const videoSrc = !blocked && kind === "video"
    ? (f.preview && f.previewKind === "video" ? f.preview : mediaUrl)
    : undefined
  const soundSrc = !blocked && kind === "sound"
    ? (f.preview && f.previewKind === "sound" ? f.preview : mediaUrl)
    : undefined

  // Any ready file that is not picture, sound or video opens in the in-chat viewer on tap.
  const canOpen = Boolean(isReady && (blocked || (kind !== "picture" && kind !== "sound" && kind !== "video")))
  const canRetry = Boolean(f.error && f.file && f.target)

  if (!blocked && kind === "sound") {
    const isVoiceNote = Boolean(f.takeId) || /^voice-\d{4}-\d{2}-\d{2}T/.test(f.name)
    const statusNote = isUploading ? `Uploading, ${pct}%` : isVoicePending ? "Listening…" : undefined
    return (
      <li
        className="chip chip-sound"
        data-kind="sound"
        data-state={f.error ? "error" : isReady ? "ready" : isVoicePending ? "pending" : "uploading"}
        data-warn={hasWarn ? "true" : undefined}
        data-wrong={f.error ? "true" : undefined}
        data-media-id={f.id || undefined}
      >
        <b className="sr-only" aria-hidden="true">{f.name}</b>
        <div className="chip-row">
          <div className="chip-sound-main">
            {!isVoiceNote ? (
              <div className="chip-sound-meta">
                <span className="chip-sound-name"><FileName name={f.name} /></span>
                <span className="chip-size">{size(f.size)}</span>
              </div>
            ) : null}
            <VoicePlayer
              src={soundSrc}
              name={f.name}
              seconds={f.seconds}
              peaks={f.peaks}
              compact
              note={statusNote}
            />
          </div>
          <button
            type="button"
            className="chip-remove"
            aria-label={`Remove ${f.name}`}
            title={`Remove ${f.name}`}
            onClick={() => onRemove(f)}
          >
            <Icon name="close" size={15} />
          </button>
        </div>
        {f.error ? (
          <div className="chip-foot chip-foot-error" role="status">
            <span className="chip-error">{f.error}</span>
            {canRetry ? (
              <button
                type="button"
                className="chip-retry"
                onClick={() => onRetry(f)}
                aria-label={`Try again ${f.name}`}
              >
                <Icon name="fresh" size={15} />
                <span>Try again</span>
              </button>
            ) : null}
          </div>
        ) : f.odd ? (
          <p className="chip-odd" role="note">{f.odd}</p>
        ) : null}
        {f.wordsStatus ? (
          <p className="chip-sound-words" role="status">{f.wordsStatus}</p>
        ) : f.wordsFailed ? (
          <p className="chip-sound-words" data-missing="true" role="status">{f.wordsFailed}</p>
        ) : null}
        {isUploading ? (
          <span
            className="chip-bar"
            role="progressbar"
            aria-label={`Uploading ${f.name}`}
            aria-valuenow={pct}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <i style={{ width: `${pct}%` }} />
          </span>
        ) : null}
      </li>
    )
  }

  const open = () => {
    if (!canOpen || !f.id) return
    openViewer({
      id: f.id,
      name: f.name,
      type: f.type,
      size: f.size,
      kind: blocked && f.kind && f.kind !== "svg" && f.kind !== "html" ? f.kind : kind,
      ...(f.odd ? { odd: f.odd } : {}),
      ...(f.macros ? { macros: true } : {}),
    })
  }

  const thumb = isPacking ? (
    <span className="chip-icon" data-kind="folder" aria-hidden="true">
      <Icon name="folder" size={18} />
    </span>
  ) : imgSrc ? (
    <img className="chip-thumb" src={imgSrc} alt="" />
  ) : videoSrc ? (
    <video className="chip-thumb" src={videoSrc} muted preload="metadata" playsInline />
  ) : (
    <span className="chip-icon" data-kind={kind} data-warn={isProgram ? "true" : undefined} aria-hidden="true">
      <ChipIcon kind={kind} />
    </span>
  )

  const info = (
    <span className="chip-info">
      <span className="chip-name">
        <FileName name={f.name} />
      </span>
      <span className="chip-meta">
        <span className="chip-kind" data-warn={isProgram ? "true" : undefined}>{isPacking ? "Folder" : kindWord}</span>
        <span className="chip-sep" aria-hidden="true">·</span>
        {isPacking ? (
          <span className="chip-prog">Making zip…</span>
        ) : (
          <>
            <span className="chip-size">{size(f.size)}</span>
            {isUploading ? <span className="chip-prog">Uploading, {pct}%</span> : null}
            {isProgram ? <span className="chip-mark" data-mark="program">Not run</span> : null}
            {f.macros ? <span className="chip-mark" data-mark="macros">Macros</span> : null}
          </>
        )}
      </span>
    </span>
  )

  return (
    <li
      className="chip"
      data-kind={kind}
      data-state={f.error ? "error" : isReady ? "ready" : isPacking ? "packing" : "uploading"}
      data-warn={hasWarn ? "true" : undefined}
      data-wrong={f.error ? "true" : undefined}
      data-media-id={f.id || undefined}
    >
      <b className="sr-only" aria-hidden="true">{f.name}</b>
      <div className="chip-row">
        {canOpen ? (
          <button type="button" className="chip-main chip-open" onClick={open} aria-label={`Open ${f.name}`}>
            {thumb}
            {info}
          </button>
        ) : (
          <div className="chip-main">
            {thumb}
            {info}
          </div>
        )}
        <button
          type="button"
          className="chip-remove"
          aria-label={`Remove ${f.name}`}
          title={`Remove ${f.name}`}
          onClick={() => onRemove(f)}
        >
          <Icon name="close" size={15} />
        </button>
      </div>
      {f.error ? (
        <div className="chip-foot chip-foot-error" role="status">
          <span className="chip-error">{f.error}</span>
          {canRetry ? (
            <button
              type="button"
              className="chip-retry"
              onClick={() => onRetry(f)}
              aria-label={`Try again ${f.name}`}
            >
              <Icon name="fresh" size={15} />
              <span>Try again</span>
            </button>
          ) : null}
        </div>
      ) : f.odd ? (
        <p className="chip-odd" role="note">{f.odd}</p>
      ) : null}
      {isPacking ? (
        <span
          className="chip-bar"
          data-indeterminate="true"
          role="progressbar"
          aria-label={`Making zip for ${f.name}`}
        >
          <i />
        </span>
      ) : isUploading ? (
        <span
          className="chip-bar"
          role="progressbar"
          aria-label={`Uploading ${f.name}`}
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <i style={{ width: `${pct}%` }} />
        </span>
      ) : null}
    </li>
  )
}

export function Tray({
  files,
  onRemove,
  onRetry,
}: {
  files: TrayFile[]
  onRemove: (f: TrayFile) => void
  onRetry: (f: TrayFile) => void
}) {
  if (!files.length) return null
  return (
    <ul className="tray chip-tray" aria-label="Attached">
      {files.map(f => <FileChip key={f.key} file={f} onRemove={onRemove} onRetry={onRetry} />)}
    </ul>
  )
}
