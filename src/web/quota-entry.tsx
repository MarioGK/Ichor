/** The Quota entry in the menu and its lazy modal opener. */
import { useCallback, useEffect, useRef, useState, type ComponentType, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { holds, useLive } from "./live.ts"

export type QuotaDialogProps = {
  onClose: () => void
}

type QuotaModule = { QuotaDialog: ComponentType<QuotaDialogProps> }
export type QuotaLoader = () => Promise<QuotaModule>

const defaultLoad: QuotaLoader = () => import("./quota.tsx")
let cachedDialog: ComponentType<QuotaDialogProps> | null = null
let loadingPromise: Promise<ComponentType<QuotaDialogProps>> | null = null

/** Sharp-line gauge icon matching the stroke style of ui.tsx Icon paths. */
export function QuotaGaugeIcon({ size = 18 }: { size?: number }) {
  return <svg className="icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
    <path d="M4 18V12L8 6H16L20 12V18 M12 6V9 M12 16L15.5 10.5 M9 18H15" />
  </svg>
}

function loadQuota(loader: QuotaLoader): Promise<ComponentType<QuotaDialogProps>> {
  if (loader === defaultLoad) {
    if (cachedDialog) return Promise.resolve(cachedDialog)
    if (!loadingPromise) {
      loadingPromise = loader().then(
        mod => {
          cachedDialog = mod.QuotaDialog
          return mod.QuotaDialog
        },
        err => {
          loadingPromise = null
          throw err
        },
      )
    }
    return loadingPromise
  }
  return loader().then(mod => mod.QuotaDialog)
}

function FallbackDialog({ failed, onRetry, onClose }: { failed: boolean; onRetry: () => void; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const live = useLive()
  const initialHellosRef = useRef(live.hellos)

  useEffect(() => {
    const d = ref.current
    if (d && !d.open) {
      try { d.showModal() } catch {}
    }
    return () => {
      if (d?.open) d.close()
    }
  }, [])

  // Retry loading Quota automatically when Ichor reconnects or browser comes back online.
  useEffect(() => {
    if (!failed) return
    if (live.state === "open" && live.hellos > initialHellosRef.current) {
      initialHellosRef.current = live.hellos
      onRetry()
    }
  }, [failed, live.state, live.hellos, onRetry])

  useEffect(() => {
    if (!failed) return
    const onOnline = () => { if (!document.hidden) onRetry() }
    window.addEventListener("online", onOnline)
    return () => window.removeEventListener("online", onOnline)
  }, [failed, onRetry])

  if (typeof document === "undefined") return null

  return createPortal(
    <dialog
      ref={ref}
      className="quota-fallback"
      aria-label="Quota"
      style={{
        margin: "auto",
        padding: 0,
        border: "1px solid var(--seam-2)",
        borderRadius: 15,
        background: "var(--plate)",
        color: "var(--text)",
        width: "min(380px, calc(100vw - 24px))",
        maxWidth: "calc(100vw - 24px)",
      }}
      onCancel={e => { e.preventDefault(); onClose() }}
      onClick={e => { if (e.target === e.currentTarget) onClose() }}
    >
      <div style={{ padding: 18, display: "grid", gap: 12 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
          <h2 style={{ fontSize: 16, fontWeight: 650 }}>Quota</h2>
          <button type="button" className="quiet" style={{ minHeight: 44 }} onClick={onClose}>Close</button>
        </div>
        {failed ? <>
          <p role="alert" style={{ color: "var(--ask)", fontSize: 14 }}>Ichor is not reachable right now. Could not load Quota.</p>
          <div className="orders">
            <button type="button" className="go" style={{ minHeight: 44 }} onClick={onRetry}>Try again</button>
            <button type="button" style={{ minHeight: 44 }} onClick={onClose}>Close</button>
          </div>
        </> : <p role="status" style={{ color: "var(--dim)", fontSize: 14 }}>Loading Quota…</p>}
      </div>
    </dialog>,
    document.body,
  )
}

export function QuotaEntry({ load = defaultLoad, className = "row-page", icon }: { load?: QuotaLoader; className?: string; icon?: ReactNode }) {
  const [open, setOpen] = useState(false)
  const [Dialog, setDialog] = useState<ComponentType<QuotaDialogProps> | null>(() => (load === defaultLoad ? cachedDialog : null))
  const [loadFailed, setLoadFailed] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const openRef = useRef(false)
  const wasOpenRef = useRef(false)
  const restoreFocusRef = useRef(false)
  const historyTokenRef = useRef<string | null>(null)
  const openHrefRef = useRef("")
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const closeWith = useCallback((opts: { popHistory: boolean; restoreFocus: boolean }) => {
    if (!openRef.current) return
    openRef.current = false
    restoreFocusRef.current = opts.restoreFocus
    const token = historyTokenRef.current
    const openHref = openHrefRef.current
    historyTokenRef.current = null
    openHrefRef.current = ""
    setOpen(false)
    if (opts.popHistory && token && typeof window !== "undefined" && location.href === openHref) {
      const st = history.state as { __ichorQuota?: string } | null
      if (st && st.__ichorQuota === token) {
        try { history.back() } catch {}
      }
    }
  }, [])

  const closeNormal = useCallback(() => {
    closeWith({ popHistory: true, restoreFocus: true })
  }, [closeWith])

  const startLoad = useCallback(() => {
    setLoadFailed(false)
    void loadQuota(load).then(
      comp => {
        if (!mountedRef.current) return
        setDialog(() => comp)
        setLoadFailed(false)
      },
      () => {
        if (!mountedRef.current) return
        setLoadFailed(true)
      },
    )
  }, [load])

  const openDialog = useCallback(() => {
    if (openRef.current) return
    openRef.current = true
    restoreFocusRef.current = false
    if (typeof window !== "undefined") {
      const token = `q-${Date.now()}-${Math.random().toString(36).slice(2)}`
      const href = location.href
      openHrefRef.current = href
      historyTokenRef.current = token
      const prev = history.state && typeof history.state === "object" ? history.state : {}
      try {
        history.pushState({ ...prev, __ichorQuota: token }, "", href)
      } catch {
        historyTokenRef.current = null
      }
    }
    setOpen(true)
    if (!Dialog) startLoad()
  }, [Dialog, startLoad])

  // The search and other places open it too.
  useEffect(() => {
    addEventListener("ichor:open-quota", openDialog)
    return () => removeEventListener("ichor:open-quota", openDialog)
  }, [openDialog])

  // Restore focus to the menu button once the modal dialog has unmounted.
  useEffect(() => {
    if (open) {
      wasOpenRef.current = true
      return
    }
    if (wasOpenRef.current) {
      wasOpenRef.current = false
      if (restoreFocusRef.current) {
        restoreFocusRef.current = false
        const btn = triggerRef.current
        if (btn && btn.isConnected) btn.focus()
      }
    }
  }, [open])

  // Hold version auto-reloads, capture Escape, and react to Back or address changes while open.
  useEffect(() => {
    if (!open || typeof window === "undefined") return
    const hold = () => true
    holds.add(hold)

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        closeWith({ popHistory: true, restoreFocus: true })
      }
    }
    const onPopState = () => {
      const token = historyTokenRef.current
      if (!token) return
      if (location.href !== openHrefRef.current) {
        closeWith({ popHistory: false, restoreFocus: false })
        return
      }
      const st = history.state as { __ichorQuota?: string } | null
      if (!st || st.__ichorQuota !== token) {
        closeWith({ popHistory: false, restoreFocus: true })
      }
    }
    const onHashChange = () => {
      closeWith({ popHistory: false, restoreFocus: false })
    }

    addEventListener("keydown", onKeyDown, true)
    addEventListener("popstate", onPopState)
    addEventListener("hashchange", onHashChange)
    return () => {
      holds.delete(hold)
      removeEventListener("keydown", onKeyDown, true)
      removeEventListener("popstate", onPopState)
      removeEventListener("hashchange", onHashChange)
    }
  }, [open, closeWith])

  return <>
    <button
      ref={triggerRef}
      type="button"
      className={className}
      aria-haspopup="dialog"
      aria-expanded={open}
      onClick={openDialog}
    >
      {icon ?? <QuotaGaugeIcon />}<span>Quota</span>
    </button>
    {open && (Dialog
      ? <Dialog onClose={closeNormal} />
      : <FallbackDialog failed={loadFailed} onRetry={startLoad} onClose={closeNormal} />)}
  </>
}
