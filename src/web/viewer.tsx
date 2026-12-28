/**
 * In-chat file viewer for text, code, HTML/SVG source, CSV/TSV/Excel tables, PDF canvases,
 * Word, PowerPoint, zip listings, script source, and safe fallback for unreadable files.
 */
import { Button, Tabs } from "./game/kit.tsx"
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { kindOf, label, type Kind, type Readable } from "../kinds.ts"
import { parseDelimited } from "./csv.ts"
import { isConstrainedNetwork } from "./net-budget.ts"
import { FileName } from "./filename.tsx"
import { holds } from "./live.ts"
import { Markdown } from "./markdown.tsx"
import { activePdfPages, freeCanvas, openPdfDocument, PdfLoadError, renderPdfPage, type PdfSession } from "./pdfview.ts"
import { Icon, size } from "./ui.tsx"
import { where } from "./where.ts"
import { injectStyleOnce } from "./style-once.ts"
import viewerCss from "./viewer.css" with { type: "text" }

injectStyleOnce("viewer", viewerCss)

export type ViewerFile = {
  id: string
  name: string
  type: string
  size: number
  kind?: Kind
  odd?: string
  macros?: boolean
}

// --- Shared open/close store with History entry & focus restoration ---

type ViewerState = {
  file: ViewerFile | null
  openId: number
}

let state: ViewerState = { file: null, openId: 0 }
let seq = 0
let activeHistorySeq = 0
let openedHash = ""
let restoreEl: HTMLElement | null = null

const listeners = new Set<() => void>()
const subscribe = (f: () => void) => (listeners.add(f), () => void listeners.delete(f))
const snapshot = () => state
const emit = () => { for (const f of listeners) f() }

function restoreFocus(target: HTMLElement | null) {
  if (!target) return
  requestAnimationFrame(() => {
    if (target.isConnected) target.focus()
  })
}

function closeFromHistory() {
  if (!state.file) return
  const target = restoreEl
  restoreEl = null
  activeHistorySeq = 0
  openedHash = ""
  state = { file: null, openId: state.openId }
  emit()
  restoreFocus(target)
}

/** Opens the viewer for a file. Replaces the active file if already open without stacking history entries. */
export function openFile(file: ViewerFile): void {
  const wasOpen = state.file !== null
  const nextId = ++seq
  if (!wasOpen) {
    restoreEl = typeof document !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null
    if (typeof history !== "undefined" && typeof location !== "undefined") {
      openedHash = where()
      activeHistorySeq = nextId
      const prev = history.state && typeof history.state === "object" ? history.state as Record<string, unknown> : {}
      try {
        history.pushState({ ...prev, __ichorViewer: nextId }, "", location.href)
      } catch {
        activeHistorySeq = 0
      }
    }
  }
  state = { file, openId: nextId }
  emit()
}

/** Closes the viewer, restoring focus and popping its history entry only when the route hash did not change. */
export function closeFile(): void {
  if (!state.file) return
  const target = restoreEl
  restoreEl = null
  const mySeq = activeHistorySeq
  const myHash = openedHash
  activeHistorySeq = 0
  openedHash = ""
  state = { file: null, openId: state.openId }
  emit()

  if (
    mySeq
    && typeof history !== "undefined"
    && typeof location !== "undefined"
    && (history.state as { __ichorViewer?: unknown } | null)?.__ichorViewer === mySeq
    && where() === myHash
  ) {
    history.back()
  }
  restoreFocus(target)
}

// --- Kind inference when `file.kind` is omitted ---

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

/** Resolves a file's Kind from its explicit kind, MIME type, and file name ending. */
export function inferKind(file: ViewerFile): Kind {
  if (file.kind) return file.kind
  const mime = (file.type || "").toLowerCase().split(";", 1)[0]!.trim()
  const ext = fileExt(file.name)

  if (mime === "application/pdf" || ext === "pdf") return "pdf"
  if (mime === "image/svg+xml" || ext === "svg") return "svg"
  if (mime === "text/html" || mime === "application/xhtml+xml" || ext === "html" || ext === "htm" || ext === "xhtml") return "html"
  if (mime === "text/csv" || mime === "application/csv" || mime === "text/tab-separated-values" || ext === "csv" || ext === "tsv") return "table"
  if (mime.includes("wordprocessingml") || mime.includes("ms-word") || WORD_EXTS.has(ext)) return "word"
  if (mime.includes("spreadsheetml") || mime.includes("ms-excel.sheet") || EXCEL_EXTS.has(ext)) return "excel"
  if (mime.includes("presentationml") || mime.includes("ms-powerpoint.presentation") || PPT_EXTS.has(ext)) return "powerpoint"
  if (mime === "application/msword" || mime === "application/vnd.ms-excel" || mime === "application/vnd.ms-powerpoint" || OLD_OFFICE_EXTS.has(ext)) return "oldoffice"
  if (mime === "application/zip" || mime === "application/x-zip-compressed" || ZIP_EXTS.has(ext)) return "zip"
  if (ARCHIVE_EXTS.has(ext)) return "archive"
  if (mime.startsWith("image/")) return "picture"
  if (mime.startsWith("audio/")) return "sound"
  if (mime.startsWith("video/")) return "video"

  // Reuse src/kinds.ts extension & filename tables for code, programs, and text.
  const probe = kindOf({ head: new Uint8Array(0), name: file.name, type: "text/plain" })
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

// --- Network fetching & error classification ---

const TEXT_RANGE_BYTES = 512 * 1024 // ~500 KB
const TABLE_RANGE_BYTES_FAST = 4 * 1024 * 1024 // up to 4 MB so large CSVs (e.g. 5,000 × 60) load completely
const TABLE_RANGE_BYTES_SLOW = 512 * 1024 // 512 KB cap on constrained / 3G networks
const tableRangeBytes = () => (isConstrainedNetwork() ? TABLE_RANGE_BYTES_SLOW : TABLE_RANGE_BYTES_FAST)

type LoadError = { message: string; retryable: boolean }

function httpError(status: number): LoadError {
  if (status === 404) return { message: "This file is gone.", retryable: false }
  if (status === 429) return { message: "Too many requests right now. Wait a moment and try again.", retryable: true }
  if (status === 401) return { message: "You are signed out. Sign in again to open this file.", retryable: false }
  if (status === 403) return { message: "You do not have access to this file.", retryable: false }
  if (status >= 500) return { message: "Something went wrong on the server. Try again in a moment.", retryable: true }
  return { message: "This file could not be loaded.", retryable: true }
}

function networkError(): LoadError {
  return { message: "No connection. Check your network and try again.", retryable: true }
}

function parseContentRange(header: string | null): { start: number; end: number; total?: number } | undefined {
  if (!header) return undefined
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header.trim())
  if (!m) return undefined
  return {
    start: Number(m[1]),
    end: Number(m[2]),
    total: m[3] === "*" ? undefined : Number(m[3]),
  }
}

function decodeUtf8Slice(buf: ArrayBuffer, partial: boolean): string {
  let bytes = new Uint8Array(buf)
  if (partial && bytes.length > 0) {
    // Drop a trailing incomplete UTF-8 multi-byte sequence cut by the byte Range boundary.
    let drop = 0
    for (let i = 1; i <= Math.min(3, bytes.length); i++) {
      const b = bytes[bytes.length - i]!
      if ((b & 0xc0) === 0x80) continue // continuation byte
      const expected = (b & 0xe0) === 0xc0 ? 2 : (b & 0xf0) === 0xe0 ? 3 : (b & 0xf8) === 0xf0 ? 4 : 1
      if (expected > i) drop = i
      break
    }
    if (drop > 0) bytes = bytes.subarray(0, bytes.length - drop)
  }
  const text = new TextDecoder("utf-8").decode(bytes)
  return text.startsWith("\uFEFF") ? text.slice(1) : text
}

async function fetchViewJson(id: string, signal: AbortSignal): Promise<{ ok: true; data: Readable } | { ok: false; err: LoadError }> {
  let res: Response
  try {
    res = await fetch(`/media/${encodeURIComponent(id)}/view`, { signal })
  } catch (e) {
    if (signal.aborted) throw e
    return { ok: false, err: networkError() }
  }
  if (!res.ok) return { ok: false, err: httpError(res.status) }
  try {
    const data = await res.json() as Readable
    return { ok: true, data }
  } catch (e) {
    if (signal.aborted) throw e
    return { ok: false, err: { message: "Could not read the server's answer for this file.", retryable: true } }
  }
}

type LoadedContent =
  | { view: "text"; text: string; mono: boolean; shownBytes?: number; totalBytes?: number; hasMore: boolean; missing: string[] }
  | { view: "doc"; text: string; missing: string[] }
  | { view: "tables"; sheets: { name: string; rows: string[][]; total?: number }[]; hasMore: boolean; shownBytes?: number; totalBytes?: number; missing: string[] }
  | { view: "zip"; entries: { path: string; size: number; bad?: string }[]; total?: number; text: string; missing: string[] }
  | { view: "fallback"; sentence: string; missing: string[] }

function fallbackSentence(kind: Kind): string {
  switch (kind) {
    case "oldoffice":
      return "Old Office files (.doc, .xls, .ppt) cannot be shown here. Download the file to open it."
    case "archive":
      return "This archive cannot be opened here. Download the file to inspect it."
    case "picture":
    case "sound":
    case "video":
      return "This file cannot be previewed here. Download it to open on your device."
    default:
      return "This file type cannot be shown here. Download it to open on your device."
  }
}

async function loadNonPdf(file: ViewerFile, kind: Kind, signal: AbortSignal): Promise<{ ok: true; content: LoadedContent } | { ok: false; err: LoadError }> {
  if (kind === "program") {
    // Only the reader can distinguish decoded script source from binary bytes.
    const v = await fetchViewJson(file.id, signal)
    if (!v.ok) return v
    const { text, missing = [] } = v.data
    if (text) return { ok: true, content: { view: "text", text, mono: true, hasMore: false, missing } }
    const [reason = "No readable source is available.", ...notes] = missing.filter(note => note.trim())
    return { ok: true, content: { view: "fallback", sentence: reason, missing: notes } }
  }

  if (kind === "oldoffice" || kind === "archive" || kind === "picture" || kind === "sound" || kind === "video" || kind === "unknown") {
    return { ok: true, content: { view: "fallback", sentence: fallbackSentence(kind), missing: [] } }
  }

  const baseType = (file.type || "").toLowerCase().split(";", 1)[0]!.trim()

  if (kind === "text" || kind === "code" || kind === "html" || kind === "svg") {
    const mono = kind !== "text"
    if (baseType === "text/plain") {
      let res: Response
      try {
        res = await fetch(`/media/${encodeURIComponent(file.id)}`, {
          headers: { Range: `bytes=0-${TEXT_RANGE_BYTES - 1}` },
          signal,
        })
      } catch (e) {
        if (signal.aborted) throw e
        return { ok: false, err: networkError() }
      }
      if (!res.ok) return { ok: false, err: httpError(res.status) }
      const respType = (res.headers.get("content-type") ?? "").toLowerCase().split(";", 1)[0]!.trim()
      if (respType && respType !== "text/plain") {
        // Server did not serve as UTF-8 text/plain: take decoded text from /view instead.
        const v = await fetchViewJson(file.id, signal)
        if (!v.ok) return v
        return { ok: true, content: { view: "text", text: v.data.text, mono, hasMore: false, missing: v.data.missing ?? [] } }
      }
      let buf: ArrayBuffer
      try {
        buf = await res.arrayBuffer()
      } catch (e) {
        if (signal.aborted) throw e
        return { ok: false, err: networkError() }
      }
      const cr = parseContentRange(res.headers.get("content-range"))
      let shownBytes = buf.byteLength
      let totalBytes = cr?.total ?? (res.status === 200 ? buf.byteLength : file.size)
      let hasMore = false
      if (res.status === 206) {
        shownBytes = cr ? cr.end - cr.start + 1 : buf.byteLength
        hasMore = totalBytes > shownBytes
      } else if (buf.byteLength > TEXT_RANGE_BYTES) {
        buf = buf.slice(0, TEXT_RANGE_BYTES)
        shownBytes = TEXT_RANGE_BYTES
        hasMore = true
      }
      const text = decodeUtf8Slice(buf, hasMore)
      return { ok: true, content: { view: "text", text, mono, shownBytes, totalBytes, hasMore, missing: [] } }
    }
    const v = await fetchViewJson(file.id, signal)
    if (!v.ok) return v
    return { ok: true, content: { view: "text", text: v.data.text, mono, hasMore: false, missing: v.data.missing ?? [] } }
  }

  if (kind === "table") {
    if (baseType === "text/plain") {
      const rangeLimit = tableRangeBytes()
      let res: Response
      try {
        res = await fetch(`/media/${encodeURIComponent(file.id)}`, {
          headers: { Range: `bytes=0-${rangeLimit - 1}` },
          signal,
        })
      } catch (e) {
        if (signal.aborted) throw e
        return { ok: false, err: networkError() }
      }
      if (!res.ok) return { ok: false, err: httpError(res.status) }
      const respType = (res.headers.get("content-type") ?? "").toLowerCase().split(";", 1)[0]!.trim()
      if (!respType || respType === "text/plain") {
        let buf: ArrayBuffer
        try {
          buf = await res.arrayBuffer()
        } catch (e) {
          if (signal.aborted) throw e
          return { ok: false, err: networkError() }
        }
        const cr = parseContentRange(res.headers.get("content-range"))
        let shownBytes = buf.byteLength
        const totalBytes = cr?.total ?? (res.status === 200 ? buf.byteLength : file.size)
        let hasMore = false
        if (res.status === 206) {
          shownBytes = cr ? cr.end - cr.start + 1 : buf.byteLength
          hasMore = totalBytes > shownBytes
        } else if (buf.byteLength > rangeLimit) {
          buf = buf.slice(0, rangeLimit)
          shownBytes = rangeLimit
          hasMore = true
        }
        let text = decodeUtf8Slice(buf, hasMore)
        if (hasMore) {
          const lastNl = text.lastIndexOf("\n")
          if (lastNl > 0) text = text.slice(0, lastNl)
        }
        const parsed = parseDelimited(text, { name: file.name })
        const sheetName = file.name.replace(/^.*[/\\]/, "").replace(/\.[^.]+$/, "") || "Table"
        return {
          ok: true,
          content: {
            view: "tables",
            sheets: [{ name: sheetName, rows: parsed.rows }],
            hasMore: hasMore || parsed.truncated,
            shownBytes,
            totalBytes,
            missing: [],
          },
        }
      }
    }
    const v = await fetchViewJson(file.id, signal)
    if (!v.ok) return v
    const sheets = v.data.sheets?.length
      ? v.data.sheets
      : v.data.text
        ? [{ name: file.name.replace(/^.*[/\\]/, "").replace(/\.[^.]+$/, "") || "Table", rows: parseDelimited(v.data.text, { name: file.name }).rows }]
        : [{ name: "Table", rows: [] }]
    return { ok: true, content: { view: "tables", sheets, hasMore: false, missing: v.data.missing ?? [] } }
  }

  if (kind === "excel") {
    const v = await fetchViewJson(file.id, signal)
    if (!v.ok) return v
    return { ok: true, content: { view: "tables", sheets: v.data.sheets ?? [], hasMore: false, missing: v.data.missing ?? [] } }
  }

  if (kind === "word" || kind === "powerpoint") {
    const v = await fetchViewJson(file.id, signal)
    if (!v.ok) return v
    return { ok: true, content: { view: "doc", text: v.data.text, missing: v.data.missing ?? [] } }
  }

  if (kind === "zip") {
    const v = await fetchViewJson(file.id, signal)
    if (!v.ok) return v
    return {
      ok: true,
      content: {
        view: "zip",
        entries: v.data.entries ?? [],
        total: v.data.total,
        text: v.data.text ?? "",
        missing: v.data.missing ?? [],
      },
    }
  }

  return { ok: true, content: { view: "fallback", sentence: fallbackSentence(kind), missing: [] } }
}

// --- Sub-views ---

function TextView({
  text,
  mono,
  hasMore,
  shownBytes,
  totalBytes,
}: {
  text: string
  mono: boolean
  hasMore: boolean
  shownBytes?: number
  totalBytes?: number
}) {
  const [wrap, setWrap] = useState(false)

  if (!text) {
    return <div className="vf-state"><p>This file is empty.</p></div>
  }

  return (
    <>
      {(mono || hasMore) && (
        <div className="vf-bar">
          <span className="vf-bar-note">
            {hasMore && shownBytes !== undefined && totalBytes !== undefined
              ? `Showing the first ${size(shownBytes)} of ${size(totalBytes)}. Download to see the rest.`
              : `${text.split("\n").length.toLocaleString("en-US")} lines`}
          </span>
          {mono && (
            <Button size="sm"
              type="button"
              feelKind="switch"
              className="vf-btn vf-wrap-btn"
              aria-pressed={wrap}
              onClick={() => setWrap(w => !w)}
            >
              Wrap lines
            </Button>
          )}
        </div>
      )}
      <div className="vf-scroll">
        {mono ? (
          <pre className="vf-code" data-wrap={wrap ? "true" : undefined} tabIndex={0}>
            <code>{text}</code>
          </pre>
        ) : (
          <div className="vf-prose">{text}</div>
        )}
      </div>
    </>
  )
}

const VIRTUAL_THRESHOLD = 120
const ROW_H = 36
const OVERSCAN = 10

function TableView({
  sheets,
  hasMore,
  shownBytes,
  totalBytes,
}: {
  sheets: { name: string; rows: string[][]; total?: number }[]
  hasMore: boolean
  shownBytes?: number
  totalBytes?: number
}) {
  const [tab, setTab] = useState(0)
  const wrapRef = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewH, setViewH] = useState(600)

  const safeTab = sheets.length ? Math.min(tab, sheets.length - 1) : 0
  const sheet = sheets[safeTab]

  useEffect(() => {
    setScrollTop(0)
    if (wrapRef.current) {
      wrapRef.current.scrollTop = 0
      wrapRef.current.scrollLeft = 0
    }
  }, [safeTab, sheets])

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const sync = () => setViewH(el.clientHeight || 600)
    sync()
    if (typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    return () => ro.disconnect()
  }, [sheet])

  const { headers, bodyRows, colCount, colWidths, totalWidth } = useMemo(() => {
    if (!sheet || sheet.rows.length === 0) {
      return { headers: [] as string[], bodyRows: [] as string[][], colCount: 0, colWidths: [] as number[], totalWidth: 0 }
    }
    const hdr = sheet.rows[0] ?? []
    const body = sheet.rows.slice(1)
    let cols = hdr.length
    for (let i = 0; i < body.length; i++) {
      const len = body[i]!.length
      if (len > cols) cols = len
    }
    const widths: number[] = new Array(cols)
    let sum = 0
    const sampleN = Math.min(body.length, 40)
    for (let c = 0; c < cols; c++) {
      let maxChars = (hdr[c] ?? "").length
      for (let r = 0; r < sampleN; r++) {
        const val = body[r]![c] ?? ""
        const firstLine = val.indexOf("\n")
        const len = firstLine >= 0 ? firstLine : val.length
        if (len > maxChars) maxChars = len
      }
      const w = Math.max(76, Math.min(220, maxChars * 8 + 26))
      widths[c] = w
      sum += w
    }
    return { headers: hdr, bodyRows: body, colCount: cols, colWidths: widths, totalWidth: sum }
  }, [sheet])

  if (!sheets.length) {
    return <div className="vf-state"><p>This workbook has no sheets.</p></div>
  }

  const isEmpty = !sheet || sheet.rows.length === 0
  const virtual = bodyRows.length > VIRTUAL_THRESHOLD
  const start = virtual ? Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN) : 0
  const end = virtual ? Math.min(bodyRows.length, Math.ceil((scrollTop + viewH) / ROW_H) + OVERSCAN) : bodyRows.length
  const visibleRows = virtual ? bodyRows.slice(start, end) : bodyRows

  const totalWithHeader = sheet?.total ?? sheet?.rows.length ?? 0
  const totalDataRows = Math.max(bodyRows.length, totalWithHeader > 0 ? totalWithHeader - 1 : 0)
  const visFirst = bodyRows.length > 0 ? Math.min(bodyRows.length, Math.floor(scrollTop / ROW_H) + 1) : 0
  const visLast = bodyRows.length > 0 ? Math.min(bodyRows.length, Math.max(visFirst, Math.ceil((scrollTop + viewH) / ROW_H))) : 0

  let countText = ""
  if (isEmpty) {
    countText = "0 rows"
  } else if (bodyRows.length === 0) {
    countText = `Header only (${colCount} ${colCount === 1 ? "column" : "columns"})`
  } else if (virtual) {
    const loadedPart = totalDataRows > bodyRows.length
      ? `${bodyRows.length.toLocaleString("en-US")} loaded of ${totalDataRows.toLocaleString("en-US")}`
      : bodyRows.length.toLocaleString("en-US")
    countText = `Showing rows ${visFirst.toLocaleString("en-US")}–${visLast.toLocaleString("en-US")} of ${loadedPart} (${colCount} ${colCount === 1 ? "column" : "columns"})`
  } else if (totalDataRows > bodyRows.length) {
    countText = `Showing ${bodyRows.length.toLocaleString("en-US")} of ${totalDataRows.toLocaleString("en-US")} rows (${colCount} ${colCount === 1 ? "column" : "columns"})`
  } else {
    countText = `Showing ${bodyRows.length.toLocaleString("en-US")} of ${bodyRows.length.toLocaleString("en-US")} ${bodyRows.length === 1 ? "row" : "rows"} (${colCount} ${colCount === 1 ? "column" : "columns"})`
  }

  return (
    <>
      <div className="vf-bar">
        {sheets.length > 1 ? (
          <Tabs className="vf-tabs" label="Sheets" value={String(safeTab)}
            items={sheets.map((sheet, i) => ({ id: String(i), label: sheet.name || `Sheet ${i + 1}` }))}
            onChange={id => setTab(Number(id))} />
        ) : null}
        <span className="vf-bar-note">
          {countText}
          {hasMore && shownBytes !== undefined && totalBytes !== undefined
            ? ` · First ${size(shownBytes)} of ${size(totalBytes)}`
            : ""}
        </span>
      </div>
      {isEmpty ? (
        <div className="vf-state"><p>This sheet is empty.</p></div>
      ) : (
        <div
          ref={wrapRef}
          className="vf-table-wrap"
          tabIndex={0}
          role="region"
          aria-label={sheet?.name || "Table"}
          onScroll={e => { if (virtual) setScrollTop(e.currentTarget.scrollTop) }}
        >
          <table
            className="vf-table"
            data-virtual={virtual ? "true" : undefined}
            style={virtual ? { width: `${totalWidth}px` } : undefined}
          >
            {virtual && (
              <colgroup>
                {colWidths.map((w, ci) => <col key={ci} style={{ width: `${w}px` }} />)}
              </colgroup>
            )}
            <thead>
              <tr>
                {Array.from({ length: colCount }, (_, ci) => {
                  const text = headers[ci] ?? ""
                  return <th key={ci} scope="col" title={text || undefined}>{text}</th>
                })}
              </tr>
            </thead>
            <tbody>
              {virtual && start > 0 && (
                <tr className="vf-spacer" aria-hidden="true">
                  <td colSpan={colCount} style={{ height: `${start * ROW_H}px` }} />
                </tr>
              )}
              {visibleRows.map((row, offset) => {
                const ri = start + offset
                return (
                  <tr key={ri} data-row={ri}>
                    {Array.from({ length: colCount }, (_, ci) => {
                      const val = row[ci] ?? ""
                      return <td key={ci} title={virtual && val ? val : undefined}>{val}</td>
                    })}
                  </tr>
                )
              })}
              {virtual && end < bodyRows.length && (
                <tr className="vf-spacer" aria-hidden="true">
                  <td colSpan={colCount} style={{ height: `${(bodyRows.length - end) * ROW_H}px` }} />
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </>
  )
}

function ZipView({
  entries,
  total,
  text,
}: {
  entries: { path: string; size: number; bad?: string }[]
  total?: number
  text: string
}) {
  // Strip the leading entry-list summary from Readable.text when `--- <path> ---` excerpts follow.
  const excerpts = useMemo(() => {
    const trimmed = text.trim()
    if (!trimmed) return ""
    const marker = trimmed.indexOf("\n--- ")
    if (marker >= 0) return trimmed.slice(marker + 1).trim()
    if (trimmed.startsWith("--- ")) return trimmed
    return entries.length === 0 ? trimmed : ""
  }, [text, entries.length])

  if (!entries.length && !excerpts) {
    return <div className="vf-state"><p>This zip archive is empty.</p></div>
  }

  const countLabel = total && total > entries.length
    ? `Showing ${entries.length.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} items`
    : `${entries.length.toLocaleString("en-US")} ${entries.length === 1 ? "item" : "items"}`

  return (
    <div className="vf-scroll">
      <div className="vf-zip">
        <p className="vf-zip-head">{countLabel}</p>
        {entries.length > 0 && (
          <ul className="vf-zip-list">
            {entries.map((entry, idx) => (
              <li key={`${entry.path}-${idx}`} className="vf-zip-row" data-bad={entry.bad ? "true" : undefined}>
                <span className="vf-zip-path">{entry.path}</span>
                <span className="vf-zip-size">
                  {entry.path.endsWith("/") && entry.size === 0 ? "Folder" : size(entry.size)}
                </span>
                {entry.bad && <span className="vf-zip-bad">Skipped: {entry.bad}</span>}
              </li>
            ))}
          </ul>
        )}
        {excerpts && (
          <div className="vf-zip-text-section">
            <h3>Readable text inside archive</h3>
            <pre className="vf-code" data-wrap="true" tabIndex={0}>
              <code>{excerpts}</code>
            </pre>
          </div>
        )}
      </div>
    </div>
  )
}

// --- PDF View with fit-width, zoom buttons, two-finger pinch zoom, and canvas memory recycling ---

const MIN_ZOOM = 0.5
const MAX_ZOOM = 3
const PDF_GAP = 14
const PDF_PAD_TOP = 14

function clampZoom(z: number): number {
  return Math.round(Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z)) * 100) / 100
}

function touchDist(a: Touch, b: Touch): number {
  return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)
}

function PdfView({
  file,
  retryTick,
  onRetry,
}: {
  file: ViewerFile
  retryTick: number
  onRetry: () => void
}) {
  const [session, setSession] = useState<PdfSession | null>(null)
  const [error, setError] = useState<LoadError | null>(null)
  const [zoom, setZoom] = useState(1)
  const [pinchScale, setPinchScale] = useState(1)
  const [fitWidth, setFitWidth] = useState<number | null>(null)
  const [viewH, setViewH] = useState(600)
  const [scrollTop, setScrollTop] = useState(0)
  const [pageRatios, setPageRatios] = useState<Record<number, number>>({})
  const [drawnPages, setDrawnPages] = useState<Set<number>>(() => new Set())

  const viewportRef = useRef<HTMLDivElement>(null)
  const canvasMap = useRef(new Map<number, HTMLCanvasElement>())
  const renderControllers = useRef(new Map<number, AbortController>())
  const renderedKeys = useRef(new Map<number, string>())
  const pinchRef = useRef<{ dist: number; startZoom: number; ratio: number } | null>(null)
  const zoomRef = useRef(zoom)
  zoomRef.current = zoom

  // Open PDF document with full cancellation on close, file switch, or retry.
  useEffect(() => {
    const controller = new AbortController()
    let activeSession: PdfSession | null = null
    setSession(null)
    setFitWidth(null)
    setError(null)
    setZoom(1)
    setScrollTop(0)
    setPageRatios({})
    setDrawnPages(new Set())
    renderedKeys.current.clear()

    void openPdfDocument(`/media/${encodeURIComponent(file.id)}`, controller.signal)
      .then(s => {
        if (controller.signal.aborted) { s.destroy(); return }
        activeSession = s
        setSession(s)
      })
      .catch(err => {
        if (controller.signal.aborted) return
        if (err instanceof PdfLoadError) {
          setError({ message: err.message, retryable: err.retryable })
        } else {
          setError({ message: "This PDF could not be opened.", retryable: true })
        }
      })

    return () => {
      controller.abort()
      for (const c of renderControllers.current.values()) c.abort()
      renderControllers.current.clear()
      for (const canvas of canvasMap.current.values()) freeCanvas(canvas)
      renderedKeys.current.clear()
      activeSession?.destroy()
    }
  }, [file.id, retryTick])

  // Track viewport width & height synchronously before painting so pages render once at exact fit width.
  useLayoutEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const sync = () => {
      const pad = window.innerWidth < 760 ? 22 : 36
      const w = Math.max(220, Math.min(920, el.clientWidth - pad))
      setFitWidth(w)
      setViewH(el.clientHeight || 600)
    }
    sync()
    if (typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    return () => ro.disconnect()
  }, [session])

  // Two-finger pinch-to-zoom on touch screens.
  useEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const onStart = (e: TouchEvent) => {
      if (e.touches.length === 2) {
        const d = touchDist(e.touches[0]!, e.touches[1]!)
        if (d > 4) {
          pinchRef.current = { dist: d, startZoom: zoomRef.current, ratio: 1 }
        }
      }
    }
    const onMove = (e: TouchEvent) => {
      const p = pinchRef.current
      if (!p || e.touches.length !== 2) return
      e.preventDefault()
      const d = touchDist(e.touches[0]!, e.touches[1]!)
      const rawRatio = d / p.dist
      const clampedNext = clampZoom(p.startZoom * rawRatio)
      const effectiveRatio = clampedNext / p.startZoom
      p.ratio = effectiveRatio
      setPinchScale(effectiveRatio)
    }
    const finishPinch = () => {
      const p = pinchRef.current
      if (!p) return
      pinchRef.current = null
      const next = clampZoom(p.startZoom * p.ratio)
      setPinchScale(1)
      if (Math.abs(next - p.startZoom) >= 0.02) {
        setZoom(next)
      }
    }
    el.addEventListener("touchstart", onStart, { passive: true })
    el.addEventListener("touchmove", onMove, { passive: false })
    el.addEventListener("touchend", finishPinch, { passive: true })
    el.addEventListener("touchcancel", finishPinch, { passive: true })
    return () => {
      el.removeEventListener("touchstart", onStart)
      el.removeEventListener("touchmove", onMove)
      el.removeEventListener("touchend", finishPinch)
      el.removeEventListener("touchcancel", finishPinch)
    }
  }, [session])

  const pageCssWidth = Math.max(160, Math.round((fitWidth ?? 360) * zoom))
  const defaultRatio = session ? session.defaultHeight / session.defaultWidth : 1.414

  // Compute deterministic page slot positions for virtualized rendering & memory freeing.
  const layout = useMemo(() => {
    if (!session) return { tops: [] as number[], heights: [] as number[] }
    const tops: number[] = new Array(session.numPages)
    const heights: number[] = new Array(session.numPages)
    let y = PDF_PAD_TOP
    for (let i = 0; i < session.numPages; i++) {
      const ratio = pageRatios[i + 1] ?? defaultRatio
      const h = Math.max(100, Math.round(pageCssWidth * ratio))
      tops[i] = y
      heights[i] = h
      y += h + PDF_GAP
    }
    return { tops, heights }
  }, [session, pageCssWidth, pageRatios, defaultRatio])

  const activePages = useMemo(
    () => activePdfPages(layout.tops, layout.heights, scrollTop, viewH, 5),
    [layout.tops, layout.heights, scrollTop, viewH],
  )

  const currentPage = useMemo(() => {
    if (!session || !layout.tops.length) return 1
    const mid = scrollTop + viewH * 0.35
    for (let i = 0; i < layout.tops.length; i++) {
      if (layout.tops[i]! + layout.heights[i]! >= mid) return i + 1
    }
    return session.numPages
  }, [session, layout.tops, layout.heights, scrollTop, viewH])

  // Render near-visible pages and explicitly free canvases (width = 0, height = 0) of all far pages.
  useEffect(() => {
    if (!session || fitWidth === null) return
    const scaleKey = `${pageCssWidth}`

    // 1. Free far pages immediately to keep iOS Safari canvas memory low.
    for (let p = 1; p <= session.numPages; p++) {
      if (activePages.has(p)) continue
      const ctrl = renderControllers.current.get(p)
      if (ctrl) {
        ctrl.abort()
        renderControllers.current.delete(p)
      }
      const canvas = canvasMap.current.get(p)
      if (canvas && (canvas.width !== 0 || canvas.height !== 0)) {
        freeCanvas(canvas)
        renderedKeys.current.delete(p)
        setDrawnPages(prev => {
          if (!prev.has(p)) return prev
          const next = new Set(prev)
          next.delete(p)
          return next
        })
        void session.doc.getPage(p).then(pg => pg.cleanup()).catch(() => {})
      }
    }

    // 2. Render active pages whose size key changed or have not been drawn yet.
    for (const p of activePages) {
      const canvas = canvasMap.current.get(p)
      if (!canvas) continue
      if (renderedKeys.current.get(p) === scaleKey && canvas.width > 0 && canvas.height > 0) continue

      const prevCtrl = renderControllers.current.get(p)
      if (prevCtrl) prevCtrl.abort()
      const ctrl = new AbortController()
      renderControllers.current.set(p, ctrl)
      setDrawnPages(prev => {
        if (!prev.has(p)) return prev
        const next = new Set(prev)
        next.delete(p)
        return next
      })

      void renderPdfPage(session, p, canvas, pageCssWidth, ctrl.signal)
        .then(dims => {
          if (ctrl.signal.aborted || !dims) return
          renderControllers.current.delete(p)
          renderedKeys.current.set(p, scaleKey)
          setDrawnPages(prev => (prev.has(p) ? prev : new Set(prev).add(p)))
          const ratio = dims.height / Math.max(1, dims.width)
          setPageRatios(prev => {
            const old = prev[p]
            if (old !== undefined && Math.abs(old - ratio) < 0.01) return prev
            return { ...prev, [p]: ratio }
          })
        })
        .catch(() => {
          if (!ctrl.signal.aborted) renderControllers.current.delete(p)
        })
    }
  }, [session, fitWidth, activePages, pageCssWidth])

  if (error) {
    return (
      <div className="vf-state" role="alert">
        <p>{error.message}</p>
        {error.retryable && (
          <Button feelKind={false} type="button" className="vf-btn" onClick={onRetry}>Try again</Button>
        )}
      </div>
    )
  }

  if (!session) {
    return (
      <div className="vf-state" role="status">
        <span className="vf-spinner" aria-hidden="true" />
        <p>Loading PDF…</p>
      </div>
    )
  }

  const zoomPct = Math.round(zoom * pinchScale * 100)

  return (
    <>
      <div className="vf-bar">
        <span className="vf-bar-note">
          Page {currentPage} of {session.numPages}
        </span>
        <div className="vf-pdf-zoom" role="group" aria-label="Zoom">
          <Button size="sm" feelKind={false}
            type="button"
            className="vf-btn"
            aria-label="Zoom out"
            disabled={zoom <= MIN_ZOOM}
            onClick={() => setZoom(z => clampZoom(z - 0.25))}
          >
            −
          </Button>
          <Button size="sm" feelKind={false}
            type="button"
            className="vf-btn"
            aria-label="Reset zoom"
            onClick={() => setZoom(1)}
          >
            {zoomPct}%
          </Button>
          <Button size="sm" feelKind={false}
            type="button"
            className="vf-btn"
            aria-label="Zoom in"
            disabled={zoom >= MAX_ZOOM}
            onClick={() => setZoom(z => clampZoom(z + 0.25))}
          >
            +
          </Button>
        </div>
      </div>
      <div
        ref={viewportRef}
        className="vf-pdf-viewport"
        tabIndex={0}
        role="region"
        aria-label="PDF pages"
        onScroll={e => setScrollTop(e.currentTarget.scrollTop)}
      >
        <div
          className="vf-pdf-pages"
          style={pinchScale !== 1 ? { transform: `scale(${pinchScale})`, transformOrigin: "top center" } : undefined}
        >
          {Array.from({ length: session.numPages }, (_, i) => {
            const p = i + 1
            const h = layout.heights[i] ?? Math.round(pageCssWidth * defaultRatio)
            const drawn = drawnPages.has(p)
            return (
              <div
                key={p}
                className="vf-pdf-page"
                data-page={p}
                data-drawn={drawn ? "true" : undefined}
                style={{ width: `${pageCssWidth}px`, height: `${h}px` }}
              >
                <canvas
                  ref={node => {
                    if (node) canvasMap.current.set(p, node)
                    else canvasMap.current.delete(p)
                  }}
                  aria-label={`Page ${p} of ${session.numPages}`}
                />
                {!drawn && <span className="vf-pdf-placeholder">Page {p}</span>}
              </div>
            )
          })}
        </div>
      </div>
    </>
  )
}

// --- Host dialog component mounted once ---

function getFocusables(root: HTMLElement): HTMLElement[] {
  const nodes = root.querySelectorAll<HTMLElement>(
    'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
  )
  return [...nodes].filter(el => el.getClientRects().length > 0)
}

/** Mounted once at the app root; renders the active file viewer sheet when `openFile()` is called. */
export function Files() {
  const { file, openId } = useSyncExternalStore(subscribe, snapshot, snapshot)
  const [loading, setLoading] = useState(false)
  const [content, setContent] = useState<LoadedContent | null>(null)
  const [error, setError] = useState<LoadError | null>(null)
  const [retryTick, setRetryTick] = useState(0)
  const [vvHeight, setVvHeight] = useState<number | undefined>()

  const sheetRef = useRef<HTMLDivElement>(null)
  const closeBtnRef = useRef<HTMLButtonElement>(null)
  const titleId = useId()

  const kind = useMemo(() => (file ? inferKind(file) : null), [file])

  // Prevent automatic new-version reload while the viewer is open.
  useEffect(() => {
    if (!file) return
    const hold = () => true
    holds.add(hold)
    return () => { holds.delete(hold) }
  }, [!!file])

  // Keep page behind from scrolling while open.
  useEffect(() => {
    if (!file) return
    const docEl = document.documentElement
    const body = document.body
    const prevDoc = docEl.style.overflow
    const prevBody = body.style.overflow
    docEl.style.overflow = "hidden"
    body.style.overflow = "hidden"
    return () => {
      docEl.style.overflow = prevDoc
      body.style.overflow = prevBody
    }
  }, [!!file])

  // Track visualViewport height on mobile so safe areas and virtual keyboards stay clear.
  useEffect(() => {
    if (!file) { setVvHeight(undefined); return }
    const vv = window.visualViewport
    if (!vv) return
    const sync = () => setVvHeight(Math.round(vv.height))
    sync()
    vv.addEventListener("resize", sync)
    return () => vv.removeEventListener("resize", sync)
  }, [!!file])

  // History back gesture closes only the viewer.
  useEffect(() => {
    if (!file) return
    const onPop = () => {
      const currentSeq = (history.state as { __ichorViewer?: unknown } | null)?.__ichorViewer
      if (activeHistorySeq && currentSeq !== activeHistorySeq) {
        closeFromHistory()
      }
    }
    addEventListener("popstate", onPop)
    return () => removeEventListener("popstate", onPop)
  }, [!!file])

  // Capture-phase Escape & Tab trap so only the viewer responds and app-level Escape never fires.
  useEffect(() => {
    if (!file) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        e.stopImmediatePropagation()
        closeFile()
        return
      }
      if (e.key !== "Tab") return
      const box = sheetRef.current
      if (!box) return
      const items = getFocusables(box)
      if (!items.length) {
        e.preventDefault()
        box.focus()
        return
      }
      const active = document.activeElement
      const first = items[0]!
      const last = items[items.length - 1]!
      if (!box.contains(active)) {
        e.preventDefault()
        ;(e.shiftKey ? last : first).focus()
      } else if (e.shiftKey && (active === first || active === box)) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && active === last) {
        e.preventDefault()
        first.focus()
      }
    }
    addEventListener("keydown", onKey, true)
    return () => removeEventListener("keydown", onKey, true)
  }, [!!file])

  // Move focus into the dialog on open without lighting a button focus ring on touch screens.
  useEffect(() => {
    if (!file) return
    const target = sheetRef.current ?? closeBtnRef.current
    target?.focus()
  }, [openId])

  // Load non-PDF content with cancellation whenever the open file or retry counter changes.
  useEffect(() => {
    if (!file || !kind || kind === "pdf") {
      setLoading(false)
      setContent(null)
      setError(null)
      return
    }
    const controller = new AbortController()
    setLoading(true)
    setContent(null)
    setError(null)

    void loadNonPdf(file, kind, controller.signal)
      .then(res => {
        if (controller.signal.aborted) return
        setLoading(false)
        if (res.ok) setContent(res.content)
        else setError(res.err)
      })
      .catch(() => {
        if (controller.signal.aborted) return
        setLoading(false)
        setError(networkError())
      })

    return () => { controller.abort() }
  }, [file?.id, file?.type, file?.name, kind, openId, retryTick])

  const retry = useCallback(() => setRetryTick(n => n + 1), [])

  if (!file || !kind) return null

  const downloadHref = `/media/${encodeURIComponent(file.id)}?download=1`
  const kindWord = label(kind, file.name)
  const warnKind = kind === "program"
  const missingNotes = content?.missing ?? []

  const banners: { tone: "warn" | "info"; text: string }[] = []
  if (file.odd) banners.push({ tone: "warn", text: file.odd })
  if (kind === "program") banners.push({ tone: "warn", text: "Not run. Download only if you trust this file." })
  if (file.macros) banners.push({ tone: "warn", text: "Contains macros — macros are never run here." })
  for (const m of missingNotes) {
    if (m.trim()) banners.push({ tone: "info", text: m })
  }

  return (
    <div
      className="vf-back"
      onMouseDown={e => { if (e.target === e.currentTarget) closeFile() }}
    >
      <div
        ref={sheetRef}
        className="vf-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        style={vvHeight ? { ["--vf-vh" as string]: `${vvHeight}px` } : undefined}
      >
        <header className="vf-head">
          <div className="vf-title-group">
            <h2 id={titleId} className="vf-name">
              <FileName name={file.name} />
            </h2>
            <div className="vf-meta">
              <span className="vf-kind" data-warn={warnKind ? "true" : undefined}>{kindWord}</span>
              <span aria-hidden="true">·</span>
              <span className="vf-size">{size(file.size)}</span>
            </div>
          </div>
          <div className="vf-actions">
            <a className="button vf-btn vf-download" href={downloadHref} download={file.name}>
              Download
            </a>
            <button
              ref={closeBtnRef}
              type="button"
              className="quiet vf-btn vf-close"
              aria-label="Close"
              onClick={closeFile}
            >
              <Icon name="close" size={18} />
              <span className="vf-close-word">Close</span>
            </button>
          </div>
        </header>

        {banners.length > 0 && (
          <div className="vf-banners">
            {banners.map((b, i) => (
              <p key={i} className="vf-banner" data-tone={b.tone} role={b.tone === "warn" ? "alert" : "status"}>
                {b.text}
              </p>
            ))}
          </div>
        )}

        <div className="vf-body">
          {kind === "pdf" ? (
            <PdfView file={file} retryTick={retryTick} onRetry={retry} />
          ) : loading ? (
            <div className="vf-state" role="status">
              <span className="vf-spinner" aria-hidden="true" />
              <p>Loading…</p>
            </div>
          ) : error ? (
            <div className="vf-state" role="alert">
              <p>{error.message}</p>
              {error.retryable && (
                <Button feelKind={false} type="button" className="vf-btn" onClick={retry}>Try again</Button>
              )}
            </div>
          ) : content?.view === "text" ? (
            <TextView
              text={content.text}
              mono={content.mono}
              hasMore={content.hasMore}
              shownBytes={content.shownBytes}
              totalBytes={content.totalBytes}
            />
          ) : content?.view === "doc" ? (
            content.text.trim() ? (
              <div className="vf-scroll">
                <div className="vf-doc">
                  <Markdown text={content.text} />
                </div>
              </div>
            ) : (
              <div className="vf-state"><p>No readable text was found in this file.</p></div>
            )
          ) : content?.view === "tables" ? (
            <TableView
              sheets={content.sheets}
              hasMore={content.hasMore}
              shownBytes={content.shownBytes}
              totalBytes={content.totalBytes}
            />
          ) : content?.view === "zip" ? (
            <ZipView entries={content.entries} total={content.total} text={content.text} />
          ) : content?.view === "fallback" ? (
            <div className="vf-state">
              <p>{content.sentence}</p>
              <a className="button go vf-btn" href={downloadHref} download={file.name}>Download</a>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}
