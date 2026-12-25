/** Start fresh controls: head actions (with phone menu), confirmation dialog, divider line with Undo, and settings section. */
import { useEffect, useId, useRef, useState } from "react"
import type { Fresh, Message, Project, Room, Routine } from "../types.ts"
import { holds, order, useOwner } from "./live.ts"
import { clock, day, go, Icon, short } from "./ui.tsx"

/** Formats the time shown on a Fresh start line: always includes the clock time. */
export function freshTime(at: number): string {
  return day(at) === "Today" ? clock(at) : `${short(at)}, ${clock(at)}`
}

/** Confirmation dialog for starting fresh, using native <dialog> and holding back page reloads while open. */
export function FreshDialog({
  open,
  onClose,
  project,
  room,
  openNotes,
  factCount,
  currentFreshId,
}: {
  open: boolean
  onClose: () => void
  project?: Project
  room?: Room
  openNotes: readonly Message[]
  factCount: number
  currentFreshId: string
}) {
  const titleId = useId()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const priorFocus = useRef<HTMLElement | null>(null)
  const [dropOpen, setDropOpen] = useState(false)
  const [forget, setForget] = useState(false)

  const close = () => {
    const d = dialogRef.current
    if (d?.open) d.close()
    onClose()
    priorFocus.current?.focus()
  }

  useEffect(() => {
    if (!open) return
    const hold = () => true
    holds.add(hold)
    return () => { holds.delete(hold) }
  }, [open])

  useEffect(() => {
    if (!open) {
      const d = dialogRef.current
      if (d?.open) d.close()
      return
    }
    priorFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setDropOpen(false)
    setForget(false)
    const d = dialogRef.current
    if (d && !d.open) d.showModal()
    const raf = requestAnimationFrame(() => {
      const target = d?.querySelector<HTMLElement>("[data-fresh-focus]") ?? d?.querySelector<HTMLElement>("button:not(:disabled)")
      ;(target ?? d)?.focus()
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
    }
  }, [open])

  const inRoom = !!room
  const openCount = openNotes.length
  const showMemory = !inRoom && factCount > 0

  const confirm = () => {
    const sent = order("fresh", {
      ...(room ? { room: room.id } : { project: project!.id }),
      after: currentFreshId,
      ...(dropOpen && openCount > 0 ? { drop: openNotes.map(m => m.id) } : {}),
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
        {inRoom && <li>Only the God’s conversation in this room starts fresh. Your own workspace stays as it is.</li>}
      </ul>
      {openCount > 0 && <div className="fresh-choice boxed">
        <p>{openCount === 1
          ? "1 open message is not dealt with yet. It goes to the fresh God."
          : `${openCount} open messages are not dealt with yet. They go to the fresh God.`}</p>
        <label className="check">
          <input type="checkbox" checked={dropOpen} onChange={e => setDropOpen(e.target.checked)} />
          <span>Drop them instead</span>
        </label>
      </div>}
      {showMemory && <div className="fresh-choice boxed">
        <label className="check">
          <input type="checkbox" checked={forget} onChange={e => setForget(e.target.checked)} />
          <span>Also forget what it remembers ({factCount} {factCount === 1 ? "fact" : "facts"})</span>
        </label>
        <small className="fresh-hint">You can undo this afterwards.</small>
      </div>}
      <div className="orders fresh-dialog-actions">
        <button type="button" className="quiet" data-fresh-focus="" onClick={close}>Cancel</button>
        <button type="button" className="go" onClick={confirm}>Start fresh</button>
      </div>
    </div>}
  </dialog>
}

/** Head controls for God and Room screens: desktop shows Start fresh + settings; phone folds both into one menu button. */
export function FreshHeadActions({
  project,
  room,
  guest,
  archived,
  openNotes,
}: {
  project?: Project
  room?: Room
  guest: boolean
  archived: boolean
  openNotes: readonly Message[]
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [dialogOpen, setDialogOpen] = useState(false)
  const menuWrapRef = useRef<HTMLDivElement>(null)
  const menuBtnRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuId = useId()

  const owner = useOwner()
  const canFresh = owner && !guest && !archived && !!(room || project)
  const settingsTo = `${room ? "r" : "w"}/${room?.id ?? project!.id}/setup`
  const settingsAria = room ? "Settings of the room" : "Settings of the workspace"
  const settingsTitle = room ? "Room" : "Workspace settings"
  const settingsMenuLabel = room ? "Room settings" : "Workspace settings"

  useEffect(() => {
    if (!menuOpen) return
    const raf = requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
    })
    const onPointerDown = (e: PointerEvent) => {
      if (!menuWrapRef.current?.contains(e.target as Node)) setMenuOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        setMenuOpen(false)
        menuBtnRef.current?.focus()
      }
    }
    document.addEventListener("pointerdown", onPointerDown, true)
    addEventListener("keydown", onKeyDown, true)
    return () => {
      cancelAnimationFrame(raf)
      document.removeEventListener("pointerdown", onPointerDown, true)
      removeEventListener("keydown", onKeyDown, true)
    }
  }, [menuOpen])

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
      setMenuOpen(false)
    }
  }

  if (!canFresh) {
    return (room || !guest)
      ? <button type="button" className="icon-button" aria-label={settingsAria} title={settingsTitle} onClick={() => go(settingsTo)}><Icon name="tune" /></button>
      : null
  }

  const currentFreshId = (room ? room.fresh : project?.fresh)?.at(-1)?.id ?? ""
  const factCount = room ? 0 : (project?.memory?.length ?? 0)

  return <>
    <div className="fresh-desktop-actions">
      <button type="button" className="quiet fresh-head-btn" onClick={() => setDialogOpen(true)}>Start fresh</button>
      <button type="button" className="icon-button" aria-label={settingsAria} title={settingsTitle} onClick={() => go(settingsTo)}><Icon name="tune" /></button>
    </div>
    <div ref={menuWrapRef} className="fresh-phone-menu">
      <button
        ref={menuBtnRef}
        type="button"
        className="icon-button fresh-menu-btn"
        aria-label={room ? "Room options" : "Workspace options"}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-controls={menuOpen ? menuId : undefined}
        onClick={() => setMenuOpen(o => !o)}
      >
        <Icon name="more" />
      </button>
      {menuOpen && <div ref={menuRef} id={menuId} className="fresh-menu" role="menu" onKeyDown={onMenuKeyDown}>
        <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); setDialogOpen(true) }}>
          <Icon name="fresh" size={16} />Start fresh
        </button>
        <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); go(settingsTo) }}>
          <Icon name="tune" size={16} />{settingsMenuLabel}
        </button>
      </div>}
    </div>
    <FreshDialog
      open={dialogOpen}
      onClose={() => setDialogOpen(false)}
      project={project}
      room={room}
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
        <button type="button" className="quiet fresh-undo" onClick={() => order("routine.undo", { id: routine!.id })}>Undo</button>
      </>}
      {undone && <small>Memory restored</small>}
    </div>}
  </div>
}

/** Small "Start fresh" section inside Workspace settings (owner only, hidden when archived). */
export function FreshSection({ project, openNotes }: { project: Project; openNotes: readonly Message[] }) {
  const [open, setOpen] = useState(false)
  if (project.archived) return null
  return <section className="fresh-section">
    <h2>Start fresh</h2>
    <p className="dim">Begin a new conversation with the God of this workspace. Older messages stay stored, and quests go on.</p>
    <button type="button" onClick={() => setOpen(true)}>Start fresh</button>
    <FreshDialog
      open={open}
      onClose={() => setOpen(false)}
      project={project}
      openNotes={openNotes}
      factCount={project.memory?.length ?? 0}
      currentFreshId={project.fresh?.at(-1)?.id ?? ""}
    />
  </section>
}
