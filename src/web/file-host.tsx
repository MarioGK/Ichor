/** Shared viewer state without the page-specific attachment renderers. */
import { useEffect, useRef, useSyncExternalStore } from "react"
import { Button } from "./game/kit.tsx"
import type { ViewerFile } from "./viewer.tsx"
import "./filecard.css"

// --- Lazy viewer host (`<Files />` mounted once in app.tsx beside `<Share />`) ---

type ViewerModule = typeof import("./viewer.tsx")

type HostState = {
  mod: ViewerModule | null
  pending: ViewerFile | null
  error: string | null
}

let host: HostState = { mod: null, pending: null, error: null }
let loadPromise: Promise<ViewerModule> | null = null
let requestSeq = 0
let savedFocus: HTMLElement | null = null

const hostListeners = new Set<() => void>()
const subscribeHost = (fn: () => void) => (hostListeners.add(fn), () => void hostListeners.delete(fn))
const snapshotHost = () => host
const emitHost = () => { for (const fn of hostListeners) fn() }

function ensureViewer(): Promise<ViewerModule> {
  if (host.mod) return Promise.resolve(host.mod)
  if (!loadPromise) {
    loadPromise = import("./viewer.tsx").then(mod => {
      host = { ...host, mod }
      emitHost()
      return mod
    }).catch(err => {
      loadPromise = null
      throw err
    })
  }
  return loadPromise
}

function cancelPending() {
  requestSeq++
  const target = savedFocus
  savedFocus = null
  host = { ...host, pending: null, error: null }
  emitHost()
  if (target?.isConnected) requestAnimationFrame(() => { if (target.isConnected) target.focus() })
}

/** Opens a file in the in-chat viewer, loading the viewer module on first use. */
export function openViewer(file: ViewerFile): void {
  if (host.mod) {
    host.mod.openFile(file)
    return
  }
  const mySeq = ++requestSeq
  savedFocus = typeof document !== "undefined" && document.activeElement instanceof HTMLElement
    ? document.activeElement
    : null
  host = { ...host, pending: file, error: null }
  emitHost()

  void ensureViewer().then(mod => {
    if (requestSeq !== mySeq) return
    const target = savedFocus
    savedFocus = null
    host = { ...host, pending: null, error: null }
    emitHost()
    if (target?.isConnected && document.activeElement !== target) {
      try { target.focus({ preventScroll: true }) } catch {}
    }
    mod.openFile(file)
  }).catch(() => {
    if (requestSeq !== mySeq) return
    host = { ...host, error: "Could not open the file viewer. Check your connection or download the file." }
    emitHost()
  })
}

/** Mounted once in `app.tsx` beside `<Share />`. Loads `viewer.tsx` only when a file is opened. */
export function Files() {
  const { mod, pending, error } = useSyncExternalStore(subscribeHost, snapshotHost, snapshotHost)
  const fallbackRef = useRef<HTMLDivElement>(null)

  // While the viewer module itself is still loading (or failed), capture Escape so the page behind never moves.
  useEffect(() => {
    if (!pending) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        e.stopImmediatePropagation()
        cancelPending()
      }
    }
    addEventListener("keydown", onKey, true)
    return () => removeEventListener("keydown", onKey, true)
  }, [!!pending])

  useEffect(() => {
    if (pending && error) fallbackRef.current?.focus()
  }, [pending, error])

  const ViewerFiles = mod?.Files
  return (
    <>
      {ViewerFiles ? <ViewerFiles /> : null}
      {pending && !ViewerFiles ? (
        <div
          className="fc-load-back"
          onMouseDown={e => { if (e.target === e.currentTarget) cancelPending() }}
        >
          <div
            ref={fallbackRef}
            className="fc-load-sheet"
            role="dialog"
            aria-modal="true"
            aria-label={pending.name}
            tabIndex={-1}
          >
            <p className="fc-load-msg">{error ?? "Opening file…"}</p>
            <div className="fc-load-actions">
              {error ? (
                <Button feelKind={false} type="button" onClick={() => openViewer(pending)}>Try again</Button>
              ) : null}
              <a
                className="button"
                href={`/media/${encodeURIComponent(pending.id)}?download=1`}
                download={pending.name}
              >
                Download
              </a>
              <Button feelKind={false} type="button" className="quiet" onClick={cancelPending}>Close</Button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  )
}
