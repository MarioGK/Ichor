/** Middle-truncated file name component (keeping the extension visible) and MIME-to-filename helper. */
import type { CSSProperties } from "react"

const WRAP_STYLE: CSSProperties = {
  display: "inline-flex",
  maxWidth: "100%",
  minWidth: 0,
  verticalAlign: "bottom",
  whiteSpace: "nowrap",
}

const HEAD_STYLE: CSSProperties = {
  flex: "0 1 auto",
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
}

const TAIL_STYLE: CSSProperties = {
  flex: "0 0 auto",
  whiteSpace: "pre",
}

const SR_STYLE: CSSProperties = {
  position: "absolute",
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: "hidden",
  clip: "rect(0, 0, 0, 0)",
  whiteSpace: "nowrap",
  border: 0,
  userSelect: "none",
}

/** Splits a file name so the head can take an ellipsis while the ending stays intact. */
export function splitName(name: string): { head: string; tail: string } {
  if (!name) return { head: "", tail: "" }
  const dot = name.lastIndexOf(".")
  if (dot > 0 && dot < name.length - 1) {
    const ext = name.slice(dot)
    if (ext.length >= 2 && ext.length <= 10) {
      const keepBefore = Math.min(3, Math.max(0, dot - 4))
      const cut = dot - keepBefore
      return { head: name.slice(0, cut), tail: name.slice(cut) }
    }
  }
  if (name.length <= 10) return { head: name, tail: "" }
  const tailLen = Math.min(6, Math.floor(name.length / 3))
  return { head: name.slice(0, name.length - tailLen), tail: name.slice(name.length - tailLen) }
}

/** Renders a file name cut in the middle when tight so the ending stays visible, with the full name as title and for screen readers. */
export function FileName({ name, className }: { name: string; className?: string }) {
  const { head, tail } = splitName(name)
  return (
    <span className={className ? `filename ${className}` : "filename"} title={name} style={WRAP_STYLE}>
      <span className="filename-head" aria-hidden="true" style={HEAD_STYLE}>{head}</span>
      {tail ? <span className="filename-tail" aria-hidden="true" style={TAIL_STYLE}>{tail}</span> : null}
      <span className="sr-only" style={SR_STYLE}>{name}</span>
    </span>
  )
}

const MIME_EXT: Record<string, string> = {
  // Office (OpenXML, macro-enabled, templates, legacy, OpenDocument)
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-word.document.macroenabled.12": "docm",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.template": "dotx",
  "application/vnd.ms-word.template.macroenabled.12": "dotm",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-excel.sheet.macroenabled.12": "xlsm",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.template": "xltx",
  "application/vnd.ms-excel.template.macroenabled.12": "xltm",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/vnd.ms-powerpoint.presentation.macroenabled.12": "pptm",
  "application/vnd.openxmlformats-officedocument.presentationml.template": "potx",
  "application/vnd.ms-powerpoint.template.macroenabled.12": "potm",
  "application/vnd.openxmlformats-officedocument.presentationml.slideshow": "ppsx",
  "application/vnd.ms-powerpoint.slideshow.macroenabled.12": "ppsm",
  "application/msword": "doc",
  "application/vnd.ms-excel": "xls",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.oasis.opendocument.text": "odt",
  "application/vnd.oasis.opendocument.spreadsheet": "ods",
  "application/vnd.oasis.opendocument.presentation": "odp",
  "application/vnd.oasis.opendocument.graphics": "odg",
  "application/rtf": "rtf",
  "text/rtf": "rtf",

  // PDF & archives
  "application/pdf": "pdf",
  "application/zip": "zip",
  "application/x-zip-compressed": "zip",
  "application/gzip": "gz",
  "application/x-gzip": "gz",
  "application/x-tar": "tar",
  "application/x-7z-compressed": "7z",
  "application/vnd.rar": "rar",
  "application/x-rar-compressed": "rar",
  "application/x-bzip2": "bz2",
  "application/x-xz": "xz",
  "application/zstd": "zst",
  "application/epub+zip": "epub",

  // Text, tables, web & code
  "text/plain": "txt",
  "text/markdown": "md",
  "text/x-markdown": "md",
  "text/csv": "csv",
  "application/csv": "csv",
  "text/tab-separated-values": "tsv",
  "text/html": "html",
  "application/xhtml+xml": "xhtml",
  "image/svg+xml": "svg",
  "application/json": "json",
  "text/json": "json",
  "application/xml": "xml",
  "text/xml": "xml",
  "text/css": "css",
  "text/javascript": "js",
  "application/javascript": "js",
  "application/x-javascript": "js",
  "text/typescript": "ts",
  "application/typescript": "ts",
  "text/yaml": "yaml",
  "application/yaml": "yaml",
  "application/x-yaml": "yaml",
  "application/toml": "toml",
  "text/x-python": "py",
  "application/x-sh": "sh",
  "text/x-shellscript": "sh",
  "application/sql": "sql",
  "text/x-sql": "sql",

  // Pictures
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/bmp": "bmp",
  "image/tiff": "tiff",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",

  // Sound
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/m4a": "m4a",
  "audio/ogg": "ogg",
  "audio/webm": "weba",
  "audio/flac": "flac",
  "audio/aac": "aac",

  // Video
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/ogg": "ogv",
  "video/quicktime": "mov",
  "video/x-matroska": "mkv",

  // Programs & packages
  "application/vnd.android.package-archive": "apk",
  "application/java-archive": "jar",
  "application/x-apple-diskimage": "dmg",
  "application/vnd.debian.binary-package": "deb",
  "application/x-debian-package": "deb",
  "application/x-rpm": "rpm",
  "application/x-msdownload": "exe",
  "application/vnd.microsoft.portable-executable": "exe",
  "application/x-msi": "msi",
}

function extForMime(type: string): string {
  const mime = (type || "").toLowerCase().split(";", 1)[0]!.trim()
  if (!mime) return ""
  const known = MIME_EXT[mime]
  if (known) return known
  const slash = mime.indexOf("/")
  if (slash <= 0) return ""
  const major = mime.slice(0, slash)
  const sub = mime.slice(slash + 1)
  if ((major === "image" || major === "audio" || major === "video") && /^[a-z0-9]{2,5}$/.test(sub)) {
    return sub
  }
  return ""
}

/** Builds a file name with a fitting extension for a given MIME type and stem (never emitting `.vnd...` or `.octet-stream`). */
export function nameFor(type: string, stem = "file"): string {
  const cleaned = stem
    .replace(/[\x00-\x1f\x7f/\\]+/g, " ")
    .trim()
    .replace(/\.+$/, "")
  const base = cleaned || "file"
  const ext = extForMime(type)
  if (!ext) return base
  if (base.toLowerCase().endsWith(`.${ext}`)) return base
  return `${base}.${ext}`
}
