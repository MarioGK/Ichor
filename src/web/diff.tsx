/**
 * Lazy-loaded diff components backed by @pierre/diffs (no editing, no WebAssembly, no external fetches).
 * Import this module only through ./diff-lazy.tsx so the first page stays light.
 */
import {
  i18n,
  parsePatchFiles,
  registerCustomTheme,
  setCustomExtension,
  Virtualizer,
  getFiletypeFromFileName,
  getSharedHighlighter,
  type FileDiffContentsLoader,
  type FileDiffLoadedFiles,
  type FileDiffMetadata,
  type SelectedLineRange,
  type SupportedLanguages,
} from "@pierre/diffs"
import {
  FileDiff,
  useVirtualizer,
  useWorkerPool,
  VirtualizerContext,
  WorkerPoolContextProvider,
  type FileDiffOptions,
  type WorkerInitializationRenderOptions,
  type WorkerPoolOptions,
} from "@pierre/diffs/react"
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { injectStyleOnce } from "./style-once.ts"
import diffCss from "./diff.css" with { type: "text" }

injectStyleOnce("diff", diffCss)
import { DIFF_WORKER_URL, isSupportedDiffLang } from "./diff-langs.ts"
import { reducedMotion } from "./effects/prefs.ts"
import { useTheme } from "./plate.ts"

export type { FileDiffMetadata, SelectedLineRange }

export type LoadDiffFilesResult =
  | FileDiffLoadedFiles
  | { oldText: string | null; newText: string }

export type LoadDiffFiles = (fileDiff: FileDiffMetadata) => Promise<LoadDiffFilesResult>

export type DiffFileProps = {
  /** Raw unified or git diff text for one file. */
  patch?: string
  /** Pre-parsed file diff metadata (takes precedence over patch). */
  fileDiff?: FileDiffMetadata
  /** Optional display filename override. */
  name?: string
  /** Unified or side-by-side layout. */
  style?: "unified" | "split"
  /** Wrap long lines instead of scrolling horizontally. */
  wrap?: boolean
  /** Start folded to the file header. */
  folded?: boolean
  /** Loads both full texts when the person asks to open folded unchanged lines. */
  loadFiles?: LoadDiffFiles
  /** Highlighted line number (addition side) or explicit line range. */
  markedLine?: number | SelectedLineRange | null
  /** Increment to scroll the marked line into view (including inside virtualized files). */
  scrollToMarked?: number
  /** Enable interactive line-number selection (mouse, touch, keyboard). */
  enableLineSelection?: boolean
  /** Fires when the user finishes selecting a line or range of line numbers. */
  onLineSelectionEnd?: (range: SelectedLineRange | null) => void
  /** Show the file header bar (defaults to true). */
  header?: boolean
  /** Show line numbers (defaults to true). */
  lineNumbers?: boolean
  /** Show every unchanged line when full file text is available. */
  expandUnchanged?: boolean
  /** Optional slots for caller-provided header buttons (e.g. copy path, fold). */
  renderHeaderPrefix?: (fileDiff: FileDiffMetadata) => ReactNode
  renderHeaderMetadata?: (fileDiff: FileDiffMetadata) => ReactNode
  renderCustomHeader?: (fileDiff: FileDiffMetadata) => ReactNode
  /** Optional explicit scroll container for virtualization. */
  scrollContainer?: HTMLElement | null
  /** Attach a virtualizer when not already inside a DiffList (defaults to true). */
  virtualize?: boolean
  className?: string
}

export type DiffListItem = {
  id: string
  patch?: string
  fileDiff?: FileDiffMetadata
  name?: string
  folded?: boolean
  markedLine?: number | SelectedLineRange | null
  scrollToMarked?: number
  header?: boolean
  loadFiles?: LoadDiffFiles
  /** Rendered instead of a diff when a file has no text patch (e.g. binary or image). */
  fallback?: ReactNode
  renderHeaderPrefix?: (fileDiff: FileDiffMetadata) => ReactNode
  renderHeaderMetadata?: (fileDiff: FileDiffMetadata) => ReactNode
  renderCustomHeader?: (fileDiff: FileDiffMetadata) => ReactNode
}

export type DiffListProps = {
  items: readonly DiffListItem[]
  style?: "unified" | "split"
  wrap?: boolean
  scrollContainer?: HTMLElement | null
  header?: ReactNode
  footer?: ReactNode
  overscrollSize?: number
  className?: string
}

export type DiffBlockProps = {
  /** Contents of a ```diff fenced block (full patch, bare hunk, or +/- lines). */
  text: string
  /** Optional language hint for headerless snippets. */
  lang?: string
  wrap?: boolean
  className?: string
}

// --- One-time library setup: Ichor themes, plain-word i18n, and extension map ---

const ICHOR_THEMES = { dark: "ichor-dark", light: "ichor-light" } as const

/**
 * Dark and light TextMate themes drawn from Ichor's style.css palette
 * (--plate, --raise, --text, --dim, --blood, --bright, --done, --ask, --hist-*).
 * Every token colour keeps >= 4.5:1 WCAG contrast on normal, added, deleted,
 * changed-word, and marked-line surfaces.
 */
const ICHOR_DARK_THEME = {
  name: "ichor-dark",
  type: "dark" as const,
  fg: "#eceef3",
  bg: "#0a0b0e",
  colors: {
    "editor.foreground": "#eceef3",
    "editor.background": "#0a0b0e",
    "gitDecoration.addedResourceForeground": "#5ecb98",
    "gitDecoration.deletedResourceForeground": "#ff5565",
    "gitDecoration.modifiedResourceForeground": "#f2b632",
  },
  tokenColors: [
    { scope: ["comment", "punctuation.definition.comment"], settings: { foreground: "#a8aec0", fontStyle: "italic" } },
    { scope: ["keyword", "storage.type", "storage.modifier", "keyword.control", "keyword.operator.new"], settings: { foreground: "#ff8c97" } },
    { scope: ["keyword.operator", "punctuation.accessor"], settings: { foreground: "#ff9b82" } },
    { scope: ["string", "string.quoted", "string.template", "markup.inserted", "punctuation.definition.string"], settings: { foreground: "#7be0b0" } },
    { scope: ["constant.numeric", "constant.language", "constant.character", "support.constant", "variable.other.constant"], settings: { foreground: "#f5c24c" } },
    { scope: ["entity.name.function", "support.function", "meta.function-call", "variable.function"], settings: { foreground: "#8fd0de" } },
    { scope: ["entity.name.type", "entity.name.class", "support.type", "support.class", "entity.other.inherited-class"], settings: { foreground: "#c5cfe3" } },
    { scope: ["entity.name.tag", "support.type.property-name.json", "meta.object-literal.key"], settings: { foreground: "#ff8c97" } },
    { scope: ["entity.other.attribute-name", "variable.parameter", "variable.other.property"], settings: { foreground: "#8fd0de" } },
    { scope: ["punctuation", "meta.brace", "meta.delimiter"], settings: { foreground: "#bcc2d1" } },
    { scope: ["markup.deleted", "invalid"], settings: { foreground: "#ff8c97" } },
    { scope: ["markup.heading", "entity.name.section"], settings: { foreground: "#f5c24c", fontStyle: "bold" } },
    { scope: ["variable", "identifier", "source"], settings: { foreground: "#eceef3" } },
  ],
}

const ICHOR_LIGHT_THEME = {
  name: "ichor-light",
  type: "light" as const,
  fg: "#15171d",
  bg: "#f5f6f8",
  colors: {
    "editor.foreground": "#15171d",
    "editor.background": "#f5f6f8",
    "gitDecoration.addedResourceForeground": "#0b7045",
    "gitDecoration.deletedResourceForeground": "#b80f24",
    "gitDecoration.modifiedResourceForeground": "#815200",
  },
  tokenColors: [
    { scope: ["comment", "punctuation.definition.comment"], settings: { foreground: "#454b59", fontStyle: "italic" } },
    { scope: ["keyword", "storage.type", "storage.modifier", "keyword.control", "keyword.operator.new"], settings: { foreground: "#990b1d" } },
    { scope: ["keyword.operator", "punctuation.accessor"], settings: { foreground: "#942b12" } },
    { scope: ["string", "string.quoted", "string.template", "markup.inserted", "punctuation.definition.string"], settings: { foreground: "#075735" } },
    { scope: ["constant.numeric", "constant.language", "constant.character", "support.constant", "variable.other.constant"], settings: { foreground: "#694200" } },
    { scope: ["entity.name.function", "support.function", "meta.function-call", "variable.function"], settings: { foreground: "#145360" } },
    { scope: ["entity.name.type", "entity.name.class", "support.type", "support.class", "entity.other.inherited-class"], settings: { foreground: "#344159" } },
    { scope: ["entity.name.tag", "support.type.property-name.json", "meta.object-literal.key"], settings: { foreground: "#990b1d" } },
    { scope: ["entity.other.attribute-name", "variable.parameter", "variable.other.property"], settings: { foreground: "#145360" } },
    { scope: ["punctuation", "meta.brace", "meta.delimiter"], settings: { foreground: "#383e4c" } },
    { scope: ["markup.deleted", "invalid"], settings: { foreground: "#990b1d" } },
    { scope: ["markup.heading", "entity.name.section"], settings: { foreground: "#694200", fontStyle: "bold" } },
    { scope: ["variable", "identifier", "source"], settings: { foreground: "#15171d" } },
  ],
}

let initialized = false
function ensureInit() {
  if (initialized) return
  initialized = true
  registerCustomTheme(ICHOR_THEMES.dark, () => Promise.resolve(ICHOR_DARK_THEME), "textmate")
  registerCustomTheme(ICHOR_THEMES.light, () => Promise.resolve(ICHOR_LIGHT_THEME), "textmate")
  setCustomExtension("h", "cpp")
  i18n.set({
    locale: "en",
    messages: {
      unmodifiedLines: "{count, plural, one {# line that did not change} other {# lines that did not change}}",
      unknownUnmodifiedLines: "More lines that did not change",
      loadingUnchangedLines: "Loading lines…",
      failedToLoadUnchangedLines: "Could not load the other lines",
      expandAll: "Show all",
      expandLine: "Show the whole line",
      noNewlineAtEndOfFile: "No line break at the end",
      acceptCurrentChange: "Keep ours",
      acceptIncomingChange: "Keep theirs",
      acceptBoth: "Keep both",
    },
  })
}

/** Use the same local grammars and colours for code fences as for Changes. */
export async function highlightFence(code: string, language: string) {
  ensureInit()
  const theme = ICHOR_THEMES.dark
  const highlighter = await getSharedHighlighter({ themes: [theme], langs: [language as SupportedLanguages], preferredHighlighter: "shiki-js" })
  return highlighter.codeToTokens(code, { lang: language, theme, tokenizeMaxLineLength: 2_000, tokenizeTimeLimit: 100 }).tokens
}

const SHADOW_CSS = [
  `[data-diffs-header="default"] { border-bottom: 1px solid var(--seam); background-color: var(--raise); }`,
  `[data-separator-content], [data-expand-button] { color: var(--diffs-fg-number); }`,
  `[data-line][data-line-type="change-addition"] [data-diff-span] { background-color: var(--diffs-bg-addition-emphasis); }`,
  `[data-line][data-line-type="change-deletion"] [data-diff-span] { background-color: var(--diffs-bg-deletion-emphasis); }`,
  `[data-interactive-line-numbers] [data-column-number] { cursor: pointer; }`,
  `[data-interactive-line-numbers] [data-column-number]:focus-visible { outline: 2px solid var(--bright, #fff); outline-offset: -2px; }`,
  `[data-selected-line] { background-color: color-mix(in srgb, var(--blood, #c41e3a) 24%, transparent) !important; }`,
  `[data-column-number][data-selected-line] { box-shadow: inset 3px 0 0 var(--blood, #c41e3a); }`,
  `@media (max-width: 759px), (pointer: coarse) { [data-interactive-line-numbers] [data-column-number] { min-width: 44px; padding-inline: 8px; } }`,
].join("\n")

// --- Single shared worker pool (<= 2 workers, torn down when last diff unmounts) ---

let workerUrl = DIFF_WORKER_URL

/** Overrides the worker URL (used by tests to verify graceful fallback when a worker cannot start). */
export function setDiffWorkerUrl(url: string) {
  workerUrl = url
}

function defaultPoolSize(): number {
  const cores = typeof navigator !== "undefined" && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 2
  return Math.min(2, Math.max(1, cores))
}

const POOL_OPTIONS: WorkerPoolOptions = {
  workerFactory: () => new Worker(workerUrl, { type: "module" }),
  poolSize: defaultPoolSize(),
  onWorkerError(event) {
    // Keep console clean and let @pierre/diffs fall back to main-thread shiki-js highlighting.
    if (typeof event?.preventDefault === "function") event.preventDefault()
  },
}

const HIGHLIGHTER_OPTIONS: WorkerInitializationRenderOptions = {
  theme: ICHOR_THEMES,
  preferredHighlighter: "shiki-js",
  preferredDiffLib: "jsdiff",
  lineDiffType: "word-alt",
}

function DiffPool({ children }: { children: ReactNode }) {
  ensureInit()
  const existing = useWorkerPool()
  if (existing != null) return <>{children}</>
  return (
    <WorkerPoolContextProvider poolOptions={POOL_OPTIONS} highlighterOptions={HIGHLIGHTER_OPTIONS}>
      {children}
    </WorkerPoolContextProvider>
  )
}

// --- Scroll container detection and virtualization ---

function findScrollRoot(el: HTMLElement): HTMLElement | Document {
  let cur: HTMLElement | null = el.parentElement
  while (cur && cur !== document.documentElement && cur !== document.body) {
    const oy = getComputedStyle(cur).overflowY
    if (oy === "auto" || oy === "scroll" || oy === "overlay") return cur
    cur = cur.parentElement
  }
  return document
}

function ScrollVirtualizer({
  children,
  scrollContainer,
  overscrollSize,
  className,
}: {
  children: ReactNode
  scrollContainer?: HTMLElement | null
  overscrollSize?: number
  className?: string
}) {
  const parent = useVirtualizer()
  const contentRef = useRef<HTMLDivElement>(null)
  const [instance] = useState(() =>
    parent != null || typeof window === "undefined"
      ? undefined
      : new Virtualizer(overscrollSize !== undefined ? { overscrollSize } : undefined),
  )

  useLayoutEffect(() => {
    if (!instance || !contentRef.current) return
    const root = scrollContainer ?? findScrollRoot(contentRef.current)
    instance.setup(root, contentRef.current)
    return () => { instance.cleanUp() }
  }, [instance, scrollContainer])

  if (parent != null) {
    return className ? <div className={className}>{children}</div> : <>{children}</>
  }
  return (
    <VirtualizerContext.Provider value={instance}>
      <div ref={contentRef} className={className}>{children}</div>
    </VirtualizerContext.Provider>
  )
}

// --- Safe patch parsing and language normalization ---

function safeLang(lang: string | undefined, fileName: string): SupportedLanguages {
  const candidate = lang ?? getFiletypeFromFileName(fileName)
  return isSupportedDiffLang(candidate) ? (candidate as SupportedLanguages) : "text"
}

function normalizeFileDiff(file: FileDiffMetadata, nameOverride?: string, langOverride?: string): FileDiffMetadata {
  if (nameOverride) file.name = nameOverride
  const effectiveLang = safeLang(langOverride ?? file.lang, file.name)
  file.lang = effectiveLang
  return file
}

function parseSafePatch(patch: string, nameOverride?: string, langOverride?: string): FileDiffMetadata[] | null {
  if (!patch || !patch.trim()) return null
  try {
    const parsed = parsePatchFiles(patch, { throwOnError: true })
    const files: FileDiffMetadata[] = []
    for (const p of parsed) {
      for (const f of p.files) {
        if (!f.hunks.length && f.type === "change") continue
        files.push(normalizeFileDiff(f, nameOverride, langOverride))
      }
    }
    return files.length ? files : null
  } catch {
    return null
  }
}

type ParsedBlock = {
  files: FileDiffMetadata[]
  syntheticHeader: boolean
  syntheticLines: boolean
}

function parseDiffBlock(text: string, lang?: string): ParsedBlock | null {
  const normalized = text.replace(/\r\n?/g, "\n")
  const direct = parseSafePatch(normalized, undefined, lang)
  if (direct) return { files: direct, syntheticHeader: false, syntheticLines: false }

  const trimmed = normalized.replace(/\n+$/, "")
  if (!trimmed) return null
  const lines = trimmed.split("\n")

  // Bare unified hunk(s) starting with @@ -a,b +c,d @@ without --- / +++ headers.
  if (lines[0]?.startsWith("@@ ")) {
    const withHeader = `--- a/patch\n+++ b/patch\n${trimmed}\n`
    const hunkFiles = parseSafePatch(withHeader, undefined, lang)
    if (hunkFiles) return { files: hunkFiles, syntheticHeader: true, syntheticLines: false }
  }

  // Headerless + / - / space context snippet.
  let hasChange = false
  let oldCount = 0
  let newCount = 0
  const body: string[] = []
  for (const line of lines) {
    if (line === "") {
      oldCount++
      newCount++
      body.push(" ")
      continue
    }
    const ch = line[0]
    if (ch === "+" && !line.startsWith("+++")) {
      hasChange = true
      newCount++
      body.push(line)
    } else if (ch === "-" && !line.startsWith("---")) {
      hasChange = true
      oldCount++
      body.push(line)
    } else if (ch === " ") {
      oldCount++
      newCount++
      body.push(line)
    } else {
      return null
    }
  }
  if (!hasChange) return null
  const synth = `--- a/snippet\n+++ b/snippet\n@@ -1,${oldCount} +1,${newCount} @@\n${body.join("\n")}\n`
  const synthFiles = parseSafePatch(synth, undefined, lang ?? "text")
  if (!synthFiles) return null
  return { files: synthFiles, syntheticHeader: true, syntheticLines: true }
}

function wrapLoader(loadFiles: LoadDiffFiles | undefined): FileDiffContentsLoader | undefined {
  if (!loadFiles) return undefined
  return async (fileDiff: FileDiffMetadata): Promise<FileDiffLoadedFiles> => {
    const res = await loadFiles(fileDiff)
    if ("newFile" in res) {
      const lang = safeLang(res.newFile.lang ?? fileDiff.lang, res.newFile.name)
      const newFile = { ...res.newFile, lang }
      const oldFile = res.oldFile ? { ...res.oldFile, lang: safeLang(res.oldFile.lang ?? fileDiff.lang, res.oldFile.name) } : null
      return oldFile ? { oldFile, newFile } : { oldFile: null, newFile }
    }
    const lang = safeLang(fileDiff.lang, fileDiff.name)
    const newFile = { name: fileDiff.name, contents: res.newText, lang }
    if (res.oldText === null) return { oldFile: null, newFile }
    return {
      oldFile: { name: fileDiff.prevName ?? fileDiff.name, contents: res.oldText, lang },
      newFile,
    }
  }
}

function toSelectedLines(markedLine: number | SelectedLineRange | null | undefined): SelectedLineRange | null | undefined {
  if (markedLine === undefined) return undefined
  if (markedLine === null) return null
  if (typeof markedLine === "number") return { start: markedLine, end: markedLine, side: "additions" }
  return markedLine
}

function PlainFallback({ text, wrap, className }: { text: string; wrap?: boolean; className?: string }) {
  return (
    <pre className={className ? `ichor-diff-plain ${className}` : "ichor-diff-plain"} data-wrap={wrap ? "true" : undefined} tabIndex={0}>
      <code>{text}</code>
    </pre>
  )
}

// --- Public components ---

function estimateMarkedRow(file: FileDiffMetadata, range: SelectedLineRange, style: "unified" | "split"): number | null {
  const target = range.start
  const isDel = range.side === "deletions"
  let separators = 0
  for (const h of file.hunks) {
    if (h.collapsedBefore > 0) separators++
    const start = isDel ? h.deletionStart : h.additionStart
    const count = isDel ? h.deletionCount : h.additionCount
    if (count > 0 && target >= start && target < start + count) {
      const base = style === "split" ? h.splitLineStart : h.unifiedLineStart
      const span = style === "split" ? h.splitLineCount : h.unifiedLineCount
      const ratio = count > 1 ? (target - start) / count : 0
      return base + Math.round(ratio * span) + separators * 1.5
    }
  }
  return null
}

function findMarkedElement(root: ShadowRoot | null | undefined, range: SelectedLineRange): HTMLElement | null {
  if (!root) return null
  const sel = root.querySelector<HTMLElement>("[data-selected-line]")
  if (sel) return sel
  const line = range.start
  const side = range.side
  if (side === "deletions") {
    const del =
      root.querySelector<HTMLElement>(`[data-deletions] [data-line="${line}"]`) ??
      root.querySelector<HTMLElement>(`[data-line="${line}"][data-line-type="change-deletion"]`)
    if (del) return del
  } else if (side === "additions") {
    const add =
      root.querySelector<HTMLElement>(`[data-additions] [data-line="${line}"]`) ??
      root.querySelector<HTMLElement>(`[data-line="${line}"][data-line-type="change-addition"]`)
    if (add) return add
  }
  return root.querySelector<HTMLElement>(`[data-line="${line}"]`)
}

function DiffFileInner({
  patch,
  fileDiff: providedDiff,
  name,
  style = "unified",
  wrap = false,
  folded = false,
  loadFiles,
  markedLine,
  scrollToMarked,
  enableLineSelection = false,
  onLineSelectionEnd,
  header = true,
  lineNumbers = true,
  expandUnchanged = false,
  renderHeaderPrefix,
  renderHeaderMetadata,
  renderCustomHeader,
  className,
}: Omit<DiffFileProps, "scrollContainer" | "virtualize">) {
  const theme = useTheme()
  const wrapRef = useRef<HTMLDivElement>(null)
  const onLineSelEndRef = useRef(onLineSelectionEnd)
  onLineSelEndRef.current = onLineSelectionEnd
  const kbdAnchorRef = useRef<{ line: number; side: "deletions" | "additions" } | null>(null)

  // Keep parsed FileDiffMetadata identity stable so loadDiffFiles hydration persists across re-renders.
  const parsed = useMemo(() => {
    if (providedDiff) {
      const targetLang = safeLang(providedDiff.lang, name ?? providedDiff.name)
      if (!name && providedDiff.lang === targetLang) return providedDiff
      return normalizeFileDiff({ ...providedDiff }, name)
    }
    if (patch == null) return null
    const list = parseSafePatch(patch, name)
    return list?.[0] ?? null
  }, [providedDiff, patch, name])

  const loader = useMemo(() => wrapLoader(loadFiles), [loadFiles])

  const options = useMemo<FileDiffOptions<undefined, undefined>>(() => ({
    theme: ICHOR_THEMES,
    themeType: theme,
    diffStyle: style,
    diffIndicators: "classic",
    lineDiffType: "word-alt",
    overflow: wrap ? "wrap" : "scroll",
    collapsed: folded,
    disableFileHeader: !header,
    disableLineNumbers: !lineNumbers,
    expandUnchanged,
    enableLineSelection,
    ...(enableLineSelection ? {
      onLineSelectionEnd: (range: SelectedLineRange | null) => {
        onLineSelEndRef.current?.(range)
      },
    } : {}),
    hunkSeparators: "line-info",
    preferredHighlighter: "shiki-js",
    parseDiffOptions: { preferredDiffLib: "jsdiff" },
    loadDiffFiles: loader,
    unsafeCSS: SHADOW_CSS,
  }), [theme, style, wrap, folded, header, lineNumbers, expandUnchanged, enableLineSelection, loader])

  const selectedLines = useMemo(() => toSelectedLines(markedLine), [markedLine])

  // Keyboard line-number selection (roving tabindex + ArrowUp/Down + Enter/Space + Shift+Arrow range).
  useEffect(() => {
    if (!enableLineSelection || folded || !lineNumbers || !parsed || !wrapRef.current) return
    let disposed = false
    let raf = 0
    let observer: MutationObserver | undefined
    let attachedRoot: ShadowRoot | undefined

    const sideOfNumber = (el: HTMLElement): "deletions" | "additions" => {
      const lt = el.getAttribute("data-line-type")
      if (lt === "change-deletion") return "deletions"
      if (lt === "change-addition") return "additions"
      return el.closest("[data-deletions]") ? "deletions" : "additions"
    }

    const syncFocusable = (sr: ShadowRoot) => {
      const nums = sr.querySelectorAll<HTMLElement>("[data-column-number]")
      if (!nums.length) return
      let preferred: HTMLElement | null = null
      for (let i = 0; i < nums.length; i++) {
        const el = nums[i]!
        if (!el.hasAttribute("role")) el.setAttribute("role", "button")
        const n = el.getAttribute("data-column-number")
        if (n && !el.hasAttribute("aria-label")) el.setAttribute("aria-label", `Select line ${n}`)
        if (sr.activeElement === el) preferred = el
        else if (!preferred && el.hasAttribute("data-selected-line")) preferred = el
      }
      if (!preferred) preferred = nums[0]!
      for (let i = 0; i < nums.length; i++) {
        const el = nums[i]!
        const want = el === preferred ? 0 : -1
        // Without the attribute it cannot take the focus at all, although the property says -1 already.
        if (el.getAttribute("tabindex") !== String(want)) el.tabIndex = want
      }
    }

    const onKeyDown = (e: Event) => {
      const ke = e as KeyboardEvent
      const target = ke.target instanceof HTMLElement ? ke.target : null
      if (!target || !target.hasAttribute("data-column-number")) return
      const col = target.closest("[data-code]") ?? attachedRoot
      if (!col) return
      const colNums = [...col.querySelectorAll<HTMLElement>("[data-column-number]")]
      const idx = colNums.indexOf(target)
      if (idx < 0) return

      if (ke.key === "ArrowDown" || ke.key === "ArrowUp") {
        const nextIdx = ke.key === "ArrowDown" ? Math.min(colNums.length - 1, idx + 1) : Math.max(0, idx - 1)
        const nextEl = colNums[nextIdx]
        if (!nextEl || nextEl === target) return
        ke.preventDefault()
        target.tabIndex = -1
        nextEl.tabIndex = 0
        nextEl.focus()
        if (ke.shiftKey && kbdAnchorRef.current) {
          const nextNum = Number(nextEl.getAttribute("data-column-number"))
          const nextSide = sideOfNumber(nextEl)
          if (Number.isInteger(nextNum) && nextNum >= 1 && nextSide === kbdAnchorRef.current.side) {
            onLineSelEndRef.current?.({
              start: Math.min(kbdAnchorRef.current.line, nextNum),
              end: Math.max(kbdAnchorRef.current.line, nextNum),
              side: nextSide,
            })
          }
        }
        return
      }

      if (ke.key === "Enter" || ke.key === " ") {
        const n = Number(target.getAttribute("data-column-number"))
        if (!Number.isInteger(n) || n < 1) return
        ke.preventDefault()
        ke.stopPropagation()
        const side = sideOfNumber(target)
        kbdAnchorRef.current = { line: n, side }
        onLineSelEndRef.current?.({ start: n, end: n, side })
      }
    }

    const attach = () => {
      if (disposed) return
      const sr = wrapRef.current?.querySelector("diffs-container")?.shadowRoot
      if (!sr) {
        raf = requestAnimationFrame(attach)
        return
      }
      attachedRoot = sr
      syncFocusable(sr)
      sr.addEventListener("keydown", onKeyDown)
      observer = new MutationObserver(() => syncFocusable(sr))
      observer.observe(sr, { childList: true, subtree: true })
    }

    raf = requestAnimationFrame(attach)
    return () => {
      disposed = true
      cancelAnimationFrame(raf)
      observer?.disconnect()
      attachedRoot?.removeEventListener("keydown", onKeyDown)
    }
  }, [enableLineSelection, folded, lineNumbers, parsed, style])

  useEffect(() => {
    if (!scrollToMarked || !selectedLines || folded || !parsed || !wrapRef.current) return
    let cancelled = false
    let raf1 = 0
    let raf2 = 0
    const behavior: ScrollBehavior = reducedMotion() ? "auto" : "smooth"

    const tryDirect = (b: ScrollBehavior) => {
      const el = findMarkedElement(wrapRef.current?.querySelector("diffs-container")?.shadowRoot, selectedLines)
      if (!el) return false
      el.scrollIntoView({ block: "center", behavior: b })
      return true
    }

    raf1 = requestAnimationFrame(() => {
      if (cancelled || !wrapRef.current) return
      if (tryDirect(behavior)) return
      const row = estimateMarkedRow(parsed, selectedLines, style)
      if (row == null) {
        wrapRef.current.scrollIntoView({ block: "start", behavior })
        return
      }
      const root = findScrollRoot(wrapRef.current)
      const approxY = Math.max(0, row * 20)
      if (root instanceof Document) {
        const top = wrapRef.current.getBoundingClientRect().top + window.scrollY + approxY - window.innerHeight / 2
        window.scrollTo({ top: Math.max(0, top), behavior: "auto" })
      } else {
        const top = wrapRef.current.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop + approxY - root.clientHeight / 2
        root.scrollTo({ top: Math.max(0, top), behavior: "auto" })
      }
      raf2 = requestAnimationFrame(() => {
        if (!cancelled) tryDirect("auto")
      })
    })
    return () => {
      cancelled = true
      cancelAnimationFrame(raf1)
      cancelAnimationFrame(raf2)
    }
  }, [scrollToMarked, selectedLines, folded, parsed, style])

  if (!parsed) {
    return <PlainFallback text={patch ?? ""} wrap={wrap} className={className} />
  }

  return (
    <div ref={wrapRef} className={className ? `ichor-diff ${className}` : "ichor-diff"} data-theme={theme}>
      <FileDiff
        fileDiff={parsed}
        options={options}
        selectedLines={selectedLines}
        renderHeaderPrefix={renderHeaderPrefix}
        renderHeaderMetadata={renderHeaderMetadata}
        renderCustomHeader={renderCustomHeader}
      />
    </div>
  )
}

export function DiffFile({ scrollContainer, virtualize = true, ...rest }: DiffFileProps) {
  const body = <DiffFileInner {...rest} />
  return (
    <DiffPool>
      {virtualize ? <ScrollVirtualizer scrollContainer={scrollContainer}>{body}</ScrollVirtualizer> : body}
    </DiffPool>
  )
}

export function DiffList({
  items,
  style = "unified",
  wrap = false,
  scrollContainer,
  header,
  footer,
  overscrollSize,
  className,
}: DiffListProps) {
  return (
    <DiffPool>
      <ScrollVirtualizer
        scrollContainer={scrollContainer}
        overscrollSize={overscrollSize}
        className={className ? `ichor-diff-list ${className}` : "ichor-diff-list"}
      >
        {header}
        {items.map(item => (
          <div key={item.id} className="ichor-diff-item" data-diff-id={item.id}>
            {item.fallback !== undefined ? item.fallback : (
              <DiffFileInner
                patch={item.patch}
                fileDiff={item.fileDiff}
                name={item.name}
                style={style}
                wrap={wrap}
                folded={item.folded}
                markedLine={item.markedLine}
                scrollToMarked={item.scrollToMarked}
                header={item.header}
                loadFiles={item.loadFiles}
                renderHeaderPrefix={item.renderHeaderPrefix}
                renderHeaderMetadata={item.renderHeaderMetadata}
                renderCustomHeader={item.renderCustomHeader}
              />
            )}
          </div>
        ))}
        {footer}
      </ScrollVirtualizer>
    </DiffPool>
  )
}

export function DiffBlock({ text, lang, wrap = false, className }: DiffBlockProps) {
  const parsed = useMemo(() => parseDiffBlock(text, lang), [text, lang])

  if (!parsed) {
    return <PlainFallback text={text} wrap={wrap} className={className} />
  }

  return (
    <DiffPool>
      <div className={className ? `ichor-diff-list ${className}` : "ichor-diff-list"}>
        {parsed.files.map((fileDiff, index) => (
          <DiffFileInner
            key={`${fileDiff.name}-${index}`}
            fileDiff={fileDiff}
            style="unified"
            wrap={wrap}
            header={!parsed.syntheticHeader}
            lineNumbers={!parsed.syntheticLines}
            className="ichor-diff-block"
          />
        ))}
      </div>
    </DiffPool>
  )
}
