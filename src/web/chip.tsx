/**
 * Composer attachment intake checks, persistence helpers, server metadata parsing, and kind icons.
 * Shared between `composer.tsx`, `attach-folder.tsx`, and `tray.tsx`.
 */
import { type Kind } from "../kinds.ts"
import { MOST } from "../limits.ts"
import type { AttachFile } from "./attach.ts"
import { svgOrHtmlKind } from "./filecard.tsx"
import { nameFor } from "./filename.tsx"
import { parseKind, parseStoredFile, type StoredFile } from "./outbox.ts"
import "./chip.css"

export const MAX_FILES = 10
export const MAX_BYTES = MOST

export type TrayFile = AttachFile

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

const RESIZABLE_PHOTO_MIME = /^image\/(jpeg|png|webp|heic|heif|avif)$/i
const RESIZABLE_PHOTO_EXT = /\.(jpe?g|png|webp|heic|heif|avif)$/i

/** Validates incoming files against empty, >50 MB (non-photo) and 10-file limits, building a plain notice for anything skipped. */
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
    const maybePhoto = RESIZABLE_PHOTO_MIME.test(file.type || "") || (!file.type && RESIZABLE_PHOTO_EXT.test(name))
    if (file.size > MAX_BYTES && !maybePhoto) {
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

/** Validates persisted `files <chat>` entries from localStorage; older entries without kind/odd/macros keep working, and interrupted uploads say to choose again. */
export function parseTrayFiles(raw: unknown, makeKey: () => string): AttachFile[] {
  if (!Array.isArray(raw)) return []
  const out: AttachFile[] = []
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const o = item as Record<string, unknown>
    const key = typeof o.key === "string" && o.key ? o.key : makeKey()
    if (o.pending === true) {
      const kind = parseKind(o.kind)
      out.push({
        key,
        name: String(o.name ?? "file"),
        type: String(o.type ?? "application/octet-stream"),
        size: typeof o.size === "number" && Number.isFinite(o.size) && o.size >= 0 ? o.size : 0,
        ...(kind ? { kind } : {}),
        ready: false,
        part: 0,
        error: "This file was still on its way. Choose it again.",
        retry: false,
      })
      continue
    }
    const file = parseStoredFile(item)
    if (!file) continue
    const quiet = typeof o.quiet === "string" && o.quiet.trim() ? o.quiet : undefined
    out.push({ ...file, key, ready: true, part: 1, ...(quiet ? { quiet } : {}) })
  }
  return out
}

/** Serializes ready and in-flight files for localStorage `files <chat>`, preserving validated kind, odd, macros, quiet, and pending. */
export function serializeTrayFiles(files: AttachFile[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (const f of files) {
    const kind = parseKind(f.kind)
    if (f.ready && typeof f.id === "string" && f.id.length > 0 && !f.error) {
      const odd = typeof f.odd === "string" && f.odd.trim() ? f.odd : undefined
      const macros = f.macros === true ? true : undefined
      out.push({
        key: f.key,
        id: f.id,
        name: f.name,
        type: f.type,
        size: f.size,
        ...(kind ? { kind } : {}),
        ...(odd ? { odd } : {}),
        ...(macros ? { macros: true } : {}),
        ...(f.quiet ? { quiet: f.quiet } : {}),
      })
    } else if (!f.ready && !f.error && !f.packing) {
      out.push({
        key: f.key,
        name: f.name,
        type: f.type,
        size: f.size,
        ...(kind ? { kind } : {}),
        pending: true,
      })
    }
  }
  return out
}

/** Converts ready tray files into `StoredFile` entries for the outbox. */
export function toStoredFiles(files: AttachFile[]): StoredFile[] {
  return files
    .filter((f): f is AttachFile & { id: string } => f.ready && typeof f.id === "string" && f.id.length > 0 && !f.error)
    .map(f => {
      const kind = parseKind(f.kind)
      const odd = typeof f.odd === "string" && f.odd.trim() ? f.odd : undefined
      const macros = f.macros === true ? true : undefined
      return {
        id: f.id,
        name: f.name,
        type: f.type,
        size: f.size,
        ...(kind ? { kind } : {}),
        ...(odd ? { odd } : {}),
        ...(macros ? { macros: true } : {}),
      }
    })
}

/** Rebuilds tray files from an outbox item (`editQueued`), keeping kind, odd, and macros. */
export function fromOutboxFiles(
  mediaIds: string[] | undefined,
  stored: StoredFile[] | undefined,
  liveMedia: Array<{ id: string; name: string; type: string; size: number; kind?: Kind; odd?: string; macros?: boolean }>,
  makeKey: () => string,
): AttachFile[] {
  return (mediaIds ?? []).map(id => {
    const info = stored?.find(f => f.id === id) ?? liveMedia.find(x => x.id === id)
    const kind = parseKind(info?.kind)
    const odd = typeof info?.odd === "string" && info.odd.trim() ? info.odd : undefined
    const macros = info?.macros === true ? true : undefined
    return {
      key: makeKey(),
      id,
      name: info?.name ?? "Attached file",
      type: info?.type ?? "application/octet-stream",
      size: typeof info?.size === "number" && Number.isFinite(info.size) ? info.size : 0,
      ready: true,
      part: 1,
      ...(kind ? { kind } : {}),
      ...(odd ? { odd } : {}),
      ...(macros ? { macros: true } : {}),
    }
  })
}

export type UploadOutcome =
  | { ok: true; patch: Partial<AttachFile>; revokePreview: boolean; heard?: string }
  | { ok: false; error: string }

/** Parses the JSON response of `POST /media` (used for voice recordings), letting server-detected kind, odd, and macros win. */
export function parseUploadResponse(responseText: string, status: number, current?: AttachFile): UploadOutcome {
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
  const blocked = svgOrHtmlKind({ name, type, kind })
  const keepPreview = !blocked && (kind === "picture" || kind === "video")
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
      ready: true,
      part: 1,
      label: undefined,
      error: undefined,
      retry: undefined,
      stop: undefined,
      source: undefined,
      target: undefined,
      heard: undefined,
      ...(revokePreview ? { preview: undefined, previewKind: undefined, blob: undefined } : {}),
    },
  }
}

// --- Icons (sharp forged lines matching filecard.tsx) ---

const KIND_PATHS: Record<Kind, string> = {
  pdf: "M6 3h9l4 4v14H6z M14 3v5h5 M9 13h6 M9 16.5h4",
  word: "M6 3h9l4 4v14H6z M14 3v5h5 M9 11.5h6 M9 14.5h6 M9 17.5h4",
  oldoffice: "M6 3h9l4 4v14H6z M14 3v5h5 M9 12h6 M9 15.5h5",
  excel: "M4 5h16v14H4z M4 10h16 M4 14.5h16 M10 10v9",
  table: "M4 5h16v14H4z M4 10h16 M4 14.5h16 M10 10v9",
  powerpoint: "M3 5h18v11H3z M12 16v4 M8 20h8 M7 9h6 M7 12.5h4",
  code: "M8.5 8L4.5 12l4 4 M15.5 8l4 4-4 4 M13.5 6.5l-3 11",
  html: "M4 5h16v14H4z M4 9h16 M9.5 12.5L7.5 14.5l2 2 M14.5 12.5l2 2-2 2",
  svg: "M5 5h4v4H5z M15 5h4v4h-4z M15 15h4v4h-4z M9 7h6 M17 9v6 M7 9v8h8",
  text: "M6 3h9l4 4v14H6z M14 3v5h5 M9 12h6 M9 15.5h5",
  zip: "M4 6h16v14H4z M4 10h16 M12 6v4 M10 14h4",
  archive: "M4 6h16v14H4z M4 10h16 M12 6v4 M10 14h4",
  program: "M12 3l9 9-9 9-9-9z M12 8.5v4.5 M12 15.5v1",
  picture: "M4 5h16v14H4z M8 15l3-4 3 3 2-2 3 3 M9 9.5h.01",
  sound: "M6 10h4l5-4v12l-5-4H6z M18 9a4 4 0 010 6",
  video: "M3 6h13v12H3z M16 10l5-3v10l-5-3z",
  unknown: "M6 3h9l4 4v14H6z M14 3v5h5",
}

export function ChipIcon({ kind }: { kind: Kind }) {
  return (
    <svg className="chip-svg" width={18} height={18} viewBox="0 0 24 24" aria-hidden="true">
      <path d={KIND_PATHS[kind]} />
    </svg>
  )
}
