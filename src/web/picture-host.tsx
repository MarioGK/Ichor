/**
 * Lightweight hosts for the full-screen Picture viewer and Mark drawing surface.
 * React at once with a quiet loading state, load the real chunks on demand via import(),
 * and show a plain sentence with "Try again" if a chunk fails or times out.
 */
import { Button } from "./game/kit.tsx"
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { Icon } from "./icons.tsx"
import { holds } from "./live.ts"
import type { MarkProps } from "./mark.tsx"
import { getLoadedMark, getLoadedPicture, loadMark, loadPicture, type MarkModule, type PictureModule } from "./media-chunks.ts"
import { closePicture, openedPicture, subscribePicture } from "./picture-open.ts"

function MediaChunkShell({
  kind,
  name,
  failed,
  onRetry,
  onClose,
}: {
  kind: "picture" | "mark"
  name: string
  failed: boolean
  onRetry: () => void
  onClose: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    const d = ref.current
    if (d && !d.open) {
      try { d.showModal() } catch {}
    }
    return () => {
      if (d?.open) d.close()
    }
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        e.stopImmediatePropagation()
        onCloseRef.current()
      }
    }
    addEventListener("keydown", onKey, true)
    return () => removeEventListener("keydown", onKey, true)
  }, [])

  const isMark = kind === "mark"
  const dialogClass = isMark ? "mark-dialog media-host-dialog" : "pic-dialog media-host-dialog"
  const loadingText = isMark ? "Opening drawing tools…" : "Opening picture…"
  const errorText = isMark
    ? "The drawing tools could not load. Check the connection and try again."
    : "The picture viewer could not load. Check the connection and try again."

  return (
    <dialog
      ref={ref}
      className={dialogClass}
      aria-label={isMark ? `Mark ${name}` : (name || "Picture")}
      onCancel={e => {
        e.preventDefault()
        onClose()
      }}
    >
      <div className="media-host-shell">
        <header className="media-host-top">
          <Button feelKind={false}
            type="button"
            className="quiet"
            aria-label={isMark ? "Close" : "Close picture"}
            onClick={onClose}
          >
            <Icon name="close" />
            <span>Close</span>
          </Button>
          <span className="media-host-title" title={name}>{name}</span>
        </header>

        <div className="media-host-stage">
          {failed ? (
            <div className="media-host-card" role="alert">
              <p>{errorText}</p>
              <div className="media-host-actions">
                <Button kind="main" feelKind={false} type="button" className="media-host-btn-go" onClick={onRetry}>Try again</Button>
                <Button feelKind={false} type="button" onClick={onClose}>Close</Button>
              </div>
            </div>
          ) : (
            <div className="media-host-card" role="status">
              <p>{loadingText}</p>
            </div>
          )}
        </div>
      </div>
    </dialog>
  )
}

/** Lazy host mounted once in App to display any picture opened via openPicture(). */
export function Pictures() {
  const current = useSyncExternalStore(subscribePicture, openedPicture, () => null)
  const [mod, setMod] = useState<PictureModule | undefined>(() => getLoadedPicture())
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!current) return
    const hold = () => true
    holds.add(hold)
    return () => { holds.delete(hold) }
  }, [!!current])

  useEffect(() => {
    if (!current || mod) return
    let alive = true
    setFailed(false)
    void loadPicture().then(
      loaded => { if (alive) setMod(loaded) },
      () => { if (alive) setFailed(true) },
    )
    return () => { alive = false }
  }, [!!current, mod, attempt])

  const retry = useCallback(() => {
    setFailed(false)
    setAttempt(n => n + 1)
  }, [])

  if (!current) return null
  if (mod) {
    const PictureComp = mod.Picture
    return <PictureComp {...current} onClose={closePicture} />
  }
  return <MediaChunkShell kind="picture" name={current.name} failed={failed} onRetry={retry} onClose={closePicture} />
}

/** Lazy host for Mark (used by Tray and Picture) that reacts at once and retries cleanly on chunk failure. */
export function MarkHost(props: MarkProps) {
  const [mod, setMod] = useState<MarkModule | undefined>(() => getLoadedMark())
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (mod) return
    let alive = true
    setFailed(false)
    void loadMark().then(
      loaded => { if (alive) setMod(loaded) },
      () => { if (alive) setFailed(true) },
    )
    return () => { alive = false }
  }, [mod, attempt])

  const retry = useCallback(() => {
    setFailed(false)
    setAttempt(n => n + 1)
  }, [])

  if (mod) {
    const MarkComp = mod.Mark
    return <MarkComp {...props} />
  }
  return <MediaChunkShell kind="mark" name={props.name} failed={failed} onRetry={retry} onClose={props.onClose} />
}
