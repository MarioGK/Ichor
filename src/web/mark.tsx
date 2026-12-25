/** Full-screen drawing surface for marking a picture with pen, arrow and short text. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import "./mark.css"

export type RasterMime = "image/png" | "image/jpeg" | "image/webp" | "image/gif" | "image/avif"
export type MarkTool = "pen" | "arrow" | "text"

export interface MarkProps {
  src: string
  name: string
  type?: string
  /** Optional Blob/File backing a `blob:` src so bytes can be checked without fetch. */
  blob?: Blob
  onAttach: (file: File) => true | string | Promise<true | string>
  onClose: () => void
}

export interface PaletteColor {
  id: string
  name: string
  fill: string
  edge: string
}

export const MARK_COLORS: readonly PaletteColor[] = [
  { id: "red", name: "Red", fill: "#e52236", edge: "#ffffff" },
  { id: "yellow", name: "Yellow", fill: "#ffd400", edge: "#111318" },
  { id: "green", name: "Green", fill: "#22c55e", edge: "#111318" },
  { id: "blue", name: "Blue", fill: "#2563eb", edge: "#ffffff" },
  { id: "white", name: "White", fill: "#ffffff", edge: "#111318" },
] as const

type Pt = { x: number; y: number }

type StrokeMark = {
  kind: "pen" | "arrow"
  color: string
  edge: string
  width: number
  edgeWidth: number
  points: Pt[]
}

type TextMark = {
  kind: "text"
  color: string
  edge: string
  fontSize: number
  edgeWidth: number
  x: number
  y: number
  text: string
}

type MarkItem = StrokeMark | TextMark

type View = {
  scale: number
  tx: number
  ty: number
  fitScale: number
  fitTx: number
  fitTy: number
  stageW: number
  stageH: number
}

type TextDraft = {
  ix: number
  iy: number
  value: string
  fontSize: number
  edgeWidth: number
  color: string
  edge: string
}

const ALLOWED_MIMES = new Set<string>([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/avif",
])

const BLOCKED_NAME_RE = /\.(svgz?|html?|xhtml|xml)$/i
const MAX_PIXEL_FALLBACKS = [16_000_000, 12_000_000, 8_000_000, 4_000_000, 2_000_000]

function normalizeMime(raw?: string): string {
  const base = (raw ?? "").split(";")[0]!.trim().toLowerCase()
  return base === "image/jpg" ? "image/jpeg" : base
}

/** Identifies supported raster image formats purely by magic bytes. Refuses SVG, HTML, HEIC and everything else. */
export function sniffPictureBytes(b: Uint8Array): RasterMime | undefined {
  if (b.length < 12) return undefined
  const ascii = (at: number, text: string) => {
    if (at + text.length > b.length) return false
    for (let i = 0; i < text.length; i++) if (b[at + i] !== text.charCodeAt(i)) return false
    return true
  }
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) {
    return "image/png"
  }
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    return "image/jpeg"
  }
  if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) {
    return "image/gif"
  }
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) {
    return "image/webp"
  }
  if (ascii(4, "ftyp")) {
    if (ascii(8, "avif") || ascii(8, "avis")) return "image/avif"
    const boxSize = ((b[0]! << 24) | (b[1]! << 16) | (b[2]! << 8) | b[3]!) >>> 0
    const end = Math.min(b.length, boxSize >= 16 && boxSize <= 512 ? boxSize : 64)
    for (let off = 16; off + 4 <= end; off += 4) {
      if (ascii(off, "avif") || ascii(off, "avis")) return "image/avif"
    }
  }
  return undefined
}

/** Validates that a picture URL is either a same-origin `blob:` URL or a same-origin `/media/` path. */
export function checkPictureUrl(src: string): { ok: true; kind: "blob" | "media" } | { ok: false; why: string } {
  const trimmed = src.trim()
  if (!trimmed) return { ok: false, why: "This picture could not be opened." }
  try {
    if (trimmed.startsWith("blob:")) {
      const u = new URL(trimmed)
      if (u.protocol !== "blob:") return { ok: false, why: "Only local pictures can be opened here." }
      if (typeof location !== "undefined" && location.origin !== "null" && u.origin !== location.origin) {
        return { ok: false, why: "Only pictures from Ichor can be opened here." }
      }
      return { ok: true, kind: "blob" }
    }
    const base = typeof location !== "undefined" ? location.href : "http://localhost/"
    const u = new URL(trimmed, base)
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      return { ok: false, why: "Only pictures from Ichor can be opened here." }
    }
    if (typeof location !== "undefined" && u.origin !== location.origin) {
      return { ok: false, why: "Only pictures from Ichor can be opened here." }
    }
    if (!u.pathname.startsWith("/media/")) {
      return { ok: false, why: "Only pictures from Ichor can be opened here." }
    }
    return { ok: true, kind: "media" }
  } catch {
    return { ok: false, why: "This picture could not be opened." }
  }
}

export type VerifiedPicture =
  | { ok: true; mime: RasterMime }
  | { ok: false; why: string }

/** Checks URL, declared MIME type, response header and magic bytes before any `<img>` is allowed to load. */
export async function verifyPictureSource(
  src: string,
  declaredType?: string,
  name?: string,
  blob?: Blob,
  signal?: AbortSignal,
): Promise<VerifiedPicture> {
  const urlCheck = checkPictureUrl(src)
  if (!urlCheck.ok) return urlCheck

  const said = normalizeMime(declaredType)
  if (said && !ALLOWED_MIMES.has(said)) {
    return { ok: false, why: "This file is not a picture Ichor can open." }
  }
  if (name && BLOCKED_NAME_RE.test(name.trim())) {
    return { ok: false, why: "This file is not a picture Ichor can open." }
  }

  if (urlCheck.kind === "blob") {
    if (blob) {
      const blobType = normalizeMime(blob.type)
      if (blobType && !ALLOWED_MIMES.has(blobType)) {
        return { ok: false, why: "This file is not a picture Ichor can open." }
      }
      const head = new Uint8Array(await blob.slice(0, 4096).arrayBuffer())
      const real = sniffPictureBytes(head)
      if (!real) return { ok: false, why: "This file is not a picture Ichor can open." }
      return { ok: true, mime: real }
    }
    // Under Ichor's CSP (`connect-src 'self'`), fetch(blob:) is blocked. Require an allowed raster type;
    // the browser's <img> decoder also refuses SVG/HTML bytes when a blob has a raster MIME type.
    if (!said) return { ok: false, why: "This file is not a picture Ichor can open." }
    return { ok: true, mime: said as RasterMime }
  }

  // Same-origin /media/ URL: fetch first bytes with Range and verify header + magic bytes.
  let res: Response
  try {
    res = await fetch(src, {
      headers: { Range: "bytes=0-4095" },
      credentials: "same-origin",
      signal,
    })
  } catch {
    if (signal?.aborted) return { ok: false, why: "Cancelled." }
    return { ok: false, why: "This picture could not be opened." }
  }
  if (!res.ok && res.status !== 206) {
    return { ok: false, why: "This picture could not be opened." }
  }
  const headerMime = normalizeMime(res.headers.get("content-type") ?? "")
  if (headerMime && !ALLOWED_MIMES.has(headerMime)) {
    return { ok: false, why: "This file is not a picture Ichor can open." }
  }
  let bytes: Uint8Array
  try {
    const reader = res.body?.getReader()
    if (reader) {
      const chunks: Uint8Array[] = []
      let total = 0
      while (total < 4096) {
        const { done, value } = await reader.read()
        if (done || !value) break
        chunks.push(value)
        total += value.byteLength
      }
      void reader.cancel().catch(() => {})
      bytes = new Uint8Array(Math.min(total, 4096))
      let at = 0
      for (const c of chunks) {
        const take = Math.min(c.byteLength, bytes.length - at)
        bytes.set(c.subarray(0, take), at)
        at += take
      }
    } else {
      bytes = new Uint8Array(await res.arrayBuffer()).subarray(0, 4096)
    }
  } catch {
    return { ok: false, why: "This picture could not be opened." }
  }
  const real = sniffPictureBytes(bytes)
  if (!real) return { ok: false, why: "This file is not a picture Ichor can open." }
  return { ok: true, mime: real }
}

/** Loads a verified URL into an HTMLImageElement and waits until it is decoded with valid upright dimensions. */
export function loadPictureImage(src: string, signal?: AbortSignal): Promise<HTMLImageElement> {
  return new Promise((ok, fail) => {
    const img = new Image()
    img.decoding = "async"
    let settled = false
    const done = (fn: () => void) => {
      if (settled) return
      settled = true
      signal?.removeEventListener("abort", onAbort)
      fn()
    }
    const onAbort = () => done(() => fail(new Error("Cancelled.")))
    signal?.addEventListener("abort", onAbort, { once: true })
    img.onload = () => {
      if (img.naturalWidth > 0 && img.naturalHeight > 0) done(() => ok(img))
      else done(() => fail(new Error("This picture could not be opened.")))
    }
    img.onerror = () => done(() => fail(new Error("This picture could not be opened.")))
    img.src = src
  })
}

function drawPenPath(ctx: CanvasRenderingContext2D, points: Pt[]) {
  if (!points.length) return
  const p0 = points[0]!
  ctx.beginPath()
  ctx.moveTo(p0.x, p0.y)
  if (points.length === 1) {
    ctx.lineTo(p0.x + 0.01, p0.y)
    return
  }
  if (points.length === 2) {
    ctx.lineTo(points[1]!.x, points[1]!.y)
    return
  }
  for (let i = 1; i < points.length - 1; i++) {
    const cur = points[i]!
    const next = points[i + 1]!
    ctx.quadraticCurveTo(cur.x, cur.y, (cur.x + next.x) / 2, (cur.y + next.y) / 2)
  }
  const last = points[points.length - 1]!
  ctx.lineTo(last.x, last.y)
}

function drawArrowPath(ctx: CanvasRenderingContext2D, start: Pt, end: Pt, width: number) {
  const dx = end.x - start.x
  const dy = end.y - start.y
  const dist = Math.hypot(dx, dy)
  const angle = Math.atan2(dy, dx)
  const head = Math.min(width * 4.2, Math.max(width * 1.5, dist * 0.65))
  ctx.beginPath()
  ctx.moveTo(start.x, start.y)
  ctx.lineTo(end.x, end.y)
  if (dist > 0.5) {
    for (const delta of [-0.52, 0.52]) {
      ctx.moveTo(end.x, end.y)
      ctx.lineTo(end.x - Math.cos(angle + delta) * head, end.y - Math.sin(angle + delta) * head)
    }
  }
}

function drawOneMark(ctx: CanvasRenderingContext2D, m: MarkItem) {
  ctx.save()
  ctx.lineCap = "round"
  ctx.lineJoin = "round"
  if (m.kind === "text") {
    ctx.font = `700 ${m.fontSize}px system-ui, -apple-system, "Segoe UI", sans-serif`
    ctx.textBaseline = "middle"
    ctx.textAlign = "left"
    ctx.miterLimit = 2
    ctx.lineWidth = Math.max(m.fontSize * 0.18, m.edgeWidth * 2.2)
    ctx.strokeStyle = m.edge
    ctx.strokeText(m.text, m.x, m.y)
    ctx.fillStyle = m.color
    ctx.fillText(m.text, m.x, m.y)
    ctx.restore()
    return
  }
  if (!m.points.length) {
    ctx.restore()
    return
  }
  const trace = () => {
    if (m.kind === "pen") drawPenPath(ctx, m.points)
    else drawArrowPath(ctx, m.points[0]!, m.points[m.points.length - 1]!, m.width)
  }
  ctx.strokeStyle = m.edge
  ctx.lineWidth = m.width + m.edgeWidth * 2
  trace()
  ctx.stroke()

  ctx.strokeStyle = m.color
  ctx.lineWidth = m.width
  trace()
  ctx.stroke()
  ctx.restore()
}

function drawAllMarks(ctx: CanvasRenderingContext2D, marks: MarkItem[], draft: StrokeMark | null) {
  for (const m of marks) drawOneMark(ctx, m)
  if (draft) drawOneMark(ctx, draft)
}

function markedFilename(name: string, outMime: "image/png" | "image/jpeg"): string {
  const ext = outMime === "image/png" ? ".png" : ".jpg"
  const leaf = name.replace(/^.*[/\\]/, "").replace(/[\x00-\x1f\x7f]/g, "").trim()
  const stem = (leaf.replace(/\.[^.]+$/, "") || "picture").slice(0, 110)
  return `${stem}-marked${ext}`
}

function canvasToBlob(canvas: HTMLCanvasElement, mime: string, quality?: number): Promise<Blob | null> {
  return new Promise(ok => {
    try {
      canvas.toBlob(blob => ok(blob), mime, quality)
    } catch {
      ok(null)
    }
  })
}

function hasVisiblePixel(ctx: CanvasRenderingContext2D, w: number, h: number): boolean {
  const samples: [number, number][] = [
    [Math.floor(w / 2), Math.floor(h / 2)],
    [Math.floor(w * 0.2), Math.floor(h * 0.2)],
    [Math.floor(w * 0.8), Math.floor(h * 0.2)],
    [Math.floor(w * 0.2), Math.floor(h * 0.8)],
    [Math.floor(w * 0.8), Math.floor(h * 0.8)],
  ]
  for (const [x, y] of samples) {
    const px = ctx.getImageData(Math.min(w - 1, Math.max(0, x)), Math.min(h - 1, Math.max(0, y)), 1, 1).data
    if (px[3]! > 0) return true
  }
  return false
}

function sourceHasVisiblePixel(img: HTMLImageElement): boolean {
  const c = document.createElement("canvas")
  c.width = 8
  c.height = 8
  const ctx = c.getContext("2d")
  if (!ctx) return true
  try {
    ctx.drawImage(img, 0, 0, 8, 8)
    const d = ctx.getImageData(0, 0, 8, 8).data
    for (let i = 3; i < d.length; i += 4) if (d[i]! > 0) return true
    return false
  } catch {
    return true
  } finally {
    c.width = 0
    c.height = 0
  }
}

async function renderMarkedFile(
  img: HTMLImageElement,
  marks: MarkItem[],
  name: string,
  sourceMime: RasterMime,
): Promise<{ ok: true; file: File; shrunk?: { width: number; height: number } } | { ok: false; why: string }> {
  const fullW = img.naturalWidth
  const fullH = img.naturalHeight
  if (!fullW || !fullH) return { ok: false, why: "This picture could not be saved." }

  const outMime: "image/png" | "image/jpeg" = sourceMime === "image/png" ? "image/png" : "image/jpeg"
  const quality = outMime === "image/jpeg" ? 0.92 : undefined
  const totalPixels = fullW * fullH

  const candidates: Array<{ w: number; h: number }> = [{ w: fullW, h: fullH }]
  for (const limit of MAX_PIXEL_FALLBACKS) {
    if (limit < totalPixels) {
      const s = Math.sqrt(limit / totalPixels)
      const w = Math.max(1, Math.floor(fullW * s))
      const h = Math.max(1, Math.floor(fullH * s))
      if (w < fullW || h < fullH) candidates.push({ w, h })
    }
  }

  let checkedSourceAlpha: boolean | undefined
  for (const { w, h } of candidates) {
    const canvas = document.createElement("canvas")
    try {
      canvas.width = w
      canvas.height = h
      if (canvas.width !== w || canvas.height !== h) continue
      const ctx = canvas.getContext("2d")
      if (!ctx) continue

      ctx.drawImage(img, 0, 0, w, h)

      // Older iPhones can silently refuse a canvas over ~16.7M pixels and leave it blank.
      if (w * h > 16_000_000) {
        checkedSourceAlpha ??= sourceHasVisiblePixel(img)
        if (checkedSourceAlpha && !hasVisiblePixel(ctx, w, h)) continue
      }

      if (outMime === "image/jpeg") {
        // Fill any transparent pixels behind the photo so JPEG never turns them black unexpectedly.
        ctx.save()
        ctx.globalCompositeOperation = "destination-over"
        ctx.fillStyle = "#ffffff"
        ctx.fillRect(0, 0, w, h)
        ctx.restore()
      }

      ctx.save()
      ctx.scale(w / fullW, h / fullH)
      drawAllMarks(ctx, marks, null)
      ctx.restore()

      const blob = await canvasToBlob(canvas, outMime, quality)
      if (!blob || blob.size === 0) continue

      const file = new File([blob], markedFilename(name, outMime), { type: outMime })
      const shrunk = w < fullW || h < fullH ? { width: w, height: h } : undefined
      return { ok: true, file, shrunk }
    } catch {
      continue
    } finally {
      canvas.width = 0
      canvas.height = 0
    }
  }

  return { ok: false, why: "This device could not save a copy of the picture." }
}

function computeFit(stageW: number, stageH: number, imgW: number, imgH: number): View {
  const pad = stageW < 500 ? 8 : 14
  const availW = Math.max(1, stageW - pad * 2)
  const availH = Math.max(1, stageH - pad * 2)
  const fitScale = Math.min(availW / imgW, availH / imgH)
  const fitTx = (stageW - imgW * fitScale) / 2
  const fitTy = (stageH - imgH * fitScale) / 2
  return { scale: fitScale, tx: fitTx, ty: fitTy, fitScale, fitTx, fitTy, stageW, stageH }
}

function clampPan(tx: number, ty: number, scale: number, stageW: number, stageH: number, imgW: number, imgH: number): { tx: number; ty: number } {
  const scaledW = imgW * scale
  const scaledH = imgH * scale
  let nextTx = tx
  let nextTy = ty
  if (scaledW <= stageW) {
    nextTx = (stageW - scaledW) / 2
  } else {
    const margin = Math.min(48, stageW * 0.15)
    nextTx = Math.min(margin, Math.max(stageW - scaledW - margin, tx))
  }
  if (scaledH <= stageH) {
    nextTy = (stageH - scaledH) / 2
  } else {
    const margin = Math.min(48, stageH * 0.15)
    nextTy = Math.min(margin, Math.max(stageH - scaledH - margin, ty))
  }
  return { tx: nextTx, ty: nextTy }
}

function trapTab(e: KeyboardEvent, root: HTMLElement | null) {
  if (e.key !== "Tab" || !root) return
  const focusables = [...root.querySelectorAll<HTMLElement>(
    'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
  )].filter(el => el.offsetParent !== null)
  if (!focusables.length) return
  const first = focusables[0]!
  const last = focusables[focusables.length - 1]!
  if (e.shiftKey && (document.activeElement === first || !root.contains(document.activeElement))) {
    e.preventDefault()
    last.focus()
  } else if (!e.shiftKey && (document.activeElement === last || !root.contains(document.activeElement))) {
    e.preventDefault()
    first.focus()
  }
}

function MarkIcon({ kind, size = 18 }: { kind: "close" | "pen" | "arrow" | "text" | "undo" | "clear" | "fit" | "check"; size?: number }) {
  const paths: Record<typeof kind, string> = {
    close: "M6 6l12 12M18 6L6 18",
    pen: "M4 20l4.2-1.1L19 8.1a1.9 1.9 0 00-2.7-2.7L5.5 16.2z M14.2 7.5l2.7 2.7",
    arrow: "M5 19L19 5 M11 5h8v8",
    text: "M5 6h14 M12 6v13 M9 19h6",
    undo: "M9 7l-5 5 5 5 M4 12h10a5 5 0 010 10h-2",
    clear: "M5 7h14 M9 7V5h6v2 M7 7l1 12h8l1-12",
    fit: "M4 9V4h5 M20 9V4h-5 M4 15v5h5 M20 15v5h-5",
    check: "M5 12.5l4.5 4.5L19 7.5",
  }
  return (
    <svg className="mark-icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <path d={paths[kind]} />
    </svg>
  )
}

export function Mark({ src, name, type, blob, onAttach, onClose }: MarkProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const textInputRef = useRef<HTMLInputElement>(null)
  const keepBtnRef = useRef<HTMLButtonElement>(null)
  const prevFocusRef = useRef<HTMLElement | null>(null)
  const historySentinelRef = useRef<{ id: number; href: string; popped: boolean } | null>(null)

  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading")
  const [loadError, setLoadError] = useState<string>("")
  const [sourceMime, setSourceMime] = useState<RasterMime>("image/jpeg")
  const [imgSize, setImgSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 })
  const [loadedImg, setLoadedImg] = useState<HTMLImageElement | null>(null)

  const [tool, setTool] = useState<MarkTool>("pen")
  const [color, setColor] = useState<PaletteColor>(MARK_COLORS[0]!)
  const [marks, setMarks] = useState<MarkItem[]>([])
  const [past, setPast] = useState<MarkItem[][]>([])
  const [textDraft, setTextDraft] = useState<TextDraft | null>(null)
  const [confirmClose, setConfirmClose] = useState(false)
  const [banner, setBanner] = useState<{ text: string; kind: "error" | "note" } | null>(null)
  const [attaching, setAttaching] = useState(false)
  const [zoomed, setZoomed] = useState(false)
  const [vvHeight, setVvHeight] = useState<number | undefined>()

  // Mutable refs for 60fps pointer drawing and pinch-zoom without React re-renders per move.
  const viewRef = useRef<View>({ scale: 1, tx: 0, ty: 0, fitScale: 1, fitTx: 0, fitTy: 0, stageW: 0, stageH: 0 })
  const marksRef = useRef<MarkItem[]>([])
  const pastRef = useRef<MarkItem[][]>([])
  const draftRef = useRef<StrokeMark | null>(null)
  const toolRef = useRef<MarkTool>(tool)
  const colorRef = useRef<PaletteColor>(color)
  const imgSizeRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 })
  const textDraftRef = useRef<TextDraft | null>(null)
  const rafRef = useRef<number>(0)
  const onCloseRef = useRef(onClose)

  toolRef.current = tool
  colorRef.current = color
  marksRef.current = marks
  pastRef.current = past
  imgSizeRef.current = imgSize
  textDraftRef.current = textDraft
  onCloseRef.current = onClose

  // Pointer tracking refs
  const pointersRef = useRef<Map<number, { x: number; y: number; type: string }>>(new Map())
  const modeRef = useRef<"idle" | "draw" | "pinch" | "pinch-wait" | "text-tap">("idle")
  const drawPointerIdRef = useRef<number | null>(null)
  const textTapRef = useRef<{ pointerId: number; sx: number; sy: number } | null>(null)
  const pinchStartRef = useRef<{
    idA: number
    idB: number
    dist: number
    midX: number
    midY: number
    scale: number
    tx: number
    ty: number
  } | null>(null)
  const penDownRef = useRef(false)
  const penActiveUntilRef = useRef(0)

  const paintNow = useCallback(() => {
    rafRef.current = 0
    const canvas = canvasRef.current
    const imgEl = imgRef.current
    const v = viewRef.current
    const { w: imgW, h: imgH } = imgSizeRef.current
    if (!canvas || !v.stageW || !v.stageH || !imgW || !imgH) return

    if (imgEl) {
      imgEl.style.transform = `translate3d(${v.tx}px, ${v.ty}px, 0) scale(${v.scale})`
    }

    const dpr = Math.min(window.devicePixelRatio || 1, 3)
    const needW = Math.max(1, Math.round(v.stageW * dpr))
    const needH = Math.max(1, Math.round(v.stageH * dpr))
    if (canvas.width !== needW || canvas.height !== needH) {
      canvas.width = needW
      canvas.height = needH
    }
    const ctx = canvas.getContext("2d")
    if (!ctx) return
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.setTransform(dpr * v.scale, 0, 0, dpr * v.scale, dpr * v.tx, dpr * v.ty)
    ctx.save()
    ctx.beginPath()
    ctx.rect(0, 0, imgW, imgH)
    ctx.clip()
    drawAllMarks(ctx, marksRef.current, draftRef.current)
    ctx.restore()
  }, [])

  const schedulePaint = useCallback(() => {
    if (!rafRef.current) rafRef.current = requestAnimationFrame(paintNow)
  }, [paintNow])

  const syncZoomedFlag = useCallback(() => {
    const v = viewRef.current
    const isZoomed = v.scale > v.fitScale * 1.02 || Math.abs(v.tx - v.fitTx) > 2 || Math.abs(v.ty - v.fitTy) > 2
    setZoomed(prev => (prev === isZoomed ? prev : isZoomed))
  }, [])

  const resetView = useCallback(() => {
    const v = viewRef.current
    const { w, h } = imgSizeRef.current
    if (!v.stageW || !v.stageH || !w || !h) return
    viewRef.current = computeFit(v.stageW, v.stageH, w, h)
    setZoomed(false)
    schedulePaint()
  }, [schedulePaint])

  const commitTextDraft = useCallback((draftOverride?: TextDraft | null): MarkItem[] => {
    const active = draftOverride !== undefined ? draftOverride : textDraftRef.current
    if (!active) return marksRef.current
    textDraftRef.current = null
    setTextDraft(null)
    const text = active.value.trim()
    if (!text) return marksRef.current
    const nextItem: TextMark = {
      kind: "text",
      color: active.color,
      edge: active.edge,
      fontSize: active.fontSize,
      edgeWidth: active.edgeWidth,
      x: active.ix,
      y: active.iy,
      text,
    }
    const nextPast = [...pastRef.current, marksRef.current]
    const nextMarks = [...marksRef.current, nextItem]
    pastRef.current = nextPast
    marksRef.current = nextMarks
    setPast(nextPast)
    setMarks(nextMarks)
    schedulePaint()
    return nextMarks
  }, [schedulePaint])

  const finishClose = useCallback((fromPopState = false) => {
    const sentinel = historySentinelRef.current
    if (fromPopState && sentinel) sentinel.popped = true
    const dialog = dialogRef.current
    if (dialog?.open) dialog.close()
    onCloseRef.current()
    if (sentinel && !sentinel.popped) {
      sentinel.popped = true
      setTimeout(() => {
        if (location.href === sentinel.href && history.state?.ichorMark === sentinel.id) {
          history.back()
        }
      }, 0)
    }
  }, [])

  const hasContent = useCallback(() => {
    return marksRef.current.length > 0 || !!textDraftRef.current?.value.trim()
  }, [])

  const requestClose = useCallback(() => {
    if (textDraftRef.current) {
      commitTextDraft()
    }
    if (hasContent()) {
      setConfirmClose(true)
    } else {
      finishClose(false)
    }
  }, [commitTextDraft, hasContent, finishClose])

  const handleUndo = useCallback(() => {
    if (textDraftRef.current) {
      commitTextDraft()
    }
    if (!pastRef.current.length) return
    const prev = pastRef.current[pastRef.current.length - 1]!
    const nextPast = pastRef.current.slice(0, -1)
    pastRef.current = nextPast
    marksRef.current = prev
    setPast(nextPast)
    setMarks(prev)
    setBanner(null)
    schedulePaint()
  }, [commitTextDraft, schedulePaint])

  const handleClear = useCallback(() => {
    if (textDraftRef.current) {
      textDraftRef.current = null
      setTextDraft(null)
    }
    if (!marksRef.current.length) return
    const nextPast = [...pastRef.current, marksRef.current]
    pastRef.current = nextPast
    marksRef.current = []
    setPast(nextPast)
    setMarks([])
    setBanner(null)
    schedulePaint()
  }, [schedulePaint])

  // Open modal dialog, save/restore focus, and push a history state for phone back gesture support.
  useEffect(() => {
    prevFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const d = dialogRef.current
    if (d && !d.open) d.showModal()

    const sentinel = { id: Date.now() + Math.random(), href: location.href, popped: false }
    historySentinelRef.current = sentinel
    try {
      history.pushState({ ichorMark: sentinel.id }, "", sentinel.href)
    } catch {}

    const onPopState = () => {
      if (sentinel.popped) return
      if (history.state?.ichorMark === sentinel.id) return
      if (marksRef.current.length > 0 || !!textDraftRef.current?.value.trim()) {
        try {
          history.pushState({ ichorMark: sentinel.id }, "", location.href)
        } catch {}
        setConfirmClose(true)
      } else {
        finishClose(true)
      }
    }
    addEventListener("popstate", onPopState)

    return () => {
      removeEventListener("popstate", onPopState)
      if (rafRef.current) cancelAnimationFrame(rafRef.current)
      if (d?.open) d.close()
      if (!sentinel.popped) {
        sentinel.popped = true
        setTimeout(() => {
          if (location.href === sentinel.href && history.state?.ichorMark === sentinel.id) {
            history.back()
          }
        }, 0)
      }
      const prev = prevFocusRef.current
      if (prev && prev.isConnected) {
        requestAnimationFrame(() => { if (prev.isConnected) prev.focus() })
      }
    }
  }, [finishClose])

  // Track visualViewport height so the inline text field stays above the phone virtual keyboard.
  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
    const sync = () => setVvHeight(Math.round(vv.height))
    sync()
    vv.addEventListener("resize", sync)
    vv.addEventListener("scroll", sync)
    return () => {
      vv.removeEventListener("resize", sync)
      vv.removeEventListener("scroll", sync)
    }
  }, [])

  // Validate picture URL, type, first bytes, and load through <img>.
  useEffect(() => {
    const ac = new AbortController()
    setStatus("loading")
    setLoadError("")
    setLoadedImg(null)
    setImgSize({ w: 0, h: 0 })

    void (async () => {
      const checked = await verifyPictureSource(src, type, name, blob, ac.signal)
      if (ac.signal.aborted) return
      if (!checked.ok) {
        setLoadError(checked.why)
        setStatus("error")
        return
      }
      setSourceMime(checked.mime)
      try {
        const img = await loadPictureImage(src, ac.signal)
        if (ac.signal.aborted) return
        setLoadedImg(img)
        setImgSize({ w: img.naturalWidth, h: img.naturalHeight })
        setStatus("ready")
      } catch {
        if (ac.signal.aborted) return
        setLoadError("This picture could not be opened.")
        setStatus("error")
      }
    })()

    return () => ac.abort()
  }, [src, type, name, blob])

  // Fit picture whenever ready or stage resizes.
  useLayoutEffect(() => {
    const stage = stageRef.current
    if (status !== "ready" || !stage || !imgSize.w || !imgSize.h) return

    const syncStage = () => {
      const rect = stage.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      const prev = viewRef.current
      const fit = computeFit(rect.width, rect.height, imgSize.w, imgSize.h)
      if (!prev.stageW || !prev.stageH || (prev.scale <= prev.fitScale * 1.02 && Math.abs(prev.tx - prev.fitTx) <= 2 && Math.abs(prev.ty - prev.fitTy) <= 2)) {
        viewRef.current = fit
        setZoomed(false)
      } else {
        const centerImgX = (prev.stageW / 2 - prev.tx) / prev.scale
        const centerImgY = (prev.stageH / 2 - prev.ty) / prev.scale
        const nextScale = Math.max(fit.fitScale, prev.scale)
        const clamped = clampPan(rect.width / 2 - centerImgX * nextScale, rect.height / 2 - centerImgY * nextScale, nextScale, rect.width, rect.height, imgSize.w, imgSize.h)
        viewRef.current = { ...fit, scale: nextScale, tx: clamped.tx, ty: clamped.ty }
        syncZoomedFlag()
      }
      paintNow()
    }

    syncStage()
    const ro = new ResizeObserver(syncStage)
    ro.observe(stage)
    return () => ro.disconnect()
  }, [status, imgSize.w, imgSize.h, paintNow, syncZoomedFlag])

  // Repaint whenever marks change.
  useEffect(() => {
    if (status === "ready") schedulePaint()
  }, [marks, status, schedulePaint])

  // Focus inline text input immediately when opened.
  useLayoutEffect(() => {
    if (textDraft) {
      textInputRef.current?.focus()
    }
  }, [textDraft?.ix, textDraft?.iy])

  // Focus "Keep drawing" when confirm modal opens.
  useEffect(() => {
    if (confirmClose) {
      requestAnimationFrame(() => keepBtnRef.current?.focus())
    }
  }, [confirmClose])

  // Capture-phase keyboard handler: Escape never leaks to page below, Ctrl/Cmd+Z undoes, Tab stays inside.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Tab") {
        trapTab(e, dialogRef.current)
        return
      }
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        e.stopImmediatePropagation()
        if (textDraftRef.current) {
          textDraftRef.current = null
          setTextDraft(null)
          return
        }
        if (confirmClose) {
          setConfirmClose(false)
          return
        }
        requestClose()
        return
      }
      const inInput = (e.target as Element | null)?.closest?.("input, textarea")
      if (!inInput && !confirmClose && (e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "z") {
        e.preventDefault()
        e.stopPropagation()
        handleUndo()
      }
    }
    addEventListener("keydown", onKey, true)
    return () => removeEventListener("keydown", onKey, true)
  }, [confirmClose, requestClose, handleUndo])

  // Wheel / Ctrl+Wheel zoom and touch scroll/fling prevention on stage.
  useEffect(() => {
    const stage = stageRef.current
    if (!stage || status !== "ready") return
    const onTouch = (e: TouchEvent) => {
      if ((e.target as Element | null)?.closest?.(".mark-text-box")) return
      e.preventDefault()
    }
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const rect = stage.getBoundingClientRect()
      const sx = e.clientX - rect.left
      const sy = e.clientY - rect.top
      const v = viewRef.current
      const { w: imgW, h: imgH } = imgSizeRef.current
      if (!imgW || !imgH) return
      const maxScale = Math.max(v.fitScale * 8, 4)
      const factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0025))
      const nextScale = Math.min(maxScale, Math.max(v.fitScale, v.scale * factor))
      const imgX = (sx - v.tx) / v.scale
      const imgY = (sy - v.ty) / v.scale
      const rawTx = sx - imgX * nextScale
      const rawTy = sy - imgY * nextScale
      const clamped = clampPan(rawTx, rawTy, nextScale, v.stageW, v.stageH, imgW, imgH)
      viewRef.current = { ...v, scale: nextScale, tx: clamped.tx, ty: clamped.ty }
      syncZoomedFlag()
      schedulePaint()
    }
    stage.addEventListener("touchstart", onTouch, { passive: false })
    stage.addEventListener("touchmove", onTouch, { passive: false })
    stage.addEventListener("wheel", onWheel, { passive: false })
    return () => {
      stage.removeEventListener("touchstart", onTouch)
      stage.removeEventListener("touchmove", onTouch)
      stage.removeEventListener("wheel", onWheel)
    }
  }, [status, schedulePaint, syncZoomedFlag])

  // Stage pointer handlers: 1 finger / mouse / pen draws, 2 fingers zoom & pan, palm rejected while pen active.
  const toStage = (clientX: number, clientY: number) => {
    const rect = stageRef.current!.getBoundingClientRect()
    return { x: clientX - rect.left, y: clientY - rect.top }
  }

  const toImage = (sx: number, sy: number) => {
    const v = viewRef.current
    return { x: (sx - v.tx) / v.scale, y: (sy - v.ty) / v.scale }
  }

  const onStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (status !== "ready" || confirmClose) return
    if ((e.target as Element).closest?.(".mark-text-box")) return
    if (e.pointerType === "mouse" && e.button !== 0) return

    const now = performance.now()
    if (e.pointerType === "touch" && (penDownRef.current || now < penActiveUntilRef.current)) {
      return
    }
    if (e.pointerType === "pen") {
      penDownRef.current = true
      penActiveUntilRef.current = now + 500
      // If a palm touch started a draft just before the pen landed, discard the palm draft.
      if (modeRef.current === "draw" && drawPointerIdRef.current !== null) {
        const existing = pointersRef.current.get(drawPointerIdRef.current)
        if (existing?.type === "touch") {
          draftRef.current = null
          modeRef.current = "idle"
          drawPointerIdRef.current = null
          schedulePaint()
        }
      }
    }

    const pt = toStage(e.clientX, e.clientY)
    pointersRef.current.set(e.pointerId, { x: pt.x, y: pt.y, type: e.pointerType })
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch {}

    const touchPointers = [...pointersRef.current.entries()].filter(([, p]) => p.type === "touch")
    if (touchPointers.length >= 2) {
      // Second finger landed: discard any in-progress stroke immediately and start two-finger pinch/pan.
      if (draftRef.current) {
        draftRef.current = null
        schedulePaint()
      }
      if (textDraftRef.current) {
        commitTextDraft()
      }
      drawPointerIdRef.current = null
      textTapRef.current = null
      modeRef.current = "pinch"
      const [idA, a] = touchPointers[0]!
      const [idB, b] = touchPointers[1]!
      const v = viewRef.current
      pinchStartRef.current = {
        idA,
        idB,
        dist: Math.max(10, Math.hypot(b.x - a.x, b.y - a.y)),
        midX: (a.x + b.x) / 2,
        midY: (a.y + b.y) / 2,
        scale: v.scale,
        tx: v.tx,
        ty: v.ty,
      }
      return
    }

    if (modeRef.current === "pinch" || modeRef.current === "pinch-wait") return

    // Tapping elsewhere while a text box is open commits the text (or drops it if empty).
    if (textDraftRef.current) {
      commitTextDraft()
      if (toolRef.current === "text") {
        // Done placing this label; tap again if another label is wanted.
        return
      }
    }

    if (toolRef.current === "text") {
      modeRef.current = "text-tap"
      textTapRef.current = { pointerId: e.pointerId, sx: pt.x, sy: pt.y }
      return
    }

    const v = viewRef.current
    const ip = toImage(pt.x, pt.y)
    const width = Math.max(1, 4.5 / v.scale)
    const edgeWidth = Math.max(0.75, 1.5 / v.scale)
    draftRef.current = {
      kind: toolRef.current,
      color: colorRef.current.fill,
      edge: colorRef.current.edge,
      width,
      edgeWidth,
      points: [ip],
    }
    modeRef.current = "draw"
    drawPointerIdRef.current = e.pointerId
    setBanner(null)
    schedulePaint()
  }

  const onStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "pen") {
      penActiveUntilRef.current = performance.now() + 500
    }
    if (!pointersRef.current.has(e.pointerId)) return
    const pt = toStage(e.clientX, e.clientY)
    pointersRef.current.set(e.pointerId, { x: pt.x, y: pt.y, type: e.pointerType })

    if (modeRef.current === "pinch" && pinchStartRef.current) {
      const ps = pinchStartRef.current
      const a = pointersRef.current.get(ps.idA)
      const b = pointersRef.current.get(ps.idB)
      const { w: imgW, h: imgH } = imgSizeRef.current
      if (!a || !b || !imgW || !imgH) return
      const v = viewRef.current
      const dist = Math.max(10, Math.hypot(b.x - a.x, b.y - a.y))
      const midX = (a.x + b.x) / 2
      const midY = (a.y + b.y) / 2
      const maxScale = Math.max(v.fitScale * 8, 4)
      const nextScale = Math.min(maxScale, Math.max(v.fitScale, ps.scale * (dist / ps.dist)))
      const imgMidX = (ps.midX - ps.tx) / ps.scale
      const imgMidY = (ps.midY - ps.ty) / ps.scale
      const rawTx = midX - imgMidX * nextScale
      const rawTy = midY - imgMidY * nextScale
      const clamped = clampPan(rawTx, rawTy, nextScale, v.stageW, v.stageH, imgW, imgH)
      viewRef.current = { ...v, scale: nextScale, tx: clamped.tx, ty: clamped.ty }
      syncZoomedFlag()
      schedulePaint()
      return
    }

    if (modeRef.current === "text-tap" && textTapRef.current?.pointerId === e.pointerId) {
      if (Math.hypot(pt.x - textTapRef.current.sx, pt.y - textTapRef.current.sy) > 14) {
        textTapRef.current = null
        modeRef.current = "idle"
      }
      return
    }

    if (modeRef.current === "draw" && drawPointerIdRef.current === e.pointerId && draftRef.current) {
      const nativeEv = e.nativeEvent
      const coalesced = typeof nativeEv.getCoalescedEvents === "function" ? nativeEv.getCoalescedEvents() : []
      const events = coalesced.length ? coalesced : [nativeEv]
      const v = viewRef.current
      const minStep = 0.75 / v.scale
      const draft = draftRef.current
      for (const ev of events) {
        const s = toStage(ev.clientX, ev.clientY)
        const ip = toImage(s.x, s.y)
        if (draft.kind === "arrow") {
          draft.points = [draft.points[0]!, ip]
        } else {
          const prev = draft.points[draft.points.length - 1]!
          if (Math.hypot(ip.x - prev.x, ip.y - prev.y) >= minStep) {
            draft.points.push(ip)
          }
        }
      }
      schedulePaint()
    }
  }

  const endPointer = (e: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    if (e.pointerType === "pen") {
      penDownRef.current = false
      penActiveUntilRef.current = performance.now() + 400
    }
    pointersRef.current.delete(e.pointerId)

    if (modeRef.current === "pinch" || modeRef.current === "pinch-wait") {
      if (pointersRef.current.size === 0) {
        modeRef.current = "idle"
        pinchStartRef.current = null
      } else {
        modeRef.current = "pinch-wait"
      }
      return
    }

    if (modeRef.current === "text-tap" && textTapRef.current?.pointerId === e.pointerId) {
      const tap = textTapRef.current
      textTapRef.current = null
      modeRef.current = "idle"
      if (!cancelled) {
        const v = viewRef.current
        const { w: imgW, h: imgH } = imgSizeRef.current
        const ip = toImage(tap.sx, tap.sy)
        const fontSize = Math.max(12, 22 / v.scale)
        const edgeWidth = Math.max(0.75, 1.5 / v.scale)
        const ix = Math.min(Math.max(4, ip.x), Math.max(4, imgW - 4))
        const iy = Math.min(Math.max(fontSize * 0.6, ip.y), Math.max(fontSize * 0.6, imgH - fontSize * 0.6))
        const next: TextDraft = {
          ix,
          iy,
          value: "",
          fontSize,
          edgeWidth,
          color: colorRef.current.fill,
          edge: colorRef.current.edge,
        }
        textDraftRef.current = next
        setTextDraft(next)
      }
      return
    }

    if (modeRef.current === "draw" && drawPointerIdRef.current === e.pointerId) {
      const finished = draftRef.current
      draftRef.current = null
      drawPointerIdRef.current = null
      modeRef.current = "idle"
      if (!cancelled && finished) {
        const { w: imgW, h: imgH } = imgSizeRef.current
        const touchesImage = finished.points.some(p => p.x >= -20 && p.x <= imgW + 20 && p.y >= -20 && p.y <= imgH + 20)
        const arrowTooShort = finished.kind === "arrow" &&
          Math.hypot(
            finished.points[finished.points.length - 1]!.x - finished.points[0]!.x,
            finished.points[finished.points.length - 1]!.y - finished.points[0]!.y,
          ) * viewRef.current.scale < 4
        if (touchesImage && !arrowTooShort) {
          const nextPast = [...pastRef.current, marksRef.current]
          const nextMarks = [...marksRef.current, finished]
          pastRef.current = nextPast
          marksRef.current = nextMarks
          setPast(nextPast)
          setMarks(nextMarks)
        }
      }
      schedulePaint()
    }
  }

  const handleAttach = async () => {
    if (attaching || status !== "ready" || !loadedImg) return
    const currentMarks = textDraftRef.current ? commitTextDraft() : marksRef.current
    if (!currentMarks.length) return
    setAttaching(true)
    setBanner(null)
    try {
      const exported = await renderMarkedFile(loadedImg, currentMarks, name, sourceMime)
      if (!exported.ok) {
        setBanner({ text: exported.why, kind: "error" })
        return
      }
      if (exported.shrunk) {
        setBanner({
          text: `Saved at ${exported.shrunk.width} × ${exported.shrunk.height} because this device could not hold the full size.`,
          kind: "note",
        })
      }
      let result: true | string
      try {
        result = await onAttach(exported.file)
      } catch (err) {
        result = err instanceof Error && err.message ? err.message : "The marked picture could not be attached."
      }
      if (result === true) {
        finishClose(false)
      } else {
        setBanner({ text: result || "The marked picture could not be attached.", kind: "error" })
      }
    } finally {
      setAttaching(false)
    }
  }

  // Position floating text input inside visible stage bounds.
  const textBoxStyle = (() => {
    if (!textDraft) return undefined
    const v = viewRef.current
    const sx = textDraft.ix * v.scale + v.tx
    const sy = textDraft.iy * v.scale + v.ty
    const boxW = Math.min(290, Math.max(180, v.stageW - 16))
    const boxH = 52
    const left = Math.min(Math.max(8, sx - 12), Math.max(8, v.stageW - boxW - 8))
    const top = Math.min(Math.max(8, sy - boxH / 2), Math.max(8, v.stageH - boxH - 8))
    return { left, top }
  })()

  const canAttach = status === "ready" && !attaching && (marks.length > 0 || !!textDraft?.value.trim())

  return (
    <dialog
      ref={dialogRef}
      className="mark-dialog"
      aria-label={`Mark ${name}`}
      style={vvHeight ? ({ ["--mark-vh" as string]: `${vvHeight}px` }) : undefined}
      onCancel={e => {
        e.preventDefault()
        if (textDraftRef.current) {
          textDraftRef.current = null
          setTextDraft(null)
        } else if (confirmClose) {
          setConfirmClose(false)
        } else {
          requestClose()
        }
      }}
    >
      <div className="mark-shell">
        <header className="mark-top">
          <button type="button" className="mark-btn mark-btn-quiet" aria-label="Close" onClick={requestClose}>
            <MarkIcon kind="close" />
            <span>Close</span>
          </button>
          <span className="mark-title" title={name}>{name}</span>
          <div className="mark-top-actions">
            {status === "ready" && (
              <button
                type="button"
                className="mark-btn mark-btn-quiet mark-btn-fit"
                aria-label="Show whole picture"
                title="Show whole picture"
                disabled={!zoomed}
                onClick={resetView}
              >
                <MarkIcon kind="fit" />
                <span>Whole picture</span>
              </button>
            )}
            <button
              type="button"
              className="mark-btn mark-btn-go"
              aria-label="Attach marked copy"
              disabled={!canAttach}
              onClick={handleAttach}
            >
              {attaching ? "Attaching…" : "Attach"}
            </button>
          </div>
        </header>

        {banner && (
          <div className={`mark-banner${banner.kind === "note" ? " mark-banner-note" : ""}`} role={banner.kind === "error" ? "alert" : "status"}>
            <span>{banner.text}</span>
          </div>
        )}

        <div
          ref={stageRef}
          className="mark-stage"
          data-tool={tool}
          data-zoomed={zoomed || undefined}
          onPointerDown={onStagePointerDown}
          onPointerMove={onStagePointerMove}
          onPointerUp={e => endPointer(e, false)}
          onPointerCancel={e => endPointer(e, true)}
        >
          {status === "loading" && (
            <div className="mark-empty" role="status">
              <div className="mark-empty-card">
                <p>Opening picture…</p>
              </div>
            </div>
          )}

          {status === "error" && (
            <div className="mark-empty" role="alert">
              <div className="mark-empty-card">
                <p>{loadError || "This picture could not be opened."}</p>
                <button type="button" className="mark-btn" onClick={() => finishClose(false)}>Close</button>
              </div>
            </div>
          )}

          {status === "ready" && (
            <>
              <img
                ref={imgRef}
                className="mark-photo"
                src={src}
                alt={name}
                width={imgSize.w}
                height={imgSize.h}
                draggable={false}
              />
              <canvas ref={canvasRef} className="mark-canvas" aria-hidden="true" />
              {textDraft && textBoxStyle && (
                <div
                  className="mark-text-box"
                  style={{ left: `${textBoxStyle.left}px`, top: `${textBoxStyle.top}px` }}
                  onPointerDown={e => e.stopPropagation()}
                >
                  <input
                    ref={textInputRef}
                    type="text"
                    className="mark-text-input"
                    aria-label="Text to place on picture"
                    placeholder="Write text"
                    maxLength={140}
                    value={textDraft.value}
                    onChange={e => {
                      const next = { ...textDraft, value: e.target.value }
                      textDraftRef.current = next
                      setTextDraft(next)
                    }}
                    onKeyDown={e => {
                      if (e.key === "Enter") {
                        e.preventDefault()
                        e.stopPropagation()
                        commitTextDraft()
                      } else if (e.key === "Escape") {
                        e.preventDefault()
                        e.stopPropagation()
                        textDraftRef.current = null
                        setTextDraft(null)
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="mark-btn mark-btn-go mark-text-done"
                    aria-label="Place text"
                    onClick={() => commitTextDraft()}
                  >
                    <MarkIcon kind="check" />
                  </button>
                </div>
              )}
            </>
          )}
        </div>

        {status === "ready" && (
          <footer className="mark-bar" aria-label="Drawing tools">
            <div className="mark-colors" role="group" aria-label="Colours">
              {MARK_COLORS.map(c => (
                <button
                  key={c.id}
                  type="button"
                  className="mark-swatch"
                  aria-label={c.name}
                  title={c.name}
                  aria-pressed={color.id === c.id}
                  onClick={() => {
                    setColor(c)
                    if (textDraftRef.current) {
                      const next = { ...textDraftRef.current, color: c.fill, edge: c.edge }
                      textDraftRef.current = next
                      setTextDraft(next)
                    }
                  }}
                >
                  <i style={{ background: c.fill, ["--swatch-edge" as string]: c.edge }} />
                </button>
              ))}
            </div>
            <div className="mark-tools" role="group" aria-label="Tools">
              <button
                type="button"
                className="mark-tool"
                aria-label="Pen"
                aria-pressed={tool === "pen"}
                onClick={() => { if (textDraftRef.current) commitTextDraft(); setTool("pen") }}
              >
                <MarkIcon kind="pen" />
                <span>Pen</span>
              </button>
              <button
                type="button"
                className="mark-tool"
                aria-label="Arrow"
                aria-pressed={tool === "arrow"}
                onClick={() => { if (textDraftRef.current) commitTextDraft(); setTool("arrow") }}
              >
                <MarkIcon kind="arrow" />
                <span>Arrow</span>
              </button>
              <button
                type="button"
                className="mark-tool"
                aria-label="Text"
                aria-pressed={tool === "text"}
                onClick={() => setTool("text")}
              >
                <MarkIcon kind="text" />
                <span>Text</span>
              </button>
              <button
                type="button"
                className="mark-tool"
                aria-label="Undo"
                disabled={past.length === 0}
                onClick={handleUndo}
              >
                <MarkIcon kind="undo" />
                <span>Undo</span>
              </button>
              <button
                type="button"
                className="mark-tool"
                aria-label="Clear"
                disabled={marks.length === 0 && !textDraft?.value.trim()}
                onClick={handleClear}
              >
                <MarkIcon kind="clear" />
                <span>Clear</span>
              </button>
            </div>
          </footer>
        )}

        {confirmClose && (
          <div
            className="mark-confirm-back"
            onClick={e => { if (e.target === e.currentTarget) setConfirmClose(false) }}
          >
            <div className="mark-confirm" role="alertdialog" aria-modal="true" aria-labelledby="mark-confirm-title">
              <h2 id="mark-confirm-title">Throw the drawing away?</h2>
              <div className="mark-confirm-actions">
                <button
                  ref={keepBtnRef}
                  type="button"
                  className="mark-btn"
                  onClick={() => setConfirmClose(false)}
                >
                  Keep drawing
                </button>
                <button
                  type="button"
                  className="mark-btn mark-btn-go"
                  onClick={() => finishClose(false)}
                >
                  Throw away
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </dialog>
  )
}
