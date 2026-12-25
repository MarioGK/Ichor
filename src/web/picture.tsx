/** One full-screen viewer for any picture in Ichor, with pinch/wheel/double-tap zoom and Mark over it. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import { holds } from "./live.ts"
import { loadPictureImage, Mark, verifyPictureSource } from "./mark.tsx"
import "./mark.css"

export interface PictureRequest {
  src: string
  name: string
  type?: string
  caption?: string
  /** Optional Blob/File backing a `blob:` src so bytes can be checked without fetch. */
  blob?: Blob
  onMark?: (file: File) => true | string | Promise<true | string>
}

export interface PictureProps extends PictureRequest {
  onClose: () => void
}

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

// --- Shared host state for opening a picture from anywhere in the app ---

let activePicture: PictureRequest | null = null
const pictureListeners = new Set<() => void>()
const subscribePicture = (f: () => void) => (pictureListeners.add(f), () => void pictureListeners.delete(f))
const tellPicture = () => { for (const f of pictureListeners) f() }

export function openPicture(req: PictureRequest) {
  activePicture = req
  tellPicture()
}

export function closePicture() {
  if (!activePicture) return
  activePicture = null
  tellPicture()
}

/** Mount once in the app to show any picture opened via `openPicture(...)`. */
export function Pictures() {
  const current = useSyncExternalStore(subscribePicture, () => activePicture, () => null)
  useEffect(() => {
    if (!current) return
    const hold = () => true
    holds.add(hold)
    return () => { holds.delete(hold) }
  }, [!!current])
  if (!current) return null
  return <Picture {...current} onClose={closePicture} />
}

function computeFit(stageW: number, stageH: number, imgW: number, imgH: number): View {
  const pad = stageW < 500 ? 8 : 16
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
  const nextTx = scaledW <= stageW
    ? (stageW - scaledW) / 2
    : Math.min(0, Math.max(stageW - scaledW, tx))
  const nextTy = scaledH <= stageH
    ? (stageH - scaledH) / 2
    : Math.min(0, Math.max(stageH - scaledH, ty))
  return { tx: nextTx, ty: nextTy }
}

function trapTab(e: KeyboardEvent, root: HTMLElement | null) {
  if (e.key !== "Tab" || !root) return
  const focusables = [...root.querySelectorAll<HTMLElement>(
    'button:not([disabled]), [tabindex]:not([tabindex="-1"])',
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

function PicIcon({ kind, size = 18 }: { kind: "close" | "mark" | "fit"; size?: number }) {
  const paths: Record<typeof kind, string> = {
    close: "M6 6l12 12M18 6L6 18",
    mark: "M4 20l4.2-1.1L19 8.1a1.9 1.9 0 00-2.7-2.7L5.5 16.2z M14.2 7.5l2.7 2.7",
    fit: "M4 9V4h5 M20 9V4h-5 M4 15v5h5 M20 15v5h-5",
  }
  return (
    <svg className="mark-icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <path d={paths[kind]} />
    </svg>
  )
}

export function Picture({ src, name, type, caption, blob, onMark, onClose }: PictureProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const prevFocusRef = useRef<HTMLElement | null>(null)
  const onCloseRef = useRef(onClose)
  const attachedCloseRef = useRef(false)
  onCloseRef.current = onClose

  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading")
  const [loadError, setLoadError] = useState("")
  const [imgSize, setImgSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 })
  const [zoomed, setZoomed] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [marking, setMarking] = useState(false)

  const viewRef = useRef<View>({ scale: 1, tx: 0, ty: 0, fitScale: 1, fitTx: 0, fitTy: 0, stageW: 0, stageH: 0 })
  const imgSizeRef = useRef(imgSize)
  imgSizeRef.current = imgSize

  const pointersRef = useRef<Map<number, { x: number; y: number; type: string }>>(new Map())
  const modeRef = useRef<"idle" | "pan" | "pinch" | "pinch-wait">("idle")
  const panStartRef = useRef<{ pointerId: number; x: number; y: number; tx: number; ty: number; moved: boolean } | null>(null)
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
  const lastTapRef = useRef<{ at: number; x: number; y: number } | null>(null)

  const applyTransform = useCallback(() => {
    const imgEl = imgRef.current
    const v = viewRef.current
    if (imgEl) {
      imgEl.style.transform = `translate3d(${v.tx}px, ${v.ty}px, 0) scale(${v.scale})`
    }
    const isZoomed = v.scale > v.fitScale * 1.02 || Math.abs(v.tx - v.fitTx) > 2 || Math.abs(v.ty - v.fitTy) > 2
    setZoomed(prev => (prev === isZoomed ? prev : isZoomed))
  }, [])

  const resetView = useCallback(() => {
    const v = viewRef.current
    const { w, h } = imgSizeRef.current
    if (!v.stageW || !v.stageH || !w || !h) return
    viewRef.current = computeFit(v.stageW, v.stageH, w, h)
    applyTransform()
  }, [applyTransform])

  const toggleZoomAt = useCallback((sx: number, sy: number) => {
    const v = viewRef.current
    const { w: imgW, h: imgH } = imgSizeRef.current
    if (!imgW || !imgH) return
    if (v.scale > v.fitScale * 1.05) {
      viewRef.current = computeFit(v.stageW, v.stageH, imgW, imgH)
    } else {
      const maxScale = Math.max(v.fitScale * 8, 4)
      const nextScale = Math.min(maxScale, v.fitScale * 2.5)
      const imgX = (sx - v.tx) / v.scale
      const imgY = (sy - v.ty) / v.scale
      const clamped = clampPan(sx - imgX * nextScale, sy - imgY * nextScale, nextScale, v.stageW, v.stageH, imgW, imgH)
      viewRef.current = { ...v, scale: nextScale, tx: clamped.tx, ty: clamped.ty }
    }
    applyTransform()
  }, [applyTransform])

  const closeViewer = useCallback(() => {
    const d = dialogRef.current
    if (d?.open) d.close()
    onCloseRef.current()
  }, [])

  // Open top-layer modal dialog and restore focus on close.
  useEffect(() => {
    prevFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const d = dialogRef.current
    if (d && !d.open) d.showModal()
    return () => {
      if (d?.open) d.close()
      const prev = prevFocusRef.current
      if (prev && prev.isConnected) {
        requestAnimationFrame(() => { if (prev.isConnected) prev.focus() })
      }
    }
  }, [])

  // Escape & focus trap when Mark is not open on top of Picture.
  useEffect(() => {
    if (marking) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Tab") {
        trapTab(e, dialogRef.current)
        return
      }
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        e.stopImmediatePropagation()
        closeViewer()
      }
    }
    addEventListener("keydown", onKey, true)
    return () => removeEventListener("keydown", onKey, true)
  }, [marking, closeViewer])

  // Validate URL, type and first bytes before loading <img>.
  useEffect(() => {
    const ac = new AbortController()
    setMarking(false)
    setStatus("loading")
    setLoadError("")
    setImgSize({ w: 0, h: 0 })

    void (async () => {
      const checked = await verifyPictureSource(src, type, name, blob, ac.signal)
      if (ac.signal.aborted) return
      if (!checked.ok) {
        setLoadError(checked.why)
        setStatus("error")
        return
      }
      try {
        const img = await loadPictureImage(src, ac.signal)
        if (ac.signal.aborted) return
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

  // Fit picture on load and stage resize.
  useLayoutEffect(() => {
    const stage = stageRef.current
    if (status !== "ready" || !stage || !imgSize.w || !imgSize.h) return

    const syncStage = () => {
      const rect = stage.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      const prev = viewRef.current
      const fit = computeFit(rect.width, rect.height, imgSize.w, imgSize.h)
      if (!prev.stageW || !prev.stageH || prev.scale <= prev.fitScale * 1.02) {
        viewRef.current = fit
      } else {
        const centerImgX = (prev.stageW / 2 - prev.tx) / prev.scale
        const centerImgY = (prev.stageH / 2 - prev.ty) / prev.scale
        const nextScale = Math.max(fit.fitScale, prev.scale)
        const clamped = clampPan(rect.width / 2 - centerImgX * nextScale, rect.height / 2 - centerImgY * nextScale, nextScale, rect.width, rect.height, imgSize.w, imgSize.h)
        viewRef.current = { ...fit, scale: nextScale, tx: clamped.tx, ty: clamped.ty }
      }
      applyTransform()
    }

    syncStage()
    const ro = new ResizeObserver(syncStage)
    ro.observe(stage)
    return () => ro.disconnect()
  }, [status, imgSize.w, imgSize.h, applyTransform])

  // Wheel / Ctrl+Wheel zoom and touch scroll/fling prevention.
  useEffect(() => {
    const stage = stageRef.current
    if (!stage || status !== "ready") return
    const onTouch = (e: TouchEvent) => e.preventDefault()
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
      const clamped = clampPan(sx - imgX * nextScale, sy - imgY * nextScale, nextScale, v.stageW, v.stageH, imgW, imgH)
      viewRef.current = { ...v, scale: nextScale, tx: clamped.tx, ty: clamped.ty }
      applyTransform()
    }
    stage.addEventListener("touchstart", onTouch, { passive: false })
    stage.addEventListener("touchmove", onTouch, { passive: false })
    stage.addEventListener("wheel", onWheel, { passive: false })
    return () => {
      stage.removeEventListener("touchstart", onTouch)
      stage.removeEventListener("touchmove", onTouch)
      stage.removeEventListener("wheel", onWheel)
    }
  }, [status, applyTransform])

  const toStage = (clientX: number, clientY: number) => {
    const rect = stageRef.current!.getBoundingClientRect()
    return { x: clientX - rect.left, y: clientY - rect.top }
  }

  const onStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (status !== "ready" || marking) return
    if (e.pointerType === "mouse" && e.button !== 0) return

    const pt = toStage(e.clientX, e.clientY)
    pointersRef.current.set(e.pointerId, { x: pt.x, y: pt.y, type: e.pointerType })
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch {}

    const active = [...pointersRef.current.entries()]
    if (active.length >= 2) {
      modeRef.current = "pinch"
      panStartRef.current = null
      setDragging(false)
      const [idA, a] = active[0]!
      const [idB, b] = active[1]!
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

    const v = viewRef.current
    modeRef.current = "pan"
    panStartRef.current = { pointerId: e.pointerId, x: pt.x, y: pt.y, tx: v.tx, ty: v.ty, moved: false }
    if (v.scale > v.fitScale * 1.02) setDragging(true)
  }

  const onStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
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
      const clamped = clampPan(midX - imgMidX * nextScale, midY - imgMidY * nextScale, nextScale, v.stageW, v.stageH, imgW, imgH)
      viewRef.current = { ...v, scale: nextScale, tx: clamped.tx, ty: clamped.ty }
      applyTransform()
      return
    }

    if (modeRef.current === "pan" && panStartRef.current?.pointerId === e.pointerId) {
      const ps = panStartRef.current
      const dx = pt.x - ps.x
      const dy = pt.y - ps.y
      if (Math.hypot(dx, dy) > 8) ps.moved = true
      const v = viewRef.current
      const { w: imgW, h: imgH } = imgSizeRef.current
      if (v.scale > v.fitScale * 1.02 && imgW && imgH) {
        const clamped = clampPan(ps.tx + dx, ps.ty + dy, v.scale, v.stageW, v.stageH, imgW, imgH)
        viewRef.current = { ...v, tx: clamped.tx, ty: clamped.ty }
        applyTransform()
      }
    }
  }

  const endPointer = (e: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    pointersRef.current.delete(e.pointerId)
    setDragging(false)

    if (modeRef.current === "pinch" || modeRef.current === "pinch-wait") {
      lastTapRef.current = null
      if (pointersRef.current.size === 0) {
        modeRef.current = "idle"
        pinchStartRef.current = null
      } else {
        modeRef.current = "pinch-wait"
      }
      return
    }

    if (modeRef.current === "pan" && panStartRef.current?.pointerId === e.pointerId) {
      const ps = panStartRef.current
      panStartRef.current = null
      modeRef.current = "idle"
      if (!cancelled && !ps.moved && e.pointerType === "touch") {
        const now = performance.now()
        const prev = lastTapRef.current
        if (prev && now - prev.at <= 320 && Math.hypot(ps.x - prev.x, ps.y - prev.y) <= 40) {
          lastTapRef.current = null
          toggleZoomAt(ps.x, ps.y)
        } else {
          lastTapRef.current = { at: now, x: ps.x, y: ps.y }
        }
      }
    }
  }

  return (
    <>
      <dialog
        ref={dialogRef}
        className="pic-dialog"
        aria-label={caption || name || "Picture"}
        onCancel={e => {
          e.preventDefault()
          if (!marking) closeViewer()
        }}
      >
        <div className="pic-shell">
          <header className="pic-top">
            <button type="button" className="pic-btn pic-btn-quiet" aria-label="Close picture" onClick={closeViewer}>
              <PicIcon kind="close" />
              <span>Close</span>
            </button>
            <span className="pic-title" title={name}>{name}</span>
            <div className="pic-top-actions">
              {status === "ready" && zoomed && (
                <button
                  type="button"
                  className="pic-btn pic-btn-quiet pic-btn-fit"
                  aria-label="Show whole picture"
                  title="Show whole picture"
                  onClick={resetView}
                >
                  <PicIcon kind="fit" />
                  <span>Whole picture</span>
                </button>
              )}
              {onMark && status === "ready" && (
                <button
                  type="button"
                  className="pic-btn pic-btn-go"
                  aria-label="Mark picture"
                  onClick={() => setMarking(true)}
                >
                  <PicIcon kind="mark" />
                  <span>Mark</span>
                </button>
              )}
            </div>
          </header>

          <div
            ref={stageRef}
            className="pic-stage"
            data-zoomed={zoomed || undefined}
            data-dragging={dragging || undefined}
            onPointerDown={onStagePointerDown}
            onPointerMove={onStagePointerMove}
            onPointerUp={e => endPointer(e, false)}
            onPointerCancel={e => endPointer(e, true)}
            onDoubleClick={e => {
              if (status !== "ready" || marking) return
              const pt = toStage(e.clientX, e.clientY)
              toggleZoomAt(pt.x, pt.y)
            }}
          >
            {status === "loading" && (
              <div className="pic-empty" role="status">
                <div className="pic-empty-card">
                  <p>Opening picture…</p>
                </div>
              </div>
            )}

            {status === "error" && (
              <div className="pic-empty" role="alert">
                <div className="pic-empty-card">
                  <p>{loadError || "This picture could not be opened."}</p>
                  <button type="button" className="pic-btn" onClick={closeViewer}>Close</button>
                </div>
              </div>
            )}

            {status === "ready" && (
              <img
                ref={imgRef}
                className="pic-photo"
                src={src}
                alt={caption || name}
                width={imgSize.w}
                height={imgSize.h}
                draggable={false}
              />
            )}
          </div>

          {caption && (
            <footer className="pic-foot">
              <p>{caption}</p>
            </footer>
          )}
        </div>
      </dialog>

      {marking && onMark && (
        <Mark
          src={src}
          name={name}
          type={type}
          blob={blob}
          onAttach={async file => {
            const res = await onMark(file)
            if (res === true) attachedCloseRef.current = true
            return res
          }}
          onClose={() => {
            setMarking(false)
            if (attachedCloseRef.current) {
              attachedCloseRef.current = false
              closeViewer()
            }
          }}
        />
      )}
    </>
  )
}
