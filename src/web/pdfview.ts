/**
 * Lazy pdf.js loader and canvas renderer for the browser viewer.
 *
 * The import URL is built at runtime from `PDF_PATH` so `Bun.build` never bundles pdf.js.
 * Runs strictly under Ichor's CSP: `useWasm: false`, `isEvalSupported: false`, `enableXfa: false`,
 * and `AnnotationMode.DISABLE` (no links, forms, or PDF scripts).
 */
import { PDF_PATH } from "../kinds.ts"

export type PdfErrorKind = "password" | "damaged" | "not_found" | "rate_limit" | "server" | "offline" | "other"

export class PdfLoadError extends Error {
  readonly kind: PdfErrorKind
  readonly retryable: boolean
  constructor(kind: PdfErrorKind, message: string, retryable: boolean) {
    super(message)
    this.kind = kind
    this.retryable = retryable
  }
}

type PdfViewport = { width: number; height: number }
type PdfRenderTask = { promise: Promise<void>; cancel(): void }
export type PdfPageProxy = {
  getViewport(opts: { scale: number }): PdfViewport
  render(opts: {
    canvasContext: CanvasRenderingContext2D
    canvas?: HTMLCanvasElement
    viewport: PdfViewport
    transform?: number[]
    annotationMode?: number
  }): PdfRenderTask
  cleanup(): void
}
export type PdfDocumentProxy = {
  numPages: number
  getPage(pageNumber: number): Promise<PdfPageProxy>
  destroy(): Promise<void>
}
type PdfLoadingTask = {
  promise: Promise<PdfDocumentProxy>
  onPassword?: (updatePassword: (pw: string | Error) => void, reason: number) => void
  destroy(): Promise<void>
}
type PdfJsModule = {
  GlobalWorkerOptions: { workerSrc: string }
  AnnotationMode?: { DISABLE: number }
  getDocument(params: Record<string, unknown>): PdfLoadingTask
}

let pdfjsPromise: Promise<PdfJsModule> | undefined

function pdfBaseUrl(): string {
  const p = PDF_PATH.endsWith("/") ? PDF_PATH : `${PDF_PATH}/`
  return new URL(p, location.href).href
}

/** Dynamically imports pdf.js at runtime from `PDF_PATH` without letting a bundler pull it in. */
async function loadPdfJs(): Promise<PdfJsModule> {
  if (!pdfjsPromise) {
    const base = pdfBaseUrl()
    const entryFile = ["pdf", "min", "mjs"].join(".")
    const workerFile = ["pdf", "worker", "min", "mjs"].join(".")
    const entryUrl = `${base}${entryFile}`
    const workerUrl = `${base}${workerFile}`
    // Indirection prevents static bundler analysis from resolving pdfjs-dist into the main bundle.
    const runtimeImport = (url: string) => import(/* @vite-ignore */ url) as Promise<PdfJsModule>
    pdfjsPromise = runtimeImport(entryUrl).then(mod => {
      mod.GlobalWorkerOptions.workerSrc = workerUrl
      return mod
    }).catch(err => {
      pdfjsPromise = undefined
      throw err
    })
  }
  return pdfjsPromise
}

export function classifyPdfError(err: unknown, passwordTriggered = false): PdfLoadError {
  if (err instanceof PdfLoadError) return err
  const e = err as { name?: unknown; status?: unknown; code?: unknown; message?: unknown } | null | undefined
  const name = typeof e?.name === "string" ? e.name : ""
  const status = typeof e?.status === "number" ? e.status : undefined
  const msg = typeof e?.message === "string" ? e.message : String(err ?? "")

  if (passwordTriggered || name === "PasswordException" || /password/i.test(msg)) {
    return new PdfLoadError("password", "This PDF is protected with a password and cannot be opened here.", false)
  }
  if (status === 404 || name === "MissingPDFException") {
    return new PdfLoadError("not_found", "This file is gone.", false)
  }
  if (status === 429) {
    return new PdfLoadError("rate_limit", "Too many requests right now. Wait a moment and try again.", true)
  }
  if (status !== undefined && status >= 500) {
    return new PdfLoadError("server", "Something went wrong on the server. Try again in a moment.", true)
  }
  if (name === "InvalidPDFException" || name === "FormatError" || /invalid pdf/i.test(msg)) {
    return new PdfLoadError("damaged", "This PDF looks damaged and cannot be opened here.", false)
  }
  if (
    (typeof navigator !== "undefined" && navigator.onLine === false)
    || status === 0
    || /failed to fetch|networkerror|load failed|unexpected server response \(0\)/i.test(msg)
  ) {
    return new PdfLoadError("offline", "No connection. Check your network and try again.", true)
  }
  return new PdfLoadError("other", "This PDF could not be opened.", true)
}

export type PdfSession = {
  doc: PdfDocumentProxy
  numPages: number
  defaultWidth: number
  defaultHeight: number
  annotationDisable: number
  destroy(): void
}

/**
 * Opens a PDF at `url` using pdf.js loaded lazily from `PDF_PATH`.
 * Aborting `signal` immediately destroys the loading task and any opened document.
 */
export async function openPdfDocument(url: string, signal: AbortSignal): Promise<PdfSession> {
  let pdfjs: PdfJsModule
  try {
    pdfjs = await loadPdfJs()
  } catch (err) {
    if (signal.aborted) throw err
    throw classifyPdfError(err)
  }
  if (signal.aborted) throw new DOMException("Aborted", "AbortError")

  const base = pdfBaseUrl()
  let passwordTriggered = false
  const loadingTask = pdfjs.getDocument({
    url,
    cMapUrl: `${base}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${base}standard_fonts/`,
    wasmUrl: base,
    useWasm: false,
    isEvalSupported: false,
    enableXfa: false,
    verbosity: 0,
  })

  loadingTask.onPassword = updatePassword => {
    passwordTriggered = true
    updatePassword(new Error("Password required"))
  }

  let destroyed = false
  let openedDoc: PdfDocumentProxy | undefined

  const destroy = () => {
    if (destroyed) return
    destroyed = true
    try { void loadingTask.destroy() } catch {}
    if (openedDoc) {
      const d = openedDoc
      openedDoc = undefined
      try { void d.destroy() } catch {}
    }
  }

  const onAbort = () => destroy()
  signal.addEventListener("abort", onAbort, { once: true })

  try {
    const doc = await loadingTask.promise
    if (signal.aborted || destroyed) {
      try { void doc.destroy() } catch {}
      throw new DOMException("Aborted", "AbortError")
    }
    openedDoc = doc
    const first = await doc.getPage(1)
    if (signal.aborted || destroyed) {
      throw new DOMException("Aborted", "AbortError")
    }
    const vp = first.getViewport({ scale: 1 })
    return {
      doc,
      numPages: doc.numPages,
      defaultWidth: Math.max(1, vp.width),
      defaultHeight: Math.max(1, vp.height),
      annotationDisable: pdfjs.AnnotationMode?.DISABLE ?? 0,
      destroy,
    }
  } catch (err) {
    destroy()
    if (signal.aborted) throw err
    throw classifyPdfError(err, passwordTriggered)
  } finally {
    signal.removeEventListener("abort", onAbort)
  }
}

// Keep individual canvases within safe iOS Safari memory bounds while staying crisp on Retina screens.
const MAX_CANVAS_PIXELS = 4_194_304 // 4 MP (~16 MB RGBA)
const MAX_CANVAS_DIM = 4096

/** Frees GPU/backing memory of a PDF canvas (explicitly needed on iOS Safari). */
export function freeCanvas(canvas: HTMLCanvasElement | null | undefined): void {
  if (!canvas) return
  if (canvas.width !== 0) canvas.width = 0
  if (canvas.height !== 0) canvas.height = 0
}

/** Renders one PDF page sharply onto `canvas` at `cssWidth` pixels wide. */
export async function renderPdfPage(
  session: PdfSession,
  pageNumber: number,
  canvas: HTMLCanvasElement,
  cssWidth: number,
  signal: AbortSignal,
): Promise<{ width: number; height: number } | undefined> {
  if (signal.aborted) return undefined
  const page = await session.doc.getPage(pageNumber)
  if (signal.aborted) return undefined

  const base = page.getViewport({ scale: 1 })
  const scale = Math.max(0.1, cssWidth / Math.max(1, base.width))
  const viewport = page.getViewport({ scale })

  const dpr = typeof window !== "undefined" ? Math.min(window.devicePixelRatio || 1, 2.5) : 1
  const areaScale = Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, viewport.width * viewport.height))
  const dimScale = MAX_CANVAS_DIM / Math.max(1, viewport.width, viewport.height)
  const outputScale = Math.max(0.5, Math.min(dpr, areaScale, dimScale))

  const pixelW = Math.max(1, Math.floor(viewport.width * outputScale))
  const pixelH = Math.max(1, Math.floor(viewport.height * outputScale))

  canvas.width = pixelW
  canvas.height = pixelH
  canvas.style.width = `${Math.round(viewport.width)}px`
  canvas.style.height = `${Math.round(viewport.height)}px`

  const ctx = canvas.getContext("2d", { alpha: false })
  if (!ctx) return undefined

  // Paint white paper ground before pdf.js draws content.
  ctx.fillStyle = "#ffffff"
  ctx.fillRect(0, 0, pixelW, pixelH)

  const renderTask = page.render({
    canvasContext: ctx,
    canvas,
    viewport,
    transform: outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : undefined,
    annotationMode: session.annotationDisable,
  })

  const onAbort = () => {
    try { renderTask.cancel() } catch {}
  }
  signal.addEventListener("abort", onAbort, { once: true })

  try {
    await renderTask.promise
    if (signal.aborted) {
      freeCanvas(canvas)
      return undefined
    }
    return { width: viewport.width, height: viewport.height }
  } catch (err) {
    const name = (err as { name?: unknown } | null | undefined)?.name
    if (signal.aborted || name === "RenderingCancelledException") {
      return undefined
    }
    throw err
  } finally {
    signal.removeEventListener("abort", onAbort)
  }
}

/** Computes which PDF pages should stay rendered around the visible viewport. */
export function activePdfPages(
  tops: readonly number[],
  heights: readonly number[],
  scrollTop: number,
  viewHeight: number,
  maxActive = 5,
): Set<number> {
  const n = tops.length
  const out = new Set<number>()
  if (n === 0) return out

  const viewBottom = scrollTop + Math.max(1, viewHeight)
  let first = -1
  let last = -1
  for (let i = 0; i < n; i++) {
    const top = tops[i]!
    const bottom = top + heights[i]!
    if (bottom >= scrollTop && top <= viewBottom) {
      if (first === -1) first = i
      last = i
    }
  }
  if (first === -1) {
    // Fallback to nearest page to scrollTop.
    let closest = 0
    let bestDist = Infinity
    for (let i = 0; i < n; i++) {
      const dist = Math.abs(tops[i]! - scrollTop)
      if (dist < bestDist) { bestDist = dist; closest = i }
    }
    first = closest
    last = closest
  }

  // Always include visible pages first, then expand by 1 page above and below up to maxActive.
  for (let i = first; i <= last && out.size < maxActive; i++) out.add(i + 1)
  if (last + 1 < n && out.size < maxActive) out.add(last + 2)
  if (first - 1 >= 0 && out.size < maxActive) out.add(first)
  return out
}
