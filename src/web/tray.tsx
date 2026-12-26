/** Composer attachment tray: unified file kind chips, plain progress, phone upload visibility, retry, cancel, viewer, and Mark. */
import { Button } from "./game/kit.tsx"
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { label } from "../kinds.ts"
import { isDisplayableImage, progressText, type AttachFile } from "./attach.ts"
import { ChipIcon } from "./chip.tsx"
import { openViewer, resolveKind, svgOrHtmlKind } from "./filecard.tsx"
import { FileName } from "./filename.tsx"
import { holds } from "./live.ts"
import { MarkHost } from "./picture-host.tsx"
import { openPicture } from "./picture-open.ts"
import { VoicePlayer } from "./voice-message.tsx"
import { Icon, size } from "./ui.tsx"

type Phase = "ready" | "error" | "wait" | "queued" | "packing" | "prepare" | "stills" | "words" | "finishing" | "up"

const WAIT_LABEL = "Waits for the connection, then goes on"

function filePhase(f: AttachFile): Phase {
  if (f.error) return "error"
  if (f.ready) return "ready"
  if (f.packing) return "packing"
  if (f.label === WAIT_LABEL) return "wait"
  if (f.label === "Waiting…") return "queued"
  if (f.label === "Making the photo smaller") return "prepare"
  if (f.label === "Looking at the video") return "stills"
  if (f.label === "Listening to the words") return "words"
  if (!f.label && f.part >= 1) return "finishing"
  return "up"
}

function inProgressStatus(f: AttachFile, pct: number): string {
  if (f.packing) return "Making zip…"
  if (f.label === WAIT_LABEL) return WAIT_LABEL
  if (
    f.label === "Waiting…"
    || f.label === "Making the photo smaller"
    || f.label === "Looking at the video"
    || f.label === "Listening to the words"
  ) {
    return f.label
  }
  if (f.label) return `Uploading · ${f.label}`
  if (f.part >= 1) return "Finishing…"
  if (f.size > 0) return `Uploading · ${progressText(Math.round(f.part * f.size), f.size)}`
  return `Uploading, ${pct}%`
}

function fileStatus(f: AttachFile): string {
  if (f.error) return f.error
  if (!f.ready) return inProgressStatus(f, Math.max(0, Math.min(100, Math.round(f.part * 100))))
  return f.quiet ? `${size(f.size)} · ${f.quiet}` : size(f.size)
}

function phaseAnnouncement(f: AttachFile, phase: Phase): string {
  switch (phase) {
    case "error": return `${f.name}: ${f.error}`
    case "wait": return `${f.name}: ${WAIT_LABEL}.`
    case "packing": return `${f.name}: Making zip.`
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
  if (phase === "packing" || phase === "prepare" || phase === "up" || phase === "stills" || phase === "words" || phase === "finishing") return 2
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
  if (ur.width <= 0 || lr.width <= 0 || ur.height <= 0 || lr.height <= 0) return true
  return (
    lr.top >= ur.top - 1
    && lr.bottom <= ur.bottom + 1
    && lr.left >= ur.left - 1
    && lr.right <= ur.right + 1
  )
}

function revealCard(ul: HTMLElement, li: HTMLElement): boolean {
  const ur = ul.getBoundingClientRect()
  const lr = li.getBoundingClientRect()
  if (ur.height <= 0 || lr.height <= 0) return false
  let nextY = ul.scrollTop
  if (lr.top < ur.top) {
    nextY = Math.max(0, ul.scrollTop + (lr.top - ur.top) - 4)
  } else if (lr.bottom > ur.bottom) {
    nextY = Math.min(ul.scrollHeight - ul.clientHeight, ul.scrollTop + (lr.bottom - ur.bottom) + 4)
  }
  if (Math.abs(nextY - ul.scrollTop) < 1) return false
  ul.scrollTop = nextY
  return true
}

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
  const [offKey, setOffKey] = useState<string | undefined>(undefined)

  const listRef = useRef<HTMLUListElement>(null)
  const itemRefs = useRef(new Map<string, HTMLLIElement>())
  const prevPhasesRef = useRef(new Map<string, { phase: Phase; error?: string }>())
  const touchingRef = useRef(false)
  const userScrolledRef = useRef(false)
  const ignoreScrollUntilRef = useRef(0)
  const lastHeightRef = useRef(0)
  const followKeyRef = useRef<string | undefined>(undefined)
  const filesRef = useRef(files)
  filesRef.current = files

  const active = pickActive(files)
  const activeKey = active?.key

  const syncOffscreen = useCallback(() => {
    const ul = listRef.current
    if (!ul) {
      setOffKey(prev => prev === undefined ? prev : undefined)
      return
    }
    const curFiles = filesRef.current
    const curActive = pickActive(curFiles)
    const ordered: AttachFile[] = []
    if (curActive) ordered.push(curActive)
    for (const f of curFiles) {
      if (f.key === curActive?.key) continue
      const p = filePhase(f)
      if (p === "wait" || p === "error") ordered.push(f)
    }
    let nextOff: string | undefined
    for (const f of ordered) {
      const li = itemRefs.current.get(f.key)
      if (li && !isCardVisible(ul, li)) {
        nextOff = f.key
        break
      }
    }
    setOffKey(prev => prev === nextOff ? prev : nextOff)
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

    syncOffscreen()
  }, [files, activeKey, revealKey, syncOffscreen])

  // Keep the followed active/waiting/failed card in view across viewport/keyboard resizes when the user hasn't scrolled away.
  useEffect(() => {
    const ul = listRef.current
    if (!ul) return
    lastHeightRef.current = ul.clientHeight
    if (typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(() => {
      const h = ul.clientHeight
      if (h !== lastHeightRef.current) {
        lastHeightRef.current = h
        ignoreScrollUntilRef.current = Date.now() + 250
      }
      if (!touchingRef.current && !userScrolledRef.current) {
        const target = followKeyRef.current ?? pickActive(filesRef.current)?.key
        if (target) revealKey(target)
      }
      syncOffscreen()
    })
    ro.observe(ul)
    return () => { ro.disconnect() }
  }, [files.length > 0, revealKey, syncOffscreen])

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

  const openMark = (f: AttachFile) => {
    const src = f.preview ?? (f.id ? `/media/${encodeURIComponent(f.id)}` : "")
    if (!src) return
    setMarking({ src, name: f.name, type: f.type, blob: f.blob })
  }

  const offscreenFile = offKey ? files.find(f => f.key === offKey) : undefined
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
            syncOffscreen()
          }}
        >
          <b className="tray-status-name">{offscreenFile.name}</b>
          <span className="tray-status-text">{fileStatus(offscreenFile)}</span>
        </button>
      )}

      <ul
        ref={listRef}
        className="tray chip-tray"
        aria-label="Attached"
        onPointerDown={beginTouch}
        onTouchStart={beginTouch}
        onScroll={() => {
          const ul = listRef.current
          if (ul && ul.clientHeight !== lastHeightRef.current) {
            lastHeightRef.current = ul.clientHeight
            ignoreScrollUntilRef.current = Date.now() + 250
          } else if (touchingRef.current || Date.now() > ignoreScrollUntilRef.current) {
            userScrolledRef.current = true
          }
          syncOffscreen()
        }}
      >
        {files.map(f => {
          const phase = filePhase(f)
          const blocked = svgOrHtmlKind({ name: f.name, type: f.type, kind: f.kind })
          const kind = resolveKind({ name: f.name, type: f.type, kind: f.kind })
          const kindWord = label(kind, f.name)
          const isReady = Boolean(f.ready && f.id && !f.error)
          const isPacking = Boolean(f.packing && !f.ready && !f.error)
          const sound = !blocked && kind === "sound"
          const isUploading = !f.voicePending && !f.ready && !f.error && !isPacking
          const isProgram = kind === "program"
          const hasWarn = isProgram || Boolean(f.macros) || Boolean(f.odd)
          const busy = phase === "prepare" || phase === "stills" || phase === "words" || phase === "finishing"
          const waiting = phase === "wait"
          const pct = Math.max(0, Math.min(100, Math.round(f.part * 100)))

          const mediaUrl = isReady ? `/media/${encodeURIComponent(f.id!)}` : undefined
          const displayablePic = !f.error && !blocked && kind === "picture" && isDisplayableImage(f.type)
          const imgSrc = displayablePic
            ? (f.preview && f.previewKind !== "video" ? f.preview : mediaUrl)
            : undefined
          const videoSrc = !f.error && !blocked && kind === "video"
            ? (f.preview && f.previewKind === "video" ? f.preview : mediaUrl)
            : undefined

          // Any ready file that is not picture, sound or video opens in the in-chat viewer on tap.
          const canOpen = Boolean(isReady && (blocked || (kind !== "picture" && kind !== "sound" && kind !== "video")))
          const markable = Boolean(displayablePic && imgSrc)
          const canRetry = Boolean(f.error && f.retry !== false && f.source && f.target)

          const open = () => {
            if (!canOpen || !f.id) return
            openViewer({
              id: f.id,
              name: f.name,
              type: f.type,
              size: f.size,
              kind: blocked && f.kind && f.kind !== "svg" && f.kind !== "html" ? f.kind : kind,
              ...(f.odd ? { odd: f.odd } : {}),
              ...(f.macros ? { macros: true } : {}),
            })
          }

          const thumb = isPacking ? (
            <span className="chip-icon" data-kind="folder" aria-hidden="true">
              <Icon name="folder" size={18} />
            </span>
          ) : imgSrc ? (
            <button
              type="button"
              className="tray-thumb"
              aria-label={`Open ${f.name}`}
              onClick={() => openPicture({ src: imgSrc, name: f.name, type: f.type, blob: f.blob, onMark: onAttachMarked })}
            >
              <img className="chip-thumb" src={imgSrc} alt="" />
            </button>
          ) : videoSrc ? (
            <video className="chip-thumb" src={videoSrc} muted preload="metadata" playsInline />
          ) : (
            <span className="chip-icon" data-kind={kind} data-warn={isProgram ? "true" : undefined} aria-hidden="true">
              <ChipIcon kind={kind} />
            </span>
          )

          const info = (
            <span className="chip-info">
              <span className="chip-name">
                <FileName name={f.name} />
              </span>
              <span className="chip-meta">
                <span className="chip-kind" data-warn={isProgram ? "true" : undefined}>{isPacking ? "Folder" : kindWord}</span>
                <span className="chip-sep" aria-hidden="true">·</span>
                {isPacking ? (
                  <small className="chip-prog">Making zip…</small>
                ) : (
                  <>
                    <span className="chip-size">{size(f.size)}</span>
                    {isUploading ? <small className="chip-prog">{inProgressStatus(f, pct)}</small> : null}
                    {isReady && f.quiet ? <small className="chip-quiet tray-quiet">{f.quiet}</small> : null}
                    {isProgram ? <span className="chip-mark" data-mark="program">Not run</span> : null}
                    {f.macros ? <span className="chip-mark" data-mark="macros">Macros</span> : null}
                  </>
                )}
              </span>
            </span>
          )

          return (
            <li
              key={f.key}
              ref={el => {
                if (el) itemRefs.current.set(f.key, el)
                else itemRefs.current.delete(f.key)
              }}
              className={sound ? "chip chip-sound" : "chip"}
              data-kind={kind}
              data-state={f.error ? "error" : isReady ? "ready" : isPacking ? "packing" : f.voicePending ? "pending" : "uploading"}
              data-warn={hasWarn ? "true" : undefined}
              data-wrong={f.error ? "true" : undefined}
              data-wait={waiting ? "true" : undefined}
              data-busy={busy ? "true" : undefined}
              data-retry={canRetry ? "true" : undefined}
              data-media-id={f.id || undefined}
            >
              <b className="sr-only" aria-hidden="true">{f.name}</b>
              <div className="chip-row">
                {sound ? (
                  <div className="chip-sound-main">
                    {!f.takeId && !/^voice-\d{4}-\d{2}-\d{2}T/.test(f.name) && (
                      <div className="chip-sound-meta">
                        <span className="chip-sound-name"><FileName name={f.name} /></span>
                        <span className="chip-size">{size(f.size)}</span>
                      </div>
                    )}
                    <VoicePlayer
                      src={f.previewKind === "sound" ? f.preview : mediaUrl}
                      name={f.name}
                      seconds={f.seconds}
                      peaks={f.peaks}
                      compact
                      note={f.voicePending ? "Listening…" : isUploading ? inProgressStatus(f, pct) : undefined}
                    />
                  </div>
                ) : canOpen ? (
                  <button type="button" className="chip-main chip-open" onClick={open} aria-label={`Open ${f.name}`}>
                    {thumb}
                    {info}
                  </button>
                ) : (
                  <div className="chip-main">
                    {thumb}
                    {info}
                  </div>
                )}
                {markable ? (
                  <Button size="sm" feelKind={false}
                    type="button"
                    className="tray-btn chip-mark-btn"
                    aria-label={`Mark ${f.name}`}
                    onClick={() => openMark(f)}
                  >
                    Mark
                  </Button>
                ) : null}
                <button
                  type="button"
                  className="chip-remove tray-remove"
                  aria-label={`Remove ${f.name}`}
                  title={`Remove ${f.name}`}
                  onClick={() => onDrop(f)}
                >
                  <Icon name="close" size={15} />
                </button>
              </div>
              {f.wordsStatus ? (
                <p className="chip-sound-words" role="status">{f.wordsStatus}</p>
              ) : f.wordsFailed ? (
                <p className="chip-sound-words" data-missing="true" role="status">{f.wordsFailed}</p>
              ) : null}
              {f.error ? (
                <div className="chip-foot chip-foot-error" role="status">
                  <small className="chip-error">{f.error}</small>
                  {canRetry ? (
                    <Button size="sm" icon={<Icon name="fresh" size={15} />}
                      type="button"
                      className="chip-retry tray-retry"
                      onClick={() => onRetry(f)}
                      aria-label={`Try again ${f.name}`}
                    >
                      Try again
                    </Button>
                  ) : null}
                </div>
              ) : f.odd ? (
                <p className="chip-odd" role="note">{f.odd}</p>
              ) : null}
              {isPacking ? (
                <span
                  className="chip-bar"
                  data-indeterminate="true"
                  role="progressbar"
                  aria-label={`Making zip for ${f.name}`}
                >
                  <i />
                </span>
              ) : isUploading ? (
                <span
                  className="chip-bar"
                  data-indeterminate={busy ? "true" : undefined}
                  role="progressbar"
                  aria-label={`Uploading ${f.name}`}
                  aria-valuenow={pct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <i style={busy ? undefined : { width: `${Math.max(4, Math.min(100, pct))}%` }} />
                </span>
              ) : null}
            </li>
          )
        })}
      </ul>
    </div>}

    {marking && (
      <MarkHost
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
