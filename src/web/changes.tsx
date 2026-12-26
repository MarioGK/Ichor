/**
 * Standalone view of changes for a quest, task, saved step (commit), or running builder's uncommitted work.
 * Uses @pierre/diffs lazily through ./diff-lazy.tsx for all diff lines, word marks, syntax colours,
 * virtualization, and context expansion; draws the surrounding file list, folding, search, preferences,
 * and before/after image views in Ichor's style.
 */
import { Button } from "./game/kit.tsx"
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import type {
  ChangeCommit,
  ChangeFile,
  ChangeFilePatch,
  ChangeFileState,
  ChangeFileText,
  ChangesSummary,
  ChangesViews,
} from "../changes.ts"
import changesCss from "./changes.css" with { type: "text" }
import { formatChangeWhere } from "../cite.ts"
import * as diffSelection from "./game/cite-diff.ts"
import {
  CiteGoneBanner,
  clearLineCiteSelection,
  passageStillInText,
  registerCiteHandler,
  registerDiffSelection,
  setLineCiteSelection,
  type CiteOpenRequest,
  type CiteTarget,
  type DraftCiteChange,
  type RectBox,
} from "./cite.tsx"
import { ChangeCount, DiffFile, type LoadDiffFiles, type SelectedLineRange } from "./diff-lazy.tsx"
import { reducedMotion } from "./effects/prefs.ts"
import { Icon, type IconName } from "./icons.tsx"

registerDiffSelection(diffSelection)

export { ChangeCount }

export type {
  ChangeCommit,
  ChangeFile,
  ChangeFilePatch,
  ChangeFileState,
  ChangeFileText,
  ChangesSummary,
  ChangesViews,
}

export type ChangesLoader = {
  views: (questId: string, signal?: AbortSignal) => Promise<ChangesViews>
  summary: (questId: string, view: string, signal?: AbortSignal) => Promise<ChangesSummary>
  file: (questId: string, view: string, mark: string, path: string, part?: string, signal?: AbortSignal) => Promise<ChangeFilePatch>
  text: (questId: string, view: string, mark: string, path: string, signal?: AbortSignal) => Promise<ChangeFileText>
  imageUrl?: (questId: string, view: string, mark: string, path: string, side: "old" | "new") => string
}

export type ChangesInitial = {
  views?: ChangesViews
  summary?: ChangesSummary
  error?: string
  patches?: Record<string, ChangeFilePatch | ChangeFilePatch[]>
}

export type ChangesViewProps = {
  questId: string
  projectId?: string
  questN?: number
  citeDisabled?: boolean
  view: string
  path?: string
  line?: number
  onPlace: (view: string, path?: string) => void
  now?: number
  load?: Partial<ChangesLoader>
  /** Optional preloaded snapshot for static rendering and tests. */
  initial?: ChangesInitial
}

export type ChangesLayoutPref = "auto" | "unified" | "split"

export type ChangesPrefs = {
  layout: ChangesLayoutPref
  wrap: boolean
  hideGenerated: boolean
}

export type SearchHit = {
  path: string
  partIndex: number
  line: number
  side: "additions" | "deletions"
  col: number
}

// --- Constants ---

const PREFS_KEY = "ichor.changes.prefs"
const SPLIT_MIN_WIDTH = 760
const WIDE_TREE_WIDTH = 860
const OPEN_POLL_MS = 5_000
const MAX_LOADED_FILES = 24
const SOFT_LOADED_FILES = 12
const MAX_LOADED_BYTES = 4 * 1024 * 1024
const MAX_TEXT_CACHE_FILES = 6
const MAX_TEXT_CACHE_BYTES = 3 * 1024 * 1024

// --- Error & default HTTP loader ---

export class ChangesLoadError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = "ChangesLoadError"
    this.status = status
  }
}

async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  let res: Response
  try {
    res = await fetch(url, { signal, credentials: "same-origin", cache: "no-store" })
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err
    throw new ChangesLoadError("No connection. Check your connection and try again.", 0)
  }
  if (!res.ok) {
    let why = ""
    try {
      const body = await res.json() as { wrong?: unknown }
      if (typeof body?.wrong === "string") why = body.wrong.trim()
    } catch {}
    if (!why) {
      if (res.status === 401) why = "Sign in to view these changes."
      else if (res.status === 404) why = "These changes could not be found."
      else if (res.status === 413) why = "This file is too large to load in full."
      else if (res.status === 429) why = "Too many requests. Wait a moment and try again."
      else if (res.status >= 500) why = "Could not reach the server. Try again in a moment."
      else why = "Could not load these changes."
    }
    throw new ChangesLoadError(why, res.status)
  }
  return await res.json() as T
}

export function defaultImageUrl(
  questId: string,
  view: string,
  mark: string,
  path: string,
  side: "old" | "new",
): string {
  return `/changes/${encodeURIComponent(questId)}/${encodeURIComponent(view)}/image?mark=${encodeURIComponent(mark)}&path=${encodeURIComponent(path)}&side=${side}`
}

export const httpChangesLoader: ChangesLoader = {
  views(questId, signal) {
    return fetchJson<ChangesViews>(`/changes/${encodeURIComponent(questId)}/views`, signal)
  },
  summary(questId, view, signal) {
    return fetchJson<ChangesSummary>(
      `/changes/${encodeURIComponent(questId)}/${encodeURIComponent(view)}`,
      signal,
    )
  },
  file(questId, view, mark, path, part, signal) {
    const q = new URLSearchParams({ mark, path })
    if (part) q.set("part", part)
    return fetchJson<ChangeFilePatch>(
      `/changes/${encodeURIComponent(questId)}/${encodeURIComponent(view)}/file?${q.toString()}`,
      signal,
    )
  },
  text(questId, view, mark, path, signal) {
    const q = new URLSearchParams({ mark, path })
    return fetchJson<ChangeFileText>(
      `/changes/${encodeURIComponent(questId)}/${encodeURIComponent(view)}/text?${q.toString()}`,
      signal,
    )
  },
  imageUrl: defaultImageUrl,
}

// --- Pure helpers ---

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0 B"
  if (n < 1024) return `${Math.round(n)} B`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

export function stateInfo(state: ChangeFileState): { letter: string; word: string } {
  switch (state) {
    case "added": return { letter: "A", word: "Added" }
    case "deleted": return { letter: "D", word: "Deleted" }
    case "renamed": return { letter: "R", word: "Renamed" }
    case "mode": return { letter: "P", word: "Mode" }
    default: return { letter: "M", word: "Changed" }
  }
}

export function foldedReason(file: ChangeFile): string | null {
  const parts: string[] = []
  if (file.large) {
    const total = file.added + file.removed
    parts.push(total > 0 ? `large file (${total.toLocaleString()} changed lines)` : "large file")
  }
  if (file.generated) parts.push("generated file")
  if (file.state === "deleted") parts.push("deleted file")
  if (!parts.length) return null
  const text = parts.join(", ")
  return text.charAt(0).toUpperCase() + text.slice(1)
}

export function defaultFolded(file: ChangeFile, targetPath?: string): boolean {
  if (targetPath && (file.path === targetPath || file.old === targetPath)) return false
  return !!(file.large || file.generated || file.state === "deleted")
}

export function patchHasHunks(patch: string): boolean {
  return /(?:^|\n)@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(patch)
}

function patchContainsLine(patch: string, line: number, side: "additions" | "deletions"): boolean {
  const lines = patch.split("\n")
  let oldN = 0
  let newN = 0
  let inHunk = false
  for (const raw of lines) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw)
    if (m) {
      oldN = Number(m[1])
      newN = Number(m[3])
      inHunk = true
      continue
    }
    if (!inHunk || !raw) continue
    const ch = raw[0]
    if (ch === " ") {
      if ((side === "additions" && newN === line) || (side === "deletions" && oldN === line)) return true
      oldN++
      newN++
    } else if (ch === "+") {
      if (side === "additions" && newN === line) return true
      newN++
    } else if (ch === "-") {
      if (side === "deletions" && oldN === line) return true
      oldN++
    }
  }
  return false
}

/** Extracts patch lines for a line range on one side: single line returns its words, multi-line returns raw +/-/space patch lines without line numbers. */
export function extractPatchLines(
  patch: string,
  start: number,
  end: number,
  side: "additions" | "deletions",
): { text: string; rawLines: string[] } {
  const lo = Math.min(start, end)
  const hi = Math.max(start, end)
  const rawLines: string[] = []
  let oldN = 0
  let newN = 0
  let inHunk = false

  for (const raw of patch.split("\n")) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw)
    if (m) {
      oldN = Number(m[1])
      newN = Number(m[3])
      inHunk = true
      continue
    }
    if (!inHunk || !raw) continue
    const ch = raw[0]
    if (ch === " ") {
      if ((side === "additions" && newN >= lo && newN <= hi) || (side === "deletions" && oldN >= lo && oldN <= hi)) {
        rawLines.push(raw)
      }
      oldN++
      newN++
    } else if (ch === "+") {
      if (side === "additions" && newN >= lo && newN <= hi) rawLines.push(raw)
      newN++
    } else if (ch === "-") {
      if (side === "deletions" && oldN >= lo && oldN <= hi) rawLines.push(raw)
      oldN++
    }
  }

  if (!rawLines.length) return { text: "", rawLines }
  const text = lo === hi ? rawLines[0]!.slice(1).trim() : rawLines.join("\n")
  return { text, rawLines }
}

function toRectBox(r: DOMRect): RectBox {
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
}

function findPartShadowRoot(partEl: HTMLElement): ShadowRoot | null {
  if (partEl.shadowRoot) return partEl.shadowRoot
  const nodes = partEl.querySelectorAll("*")
  for (let i = 0; i < nodes.length; i++) {
    const sr = nodes[i]!.shadowRoot
    if (sr) return sr
  }
  return null
}

function measureDiffLinesRect(
  partEl: HTMLElement | null | undefined,
  start: number,
  end: number,
  side: "additions" | "deletions",
): { rect: RectBox; endRect: RectBox; clientRects: RectBox[] } | undefined {
  if (!partEl) return undefined
  const sr = findPartShadowRoot(partEl)
  const lo = Math.min(start, end)
  const hi = Math.max(start, end)
  const boxes: RectBox[] = []
  if (sr) {
    const colSel = side === "deletions" ? "[data-deletions]" : "[data-additions]"
    const col = sr.querySelector(colSel) ?? sr
    const rows = col.querySelectorAll<HTMLElement>("[data-line]")
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!
      const n = Number(row.getAttribute("data-line"))
      if (!Number.isInteger(n) || n < lo || n > hi) continue
      const lt = row.getAttribute("data-line-type")
      if (side === "deletions" && lt === "change-addition") continue
      if (side === "additions" && lt === "change-deletion") continue
      const r = toRectBox(row.getBoundingClientRect())
      if (r.width > 0 && r.height > 0) boxes.push(r)
    }
  }
  if (!boxes.length) {
    const fallback = toRectBox(partEl.getBoundingClientRect())
    if (fallback.width <= 0 && fallback.height <= 0) return undefined
    return { rect: fallback, endRect: fallback, clientRects: [fallback] }
  }
  let left = Infinity
  let top = Infinity
  let right = -Infinity
  let bottom = -Infinity
  for (const b of boxes) {
    if (b.left < left) left = b.left
    if (b.top < top) top = b.top
    if (b.right > right) right = b.right
    if (b.bottom > bottom) bottom = b.bottom
  }
  const rect: RectBox = { left, top, right, bottom, width: right - left, height: bottom - top }
  return { rect, endRect: boxes[boxes.length - 1]!, clientRects: boxes }
}

export function searchLoadedPatches(
  files: readonly ChangeFile[],
  partsByPath: ReadonlyMap<string, readonly ChangeFilePatch[]>,
  rawQuery: string,
): SearchHit[] {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return []
  const hits: SearchHit[] = []
  const MAX_HITS = 5_000

  for (const file of files) {
    if (file.kind !== "text") continue
    const parts = partsByPath.get(file.path)
    if (!parts?.length) continue

    for (let partIndex = 0; partIndex < parts.length; partIndex++) {
      const patch = parts[partIndex]!.patch
      const lines = patch.split("\n")
      let oldN = 0
      let newN = 0
      let inHunk = false

      for (const raw of lines) {
        const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw)
        if (m) {
          oldN = Number(m[1])
          newN = Number(m[3])
          inHunk = true
          continue
        }
        if (!inHunk || !raw) continue
        const ch = raw[0]
        if (ch !== " " && ch !== "+" && ch !== "-") continue

        const content = raw.slice(1).toLowerCase()
        const lineNum = ch === "-" ? oldN : newN
        const side: "additions" | "deletions" = ch === "-" ? "deletions" : "additions"

        let idx = content.indexOf(q)
        while (idx >= 0) {
          hits.push({ path: file.path, partIndex, line: lineNum, side, col: idx })
          if (hits.length >= MAX_HITS) return hits
          idx = content.indexOf(q, idx + q.length)
        }

        if (ch === " ") {
          oldN++
          newN++
        } else if (ch === "+") {
          newN++
        } else {
          oldN++
        }
      }
    }
  }
  return hits
}

export type TreeRow =
  | { kind: "folder"; key: string; name: string; depth: number }
  | { kind: "file"; key: string; name: string; depth: number; file: ChangeFile }

function treeSortKey(p: string): string {
  const segs = p.split("/")
  const dirs = segs.slice(0, -1).map(s => `\x00${s.toLowerCase()}`).join("/")
  const name = `\x01${(segs[segs.length - 1] ?? "").toLowerCase()}`
  return dirs ? `${dirs}/${name}` : name
}

export function sortFilesLikeTree(files: readonly ChangeFile[]): ChangeFile[] {
  return [...files].sort((a, b) => {
    const ka = treeSortKey(a.path)
    const kb = treeSortKey(b.path)
    return ka < kb ? -1 : ka > kb ? 1 : 0
  })
}

/** Sorts files by folders first (like blood's tree_key) and returns flat indented folder + file rows. */
export function buildFileTree(files: readonly ChangeFile[]): TreeRow[] {
  const sorted = sortFilesLikeTree(files)
  const rows: TreeRow[] = []
  const openFolders: string[] = []

  for (const file of sorted) {
    const segs = file.path.split("/")
    const depth = Math.max(0, segs.length - 1)
    let same = 0
    while (same < depth && same < openFolders.length && openFolders[same] === segs[same]) same++
    openFolders.length = same
    for (let i = same; i < depth; i++) {
      const seg = segs[i]!
      openFolders.push(seg)
      rows.push({
        kind: "folder",
        key: `dir:${openFolders.join("/")}`,
        name: seg,
        depth: i,
      })
    }
    rows.push({
      kind: "file",
      key: `file:${file.path}`,
      name: segs[segs.length - 1] ?? file.path,
      depth,
      file,
    })
  }
  return rows
}

function cleanOpenTitle(raw: string): string {
  return raw.replace(/\s*\(not committed yet\)\s*$/i, "").trim()
}

function formatViewOptionLabel(id: string, title: string): string {
  if (id === "quest") return "The whole quest"
  if (id.startsWith("open-")) {
    const base = cleanOpenTitle(title)
    return base ? `Not saved yet — ${base}` : "Not saved yet"
  }
  return title
}

function formatCommitDate(at: number, now: number): string {
  if (!at || !Number.isFinite(at)) return ""
  const d = new Date(at)
  const ref = new Date(now)
  if (d.toDateString() === ref.toDateString()) {
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  }
  return d.toLocaleDateString([], {
    day: "numeric",
    month: "short",
    year: d.getFullYear() === ref.getFullYear() ? undefined : "numeric",
  })
}

function loadPrefs(): ChangesPrefs {
  const fallback: ChangesPrefs = { layout: "auto", wrap: false, hideGenerated: false }
  if (typeof window === "undefined") return fallback
  try {
    const raw = window.localStorage.getItem(PREFS_KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw) as Partial<ChangesPrefs>
    const layout: ChangesLayoutPref =
      parsed.layout === "unified" || parsed.layout === "split" || parsed.layout === "auto"
        ? parsed.layout
        : "auto"
    return {
      layout,
      wrap: typeof parsed.wrap === "boolean" ? parsed.wrap : false,
      hideGenerated: typeof parsed.hideGenerated === "boolean" ? parsed.hideGenerated : false,
    }
  } catch {
    return fallback
  }
}

function savePrefs(prefs: ChangesPrefs) {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))
  } catch {}
}

function findScrollContainer(el: HTMLElement | null): HTMLElement | null {
  let cur: HTMLElement | null = el?.parentElement ?? null
  while (cur && cur !== document.documentElement && cur !== document.body) {
    const oy = getComputedStyle(cur).overflowY
    if (oy === "auto" || oy === "scroll" || oy === "overlay") return cur
    cur = cur.parentElement
  }
  return null
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {}
  try {
    if (typeof document === "undefined") return false
    const ta = document.createElement("textarea")
    ta.value = text
    ta.setAttribute("readonly", "")
    ta.style.position = "fixed"
    ta.style.opacity = "0"
    ta.style.pointerEvents = "none"
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand("copy")
    ta.remove()
    return ok
  } catch {
    return false
  }
}

// --- Small inline icons from the shared forged icon set ---

const SMALL_ICON_MAP: Record<"chev" | "folder" | "diamond" | "copy" | "check" | "up" | "down" | "close", IconName> = {
  chev: "down",
  folder: "folder",
  diamond: "now",
  copy: "copy",
  check: "check",
  up: "up",
  down: "down",
  close: "close",
}

function SmallIcon({ kind }: { kind: keyof typeof SMALL_ICON_MAP }) {
  return <Icon name={SMALL_ICON_MAP[kind]} size={14} className="chg-icon" />
}

// --- Public ChangeCount is re-exported from ./diff-lazy.tsx ---

// --- Before & after image panel ---

function ImageSide({
  label,
  src,
  alt,
  emptyText,
  bytes,
}: {
  label: string
  src?: string
  alt: string
  emptyText?: string
  bytes?: number
}) {
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null)
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    setDims(null)
    setFailed(false)
  }, [src])

  const metaParts: string[] = []
  if (dims) metaParts.push(`${dims.w} × ${dims.h}`)
  if (bytes !== undefined) metaParts.push(formatBytes(bytes))

  return (
    <figure className="chg-img-pane">
      <figcaption className="chg-img-cap">
        <span className="chg-img-label">{label}</span>
        {metaParts.length > 0 && <span className="chg-img-meta">{metaParts.join(" · ")}</span>}
      </figcaption>
      {emptyText ? (
        <div className="chg-img-empty">{emptyText}</div>
      ) : failed ? (
        <div className="chg-img-empty">
          <span>Could not load this picture.</span>
          <Button kind="quiet" feelKind={false}
            type="button"
            className="quiet"
            onClick={() => {
              setFailed(false)
              setRetry(n => n + 1)
            }}
          >
            Try again
          </Button>
        </div>
      ) : (
        <div className="chg-img-frame">
          <img
            key={`${src ?? ""}:${retry}`}
            src={src}
            alt={alt}
            loading="lazy"
            decoding="async"
            onLoad={e => {
              const img = e.currentTarget
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                setDims({ w: img.naturalWidth, h: img.naturalHeight })
              }
            }}
            onError={() => setFailed(true)}
          />
        </div>
      )}
    </figure>
  )
}

function ImageDiff({
  file,
  oldUrl,
  newUrl,
}: {
  file: ChangeFile
  oldUrl?: string
  newUrl?: string
}) {
  const isAdded = file.state === "added"
  const isDeleted = file.state === "deleted"
  return (
    <div className="chg-images">
      <ImageSide
        label="Before"
        src={isAdded ? undefined : oldUrl}
        alt={`Before: ${file.old ?? file.path}`}
        emptyText={isAdded ? "Added — there was no earlier picture." : undefined}
        bytes={isDeleted ? file.size : undefined}
      />
      <ImageSide
        label="After"
        src={isDeleted ? undefined : newUrl}
        alt={`After: ${file.path}`}
        emptyText={isDeleted ? "Deleted — this picture was removed." : undefined}
        bytes={!isDeleted ? file.size : undefined}
      />
    </div>
  )
}

// --- File patch cache state ---

type FilePatchState = {
  mark: string
  parts: ChangeFilePatch[]
  loading: boolean
  loadingMore: boolean
  error?: string
  moreError?: string
  touchedAt: number
  bytes: number
}

function buildInitialStates(initial?: ChangesInitial): Map<string, FilePatchState> {
  const map = new Map<string, FilePatchState>()
  if (!initial?.patches) return map
  const mark = initial.summary?.mark ?? ""
  const now = Date.now()
  for (const [path, val] of Object.entries(initial.patches)) {
    const parts = Array.isArray(val) ? val : [val]
    const bytes = parts.reduce((acc, p) => acc + p.patch.length * 2, 0)
    map.set(path, {
      mark,
      parts,
      loading: false,
      loadingMore: false,
      touchedAt: now,
      bytes,
    })
  }
  return map
}

// --- Main ChangesView component ---

export function ChangesView({
  questId,
  projectId,
  questN,
  citeDisabled,
  view,
  path,
  line,
  onPlace,
  now,
  load,
  initial,
}: ChangesViewProps) {
  const loader = useMemo<ChangesLoader>(() => ({
    views: load?.views ?? httpChangesLoader.views,
    summary: load?.summary ?? httpChangesLoader.summary,
    file: load?.file ?? httpChangesLoader.file,
    text: load?.text ?? httpChangesLoader.text,
    imageUrl: load?.imageUrl ?? httpChangesLoader.imageUrl,
  }), [load?.views, load?.summary, load?.file, load?.text, load?.imageUrl])

  const idPrefix = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const [scrollContainer, setScrollContainer] = useState<HTMLElement | null>(null)
  const [containerWidth, setContainerWidth] = useState<number>(() =>
    typeof window !== "undefined" ? window.innerWidth : 0,
  )

  const [prefs, setPrefs] = useState<ChangesPrefs>(() => loadPrefs())
  const updatePrefs = useCallback((patch: Partial<ChangesPrefs>) => {
    setPrefs(prev => {
      const next = { ...prev, ...patch }
      savePrefs(next)
      return next
    })
  }, [])

  const canSplit = containerWidth >= SPLIT_MIN_WIDTH
  const isWideTree = containerWidth >= WIDE_TREE_WIDTH
  const effectiveStyle: "unified" | "split" =
    !canSplit ? "unified" : prefs.layout === "auto" ? "split" : prefs.layout

  // Data state
  const [viewsData, setViewsData] = useState<ChangesViews | null>(() => initial?.views ?? null)
  const [summary, setSummary] = useState<ChangesSummary | null>(() => initial?.summary ?? null)
  const [loadingSummary, setLoadingSummary] = useState<boolean>(() => !initial?.summary && !initial?.error)
  const [summaryError, setSummaryError] = useState<string | null>(() => initial?.error ?? null)

  type LineMark = { path: string; partIndex: number; start: number; end: number; side: "additions" | "deletions" }
  const [linePick, setLinePick] = useState<LineMark | null>(null)
  const linePickRef = useRef<LineMark | null>(null)
  linePickRef.current = linePick
  const [citedMark, setCitedMark] = useState<LineMark | null>(null)
  const [citeScrollSeq, setCiteScrollSeq] = useState(0)
  const [goneCite, setGoneCite] = useState<CiteTarget | undefined>()
  const [pendingCiteJump, setPendingCiteJump] = useState<{ seq: number; req: CiteOpenRequest } | undefined>()
  const partElMapRef = useRef(new Map<string, HTMLDivElement>())
  const canCiteChanges = Boolean(projectId) && !citeDisabled
  const [openEndedNote, setOpenEndedNote] = useState<string | null>(null)
  const [reloadTick, setReloadTick] = useState(0)

  // File UI state
  const [foldedMap, setFoldedMap] = useState<Record<string, boolean>>({})
  const [requestedLarge, setRequestedLarge] = useState<Set<string>>(() =>
    path ? new Set([path]) : new Set(),
  )
  const [fileStates, setFileStates] = useState<Map<string, FilePatchState>>(() =>
    buildInitialStates(initial),
  )
  const [nearPaths, setNearPaths] = useState<Set<string>>(() => new Set())
  const [copiedPath, setCopiedPath] = useState<string | null>(null)
  const [treeOpenPhone, setTreeOpenPhone] = useState(false)

  // Search & filter state
  const [fileFilter, setFileFilter] = useState("")
  const [wordQuery, setWordQuery] = useState("")
  const [hitIndex, setHitIndex] = useState(-1)
  const [searchScrollSeq, setSearchScrollSeq] = useState(0)
  const [loadingRemaining, setLoadingRemaining] = useState(false)

  // Deep-link line target
  const [targetScrollSeq, setTargetScrollSeq] = useState(0)

  // Refs for DOM elements, heights, active requests, text cache
  const fileElMapRef = useRef<Map<string, HTMLElement>>(new Map())
  const fileHeightsRef = useRef<Map<string, number>>(new Map())
  const observerRef = useRef<IntersectionObserver | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const inFlightRef = useRef<Map<string, AbortController>>(new Map())
  const textCacheRef = useRef<Map<string, { value: ChangeFileText; bytes: number }>>(new Map())
  const summaryRef = useRef<ChangesSummary | null>(summary)
  summaryRef.current = summary
  const fileStatesRef = useRef(fileStates)
  fileStatesRef.current = fileStates
  const foldedMapRef = useRef(foldedMap)
  foldedMapRef.current = foldedMap
  const nearPathsRef = useRef(nearPaths)
  nearPathsRef.current = nearPaths
  const requestedLargeRef = useRef(requestedLarge)
  requestedLargeRef.current = requestedLarge
  const skipInitialLoadRef = useRef(!!initial?.summary || !!initial?.error)

  // Measure container width & locate scroll container
  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    setScrollContainer(findScrollContainer(el))
    setContainerWidth(el.getBoundingClientRect().width || window.innerWidth)
    if (typeof ResizeObserver === "undefined") {
      const onResize = () => setContainerWidth(el.getBoundingClientRect().width || window.innerWidth)
      window.addEventListener("resize", onResize)
      return () => window.removeEventListener("resize", onResize)
    }
    const ro = new ResizeObserver(entries => {
      const w = entries[0]?.contentRect.width
      if (w && w > 0) setContainerWidth(w)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // Cleanup copy timer & in-flight requests on unmount
  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      for (const ac of inFlightRef.current.values()) ac.abort()
      inFlightRef.current.clear()
    }
  }, [])

  // Load views catalog for questId
  useEffect(() => {
    if (initial?.views && reloadTick === 0) return
    const ac = new AbortController()
    loader.views(questId, ac.signal)
      .then(v => {
        if (!ac.signal.aborted) setViewsData(v)
      })
      .catch(() => {})
    return () => ac.abort()
  }, [questId, loader, reloadTick, initial?.views])

  // Load summary when questId or view changes
  useEffect(() => {
    if (skipInitialLoadRef.current) {
      skipInitialLoadRef.current = false
      return
    }
    const ac = new AbortController()
    // Abort any file fetches from the previous view
    for (const c of inFlightRef.current.values()) c.abort()
    inFlightRef.current.clear()
    textCacheRef.current.clear()
    fileHeightsRef.current.clear()

    setLoadingSummary(true)
    setSummaryError(null)
    setOpenEndedNote(null)
    setFoldedMap({})
    setRequestedLarge(path ? new Set([path]) : new Set())
    setFileStates(new Map())
    setHitIndex(-1)
    setLinePick(null)
    setCitedMark(null)
    clearLineCiteSelection({ notify: false })

    loader.summary(questId, view, ac.signal)
      .then(data => {
        if (ac.signal.aborted) return
        setSummary(data)
        setLoadingSummary(false)
        setSummaryError(null)
      })
      .catch(err => {
        if (ac.signal.aborted) return
        const msg = err instanceof Error ? err.message : "Could not load these changes."
        setSummary(null)
        setSummaryError(msg)
        setLoadingSummary(false)
      })

    return () => ac.abort()
  }, [questId, view, loader, reloadTick])

  // Clear text cache / trigger scroll when path/line changes
  const matchedTargetFile = useMemo(() => {
    if (!path || !summary) return undefined
    return summary.files.find(f => f.path === path || f.old === path)
  }, [path, summary])

  const missingTargetPath = !!(path && summary && !matchedTargetFile)

  // Ensure target path is unfolded, requested, and scrolled into view
  useEffect(() => {
    if (!matchedTargetFile) return
    const p = matchedTargetFile.path
    setFoldedMap(prev => (prev[p] === false ? prev : { ...prev, [p]: false }))
    if (matchedTargetFile.large) {
      setRequestedLarge(prev => {
        if (prev.has(p)) return prev
        const next = new Set(prev)
        next.add(p)
        return next
      })
    }
    if (line && line > 0) setTargetScrollSeq(s => s + 1)
    const raf = requestAnimationFrame(() => {
      const el = fileElMapRef.current.get(p)
      if (el) {
        el.scrollIntoView({ block: "start", behavior: reducedMotion() ? "auto" : "smooth" })
      }
    })
    return () => cancelAnimationFrame(raf)
  }, [matchedTargetFile?.path, line, summary?.mark])

  // IntersectionObserver tracking which file cards are near the viewport
  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") {
      if (summary) setNearPaths(new Set(summary.files.map(f => f.path)))
      return
    }
    const io = new IntersectionObserver(
      entries => {
        setNearPaths(prev => {
          let changed = false
          const next = new Set(prev)
          for (const entry of entries) {
            const p = (entry.target as HTMLElement).dataset.fileCard
            if (!p) continue
            if (entry.isIntersecting) {
              if (!next.has(p)) {
                next.add(p)
                changed = true
              }
            } else {
              if (next.has(p)) {
                const h = (entry.target as HTMLElement).offsetHeight
                if (h > 40) fileHeightsRef.current.set(p, h)
                next.delete(p)
                changed = true
              }
            }
          }
          return changed ? next : prev
        })
      },
      { root: scrollContainer, rootMargin: "650px 0px 650px 0px", threshold: 0 },
    )
    observerRef.current = io
    for (const el of fileElMapRef.current.values()) io.observe(el)
    return () => {
      io.disconnect()
      observerRef.current = null
    }
  }, [scrollContainer, summary?.mark])

  const bindFileEl = useCallback((filePath: string, el: HTMLElement | null) => {
    const prev = fileElMapRef.current.get(filePath)
    if (prev && prev !== el) {
      observerRef.current?.unobserve(prev)
      fileElMapRef.current.delete(filePath)
    }
    if (el) {
      fileElMapRef.current.set(filePath, el)
      observerRef.current?.observe(el)
    }
  }, [])

  // Evict far-away loaded patches so memory stays bounded
  const evictFarAway = useCallback((
    map: Map<string, FilePatchState>,
    keepPaths: ReadonlySet<string>,
  ): Map<string, FilePatchState> => {
    let totalBytes = 0
    let loadedCount = 0
    for (const st of map.values()) {
      if (st.parts.length > 0) {
        loadedCount++
        totalBytes += st.bytes
      }
    }
    if (loadedCount <= SOFT_LOADED_FILES && totalBytes <= MAX_LOADED_BYTES) return map

    const candidates: [string, FilePatchState][] = []
    for (const [p, st] of map) {
      if (st.parts.length === 0 || st.loading || st.loadingMore) continue
      if (keepPaths.has(p)) continue
      candidates.push([p, st])
    }
    if (!candidates.length) return map

    candidates.sort((a, b) => a[1].touchedAt - b[1].touchedAt)
    const next = new Map(map)
    for (const [p, st] of candidates) {
      if (loadedCount <= SOFT_LOADED_FILES && totalBytes <= MAX_LOADED_BYTES) break
      if (loadedCount <= MAX_LOADED_FILES && totalBytes <= MAX_LOADED_BYTES) {
        // Only evict strictly non-near items past soft limit
        if (nearPathsRef.current.has(p)) continue
      }
      next.delete(p)
      loadedCount--
      totalBytes -= st.bytes
    }
    return next
  }, [])

  // Fetch one file's patch (part 0 or next part)
  const fetchFilePart = useCallback(async (
    file: ChangeFile,
    partCursor?: string,
    force = false,
    markOverride?: string,
    keepExistingWhileRefreshing = false,
  ) => {
    const curSummary = summaryRef.current
    const mark = markOverride ?? curSummary?.mark
    if (!curSummary || !mark || file.kind !== "text") return
    const key = `${file.path}::${partCursor ?? "0"}`
    if (inFlightRef.current.has(key) && !force) return
    if (force) {
      inFlightRef.current.get(key)?.abort()
      inFlightRef.current.delete(key)
    }

    const existing = fileStatesRef.current.get(file.path)
    if (!partCursor && !force && !keepExistingWhileRefreshing && existing && existing.mark === mark && (existing.loading || existing.parts.length > 0)) {
      return
    }
    if (partCursor && existing?.loadingMore) return

    const ac = new AbortController()
    inFlightRef.current.set(key, ac)

    setFileStates(prev => {
      const next = new Map(prev)
      const cur = next.get(file.path)
      if (partCursor && cur) {
        next.set(file.path, { ...cur, loadingMore: true, moreError: undefined, touchedAt: Date.now() })
      } else if (keepExistingWhileRefreshing && cur) {
        next.set(file.path, { ...cur, loading: true, error: undefined, touchedAt: Date.now() })
      } else {
        next.set(file.path, {
          mark,
          parts: [],
          loading: true,
          loadingMore: false,
          touchedAt: Date.now(),
          bytes: 0,
        })
      }
      return next
    })

    try {
      const patch = await loader.file(questId, curSummary.view, mark, file.path, partCursor, ac.signal)
      if (ac.signal.aborted) return
      setFileStates(prev => {
        const next = new Map(prev)
        const cur = next.get(file.path)
        const parts = partCursor && cur && cur.mark === mark ? [...cur.parts, patch] : [patch]
        const bytes = parts.reduce((sum, p) => sum + p.patch.length * 2, 0)
        next.set(file.path, {
          mark,
          parts,
          loading: false,
          loadingMore: false,
          touchedAt: Date.now(),
          bytes,
        })
        const keep = new Set(nearPathsRef.current)
        keep.add(file.path)
        if (matchedTargetFile) keep.add(matchedTargetFile.path)
        return evictFarAway(next, keep)
      })
    } catch (err) {
      if (ac.signal.aborted) return
      const msg = err instanceof Error ? err.message : "Could not load this file."
      setFileStates(prev => {
        const next = new Map(prev)
        const cur = next.get(file.path)
        if (partCursor && cur) {
          next.set(file.path, { ...cur, loadingMore: false, moreError: msg })
        } else {
          next.set(file.path, {
            mark,
            parts: keepExistingWhileRefreshing && cur ? cur.parts : [],
            loading: false,
            loadingMore: false,
            error: msg,
            touchedAt: Date.now(),
            bytes: keepExistingWhileRefreshing && cur ? cur.bytes : 0,
          })
        }
        return next
      })
    } finally {
      if (inFlightRef.current.get(key) === ac) inFlightRef.current.delete(key)
    }
  }, [questId, loader, evictFarAway, matchedTargetFile])

  // Compute visible files (applying Hide generated preference, always keeping explicit target path)
  const generatedCount = useMemo(() => {
    if (!summary) return 0
    return summary.files.filter(f => f.generated).length
  }, [summary])

  const visibleFiles = useMemo(() => {
    if (!summary) return [] as ChangeFile[]
    const filtered = !prefs.hideGenerated
      ? summary.files
      : summary.files.filter(f => !f.generated || (matchedTargetFile && f.path === matchedTargetFile.path))
    return sortFilesLikeTree(filtered)
  }, [summary, prefs.hideGenerated, matchedTargetFile])

  const hiddenGeneratedCount = useMemo(() => {
    if (!summary || !prefs.hideGenerated) return 0
    return summary.files.length - visibleFiles.length
  }, [summary, prefs.hideGenerated, visibleFiles.length])

  const isFileFolded = useCallback(
    (file: ChangeFile) => {
      const override = foldedMap[file.path]
      return override !== undefined ? override : defaultFolded(file, matchedTargetFile?.path)
    },
    [foldedMap, matchedTargetFile?.path],
  )

  // Trigger lazy loading for unfolded text files near the viewport (except unclicked large files)
  useEffect(() => {
    if (!summary) return
    for (const file of visibleFiles) {
      if (file.kind !== "text") continue
      const folded = isFileFolded(file)
      if (folded) continue
      const isTarget = matchedTargetFile?.path === file.path
      const isNear = nearPaths.has(file.path)
      if (!isNear && !isTarget) continue
      if (file.large && !requestedLarge.has(file.path) && !isTarget) continue
      const st = fileStatesRef.current.get(file.path)
      if (st && st.mark === summary.mark && (st.loading || st.parts.length > 0 || st.error)) continue
      void fetchFilePart(file)
    }
  }, [summary, visibleFiles, foldedMap, nearPaths, requestedLarge, matchedTargetFile?.path, isFileFolded, fetchFilePart])

  // Touch near files & periodically evict far-away files after scrolling settles
  useEffect(() => {
    if (!summary) return
    const timer = setTimeout(() => {
      setFileStates(prev => {
        if (prev.size <= SOFT_LOADED_FILES) return prev
        const keep = new Set(nearPathsRef.current)
        if (matchedTargetFile) keep.add(matchedTargetFile.path)
        return evictFarAway(prev, keep)
      })
    }, 600)
    return () => clearTimeout(timer)
  }, [nearPaths, summary?.mark, matchedTargetFile?.path, evictFarAway])

  // Auto-refresh uncommitted ("Not saved yet") view every 5 seconds while page is visible, preserving reading position
  const isOpenView = !!(summary?.open || view.startsWith("open-"))
  useEffect(() => {
    if (!isOpenView || initial?.summary) return
    let active = true
    let inPoll = false
    let lastPollAt = Date.now()

    const pollOnce = async () => {
      if (!active || inPoll) return
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return
      inPoll = true
      lastPollAt = Date.now()
      try {
        const next = await loader.summary(questId, view)
        if (!active) return
        const prev = summaryRef.current
        setOpenEndedNote(null)
        if (prev && prev.mark === next.mark) return

        // Capture current scroll anchor before updating state
        const sc = scrollContainer
        const savedScrollTop = sc ? sc.scrollTop : (typeof window !== "undefined" ? window.scrollY : 0)

        setSummary(next)
        summaryRef.current = next
        setSummaryError(null)
        setLoadingSummary(false)

        // Drop states for removed files and silently refresh currently open & near text files
        const nextSet = new Set(next.files.map(f => f.path))
        setFileStates(oldMap => {
          const cleaned = new Map<string, FilePatchState>()
          for (const [p, st] of oldMap) {
            if (nextSet.has(p)) cleaned.set(p, st)
          }
          return cleaned
        })

        for (const f of next.files) {
          if (f.kind !== "text") continue
          const folded = foldedMapRef.current[f.path] ?? defaultFolded(f, matchedTargetFile?.path)
          if (folded) continue
          if (!nearPathsRef.current.has(f.path) && matchedTargetFile?.path !== f.path) continue
          if (f.large && !requestedLargeRef.current.has(f.path) && matchedTargetFile?.path !== f.path) continue
          void fetchFilePart(f, undefined, true, next.mark, true)
        }

        requestAnimationFrame(() => {
          if (!active) return
          if (sc) sc.scrollTop = savedScrollTop
          else if (typeof window !== "undefined") window.scrollTo({ top: savedScrollTop, behavior: "auto" })
        })
      } catch (err) {
        if (!active) return
        if (err instanceof ChangesLoadError && err.status === 404) {
          setOpenEndedNote("This builder finished or stopped, so uncommitted work is no longer open.")
          loader.views(questId).then(v => { if (active) setViewsData(v) }).catch(() => {})
        }
      } finally {
        inPoll = false
      }
    }

    const interval = setInterval(() => { void pollOnce() }, OPEN_POLL_MS)
    const onVisibility = () => {
      if (document.visibilityState === "visible" && Date.now() - lastPollAt >= OPEN_POLL_MS) {
        void pollOnce()
      }
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility)
    }
    return () => {
      active = false
      clearInterval(interval)
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility)
      }
    }
  }, [isOpenView, questId, view, loader, scrollContainer, matchedTargetFile?.path, fetchFilePart, initial?.summary])

  // Whole-file loader for @pierre/diffs context expansion (only passed when part.whole === true)
  const makeWholeLoader = useCallback(
    (filePath: string, mark: string): LoadDiffFiles => {
      return async () => {
        const key = `${mark}\0${filePath}`
        const cached = textCacheRef.current.get(key)
        if (cached) {
          return { oldText: cached.value.old, newText: cached.value.new ?? "" }
        }
        const res = await loader.text(questId, view, mark, filePath)
        const bytes = ((res.old?.length ?? 0) + (res.new?.length ?? 0)) * 2
        if (bytes <= MAX_TEXT_CACHE_BYTES) {
          let total = bytes
          for (const v of textCacheRef.current.values()) total += v.bytes
          while (
            (textCacheRef.current.size >= MAX_TEXT_CACHE_FILES || total > MAX_TEXT_CACHE_BYTES)
            && textCacheRef.current.size > 0
          ) {
            const oldest = textCacheRef.current.keys().next().value as string
            const ev = textCacheRef.current.get(oldest)!
            textCacheRef.current.delete(oldest)
            total -= ev.bytes
          }
          textCacheRef.current.set(key, { value: res, bytes })
        }
        return { oldText: res.old, newText: res.new ?? "" }
      }
    },
    [questId, view, loader],
  )

  // Stable map of whole loaders per (mark, path) so DiffFile's options memo stays stable
  const wholeLoadersRef = useRef<Map<string, LoadDiffFiles>>(new Map())
  const getWholeLoader = useCallback(
    (filePath: string, mark: string): LoadDiffFiles => {
      const key = `${mark}\0${filePath}`
      let fn = wholeLoadersRef.current.get(key)
      if (!fn) {
        if (wholeLoadersRef.current.size > 64) wholeLoadersRef.current.clear()
        fn = makeWholeLoader(filePath, mark)
        wholeLoadersRef.current.set(key, fn)
      }
      return fn
    },
    [makeWholeLoader],
  )

  // Search across loaded patches
  const partsByPath = useMemo(() => {
    const map = new Map<string, readonly ChangeFilePatch[]>()
    for (const [p, st] of fileStates) {
      if (st.parts.length > 0) map.set(p, st.parts)
    }
    return map
  }, [fileStates])

  const searchHits = useMemo(
    () => searchLoadedPatches(visibleFiles, partsByPath, wordQuery),
    [visibleFiles, partsByPath, wordQuery],
  )

  // Reset hit index when query changes
  useEffect(() => {
    setHitIndex(-1)
  }, [wordQuery, view, summary?.mark])

  const activeHit = hitIndex >= 0 && hitIndex < searchHits.length ? searchHits[hitIndex] : undefined

  const unloadedSearchFiles = useMemo(() => {
    if (!wordQuery.trim()) return [] as ChangeFile[]
    return visibleFiles.filter(f => {
      if (f.kind !== "text") return false
      const st = fileStates.get(f.path)
      return !st || st.parts.length === 0
    })
  }, [wordQuery, visibleFiles, fileStates])

  const partialLoadedCount = useMemo(() => {
    if (!wordQuery.trim()) return 0
    let n = 0
    for (const f of visibleFiles) {
      const st = fileStates.get(f.path)
      const last = st?.parts[st.parts.length - 1]
      if (last?.next) n++
    }
    return n
  }, [wordQuery, visibleFiles, fileStates])

  const jumpToHit = useCallback((nextIndex: number) => {
    if (!searchHits.length) return
    const wrapped = ((nextIndex % searchHits.length) + searchHits.length) % searchHits.length
    const hit = searchHits[wrapped]!
    setHitIndex(wrapped)
    setFoldedMap(prev => (prev[hit.path] === false ? prev : { ...prev, [hit.path]: false }))
    setSearchScrollSeq(s => s + 1)
    requestAnimationFrame(() => {
      const el = fileElMapRef.current.get(hit.path)
      if (el) {
        const rect = el.getBoundingClientRect()
        if (rect.bottom < 0 || rect.top > window.innerHeight) {
          el.scrollIntoView({ block: "nearest", behavior: reducedMotion() ? "auto" : "smooth" })
        }
      }
    })
  }, [searchHits])

  const loadUnloadedForSearch = useCallback(async () => {
    if (!unloadedSearchFiles.length || loadingRemaining) return
    setLoadingRemaining(true)
    const batch = unloadedSearchFiles.slice(0, MAX_LOADED_FILES)
    try {
      for (const f of batch) {
        if (f.large) {
          setRequestedLarge(prev => {
            const next = new Set(prev)
            next.add(f.path)
            return next
          })
        }
        await fetchFilePart(f, undefined, false)
      }
    } finally {
      setLoadingRemaining(false)
    }
  }, [unloadedSearchFiles, loadingRemaining, fetchFilePart])

  // File tree filtering
  const filteredTreeFiles = useMemo(() => {
    const q = fileFilter.trim().toLowerCase()
    if (!q) return visibleFiles
    return visibleFiles.filter(f =>
      f.path.toLowerCase().includes(q) || (f.old ? f.old.toLowerCase().includes(q) : false),
    )
  }, [visibleFiles, fileFilter])

  const treeRows = useMemo(() => buildFileTree(filteredTreeFiles), [filteredTreeFiles])

  // Actions
  const toggleFile = useCallback((file: ChangeFile) => {
    const currentlyFolded = isFileFolded(file)
    const nextFolded = !currentlyFolded
    setFoldedMap(prev => ({ ...prev, [file.path]: nextFolded }))
    if (!nextFolded && file.large) {
      setRequestedLarge(prev => {
        if (prev.has(file.path)) return prev
        const next = new Set(prev)
        next.add(file.path)
        return next
      })
    }
    if (!nextFolded && file.kind === "text") {
      void fetchFilePart(file)
    }
  }, [isFileFolded, fetchFilePart])

  const openAndScrollFile = useCallback((file: ChangeFile) => {
    onPlace(view, file.path)
    setFoldedMap(prev => ({ ...prev, [file.path]: false }))
    if (file.large) {
      setRequestedLarge(prev => {
        if (prev.has(file.path)) return prev
        const next = new Set(prev)
        next.add(file.path)
        return next
      })
    }
    if (file.kind === "text") {
      void fetchFilePart(file)
    }
    if (!isWideTree) setTreeOpenPhone(false)
    requestAnimationFrame(() => {
      const el = fileElMapRef.current.get(file.path)
      if (el) {
        el.scrollIntoView({ block: "start", behavior: reducedMotion() ? "auto" : "smooth" })
      }
    })
  }, [onPlace, view, fetchFilePart, isWideTree])

  const foldAll = useCallback((shut: boolean) => {
    if (!summary) return
    const next: Record<string, boolean> = {}
    for (const f of summary.files) next[f.path] = shut
    setFoldedMap(next)
  }, [summary])

  const handleCopyPath = useCallback(async (filePath: string) => {
    const ok = await copyText(filePath)
    if (!ok) return
    setCopiedPath(filePath)
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => setCopiedPath(null), 1500)
  }, [])

  // Clear published line-number selection on unmount.
  useEffect(() => () => { clearLineCiteSelection({ notify: false }) }, [])

  // Line-number selection handler (mouse click/drag/Shift-click, phone tap + 2nd tap range, keyboard Enter/Shift+Arrow).
  const handleLineSelectionEnd = useCallback((
    file: ChangeFile,
    partIndex: number,
    patch: string,
    range: SelectedLineRange | null,
  ) => {
    const curSummary = summaryRef.current
    if (!projectId || citeDisabled || !curSummary) return
    if (!range) {
      setLinePick(null)
      clearLineCiteSelection({ notify: false })
      return
    }
    let side: "additions" | "deletions" = range.side === "deletions" ? "deletions" : "additions"
    let rStart = Math.min(range.start, range.end)
    let rEnd = Math.max(range.start, range.end)
    const prev = linePickRef.current
    if (
      rStart === rEnd &&
      prev &&
      prev.path === file.path &&
      prev.partIndex === partIndex &&
      prev.start === prev.end &&
      prev.side === side
    ) {
      if (prev.start === rStart) {
        setLinePick(null)
        clearLineCiteSelection({ notify: false })
        return
      }
      const clicked = rStart
      rStart = Math.min(prev.start, clicked)
      rEnd = Math.max(prev.start, clicked)
    }

    let extracted = extractPatchLines(patch, rStart, rEnd, side)
    if (!extracted.text) {
      const altSide: "additions" | "deletions" = side === "deletions" ? "additions" : "deletions"
      const alt = extractPatchLines(patch, rStart, rEnd, altSide)
      if (alt.text) {
        side = altSide
        extracted = alt
      }
    }
    if (!extracted.text) return

    const nextPick: LineMark = { path: file.path, partIndex, start: rStart, end: rEnd, side }
    setLinePick(nextPick)

    const change: DraftCiteChange = {
      view: curSummary.view,
      path: file.path,
      line: rStart,
      ...(rEnd > rStart ? { to: rEnd } : {}),
      side: side === "deletions" ? "old" : "new",
    }
    const where = formatChangeWhere(change, questN !== undefined ? { n: questN } : undefined)
    const partKey = `${file.path}::${partIndex}`
    const partEl = partElMapRef.current.get(partKey)
    if (!partEl) return
    const measured = measureDiffLinesRect(partEl, rStart, rEnd, side)
    if (!measured) return

    setLineCiteSelection({
      source: { quest: questId, project: projectId, from: "quest", change, where },
      chat: projectId,
      text: extracted.text,
      rect: measured.rect,
      endRect: measured.endRect,
      clientRects: measured.clientRects,
      sourceEl: partEl,
      onClear: () => setLinePick(null),
      measureRects: () => measureDiffLinesRect(partElMapRef.current.get(partKey), rStart, rEnd, side),
    })
  }, [projectId, citeDisabled, questId, questN])

  // Register `openCite` jump-back handler for changed lines of this quest.
  const viewRef = useRef(view)
  viewRef.current = view
  const onPlaceRef = useRef(onPlace)
  onPlaceRef.current = onPlace
  useEffect(() => {
    return registerCiteHandler(req => {
      const ch = req.cite.change
      if (req.cite.quest !== questId || !ch) return false
      setGoneCite(undefined)
      setLinePick(null)
      setCitedMark(null)
      clearLineCiteSelection({ notify: false })
      setPendingCiteJump({ seq: req.seq, req })
      if (ch.view && ch.view !== viewRef.current) {
        onPlaceRef.current(ch.view, ch.path)
      }
      return true
    })
  }, [questId])

  // Fulfill an active cite jump: open file, load parts up to the line, verify passage, mark & scroll or show gone notice.
  useEffect(() => {
    if (!pendingCiteJump) return
    const { req } = pendingCiteJump
    const ch = req.cite.change
    if (!ch || !ch.path || !ch.line) {
      setGoneCite(req.cite)
      req.resolve("reached")
      setPendingCiteJump(undefined)
      return
    }
    const wantedView = ch.view || "quest"
    if (wantedView !== view && !summaryError) return
    if (loadingSummary || (!summaryError && (!summary || summary.view !== wantedView))) return

    let cancelled = false
    ;(async () => {
      if (summaryError || !summary) {
        if (!cancelled) {
          setGoneCite(req.cite)
          req.resolve("reached")
          setPendingCiteJump(undefined)
        }
        return
      }

      const targetFile = summary.files.find(f => f.path === ch.path || f.old === ch.path)
      if (!targetFile || targetFile.kind !== "text") {
        if (!cancelled) {
          setGoneCite(req.cite)
          req.resolve("reached")
          setPendingCiteJump(undefined)
        }
        return
      }

      if (targetFile.generated && prefs.hideGenerated) {
        updatePrefs({ hideGenerated: false })
      }
      setFoldedMap(prev => (prev[targetFile.path] === false ? prev : { ...prev, [targetFile.path]: false }))
      if (targetFile.large) {
        setRequestedLarge(prev => {
          if (prev.has(targetFile.path)) return prev
          const next = new Set(prev)
          next.add(targetFile.path)
          return next
        })
      }

      const wantedSide: "additions" | "deletions" = ch.side === "old" ? "deletions" : "additions"
      const wantedStart = ch.line!
      const wantedEnd = ch.to && ch.to >= wantedStart ? ch.to : wantedStart

      // Ensure file parts are loaded until the cited line is present or all parts are fetched.
      const existing = fileStatesRef.current.get(targetFile.path)
      let parts: ChangeFilePatch[] =
        existing && existing.mark === summary.mark && existing.parts.length > 0
          ? [...existing.parts]
          : []

      const commitParts = (nextParts: ChangeFilePatch[]) => {
        const bytes = nextParts.reduce((sum, p) => sum + p.patch.length * 2, 0)
        setFileStates(prev => {
          const map = new Map(prev)
          map.set(targetFile.path, {
            mark: summary.mark,
            parts: nextParts,
            loading: false,
            loadingMore: false,
            touchedAt: Date.now(),
            bytes,
          })
          return map
        })
      }

      if (parts.length === 0) {
        try {
          const firstPart = await loader.file(questId, summary.view, summary.mark, targetFile.path)
          if (cancelled) return
          parts = [firstPart]
          commitParts(parts)
        } catch {
          if (cancelled) return
        }
      }

      let foundPartIdx = -1
      let extraLoads = 0
      while (!cancelled && parts.length > 0) {
        for (let i = 0; i < parts.length; i++) {
          if (patchContainsLine(parts[i]!.patch, wantedStart, wantedSide)) {
            foundPartIdx = i
            break
          }
        }
        if (foundPartIdx >= 0) break
        const last = parts[parts.length - 1]
        if (!last?.next || extraLoads >= 10) break
        extraLoads++
        try {
          const nextPart = await loader.file(questId, summary.view, summary.mark, targetFile.path, last.next)
          if (cancelled) return
          parts = [...parts, nextPart]
          commitParts(parts)
        } catch {
          break
        }
      }

      if (cancelled) return

      const part = foundPartIdx >= 0 ? parts[foundPartIdx] : undefined
      let stillMatches = false
      if (part) {
        const extracted = extractPatchLines(part.patch, wantedStart, wantedEnd, wantedSide)
        if (extracted.rawLines.length > 0) {
          const rawJoined = extracted.rawLines.join("\n")
          const codeJoined = extracted.rawLines.map(l => l.slice(1)).join("\n")
          stillMatches = passageStillInText(req.cite.text, rawJoined) || passageStillInText(req.cite.text, codeJoined)
        }
      }

      if (stillMatches && foundPartIdx >= 0) {
        setCitedMark({ path: targetFile.path, partIndex: foundPartIdx, start: wantedStart, end: wantedEnd, side: wantedSide })
        setCiteScrollSeq(s => s + 1)
        requestAnimationFrame(() => {
          const el = fileElMapRef.current.get(targetFile.path)
          if (el) {
            const rect = el.getBoundingClientRect()
            if (rect.bottom < 0 || rect.top > window.innerHeight) {
              el.scrollIntoView({ block: "nearest", behavior: reducedMotion() ? "auto" : "smooth" })
            }
          }
        })
      } else {
        setGoneCite(req.cite)
        requestAnimationFrame(() => {
          const el = rootRef.current
          if (el) el.scrollIntoView({ block: "start", behavior: reducedMotion() ? "auto" : "smooth" })
        })
      }

      req.resolve("reached")
      setPendingCiteJump(undefined)
    })()

    return () => { cancelled = true }
  }, [pendingCiteJump, loadingSummary, summary, summaryError, view, questId, loader, prefs.hideGenerated, updatePrefs])

  // View picker options
  const openViews = useMemo(
    () => (viewsData?.views ?? []).filter(v => v.id.startsWith("open-")),
    [viewsData],
  )
  const taskViews = useMemo(
    () => (viewsData?.views ?? []).filter(v => v.id.startsWith("task-")),
    [viewsData],
  )
  const commitViews = viewsData?.commits ?? []

  const activeCommit = useMemo(() => {
    if (!view.startsWith("commit-")) return undefined
    const sha = view.slice(7)
    return commitViews.find(c => c.sha === sha || c.sha.startsWith(sha))
  }, [view, commitViews])

  const activeShortSha = view.startsWith("commit-")
    ? (activeCommit?.sha ?? view.slice(7)).slice(0, 7)
    : undefined

  const viewKnownInPicker = useMemo(() => {
    if (view === "quest") return true
    if (openViews.some(v => v.id === view)) return true
    if (taskViews.some(v => v.id === view)) return true
    if (view.startsWith("commit-") && activeCommit) return true
    return false
  }, [view, openViews, taskViews, activeCommit])

  const pickerId = `${idPrefix}-view`
  const fileFindId = `${idPrefix}-file-find`
  const wordFindId = `${idPrefix}-word-find`
  const refNow = now ?? Date.now()

  // Render tree list content (shared between wide sidebar and folded phone panel)
  const renderTreeBody = (): ReactNode => (
    <div className="chg-tree-body">
      <div className="chg-tree-filter">
        <label htmlFor={fileFindId} className="sr-only">Find a file</label>
        <input
          id={fileFindId}
          type="search"
          value={fileFilter}
          placeholder="Find a file"
          aria-label="Find a file"
          autoComplete="off"
          spellCheck={false}
          onChange={e => setFileFilter(e.target.value)}
          onKeyDown={e => {
            if (e.key === "Enter" && filteredTreeFiles.length > 0) {
              e.preventDefault()
              openAndScrollFile(filteredTreeFiles[0]!)
            } else if (e.key === "Escape" && fileFilter) {
              setFileFilter("")
            }
          }}
        />
        {fileFilter && (
          <Button feelKind={false}
            type="button"
            className="quiet chg-clear-btn"
            aria-label="Clear file filter"
            onClick={() => setFileFilter("")}
          >
            <SmallIcon kind="close" />
          </Button>
        )}
      </div>
      {fileFilter.trim() && (
        <div className="chg-tree-status" role="status">
          {filteredTreeFiles.length === 0
            ? "No files match"
            : `${filteredTreeFiles.length} of ${visibleFiles.length} ${visibleFiles.length === 1 ? "file" : "files"}`}
        </div>
      )}
      <nav className="chg-tree-nav" aria-label="Changed files">
        {treeRows.length === 0 ? (
          <p className="chg-tree-empty dim">No matching files.</p>
        ) : (
          <ul className="chg-tree-list">
            {treeRows.map(row => {
              if (row.kind === "folder") {
                return (
                  <li
                    key={row.key}
                    className="chg-tree-folder"
                    style={{ ["--deep" as string]: row.depth }}
                  >
                    <SmallIcon kind="folder" />
                    <span className="chg-tree-folder-name" title={row.name}>{row.name}</span>
                  </li>
                )
              }
              const f = row.file
              const st = stateInfo(f.state)
              const active = matchedTargetFile?.path === f.path
              return (
                <li key={row.key}>
                  <button
                    type="button"
                    className="chg-tree-file"
                    data-active={active || undefined}
                    aria-current={active ? "location" : undefined}
                    style={{ ["--deep" as string]: row.depth }}
                    title={f.old ? `${f.old} → ${f.path}` : f.path}
                    onClick={() => openAndScrollFile(f)}
                  >
                    <span className="chg-tree-row-top">
                      <span className="chg-state chg-state-sm" data-state={f.state}>
                        <span className="chg-state-letter" aria-hidden="true">{st.letter}</span>
                        <span className="chg-state-word">{st.word}</span>
                      </span>
                      <span className="chg-tree-name">{row.name}</span>
                    </span>
                    <span className="chg-tree-row-meta">
                      {f.kind !== "text" && (
                        <span className="chg-tag">
                          {f.kind === "hidden" ? "Key" : f.kind === "image" ? "Image" : f.kind === "binary" ? "Binary" : "Submodule"}
                        </span>
                      )}
                      {f.generated && <span className="chg-tag">Generated</span>}
                      <ChangeCount added={f.added} removed={f.removed} />
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </nav>
    </div>
  )

  return (
    <div ref={rootRef} className="chg" data-wide={isWideTree || undefined}>
      <style>{changesCss}</style>
      {/* Live region for copy & search announcements */}
      <span className="sr-only" aria-live="polite">
        {copiedPath ? `Copied ${copiedPath}` : ""}
      </span>

      {/* Top bar: view selector, commit short number or uncommitted badge, summary counts */}
      <header className="chg-head">
        <div className="chg-pick-row">
          <label htmlFor={pickerId} className="chg-pick-label">Show</label>
          <div className="chg-pick-wrap">
            <select
              id={pickerId}
              className="chg-pick"
              value={view}
              aria-label="Choose which changes to show"
              onChange={e => onPlace(e.target.value)}
            >
              <option value="quest">The whole quest</option>
              {openViews.length > 0 && (
                <optgroup label="Not saved yet">
                  {openViews.map(v => (
                    <option key={v.id} value={v.id}>
                      {formatViewOptionLabel(v.id, v.title)}
                    </option>
                  ))}
                </optgroup>
              )}
              {taskViews.length > 0 && (
                <optgroup label="Tasks">
                  {taskViews.map(v => (
                    <option key={v.id} value={v.id}>
                      {formatViewOptionLabel(v.id, v.title)}
                    </option>
                  ))}
                </optgroup>
              )}
              {commitViews.length > 0 && (
                <optgroup label="Saved steps">
                  {commitViews.map(c => {
                    const short = c.sha.slice(0, 7)
                    const when = formatCommitDate(c.at, refNow)
                    const label = c.title
                      ? `${c.title} (${short}${when ? `, ${when}` : ""})`
                      : `Saved step (${short})`
                    return (
                      <option key={c.sha} value={`commit-${c.sha}`}>
                        {label}
                      </option>
                    )
                  })}
                </optgroup>
              )}
              {!viewKnownInPicker && (
                <option value={view}>
                  {view.startsWith("commit-")
                    ? `Saved step (${view.slice(7, 14)})`
                    : view.startsWith("open-")
                      ? "Not saved yet"
                      : summary?.title || view}
                </option>
              )}
            </select>
            {activeShortSha && (
              <code className="chg-sha" title={activeCommit?.sha ?? view.slice(7)}>
                {activeShortSha}
              </code>
            )}
            {isOpenView && (
              <span className="chg-open-pill">
                <SmallIcon kind="diamond" />
                <span>Not saved yet</span>
              </span>
            )}
          </div>
          {summary && summary.files.length > 0 && (
            <div className="chg-totals">
              <span className="chg-total-files">
                {summary.total.toLocaleString()} {summary.total === 1 ? "file" : "files"}
              </span>
              <ChangeCount added={summary.added} removed={summary.removed} />
            </div>
          )}
        </div>

        {/* Uncommitted banner */}
        {isOpenView && !summaryError && (
          <div className="chg-open-banner" role="status">
            <SmallIcon kind="diamond" />
            <span>
              <strong>Not saved yet.</strong> The builder is still working, so these changes can still change. Updates every 5 seconds while you look.
            </span>
          </div>
        )}

        {openEndedNote && (
          <div className="chg-notice" role="status">
            <span>{openEndedNote}</span>
            <Button feelKind={false} type="button" onClick={() => onPlace("quest")}>Show the whole quest</Button>
          </div>
        )}

        {/* Controls toolbar: layout, wrap, generated, fold/unfold, search words */}
        {summary && summary.files.length > 0 && (
          <div className="chg-toolbar">
            <div className="chg-controls">
              <div className="chg-seg" role="group" aria-label="Diff layout">
                <button
                  type="button"
                  aria-pressed={effectiveStyle === "unified"}
                  onClick={() => updatePrefs({ layout: "unified" })}
                >
                  Unified
                </button>
                <button
                  type="button"
                  aria-pressed={effectiveStyle === "split"}
                  disabled={!canSplit}
                  title={!canSplit ? "Needs a wider screen for side by side" : undefined}
                  onClick={() => updatePrefs({ layout: "split" })}
                >
                  Side by side
                </button>
              </div>
              <button
                type="button"
                className="chg-toggle"
                aria-pressed={prefs.wrap}
                onClick={() => updatePrefs({ wrap: !prefs.wrap })}
              >
                Wrap lines
              </button>
              {generatedCount > 0 && (
                <button
                  type="button"
                  className="chg-toggle"
                  aria-pressed={prefs.hideGenerated}
                  onClick={() => updatePrefs({ hideGenerated: !prefs.hideGenerated })}
                >
                  Hide generated ({generatedCount})
                </button>
              )}
              {visibleFiles.length > 1 && (
                <div className="chg-fold-group">
                  <Button kind="quiet" feelKind={false} type="button" className="quiet" onClick={() => foldAll(false)}>
                    Unfold all
                  </Button>
                  <Button kind="quiet" feelKind={false} type="button" className="quiet" onClick={() => foldAll(true)}>
                    Fold all
                  </Button>
                </div>
              )}
            </div>

            <div className="chg-search" role="search">
              <label htmlFor={wordFindId} className="sr-only">Find words in changes</label>
              <input
                id={wordFindId}
                type="search"
                value={wordQuery}
                placeholder="Find in changes"
                aria-label="Find in changes"
                autoComplete="off"
                spellCheck={false}
                onChange={e => setWordQuery(e.target.value)}
                onKeyDown={e => {
                  if (e.key === "Enter" && searchHits.length > 0) {
                    e.preventDefault()
                    if (e.shiftKey) {
                      jumpToHit(hitIndex <= 0 ? searchHits.length - 1 : hitIndex - 1)
                    } else {
                      jumpToHit(hitIndex < 0 ? 0 : hitIndex + 1)
                    }
                  } else if (e.key === "Escape" && wordQuery) {
                    setWordQuery("")
                  }
                }}
              />
              {wordQuery.trim() && (
                <span className="chg-hits" role="status">
                  {searchHits.length === 0
                    ? "0 hits"
                    : hitIndex >= 0
                      ? `${hitIndex + 1} of ${searchHits.length}`
                      : `${searchHits.length} ${searchHits.length === 1 ? "hit" : "hits"}`}
                </span>
              )}
              <button
                type="button"
                className="chg-step-btn"
                aria-label="Previous match"
                disabled={searchHits.length === 0}
                onClick={() => jumpToHit(hitIndex <= 0 ? searchHits.length - 1 : hitIndex - 1)}
              >
                <SmallIcon kind="up" />
              </button>
              <button
                type="button"
                className="chg-step-btn"
                aria-label="Next match"
                disabled={searchHits.length === 0}
                onClick={() => jumpToHit(hitIndex < 0 ? 0 : hitIndex + 1)}
              >
                <SmallIcon kind="down" />
              </button>
              {wordQuery && (
                <Button feelKind={false}
                  type="button"
                  className="quiet chg-step-btn"
                  aria-label="Clear search"
                  onClick={() => setWordQuery("")}
                >
                  <SmallIcon kind="close" />
                </Button>
              )}
            </div>

            {wordQuery.trim() && (unloadedSearchFiles.length > 0 || partialLoadedCount > 0) && (
              <div className="chg-search-note" role="status">
                {unloadedSearchFiles.length > 0 && (
                  <>
                    <span>
                      {unloadedSearchFiles.length}{" "}
                      {unloadedSearchFiles.length === 1 ? "file is" : "files are"} not loaded yet, so search only checked loaded files.
                    </span>
                    <Button feelKind={false}
                      type="button"
                      disabled={loadingRemaining}
                      onClick={() => { void loadUnloadedForSearch() }}
                    >
                      {loadingRemaining ? "Loading files…" : "Load them"}
                    </Button>
                  </>
                )}
                {partialLoadedCount > 0 && (
                  <span>
                    {partialLoadedCount}{" "}
                    {partialLoadedCount === 1 ? "large file has" : "large files have"} more parts not loaded yet.
                  </span>
                )}
              </div>
            )}
          </div>
        )}
      </header>

      {/* Server notes, truncation notice, missing path notice */}
      {summary?.note && summary.files.length > 0 && (
        <div className="chg-note" role="note">{summary.note}</div>
      )}

      {summary?.more && (
        <div className="chg-note" role="status">
          Too many files to show at once: showing the first {summary.files.length.toLocaleString()} of {summary.total.toLocaleString()} changed files.
        </div>
      )}

      {missingTargetPath && (
        <div className="chg-notice" role="status">
          <span>The file <code>{path}</code> is not in these changes.</span>
          <Button kind="quiet" feelKind={false} type="button" className="quiet" onClick={() => onPlace(view)}>Clear</Button>
        </div>
      )}

      {hiddenGeneratedCount > 0 && (
        <div className="chg-note" role="status">
          <span>
            {hiddenGeneratedCount} generated {hiddenGeneratedCount === 1 ? "file is" : "files are"} hidden.
          </span>
          <Button kind="quiet" feelKind={false} type="button" className="quiet" onClick={() => updatePrefs({ hideGenerated: false })}>
            Show generated
          </Button>
        </div>
      )}

      {/* Loading / Error / Empty states */}
      {goneCite && (
        <CiteGoneBanner
          cite={goneCite}
          onClose={() => setGoneCite(undefined)}
        />
      )}

      {loadingSummary && !summary && (
        <div className="chg-state-box" role="status">
          <p>Loading changes…</p>
        </div>
      )}

      {summaryError && !summary && (
        <div className="chg-state-box chg-state-err" role="alert">
          <p>{summaryError}</p>
          <Button feelKind={false} type="button" onClick={() => setReloadTick(n => n + 1)}>Try again</Button>
        </div>
      )}

      {!loadingSummary && !summaryError && summary && summary.files.length === 0 && (
        <div className="chg-state-box">
          <p>Nothing was changed.</p>
          {summary.note && summary.note !== "No changes yet." && (
            <p className="dim">{summary.note}</p>
          )}
        </div>
      )}

      {/* Main layout: file list + diff cards */}
      {summary && summary.files.length > 0 && (
        <div className="chg-body">
          {/* Phone collapsible file list */}
          {!isWideTree && (
            <section className="chg-tree-phone">
              <button
                type="button"
                className="chg-tree-toggle"
                aria-expanded={treeOpenPhone}
                onClick={() => setTreeOpenPhone(o => !o)}
              >
                <SmallIcon kind="chev" />
                <span>Files ({visibleFiles.length})</span>
                <ChangeCount added={summary.added} removed={summary.removed} />
              </button>
              {treeOpenPhone && renderTreeBody()}
            </section>
          )}

          {/* Wide desktop sticky sidebar file list */}
          {isWideTree && (
            <aside className="chg-tree-side" aria-label="Files in these changes">
              <div className="chg-tree-side-head">
                <h2>Files ({visibleFiles.length})</h2>
              </div>
              {renderTreeBody()}
            </aside>
          )}

          {/* File cards */}
          <div className="chg-files">
            {visibleFiles.length === 0 ? (
              <div className="chg-state-box">
                <p>All changed files are generated and currently hidden.</p>
                <Button feelKind={false} type="button" onClick={() => updatePrefs({ hideGenerated: false })}>
                  Show generated files
                </Button>
              </div>
            ) : (
              visibleFiles.map(file => {
                const folded = isFileFolded(file)
                const st = stateInfo(file.state)
                const whyFolded = foldedReason(file)
                const patchState = fileStates.get(file.path)
                const isTarget = matchedTargetFile?.path === file.path
                const isCopied = copiedPath === file.path
                const needsLargeClick =
                  file.kind === "text" &&
                  !!file.large &&
                  !requestedLarge.has(file.path) &&
                  !isTarget &&
                  !(patchState?.parts.length)
                const savedHeight = fileHeightsRef.current.get(file.path)
                const lastPart = patchState?.parts[patchState.parts.length - 1]
                const oldImgUrl =
                  file.kind === "image" && file.state !== "added"
                    ? (loader.imageUrl ?? defaultImageUrl)(questId, summary.view, summary.mark, file.path, "old")
                    : undefined
                const newImgUrl =
                  file.kind === "image" && file.state !== "deleted"
                    ? (loader.imageUrl ?? defaultImageUrl)(questId, summary.view, summary.mark, file.path, "new")
                    : undefined

                return (
                  <article
                    key={file.path}
                    ref={el => bindFileEl(file.path, el)}
                    className="chg-file"
                    data-file-card={file.path}
                    data-kind={file.kind}
                    data-state={file.state}
                    data-folded={folded || undefined}
                    data-target={isTarget || undefined}
                  >
                    <header className="chg-file-head">
                      <button
                        type="button"
                        className="chg-file-toggle"
                        aria-expanded={!folded}
                        onClick={() => toggleFile(file)}
                      >
                        <SmallIcon kind="chev" />
                        <span className="chg-state" data-state={file.state}>
                          <span className="chg-state-letter" aria-hidden="true">{st.letter}</span>
                          <span className="chg-state-word">{st.word}</span>
                        </span>
                        <span className="chg-file-path">
                          {file.state === "renamed" && file.old ? (
                            <>
                              <span className="chg-file-old">{file.old}</span>
                              <span className="chg-file-arrow" aria-hidden="true"> → </span>
                              <span>{file.path}</span>
                            </>
                          ) : (
                            file.path
                          )}
                        </span>
                      </button>

                      <div className="chg-file-meta">
                        {file.generated && <span className="chg-tag">Generated</span>}
                        {file.large && <span className="chg-tag">Large</span>}
                        {file.kind === "hidden" && <span className="chg-tag chg-tag-warn">Key</span>}
                        {file.kind === "image" && <span className="chg-tag">Image</span>}
                        {file.kind === "binary" && <span className="chg-tag">Binary</span>}
                        {file.kind === "submodule" && <span className="chg-tag">Submodule</span>}
                        <ChangeCount added={file.added} removed={file.removed} />
                        <Button feelKind={false}
                          type="button"
                          className="quiet chg-copy"
                          aria-label={`Copy path ${file.path}`}
                          onClick={() => { void handleCopyPath(file.path) }}
                        >
                          <SmallIcon kind={isCopied ? "check" : "copy"} />
                          <span>{isCopied ? "Copied" : "Copy path"}</span>
                        </Button>
                      </div>
                    </header>

                    {folded ? (
                      whyFolded && (
                        <div className="chg-folded-bar">
                          <span className="dim">{whyFolded} — folded to keep this page fast.</span>
                          <Button kind="quiet" feelKind={false} type="button" className="quiet" onClick={() => toggleFile(file)}>
                            {file.large ? "Load and show" : "Show file"}
                          </Button>
                        </div>
                      )
                    ) : (
                      <div className="chg-file-body">
                        {file.kind === "hidden" ? (
                          <div className="chg-msg chg-msg-hidden" role="note">
                            This file holds a key, so it is not shown.
                          </div>
                        ) : file.kind === "binary" ? (
                          <div className="chg-msg">
                            Binary file{file.size !== undefined ? ` (${formatBytes(file.size)})` : ""} — cannot be shown as text.
                          </div>
                        ) : file.kind === "submodule" ? (
                          <div className="chg-msg">Submodule change — cannot be shown here.</div>
                        ) : file.kind === "image" ? (
                          <ImageDiff file={file} oldUrl={oldImgUrl} newUrl={newImgUrl} />
                        ) : needsLargeClick ? (
                          <div className="chg-msg chg-msg-action">
                            <span>
                              Large file ({(file.added + file.removed).toLocaleString()} changed lines).
                            </span>
                            <Button feelKind={false}
                              type="button"
                              onClick={() => {
                                setRequestedLarge(prev => {
                                  const next = new Set(prev)
                                  next.add(file.path)
                                  return next
                                })
                                void fetchFilePart(file, undefined, true)
                              }}
                            >
                              Load changes
                            </Button>
                          </div>
                        ) : patchState?.loading && patchState.parts.length === 0 ? (
                          <div className="chg-msg dim" role="status">Loading file…</div>
                        ) : patchState?.error && patchState.parts.length === 0 ? (
                          <div className="chg-msg chg-msg-action chg-msg-err" role="alert">
                            <span>{patchState.error}</span>
                            <Button feelKind={false} type="button" onClick={() => { void fetchFilePart(file, undefined, true) }}>
                              Try again
                            </Button>
                          </div>
                        ) : patchState && patchState.parts.length > 0 ? (
                          <div className="chg-parts">
                            {patchState.parts.map((part, idx) => {
                              const hasHunks = patchHasHunks(part.patch)
                              if (!hasHunks) {
                                const msg =
                                  file.state === "mode"
                                    ? "File permissions changed."
                                    : file.state === "renamed"
                                      ? "Renamed without text changes."
                                      : "No text lines changed."
                                return (
                                  <div key={idx} className="chg-msg dim">
                                    {msg}
                                  </div>
                                )
                              }

                              let marked: SelectedLineRange | number | null | undefined
                              let scrollSeq = 0
                              let isCiteLit = false
                              if (linePick && linePick.path === file.path && linePick.partIndex === idx) {
                                marked = { start: linePick.start, end: linePick.end, side: linePick.side }
                              } else if (citedMark && citedMark.path === file.path && citedMark.partIndex === idx) {
                                marked = { start: citedMark.start, end: citedMark.end, side: citedMark.side }
                                scrollSeq = citeScrollSeq
                                isCiteLit = true
                              } else if (activeHit && activeHit.path === file.path && activeHit.partIndex === idx) {
                                marked = { start: activeHit.line, end: activeHit.line, side: activeHit.side }
                                scrollSeq = searchScrollSeq
                              } else if (
                                isTarget &&
                                line &&
                                line > 0 &&
                                (idx === 0 || patchContainsLine(part.patch, line, "additions"))
                              ) {
                                if (patchContainsLine(part.patch, line, "additions")) {
                                  marked = { start: line, end: line, side: "additions" }
                                  scrollSeq = targetScrollSeq
                                } else if (patchContainsLine(part.patch, line, "deletions")) {
                                  marked = { start: line, end: line, side: "deletions" }
                                  scrollSeq = targetScrollSeq
                                }
                              }

                              const partKey = `${file.path}::${idx}`
                              const citeDiffMeta = canCiteChanges
                                ? JSON.stringify({
                                    quest: questId,
                                    project: projectId,
                                    ...(questN !== undefined ? { questN } : {}),
                                    view: summary.view,
                                    path: file.path,
                                  })
                                : undefined

                              return (
                                <div
                                  key={`${patchState.mark}:${idx}`}
                                  ref={el => {
                                    if (el) partElMapRef.current.set(partKey, el)
                                    else partElMapRef.current.delete(partKey)
                                  }}
                                  className="chg-part"
                                  data-cite-diff={citeDiffMeta}
                                  data-cite-lit={isCiteLit ? "true" : undefined}
                                >
                                  <DiffFile
                                    patch={part.patch}
                                    name={file.path}
                                    style={effectiveStyle}
                                    wrap={prefs.wrap}
                                    header={false}
                                    loadFiles={part.whole ? getWholeLoader(file.path, patchState.mark) : undefined}
                                    markedLine={marked ?? null}
                                    scrollToMarked={scrollSeq}
                                    enableLineSelection={canCiteChanges}
                                    onLineSelectionEnd={canCiteChanges ? (range => handleLineSelectionEnd(file, idx, part.patch, range)) : undefined}
                                    scrollContainer={scrollContainer}
                                    className="chg-diff-body"
                                  />
                                </div>
                              )
                            })}
                            {lastPart?.next && (
                              <div className="chg-more-bar">
                                {patchState.moreError && (
                                  <span className="chg-err-inline" role="alert">{patchState.moreError}</span>
                                )}
                                <Button feelKind={false}
                                  type="button"
                                  disabled={patchState.loadingMore}
                                  onClick={() => { void fetchFilePart(file, lastPart.next, true) }}
                                >
                                  {patchState.loadingMore ? "Loading more…" : "Load more of this file"}
                                </Button>
                              </div>
                            )}
                          </div>
                        ) : (
                          <div
                            className="chg-msg chg-msg-action dim"
                            style={savedHeight ? { minHeight: Math.min(savedHeight, 600) } : undefined}
                          >
                            <span>Waiting to load this file.</span>
                            <Button kind="quiet" feelKind={false}
                              type="button"
                              className="quiet"
                              onClick={() => { void fetchFilePart(file, undefined, true) }}
                            >
                              Load now
                            </Button>
                          </div>
                        )}
                      </div>
                    )}
                  </article>
                )
              })
            )}
          </div>
        </div>
      )}
    </div>
  )
}
