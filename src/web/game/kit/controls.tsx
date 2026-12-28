/**
 * Core layout and control primitives: Plate, Tag, FirstMark, Meter, Tabs, and Field.
 */
import {
  cloneElement,
  isValidElement,
  useId,
  useRef,
  type ComponentPropsWithoutRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react"
import { resolveTabPanel, switchFeedback, useLocalViewMotion } from "../local-view-motion.ts"
import type { Tone } from "../types.ts"
import { TipView } from "./overlay.tsx"
import { Glyph } from "./sigil-frame.tsx"

export type PlateProps = {
  tone?: Tone
  cut?: "sm" | "md" | "lg"
  pad?: "sm" | "md" | "lg"
  flush?: boolean
  interactive?: boolean
  selected?: boolean
  as?: "div" | "section" | "article" | "aside" | "header"
  children: ReactNode
} & Omit<ComponentPropsWithoutRef<"div">, "children">

export function PlateView({
  tone = "calm",
  cut = "md",
  pad = "md",
  flush,
  interactive,
  selected,
  as: TagEl = "div",
  className,
  children,
  ...rest
}: PlateProps) {
  return (
    <TagEl
      {...rest}
      className={`gk-plate${className ? ` ${className}` : ""}`}
      data-tone={tone}
      data-cut={cut}
      data-pad={pad}
      data-flush={flush || undefined}
      data-interactive={interactive || undefined}
      data-selected={selected || undefined}
    >
      <span className="gk-plate-tick" aria-hidden="true" />
      {children}
    </TagEl>
  )
}

export type TagProps = {
  tone?: Tone
  size?: "sm" | "md"
  pulse?: boolean
  shape?: "dot" | "check" | "bolt" | "repair" | "none"
  tip?: string
  children: ReactNode
  className?: string
}

export function TagView({ tone = "calm", size = "sm", pulse, shape = "dot", tip, children, className }: TagProps) {
  const el = (
    <span className={`gk-tag${className ? ` ${className}` : ""}`} data-tone={tone} data-size={size} data-pulse={pulse || undefined}>
      {shape === "dot" && <span className="gk-tag-dot" aria-hidden="true" />}
      {shape === "check" && <Glyph name="check" size={12} />}
      {shape === "bolt" && <Glyph name="bolt" size={12} />}
      {shape === "repair" && <Glyph name="repair" size={12} />}
      <span className="gk-tag-text">{children}</span>
    </span>
  )
  return tip ? <TipView text={tip} tone={tone}>{el}</TipView> : el
}

/** Small engraved "First" sign with a single-colour icon for the sole marked quest. */
export function FirstMark({ className }: { className?: string }) {
  return (
    <span className={`gk-first-mark${className ? ` ${className}` : ""}`} data-first-mark="">
      <Glyph name="first" size={12} />
      <span>First</span>
    </span>
  )
}

export type ProgressParts = {
  done: number
  active?: number
  repair?: number
  total: number
}

export type MeterProps = {
  value: number
  parts?: ProgressParts
  tone?: Tone
  label?: string
  ariaLabel?: string
  showPercent?: boolean
  size?: "sm" | "md"
  className?: string
}

export function MeterView({ value, parts, tone = "run", label, ariaLabel, showPercent, size = "md", className }: MeterProps) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0))
  const pct = Math.round(clamped * 100)
  const useSegments = parts && parts.total > 0 && parts.total <= 12

  return (
    <div
      className={`gk-meter${className ? ` ${className}` : ""}`}
      data-tone={tone}
      data-size={size}
      data-way=""
      role="progressbar"
      aria-label={ariaLabel ?? label ?? "Progress"}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct}
    >
      {(label || showPercent) && (
        <div className="gk-meter-head">
          <span>{label ?? ""}</span>
          {showPercent && (
            <span className="gk-meter-pct">
              {parts && parts.total > 0 ? `${parts.done}/${parts.total} · ` : ""}
              {pct}%
            </span>
          )}
        </div>
      )}
      {useSegments ? (
        <div className="gk-meter-segs">
          {Array.from({ length: parts.total }, (_, i) => {
            const done = parts.done
            const repair = parts.repair ?? 0
            const active = parts.active ?? 0
            const s = i < done ? "done" : i < done + repair ? "repair" : i < done + repair + active ? "active" : "next"
            return <span key={i} className="gk-meter-seg" data-s={s} />
          })}
        </div>
      ) : (
        <div className="gk-meter-track">
          {parts && parts.total > 0 && (parts.active ?? 0) > 0 && (
            <span
              className="gk-meter-active"
              style={{ transform: `scaleX(${Math.min(1, (parts.done + (parts.active ?? 0) + (parts.repair ?? 0)) / parts.total)})` }}
            />
          )}
          {parts && parts.total > 0 && (parts.repair ?? 0) > 0 && (
            <span
              className="gk-meter-repair"
              style={{ transform: `scaleX(${Math.min(1, (parts.done + (parts.repair ?? 0)) / parts.total)})` }}
            />
          )}
          <span className="gk-meter-fill" style={{ transform: `scaleX(${clamped})` }} />
        </div>
      )}
    </div>
  )
}

export type TabItem = {
  id: string
  label: string
  count?: number
  tone?: Tone
  icon?: ReactNode
  tip?: string
  disabled?: boolean
}

export type TabsProps = {
  items: readonly TabItem[]
  value: string
  onChange: (id: string) => void
  label: string
  className?: string
  panelId?: string
  panelRef?: RefObject<HTMLElement | null>
  motionScope?: string
}

export function TabsView({ items, value, onChange, label, className, panelId, panelRef, motionScope }: TabsProps) {
  const uid = useId()
  const tablistRef = useRef<HTMLDivElement>(null)
  const btnRefs = useRef<(HTMLButtonElement | null)[]>([])
  const scopeSlug = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "group"
  const scope = motionScope ?? `tabs:${scopeSlug}:${uid}`

  useLocalViewMotion({
    scope,
    key: value,
    order: items.map(it => it.id),
    selected: () => {
      const idx = items.findIndex(it => it.id === value)
      return idx >= 0 ? (btnRefs.current[idx] ?? null) : null
    },
    content: () => {
      const idx = items.findIndex(it => it.id === value)
      const selectedBtn = idx >= 0 ? (btnRefs.current[idx] ?? null) : null
      const doc = tablistRef.current?.ownerDocument
      const explicit = panelRef?.current ?? (panelId && doc ? doc.getElementById(panelId) : null)
      return resolveTabPanel(tablistRef.current, selectedBtn, explicit)
    },
  })

  const select = (id: string) => {
    if (id === value) return
    switchFeedback()
    onChange(id)
  }

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const enabled = items.map((it, i) => ({ it, i })).filter(x => !x.it.disabled)
    if (!enabled.length) return
    const curPos = enabled.findIndex(x => x.it.id === value)
    let nextPos = curPos
    if (e.key === "ArrowRight") nextPos = (curPos + 1) % enabled.length
    else if (e.key === "ArrowLeft") nextPos = (curPos - 1 + enabled.length) % enabled.length
    else if (e.key === "Home") nextPos = 0
    else if (e.key === "End") nextPos = enabled.length - 1
    else return
    e.preventDefault()
    const target = enabled[nextPos]!
    const btn = btnRefs.current[target.i]
    btn?.focus()
    select(target.it.id)
  }

  return (
    <div ref={tablistRef} className={`gk-tabs${className ? ` ${className}` : ""}`} role="tablist" aria-label={label} onKeyDown={onKeyDown}>
      {items.map((it, i) => {
        const selected = it.id === value
        const btn = (
          <button
            key={it.id}
            ref={el => { btnRefs.current[i] = el }}
            type="button"
            role="tab"
            className="gk-tab"
            aria-selected={selected}
            aria-controls={panelId}
            tabIndex={selected ? 0 : -1}
            disabled={it.disabled}
            data-tone={it.tone ?? "run"}
            onClick={() => select(it.id)}
          >
            {it.icon}
            <span>{it.label}</span>
            {it.count !== undefined && it.count > 0 && (
              <span className="gk-tab-count" data-tone={it.tone ?? "calm"}>{it.count}</span>
            )}
          </button>
        )
        return it.tip ? <TipView key={it.id} text={it.tip} tone={it.tone}>{btn}</TipView> : btn
      })}
    </div>
  )
}

export type FieldProps = {
  label: string
  hint?: string
  error?: string
  children: ReactNode
  className?: string
}

export function FieldView({ label, hint, error, children, className }: FieldProps) {
  const uid = useId()
  if (!isValidElement<{ id?: string; "aria-describedby"?: string; "aria-invalid"?: boolean }>(children)) {
    throw new Error("Field needs one input, select or textarea")
  }
  const id = children.props.id || uid
  const message = error || hint
  const messageId = uid + "-message"
  const description = [children.props["aria-describedby"], message && messageId].filter(Boolean).join(" ")
  return (
    <div className={`gk-field${className ? ` ${className}` : ""}`}>
      <label htmlFor={id}>{label}</label>
      {cloneElement(children, {
        id,
        "aria-describedby": description || undefined,
        "aria-invalid": error ? true : children.props["aria-invalid"],
      })}
      {message && <span key={error ? "error" : "hint"} id={messageId} role={error ? "alert" : undefined}>{message}</span>}
    </div>
  )
}
