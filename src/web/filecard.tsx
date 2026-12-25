/**
 * Attachment cards for messages and quests, plus the lazy-mounted `<Files />` viewer host.
 * Keeps `viewer.tsx` (and `pdfview.ts` / `csv.ts`) out of the initial page load until a file is opened.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import { kindOf, label, type Kind } from "../kinds.ts"
import type { Media } from "../types.ts"
import { FileName } from "./filename.tsx"
import { openPicture } from "./picture-open.ts"
import { Icon, size } from "./ui.tsx"
import type { ViewerFile } from "./viewer.tsx"
import "./filecard.css"

const SAFE_IMAGE_MIME = /^image\/(png|jpeg|gif|webp|avif|heic)$/i
const DISPLAYABLE_IMAGE_MIME = /^image\/(png|jpeg|gif|webp|avif)$/i
const TEXT_EXTS = new Set(["txt", "md", "markdown", "log", "rst", "adoc", "text", "rtf"])
const ARCHIVE_EXTS = new Set(["7z", "rar", "gz", "tgz", "tar", "xz", "txz", "bz2", "tbz2", "zst", "lz4"])
const ZIP_EXTS = new Set(["zip", "odt", "ods", "odp", "odg", "odf", "epub"])
const WORD_EXTS = new Set(["docx", "docm", "dotx", "dotm"])
const EXCEL_EXTS = new Set(["xlsx", "xlsm", "xltx", "xltm"])
const PPT_EXTS = new Set(["pptx", "pptm", "potx", "potm", "ppsx", "ppsm"])
const OLD_OFFICE_EXTS = new Set(["doc", "xls", "ppt", "dot", "xlt", "pps"])

function fileExt(name: string): string {
  const slash = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\"))
  const base = (slash >= 0 ? name.slice(slash + 1) : name).trim()
  const dot = base.lastIndexOf(".")
  if (dot <= 0 || dot === base.length - 1) return ""
  return base.slice(dot + 1).toLowerCase()
}

/** True when a media doc claims to be SVG or HTML by kind, MIME type, or name ending. Never drawn inline. */
export function svgOrHtmlKind(media: Pick<Media, "name" | "type" | "kind">): "svg" | "html" | null {
  if (media.kind === "svg") return "svg"
  if (media.kind === "html") return "html"
  const mime = (media.type || "").toLowerCase().split(";", 1)[0]!.trim()
  const ext = fileExt(media.name)
  if (mime === "image/svg+xml" || mime.includes("svg") || ext === "svg" || ext === "svgz") return "svg"
  if (mime === "text/html" || mime === "application/xhtml+xml" || ext === "html" || ext === "htm" || ext === "xhtml") return "html"
  return null
}

/** Resolves a media document's Kind, handling legacy records without `kind` and always blocking SVG/HTML drawing. */
export function resolveKind(media: Pick<Media, "name" | "type" | "kind">): Kind {
  const blocked = svgOrHtmlKind(media)
  if (blocked) return blocked
  if (media.kind) return media.kind

  const mime = (media.type || "").toLowerCase().split(";", 1)[0]!.trim()
  const ext = fileExt(media.name)

  if (mime === "application/pdf" || ext === "pdf") return "pdf"
  if (mime === "text/csv" || mime === "application/csv" || mime === "text/tab-separated-values" || ext === "csv" || ext === "tsv") return "table"
  if (mime.includes("wordprocessingml") || mime.includes("ms-word") || WORD_EXTS.has(ext)) return "word"
  if (mime.includes("spreadsheetml") || mime.includes("ms-excel.sheet") || EXCEL_EXTS.has(ext)) return "excel"
  if (mime.includes("presentationml") || mime.includes("ms-powerpoint.presentation") || PPT_EXTS.has(ext)) return "powerpoint"
  if (mime === "application/msword" || mime === "application/vnd.ms-excel" || mime === "application/vnd.ms-powerpoint" || OLD_OFFICE_EXTS.has(ext)) return "oldoffice"
  if (mime === "application/zip" || mime === "application/x-zip-compressed" || ZIP_EXTS.has(ext)) return "zip"
  if (ARCHIVE_EXTS.has(ext)) return "archive"
  if (SAFE_IMAGE_MIME.test(mime)) return "picture"
  if (mime.startsWith("audio/")) return "sound"
  if (mime.startsWith("video/")) return "video"

  const probe = kindOf({ head: new Uint8Array(0), name: media.name, type: "text/plain" })
  if (probe.kind === "program" || probe.kind === "code" || probe.kind === "table" || probe.kind === "html" || probe.kind === "svg") {
    return probe.kind
  }
  if (
    mime === "text/plain"
    || mime.startsWith("text/")
    || mime === "application/json"
    || mime === "application/xml"
    || mime === "application/javascript"
    || mime === "application/typescript"
    || TEXT_EXTS.has(ext)
  ) {
    return "text"
  }
  return "unknown"
}

// --- Lazy viewer host (`<Files />` mounted once in app.tsx beside `<Share />`) ---

type ViewerModule = typeof import("./viewer.tsx")

type HostState = {
  mod: ViewerModule | null
  pending: ViewerFile | null
  error: string | null
}

let host: HostState = { mod: null, pending: null, error: null }
let loadPromise: Promise<ViewerModule> | null = null
let requestSeq = 0
let savedFocus: HTMLElement | null = null

const hostListeners = new Set<() => void>()
const subscribeHost = (fn: () => void) => (hostListeners.add(fn), () => void hostListeners.delete(fn))
const snapshotHost = () => host
const emitHost = () => { for (const fn of hostListeners) fn() }

function ensureViewer(): Promise<ViewerModule> {
  if (host.mod) return Promise.resolve(host.mod)
  if (!loadPromise) {
    loadPromise = import("./viewer.tsx").then(mod => {
      host = { ...host, mod }
      emitHost()
      return mod
    }).catch(err => {
      loadPromise = null
      throw err
    })
  }
  return loadPromise
}

function cancelPending() {
  requestSeq++
  const target = savedFocus
  savedFocus = null
  host = { ...host, pending: null, error: null }
  emitHost()
  if (target?.isConnected) requestAnimationFrame(() => { if (target.isConnected) target.focus() })
}

/** Opens a file in the in-chat viewer, loading the viewer module on first use. */
export function openViewer(file: ViewerFile): void {
  if (host.mod) {
    host.mod.openFile(file)
    return
  }
  const mySeq = ++requestSeq
  savedFocus = typeof document !== "undefined" && document.activeElement instanceof HTMLElement
    ? document.activeElement
    : null
  host = { ...host, pending: file, error: null }
  emitHost()

  void ensureViewer().then(mod => {
    if (requestSeq !== mySeq) return
    const target = savedFocus
    savedFocus = null
    host = { ...host, pending: null, error: null }
    emitHost()
    if (target?.isConnected && document.activeElement !== target) {
      try { target.focus({ preventScroll: true }) } catch {}
    }
    mod.openFile(file)
  }).catch(() => {
    if (requestSeq !== mySeq) return
    host = { ...host, error: "Could not open the file viewer. Check your connection or download the file." }
    emitHost()
  })
}

/** Mounted once in `app.tsx` beside `<Share />`. Loads `viewer.tsx` only when a file is opened. */
export function Files() {
  const { mod, pending, error } = useSyncExternalStore(subscribeHost, snapshotHost, snapshotHost)
  const fallbackRef = useRef<HTMLDivElement>(null)

  // While the viewer module itself is still loading (or failed), capture Escape so the page behind never moves.
  useEffect(() => {
    if (!pending) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        e.stopImmediatePropagation()
        cancelPending()
      }
    }
    addEventListener("keydown", onKey, true)
    return () => removeEventListener("keydown", onKey, true)
  }, [!!pending])

  useEffect(() => {
    if (pending && error) fallbackRef.current?.focus()
  }, [pending, error])

  const ViewerFiles = mod?.Files
  return (
    <>
      {ViewerFiles ? <ViewerFiles /> : null}
      {pending && !ViewerFiles ? (
        <div
          className="fc-load-back"
          onMouseDown={e => { if (e.target === e.currentTarget) cancelPending() }}
        >
          <div
            ref={fallbackRef}
            className="fc-load-sheet"
            role="dialog"
            aria-modal="true"
            aria-label={pending.name}
            tabIndex={-1}
          >
            <p className="fc-load-msg">{error ?? "Opening file…"}</p>
            <div className="fc-load-actions">
              {error ? (
                <button type="button" className="fc-load-btn" onClick={() => openViewer(pending)}>Try again</button>
              ) : null}
              <a
                className="button fc-load-btn"
                href={`/media/${encodeURIComponent(pending.id)}?download=1`}
                download={pending.name}
              >
                Download
              </a>
              <button type="button" className="quiet fc-load-btn" onClick={cancelPending}>Close</button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  )
}

// --- Icons ---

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

function KindIcon({ kind }: { kind: Kind }) {
  return (
    <svg className="fc-svg" width={18} height={18} viewBox="0 0 24 24" aria-hidden="true">
      <path d={KIND_PATHS[kind]} />
    </svg>
  )
}

function DownloadIcon() {
  return (
    <svg className="fc-svg" width={17} height={17} viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 4v11 M7.5 11.5L12 16l4.5-4.5 M5 19h14" />
    </svg>
  )
}

// --- Attachment renderer ---

export function FileAttachment({ id, media, onMark }: { id: string; media?: Media; onMark?: (file: File) => true | string | Promise<true | string> }) {
  const [broken, setBroken] = useState(false)
  const url = `/media/${encodeURIComponent(id)}`

  // Document not present (yet): show as before and never break.
  if (!media) {
    return (
      <a className="attached" href={url} target="_blank" rel="noreferrer">
        <Icon name="file" />
        <span>
          <b>Attached file</b>
        </span>
      </a>
    )
  }

  const downloadUrl = `${url}?download=1`
  const blocked = svgOrHtmlKind(media)
  const kind = resolveKind(media)
  const mime = (media.type || "").toLowerCase().split(";", 1)[0]!.trim()

  // Inline pictures, sound and video stay as they are, with a quiet >=44px Download that never blocks controls.
  // SVG and HTML are strictly excluded above regardless of MIME type or file name.
  if (!blocked && kind === "picture" && (SAFE_IMAGE_MIME.test(mime) || (media.kind === "picture" && !mime.includes("svg")))) {
    const canDisplay = !broken && (DISPLAYABLE_IMAGE_MIME.test(mime) || (media.kind === "picture" && mime !== "image/heic" && !/\.heic$/i.test(media.name)))
    if (!canDisplay) {
      return (
        <a className="attached" href={url} download={media.name} rel="noreferrer">
          <Icon name="file" />
          <span>
            <b>{media.name}</b>
            <small>{size(media.size)}</small>
          </span>
        </a>
      )
    }
    return (
      <div className="fc-media fc-media-pic" data-kind="picture" data-media-id={id}>
        <button
          type="button"
          className="shot"
          aria-label={`Open ${media.name}`}
          onClick={() => openPicture({ src: url, name: media.name, type: media.type, onMark })}
        >
          <img src={url} alt={media.name} loading="lazy" onError={() => setBroken(true)} />
        </button>
        <div className="fc-media-bar">
          <a
            className="fc-media-dl"
            href={downloadUrl}
            download={media.name}
            aria-label={`Download ${media.name}`}
            data-download="true"
          >
            <DownloadIcon />
            <span>Download</span>
          </a>
        </div>
        {media.odd ? <p className="fc-odd" role="note">{media.odd}</p> : null}
      </div>
    )
  }

  if (!blocked && kind === "sound") {
    return (
      <div className="fc-media fc-media-sound" data-kind="sound" data-media-id={id}>
        <div className="fc-sound-row">
          <audio src={url} controls preload="metadata" aria-label={media.name} />
          <a
            className="fc-media-dl"
            href={downloadUrl}
            download={media.name}
            aria-label={`Download ${media.name}`}
            data-download="true"
          >
            <DownloadIcon />
            <span>Download</span>
          </a>
        </div>
        {media.odd ? <p className="fc-odd" role="note">{media.odd}</p> : null}
      </div>
    )
  }

  if (!blocked && kind === "video") {
    return (
      <div className="fc-media fc-media-video" data-kind="video" data-media-id={id}>
        <video src={url} controls preload="metadata" playsInline aria-label={media.name} />
        <div className="fc-media-bar">
          <a
            className="fc-media-dl"
            href={downloadUrl}
            download={media.name}
            aria-label={`Download ${media.name}`}
            data-download="true"
          >
            <DownloadIcon />
            <span>Download</span>
          </a>
        </div>
        {media.odd ? <p className="fc-odd" role="note">{media.odd}</p> : null}
      </div>
    )
  }

  const isProgram = kind === "program"
  const hasWarn = isProgram || !!media.macros || !!media.odd
  const kindWord = label(kind, media.name)

  // Pass the viewer the exact metadata; when SVG/HTML was blocked on a picture/media doc, keep its safe kind so viewer never draws it.
  const viewerFile: ViewerFile = {
    id: media.id,
    name: media.name,
    type: media.type,
    size: media.size,
    kind: blocked && media.kind && media.kind !== "svg" && media.kind !== "html" ? media.kind : kind,
    ...(media.odd ? { odd: media.odd } : {}),
    ...(media.macros ? { macros: true } : {}),
  }

  return (
    <div
      className="fc-card"
      data-kind={kind}
      data-warn={hasWarn ? "true" : undefined}
      data-media-id={id}
    >
      <div className="fc-row">
        <button
          type="button"
          className="fc-open"
          onClick={() => openViewer(viewerFile)}
          aria-label={`Open ${media.name}`}
        >
          <span className="fc-icon" data-kind={kind} data-warn={isProgram ? "true" : undefined} aria-hidden="true">
            <KindIcon kind={kind} />
          </span>
          <span className="fc-info">
            <span className="fc-name">
              <FileName name={media.name} />
            </span>
            <span className="fc-meta">
              <span className="fc-kind" data-warn={isProgram ? "true" : undefined}>{kindWord}</span>
              <span className="fc-sep" aria-hidden="true">·</span>
              <span className="fc-size">{size(media.size)}</span>
              {isProgram ? <span className="fc-mark" data-mark="program">Not run</span> : null}
              {media.macros ? <span className="fc-mark" data-mark="macros">Macros</span> : null}
            </span>
          </span>
        </button>
        <a
          className="fc-dl"
          href={downloadUrl}
          download={media.name}
          aria-label={`Download ${media.name}`}
          title={`Download ${media.name}`}
          data-download="true"
        >
          <DownloadIcon />
          <span className="fc-dl-word">Download</span>
        </a>
      </div>
      {media.odd ? <p className="fc-odd" role="note">{media.odd}</p> : null}
    </div>
  )
}
