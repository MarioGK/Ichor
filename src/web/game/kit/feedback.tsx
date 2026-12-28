/**
 * Empty state, Skeleton placeholder, toast state store, and keyboard-navigable List.
 */
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react"
import { feel } from "../../effects/feel.ts"
import { reducedMotion } from "../../effects/prefs.ts"
import type { EmptySceneName } from "../sigil/world.ts"
import type { Tone } from "../types.ts"
import { PlateView } from "./controls.tsx"
import { SigilFrameView } from "./sigil-frame.tsx"

export function EmptyView({
  title,
  text,
  tone = "calm",
  icon,
  scene = "no-quests",
  action,
  className,
}: {
  title: string
  text?: string
  tone?: Tone
  icon?: ReactNode
  scene?: EmptySceneName | "quests" | "heroes" | "trophies"
  action?: ReactNode
  className?: string
}) {
  return (
    <div className={`gk-empty${className ? ` ${className}` : ""}`} data-tone={tone}>
      {icon ?? <SigilFrameView kind="empty" emptyKind={scene} tone={tone} size={64} />}
      <div className="gk-empty-body">
        <div className="gk-empty-head">{title}</div>
        {text && <p className="gk-empty-text">{text}</p>}
        {action}
      </div>
    </div>
  )
}

export function SkeletonView({ lines = 3, className }: { lines?: number; className?: string }) {
  return (
    <PlateView tone="calm" cut="sm" className={className} aria-hidden="true">
      <div className="gk-skel-stack">
        <span className="gk-skel" style={{ width: "56%", height: 18 }} />
        {Array.from({ length: Math.max(1, lines - 1) }, (_, i) => (
          <span key={i} className="gk-skel" style={{ width: i === lines - 2 ? "72%" : "100%", height: 13 }} />
        ))}
      </div>
    </PlateView>
  )
}

export type ToastItem = {
  id: string
  text: string
  tone?: Tone
  action?: { label: string; onClick: () => void }
}

const toastListeners = new Set<() => void>()
let toastList: ToastItem[] = []
let toastSeq = 1
const toastTimers = new Map<string, ReturnType<typeof setTimeout>>()

function emitToasts() {
  for (const f of toastListeners) f()
}

export function subscribeToasts(fn: () => void) {
  toastListeners.add(fn)
  return () => { toastListeners.delete(fn) }
}

export function getToasts(): ToastItem[] {
  return toastList
}

export function pushToast(text: string, opts?: { tone?: Tone; ms?: number; action?: ToastItem["action"] }): string {
  const id = `t${toastSeq++}`
  const item: ToastItem = { id, text, tone: opts?.tone ?? "calm", action: opts?.action }
  toastList = [...toastList.slice(-2), item]
  emitToasts()
  const ms = opts?.ms ?? 3800
  if (ms > 0) {
    toastTimers.set(id, setTimeout(() => dismissToast(id), ms))
  }
  return id
}

export function dismissToast(id: string) {
  const timer = toastTimers.get(id)
  if (timer !== undefined) {
    clearTimeout(timer)
    toastTimers.delete(id)
  }
  if (!toastList.some(t => t.id === id)) return
  toastList = toastList.filter(t => t.id !== id)
  emitToasts()
}

export type ListProps<T> = {
  items: readonly T[]
  keyOf: (item: T) => string
  renderItem: (item: T, opts: { active: boolean; selected: boolean; index: number }) => ReactNode
  onSelect?: (item: T) => void
  selectedKey?: string
  label: string
  empty?: ReactNode
  dense?: boolean
  className?: string
}

export function ListView<T>({
  items,
  keyOf,
  renderItem,
  onSelect,
  selectedKey,
  label,
  empty,
  dense,
  className,
}: ListProps<T>) {
  const [activeIndex, setActiveIndex] = useState(0)
  const itemRefs = useRef<(HTMLDivElement | null)[]>([])

  useEffect(() => {
    if (activeIndex >= items.length && items.length > 0) setActiveIndex(items.length - 1)
  }, [items.length, activeIndex])

  useEffect(() => {
    if (!selectedKey) return
    const idx = items.findIndex(it => keyOf(it) === selectedKey)
    if (idx >= 0) setActiveIndex(idx)
  }, [selectedKey, items, keyOf])

  if (!items.length) return <>{empty ?? null}</>

  const move = (next: number) => {
    const clamped = Math.max(0, Math.min(items.length - 1, next))
    setActiveIndex(clamped)
    const node = itemRefs.current[clamped]
    if (node) {
      node.focus()
      node.scrollIntoView({ block: "nearest", behavior: reducedMotion() ? "auto" : "smooth" })
    }
    feel("switch", { silent: true })
  }

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = e.target as Element | null
    if (target?.closest("input, textarea, select")) return
    if (e.key === "ArrowDown" || e.key === "j") {
      e.preventDefault()
      move(activeIndex + 1)
    } else if (e.key === "ArrowUp" || e.key === "k") {
      e.preventDefault()
      move(activeIndex - 1)
    } else if (e.key === "Home") {
      e.preventDefault()
      move(0)
    } else if (e.key === "End") {
      e.preventDefault()
      move(items.length - 1)
    } else if ((e.key === "Enter" || e.key === " ") && target === itemRefs.current[activeIndex]) {
      e.preventDefault()
      const it = items[activeIndex]
      if (it && onSelect) {
        feel("open", { el: itemRefs.current[activeIndex] })
        onSelect(it)
      }
    }
  }

  return (
    <div
      className={`gk-list${className ? ` ${className}` : ""}`}
      role="listbox"
      aria-label={label}
      data-dense={dense || undefined}
      onKeyDown={onKeyDown}
    >
      {items.map((item, index) => {
        const k = keyOf(item)
        const selected = selectedKey === k
        const active = index === activeIndex
        return (
          <div
            key={k}
            ref={el => { itemRefs.current[index] = el }}
            role="option"
            aria-selected={selected}
            tabIndex={active ? 0 : -1}
            className="gk-list-item"
            onFocus={() => setActiveIndex(index)}
            onClick={e => {
              setActiveIndex(index)
              if (onSelect && !(e.target as Element)?.closest("button, a")) {
                feel("open", { el: e.currentTarget })
                onSelect(item)
              }
            }}
          >
            {renderItem(item, { active, selected, index })}
          </div>
        )
      })}
    </div>
  )
}
