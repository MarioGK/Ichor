/** Composer attachment tray with plain progress, retry, cancel and Mark on every attached picture. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { isDisplayableImage, progressText, type AttachFile } from "./attach.ts"
import { holds } from "./live.ts"
import { quiet } from "./game/later.tsx"
import { openPicture } from "./picture-open.ts"
import { Icon, size } from "./ui.tsx"

type Phase = "ready" | "error" | "wait" | "queued" | "prepare" | "stills" | "words" | "finishing" | "up"

const WAIT_LABEL = "Waits for the connection, then goes on"

function filePhase(f: AttachFile): Phase {
  if (f.error) return "error"
  if (f.ready) return "ready"
  if (f.label === WAIT_LABEL) return "wait"
  if (f.label === "Waiting…") return "queued"
  if (f.label === "Making the photo smaller") return "prepare"
  if (f.label === "Looking at the video") return "stills"
  if (f.label === "Listening to the words") return "words"
  if (!f.label && f.part >= 1) return "finishing"
  return "up"
}

function fileStatus(f: AttachFile): string {
  if (f.error) return f.error
  if (!f.ready) {
    if (f.label) return f.label
    if (f.part >= 1) return "Finishing…"
    if (f.size > 0) return `Uploading · ${progressText(Math.round(f.part * f.size), f.size)}`
    return "Uploading…"
  }
  return f.quiet ? `${size(f.size)} · ${f.quiet}` : size(f.size)
}

function phaseAnnouncement(f: AttachFile, phase: Phase): string {
  switch (phase) {
    case "error": return `${f.name}: ${f.error}`
    case "wait": return `${f.name}: ${WAIT_LABEL}.`
    case "prepare": return `${f.name}: Making the photo smaller.`
    case "stills": return `${f.name}: Looking at the video.`
    case "words": return `${f.name}: Listening to the words.`
    case "finishing": return `${f.name}: Finishing upload.`
    case "up": return `${f.name}: Uploading.`
    case "ready": return `${f.name}: Ready${f.quiet ? `. ${f.quiet}` : "."}`
    case "queued": return ""
  }
}

function phasePriority(phase: Phase): number {
  if (phase === "wait") return 4
  if (phase === "error") return 3
  if (phase === "prepare" || phase === "up" || phase === "stills" || phase === "words" || phase === "finishing") return 2
  if (phase === "queued") return 1
  return 0
}

function pickActive(files: AttachFile[]): AttachFile | undefined {
  let best: AttachFile | undefined
  let bestPrio = 0
  for (const f of files) {
    const p = phasePriority(filePhase(f))
    if (p > 0 && p >= bestPrio) {
      best = f
      bestPrio = p
    }
  }
  return best
}

function isCardVisible(ul: HTMLElement, li: HTMLElement): boolean {
  const ur = ul.getBoundingClientRect()
  const lr = li.getBoundingClientRect()
  if (ur.width <= 0 || lr.width <= 0) return true
  return lr.left >= ur.left - 1 && lr.right <= ur.right + 1
}

function revealCard(ul: HTMLElement, li: HTMLElement): boolean {
  const ur = ul.getBoundingClientRect()
  const lr = li.getBoundingClientRect()
  if (ur.width <= 0 || lr.width <= 0) return false
  const pad = ul.scrollWidth > ul.clientWidth + 1 ? 28 : 0
  const maxPad = Math.max(0, (ur.width - lr.width) / 2)
  const padL = li === ul.firstElementChild ? 0 : Math.min(pad, maxPad)
  const padR = li === ul.lastElementChild ? 0 : Math.min(pad, maxPad)
  let next = ul.scrollLeft
  if (lr.left < ur.left + padL) {
    next = Math.max(0, ul.scrollLeft + (lr.left - ur.left) - padL)
  } else if (lr.right > ur.right - padR) {
    next = Math.min(ul.scrollWidth - ul.clientWidth, ul.scrollLeft + (lr.right - ur.right) + padR)
  }
  if (Math.abs(next - ul.scrollLeft) < 1) return false
  ul.scrollLeft = next
  return true
}

// Drawing is large: its file comes when somebody first marks a picture.
const Mark = quiet(async () => (await import("./mark.tsx")).Mark)

export function Tray({
  files,
  onDrop,
  onRetry,
  onAttachMarked,
}: {
  files: AttachFile[]
  onDrop: (f: AttachFile) => void
  onRetry: (f: AttachFile) => void
  onAttachMarked: (file: File) => true | string
}) {
  const [marking, setMarking] = useState<{ src: string; name: string; type: string; blob?: File } | null>(null)
  const [announcement, setAnnouncement] = useState("")
  const [edge, setEdge] = useState<{ left: boolean; right: boolean; offKey?: string }>({ left: false, right: false })

  const listRef = useRef<HTMLUListElement>(null)
  const itemRefs = useRef(new Map<string, HTMLLIElement>())
  const prevPhasesRef = useRef(new Map<string, { phase: Phase; error?: string }>())
  const touchingRef = useRef(false)
  const userScrolledRef = useRef(false)
  const ignoreScrollUntilRef = useRef(0)
  const lastWidthRef = useRef(0)
  const followKeyRef = useRef<string | undefined>(undefined)
  const filesRef = useRef(files)
  filesRef.current = files

  const active = pickActive(files)
  const activeKey = active?.key

  const syncEdge = useCallback(() => {
    const ul = listRef.current
    if (!ul) {
      setEdge(prev => (prev.left || prev.right || prev.offKey) ? { left: false, right: false } : prev)
      return
    }
    const left = ul.scrollLeft > 2
    const right = ul.scrollLeft + ul.clientWidth < ul.scrollWidth - 2
    const curFiles = filesRef.current
    const curActive = pickActive(curFiles)
    const ordered: AttachFile[] = []
    if (curActive) ordered.push(curActive)
    for (const f of curFiles) {
      if (f.key === curActive?.key) continue
      const p = filePhase(f)
      if (p === "wait" || p === "error") ordered.push(f)
    }
    let offKey: string | undefined
    for (const f of ordered) {
      const li = itemRefs.current.get(f.key)
      if (li && !isCardVisible(ul, li)) {
        offKey = f.key
        break
      }
    }
    setEdge(prev => (prev.left === left && prev.right === right && prev.offKey === offKey) ? prev : { left, right, offKey })
  }, [])

  const revealKey = useCallback((key: string | undefined) => {
    if (!key || touchingRef.current) return
    const ul = listRef.current
    const li = itemRefs.current.get(key)
    if (!ul || !li) return
    if (revealCard(ul, li)) {
      ignoreScrollUntilRef.current = Date.now() + 140
    }
  }, [])

  // Keep a live deploy reload from closing the drawing surface while marking an attached picture.
  useEffect(() => {
    if (!marking) return
    const hold = () => true
    holds.add(hold)
    return () => { holds.delete(hold) }
  }, [!!marking])

  // Track coarse state transitions: announce to screen readers and reveal the card on state changes (never on every percent).
  useLayoutEffect(() => {
    const prev = prevPhasesRef.current
    const next = new Map<string, { phase: Phase; error?: string }>()
    let spoken = ""
    let focusKey: string | undefined
    let focusPrio = 0

    for (const f of files) {
      const phase = filePhase(f)
      next.set(f.key, { phase, error: f.error })
      const was = prev.get(f.key)
      const changed = was
        ? (was.phase !== phase || (phase === "error" && was.error !== f.error))
        : (phase !== "ready" && phase !== "queued")
      if (changed) {
        const msg = phaseAnnouncement(f, phase)
        if (msg) spoken = msg
        const prio = phasePriority(phase)
        if (prio >= 2 && prio >= focusPrio) {
          focusKey = f.key
          focusPrio = prio
        }
      }
    }
    prevPhasesRef.current = next

    if (spoken) setAnnouncement(spoken)

    if (focusKey) {
      followKeyRef.current = focusKey
      if (!touchingRef.current) {
        userScrolledRef.current = false
        revealKey(focusKey)
      }
    } else if (!activeKey) {
      followKeyRef.current = undefined
      userScrolledRef.current = false
    } else if (!followKeyRef.current || !files.some(f => f.key === followKeyRef.current && phasePriority(filePhase(f)) > 0)) {
      followKeyRef.current = activeKey
      if (!touchingRef.current && !userScrolledRef.current) {
        revealKey(activeKey)
      }
    }

    syncEdge()
  }, [files, activeKey, revealKey, syncEdge])

  // Keep the followed active/waiting/failed card in view across viewport/keyboard resizes when the user hasn't scrolled away.
  useEffect(() => {
    const ul = listRef.current
    if (!ul) return
    lastWidthRef.current = ul.clientWidth
    const onWheel = (e: WheelEvent) => {
      if (ul.scrollWidth <= ul.clientWidth + 1) return
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        userScrolledRef.current = true
        ul.scrollLeft += e.deltaY
        e.preventDefault()
      }
    }
    ul.addEventListener("wheel", onWheel, { passive: false })
    if (typeof ResizeObserver === "undefined") {
      return () => ul.removeEventListener("wheel", onWheel)
    }
    const ro = new ResizeObserver(() => {
      const w = ul.clientWidth
      if (w !== lastWidthRef.current) {
        lastWidthRef.current = w
        ignoreScrollUntilRef.current = Date.now() + 250
      }
      if (!touchingRef.current && !userScrolledRef.current) {
        const target = followKeyRef.current ?? pickActive(filesRef.current)?.key
        if (target) revealKey(target)
      }
      syncEdge()
    })
    ro.observe(ul)
    return () => {
      ul.removeEventListener("wheel", onWheel)
      ro.disconnect()
    }
  }, [files.length > 0, revealKey, syncEdge])

  const beginTouch = useCallback(() => {
    if (touchingRef.current) return
    touchingRef.current = true
    const end = () => {
      touchingRef.current = false
      window.removeEventListener("pointerup", end)
      window.removeEventListener("pointercancel", end)
      window.removeEventListener("touchend", end)
      window.removeEventListener("touchcancel", end)
    }
    window.addEventListener("pointerup", end, { passive: true })
    window.addEventListener("pointercancel", end, { passive: true })
    window.addEventListener("touchend", end, { passive: true })
    window.addEventListener("touchcancel", end, { passive: true })
  }, [])

  if (!files.length && !marking) return null

  const canMark = (f: AttachFile) =>
    !f.error && isDisplayableImage(f.type) && !!(f.preview || f.id)

  const openMark = (f: AttachFile) => {
    const src = f.preview ?? (f.id ? `/media/${encodeURIComponent(f.id)}` : "")
    if (!src) return
    setMarking({ src, name: f.name, type: f.type, blob: f.blob })
  }

  const offscreenFile = edge.offKey ? files.find(f => f.key === edge.offKey) : undefined
  const offPhase = offscreenFile ? filePhase(offscreenFile) : undefined

  return <>
    {files.length > 0 && <div className="tray-wrap">
      <span className="tray-sr" role="status" aria-live="polite" aria-atomic="true">{announcement}</span>

      {offscreenFile && (
        <button
          type="button"
          className="tray-status"
          data-wrong={offPhase === "error" ? true : undefined}
          data-wait={offPhase === "wait" ? true : undefined}
          onClick={() => {
            userScrolledRef.current = false
            followKeyRef.current = offscreenFile.key
            revealKey(offscreenFile.key)
            syncEdge()
          }}
        >
          <b className="tray-status-name">{offscreenFile.name}</b>
          <span className="tray-status-text">{fileStatus(offscreenFile)}</span>
        </button>
      )}

      <ul
        ref={listRef}
        className="tray"
        aria-label="Attached"
        data-single={files.length === 1 ? true : undefined}
        data-more-left={edge.left ? true : undefined}
        data-more-right={edge.right ? true : undefined}
        onPointerDown={beginTouch}
        onTouchStart={beginTouch}
        onScroll={() => {
          const ul = listRef.current
          if (ul && ul.clientWidth !== lastWidthRef.current) {
            lastWidthRef.current = ul.clientWidth
            ignoreScrollUntilRef.current = Date.now() + 250
          } else if (touchingRef.current || Date.now() > ignoreScrollUntilRef.current) {
            userScrolledRef.current = true
          }
          syncEdge()
        }}
      >
        {files.map(f => {
          const phase = filePhase(f)
          const markable = canMark(f)
          const canRetry = !!(f.error && f.retry && f.source)
          const imgSrc = !f.error && isDisplayableImage(f.type) ? (f.preview ?? (f.id ? `/media/${encodeURIComponent(f.id)}` : undefined)) : undefined
          const statusText = fileStatus(f)
          const busy = phase === "prepare" || phase === "stills" || phase === "words" || phase === "finishing"
          const waiting = phase === "wait"

          return <li
            key={f.key}
            ref={el => {
              if (el) itemRefs.current.set(f.key, el)
              else itemRefs.current.delete(f.key)
            }}
            data-wrong={f.error ? true : undefined}
            data-retry={canRetry ? true : undefined}
            data-busy={busy || undefined}
            data-wait={waiting || undefined}
          >
            {imgSrc ? (
              <button type="button" className="tray-thumb" aria-label={`Open ${f.name}`} onClick={() => openPicture({ src: imgSrc, name: f.name, type: f.type, blob: f.blob, onMark: onAttachMarked })}>
                <img src={imgSrc} alt="" />
              </button>
            ) : f.preview && f.type.startsWith("video/") ? (
              <video src={f.preview} muted playsInline preload="metadata" />
            ) : (
              <span className="kind"><Icon name={f.type.startsWith("audio/") ? "mic" : "file"} /></span>
            )}

            <span className="what">
              <b title={f.name}>{f.name}</b>
              <small className={f.quiet && f.ready && !f.error ? "tray-quiet" : undefined}>{statusText}</small>
            </span>

            <span className="tray-actions">
              {canRetry && (
                <button type="button" className="tray-btn tray-retry" onClick={() => onRetry(f)}>Try again</button>
              )}
              {markable && (
                <button type="button" className="tray-btn" aria-label={`Mark ${f.name}`} onClick={() => openMark(f)}>Mark</button>
              )}
              <button type="button" className="icon-button tray-remove" aria-label={`Remove ${f.name}`} onClick={() => onDrop(f)}>
                <Icon name="close" size={16} />
              </button>
            </span>

            {!f.ready && !f.error && <i style={{ width: `${Math.max(4, Math.min(100, Math.round(f.part * 100)))}%` }} />}
          </li>
        })}
      </ul>
    </div>}

    {marking && (
      <Mark
        src={marking.src}
        name={marking.name}
        type={marking.type}
        blob={marking.blob}
        onAttach={file => onAttachMarked(file)}
        onClose={() => setMarking(null)}
      />
    )}
  </>
}
