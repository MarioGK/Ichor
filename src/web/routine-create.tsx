import { useId, useLayoutEffect, useRef } from "react"
import type { Project } from "../types.ts"
import { HabitForm } from "./habits.tsx"
import { holds } from "./live.ts"
import { Icon } from "./ui.tsx"
import css from "./routine-create.css" with { type: "text" }

export function RoutineCreateDialog({ open, close, project, projects, counts, connected }: {
  open: boolean
  close: () => void
  project?: string
  projects: readonly Project[]
  counts: ReadonlyMap<string, number>
  connected: boolean
}) {
  const titleId = useId()
  const ref = useRef<HTMLDialogElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)

  useLayoutEffect(() => {
    const dialog = ref.current
    if (!open || !dialog) return
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const viewport = window.visualViewport
    const resize = () => {
      if (!viewport) return
      dialog.style.setProperty("--routine-viewport-height", `${viewport.height}px`)
      dialog.style.setProperty("--routine-viewport-top", `${viewport.offsetTop}px`)
    }
    resize()
    dialog.showModal()
    closeRef.current?.focus({ preventScroll: true })
    viewport?.addEventListener("resize", resize)
    viewport?.addEventListener("scroll", resize)
    const hold = () => true
    holds.add(hold)
    return () => {
      holds.delete(hold)
      viewport?.removeEventListener("resize", resize)
      viewport?.removeEventListener("scroll", resize)
      if (dialog.open) dialog.close()
      if (trigger?.isConnected) trigger.focus({ preventScroll: true })
    }
  }, [open])

  return <dialog ref={ref} className="routine-create" aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); close() }}
    onClick={event => { if (event.target === event.currentTarget) close() }}>
    <style>{css}</style>
    <header className="gk-sheet-head">
      <h2 className="gk-sheet-title" id={titleId}>New routine</h2>
      <button className="gk-sheet-close" type="button" ref={closeRef} aria-label="Close new routine" onClick={close}>
        <Icon name="close" />
      </button>
    </header>
    <div className="gk-sheet-body">
      <HabitForm project={project} projects={projects} countsByProject={counts} connected={connected}
        onDone={close} />
    </div>
  </dialog>
}
