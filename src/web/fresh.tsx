/** Start fresh controls: head actions (with phone menu), confirmation dialog, divider line with Undo, and settings section. */
import { Button } from "./game/kit.tsx"
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react"
import { cancelControlMotion, controlMotion } from "./effects/control-motion.ts"
import { dropFits, freshNoteIds } from "../fresh-notes.ts"
import type { Fresh, Message, Project, Routine } from "../types.ts"
import { holds, order, useOwner } from "./live.ts"
import { clock, day, go, Icon, short } from "./ui.tsx"
import { injectStyleOnce } from "./style-once.ts"
import css from "./fresh.css" with { type: "text" }

injectStyleOnce("fresh", css)

/** Formats the time shown on a Fresh start line: always includes the clock time. */
export function freshTime(at: number): string {
  return day(at) === "Today" ? clock(at) : `${short(at)}, ${clock(at)}`
}

/** Confirmation dialog for starting fresh, using native <dialog> and holding back page reloads while open. */
export function FreshDialog({
  open,
  onClose,
  project,
  openNotes,
  factCount,
  currentFreshId,
}: {
  open: boolean
  onClose: () => void
  project?: Project
  openNotes: readonly Message[]
  factCount: number
  currentFreshId: string
}) {
  const titleId = useId()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const priorFocus = useRef<HTMLElement | null>(null)
  const onCloseRef = useRef(onClose)
  useLayoutEffect(() => { onCloseRef.current = onClose }, [onClose])
  const exitedRef = useRef(false)
  const [selected, setSelected] = useState<Set<string>>()
  const [forget, setForget] = useState(false)

  const captureExit = useCallback(() => {
    const d = dialogRef.current
    if (!d || !d.isConnected || exitedRef.current) return
    exitedRef.current = true
    controlMotion(d, "exit", "dialog")
  }, [])

  const close = useCallback(() => {
    captureExit()
    const d = dialogRef.current
    if (d?.open) d.close()
    onCloseRef.current()
    if (priorFocus.current?.isConnected) priorFocus.current.focus({ preventScroll: true })
  }, [captureExit])

  useEffect(() => {
    if (!open) return
    const hold = () => true
    holds.add(hold)
    return () => { holds.delete(hold) }
  }, [open])

  useLayoutEffect(() => {
    if (!open) return
    const d = dialogRef.current
    if (!d) return
    priorFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    exitedRef.current = false
    setSelected(undefined)
    setForget(false)
    cancelControlMotion(d)
    if (!d.open) d.showModal()
    const stop = controlMotion(d, "enter", "dialog")
    const raf = requestAnimationFrame(() => {
      const target = d.querySelector<HTMLElement>("[data-fresh-focus]") ?? d.querySelector<HTMLElement>("button:not(:disabled)")
      ;(target ?? d).focus({ preventScroll: true })
    })
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        close()
      }
    }
    addEventListener("keydown", onKey, true)
    return () => {
      cancelAnimationFrame(raf)
      removeEventListener("keydown", onKey, true)
      captureExit()
      stop()
      if (d.open) d.close()
    }
  }, [open, captureExit, close])

  const ids = open && project ? freshNoteIds(project.id, openNotes) : []
  const openCount = ids.length
  // Only drop messages that were already here when the owner checked the box.
  const drop = selected ? ids.filter(id => selected.has(id)) : []
  const tooMany = !dropFits(drop)
  const showMemory = factCount > 0

  const confirm = () => {
    if (tooMany) return
    const sent = order("fresh", {
      project: project!.id,
      after: currentFreshId,
      ...(drop.length ? { drop } : {}),
      ...(showMemory && forget ? { forget: true } : {}),
    })
    if (sent) close()
  }

  return <dialog
    ref={dialogRef}
    className="fresh-dialog"
    aria-labelledby={titleId}
    onCancel={e => { e.preventDefault(); close() }}
    onClick={e => { if (e.target === e.currentTarget) close() }}
  >
    {open && <div className="fresh-dialog-body">
      <header className="fresh-dialog-head">
        <h2 id={titleId}>Start fresh</h2>
        <button type="button" className="icon-button fresh-dialog-x" aria-label="Close" onClick={close}><Icon name="close" size={16} /></button>
      </header>
      <ul className="fresh-points">
        <li>The God starts a new conversation and no longer knows what was said before. If it is answering right now, that answer is ended and ignored.</li>
        <li>Older messages are not deleted. One click above the line shows them, and search still finds them.</li>
        <li>Quests, the God’s folder, routines, Leaders and settings stay. Quests go on.</li>
        {!!project?.members?.length && <li>This counts for everybody in this chat.</li>}
      </ul>
      {openCount > 0 && <div className="fresh-choice boxed">
        <p>{openCount === 1
          ? "1 open message is not dealt with yet. It goes to the fresh God."
          : `${openCount} open messages are not dealt with yet. They go to the fresh God.`}</p>
        <label className="check">
          <input type="checkbox" checked={!!selected} onChange={e => setSelected(e.target.checked ? new Set(ids) : undefined)} />
          <span>{selected && drop.length < openCount ? `Drop ${drop.length} and keep ${openCount - drop.length} new` : "Drop them instead"}</span>
        </label>
      </div>}
      {tooMany && <p role="alert">Too many messages to drop at once. Uncheck the box to keep them.</p>}
      {showMemory && <div className="fresh-choice boxed">
        <label className="check">
          <input type="checkbox" checked={forget} onChange={e => setForget(e.target.checked)} />
          <span>Also forget what it remembers ({factCount} {factCount === 1 ? "fact" : "facts"})</span>
        </label>
        <small className="fresh-hint">You can undo this afterwards.</small>
      </div>}
      <div className="orders fresh-dialog-actions">
        <Button kind="quiet" feelKind={false} type="button" className="quiet" data-fresh-focus="" onClick={close}>Cancel</Button>
        <Button kind="main" type="button" className="go" disabled={tooMany} onClick={confirm}>Start fresh</Button>
      </div>
    </div>}
  </dialog>
}

/** Head controls for the chat of a God: desktop shows Start fresh + settings; phone folds both into one menu button. */
export function FreshHeadActions({
  project,
  guest,
  archived,
  openNotes,
}: {
  project?: Project
  guest: boolean
  archived: boolean
  openNotes: readonly Message[]
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [dialogOpen, setDialogOpen] = useState(false)
  const menuWrapRef = useRef<HTMLDivElement>(null)
  const menuBtnRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuExitedRef = useRef(false)
  const menuId = useId()

  const captureMenuExit = useCallback(() => {
    const el = menuRef.current
    if (!el || !el.isConnected || menuExitedRef.current) return
    menuExitedRef.current = true
    controlMotion(el, "exit", "menu")
  }, [])

  const closeMenu = useCallback((restoreFocus = false) => {
    captureMenuExit()
    setMenuOpen(false)
    if (restoreFocus && menuBtnRef.current?.isConnected) {
      menuBtnRef.current.focus({ preventScroll: true })
    }
  }, [captureMenuExit])

  const owner = useOwner()
  const canFresh = owner && !guest && !archived && !!project
  const settingsTo = `w/${project!.id}/setup`
  const settingsAria = "Settings of the workspace"
  const settingsTitle = "Workspace settings"
  const settingsMenuLabel = "Workspace settings"

  useLayoutEffect(() => {
    if (!menuOpen) return
    const el = menuRef.current
    if (!el) return
    menuExitedRef.current = false
    cancelControlMotion(el)
    const stop = controlMotion(el, "enter", "menu")
    return () => {
      captureMenuExit()
      stop()
    }
  }, [menuOpen, captureMenuExit])

  useEffect(() => {
    if (!menuOpen) return
    const raf = requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true })
    })
    const onPointerDown = (e: PointerEvent) => {
      if (!menuWrapRef.current?.contains(e.target as Node)) closeMenu(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        closeMenu(true)
      }
    }
    document.addEventListener("pointerdown", onPointerDown, true)
    addEventListener("keydown", onKeyDown, true)
    return () => {
      cancelAnimationFrame(raf)
      document.removeEventListener("pointerdown", onPointerDown, true)
      removeEventListener("keydown", onKeyDown, true)
    }
  }, [menuOpen, closeMenu])

  const onMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const items = [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])]
    if (!items.length) return
    const idx = items.indexOf(document.activeElement as HTMLElement)
    if (e.key === "ArrowDown") {
      e.preventDefault()
      items[(idx + 1) % items.length]!.focus()
    } else if (e.key === "ArrowUp") {
      e.preventDefault()
      items[(idx - 1 + items.length) % items.length]!.focus()
    } else if (e.key === "Home") {
      e.preventDefault()
      items[0]!.focus()
    } else if (e.key === "End") {
      e.preventDefault()
      items[items.length - 1]!.focus()
    } else if (e.key === "Tab") {
      closeMenu(false)
    }
  }

  if (!canFresh) {
    return !guest
      ? <button type="button" className="icon-button" aria-label={settingsAria} title={settingsTitle} onClick={() => go(settingsTo)}><Icon name="tune" /></button>
      : null
  }

  const currentFreshId = project?.fresh?.at(-1)?.id ?? ""
  const factCount = project?.memory?.length ?? 0

  return <>
    <div className="fresh-desktop-actions">
      <Button feelKind={false} type="button" className="quiet fresh-head-btn" onClick={() => setDialogOpen(true)}>Start fresh</Button>
      <button type="button" className="icon-button" aria-label={settingsAria} title={settingsTitle} onClick={() => go(settingsTo)}><Icon name="tune" /></button>
    </div>
    <div ref={menuWrapRef} className="fresh-phone-menu">
      <button
        ref={menuBtnRef}
        type="button"
        className="icon-button fresh-menu-btn"
        aria-label={"Workspace options"}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-controls={menuOpen ? menuId : undefined}
        onClick={() => (menuOpen ? closeMenu(false) : setMenuOpen(true))}
      >
        <Icon name="more" />
      </button>
      {menuOpen && <div ref={menuRef} id={menuId} className="fresh-menu" role="menu" onKeyDown={onMenuKeyDown}>
        <button type="button" role="menuitem" onClick={() => { closeMenu(false); setDialogOpen(true) }}>
          <Icon name="fresh" size={16} />Start fresh
        </button>
        <button type="button" role="menuitem" onClick={() => { closeMenu(false); go(settingsTo) }}>
          <Icon name="tune" size={16} />{settingsMenuLabel}
        </button>
      </div>}
    </div>
    <FreshDialog
      open={dialogOpen}
      onClose={() => setDialogOpen(false)}
      project={project}
     
      openNotes={openNotes}
      factCount={factCount}
      currentFreshId={currentFreshId}
    />
  </>
}

/** The "Fresh start" divider line in the stream. Guests see only the line and its time. */
export function FreshLine({ line, routine, guest }: { line: Fresh; routine?: Routine; guest: boolean }) {
  const owner = useOwner()
  const canUndo = owner && !guest && routine?.state === "done" && !!routine.undo?.length
  const undone = !guest && routine?.state === "undone"
  const kept = !guest && line.kept && line.kept > 0 ? line.kept : 0
  const showMeta = canUndo || undone || kept > 0
  return <div className="fresh-line" data-fresh-id={line.id}>
    <div className="fresh-rule">
      <span className="fresh-label">Fresh start</span>
      <time>{freshTime(line.at)}</time>
    </div>
    {showMeta && <div className="fresh-meta">
      {kept > 0 && <small>{kept === 1 ? "1 open message kept" : `${kept} open messages kept`}</small>}
      {canUndo && <>
        <small>{routine!.changes?.[0] ?? "Memory cleared"}</small>
        <Button feelKind={false} type="button" className="quiet fresh-undo" onClick={() => order("routine.undo", { id: routine!.id })}>Undo</Button>
      </>}
      {undone && <small>Memory restored</small>}
    </div>}
  </div>
}
