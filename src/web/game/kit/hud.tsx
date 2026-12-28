/**
 * Flat HUD section components: Now, Left, Done, and Stats.
 */
import { useId, useState } from "react"
import { feel } from "../../effects/feel.ts"
import type { Doing, Line, Stat } from "../types.ts"
import { formatMs, formatSince, useClock, type EtaWithMid } from "./clock.tsx"
import { TipView } from "./overlay.tsx"
import { Glyph, SigilFrameView, type GlyphName } from "./sigil-frame.tsx"

export type NowProps = {
  items: readonly Doing[]
  label?: string
  /** Optional total count when `items` is a truncated preview slice. */
  count?: number
  now?: number
  onSelect?: (doing: Doing) => void
  className?: string
}

function roleLabel(kind: Doing["kind"]): string {
  switch (kind) {
    case "judge":
      return "Angel"
    case "ichor":
      return "Ichor"
    case "leader":
      return "Leader"
    case "builder":
      return "Builder"
    case "checker":
      return "Checker"
  }
}

/** Flat engraved rows on the ground showing who is at work, with live being portraits and elapsed time. */
export function Now({ items, label = "Now", count, now: overrideNow, onSelect, className }: NowProps) {
  const now = useClock(overrideNow)
  if (!items.length) return null
  const total = count ?? items.length

  return (
    <section className={`gk-now${className ? ` ${className}` : ""}`} aria-label={label}>
      <div className="gk-section-head">
        <span>{label}</span>
        <span className="gk-num">{total === 1 ? "1 agent" : `${total} agents`}</span>
      </div>
      <div className="gk-now-list">
        {items.map(d => {
          const role = roleLabel(d.kind)
          const showRole =
            d.who.trim().toLowerCase() !== role.toLowerCase() &&
            d.who.trim().toLowerCase() !== d.kind.toLowerCase()
          const tip = [d.model && `Model: ${d.model}`, d.server && `Server: ${d.server}`].filter(Boolean).join(" · ")
          const body = (
            <>
              <SigilFrameView
                sigil={d.sigil}
                wearer={d.wearer}
                level={d.level}
                being={d.sigil !== undefined ? Math.max(1, d.sigil) : d.who}
                kind={d.kind}
                beingState={d.kind === "judge" ? "fighting" : "working"}
                tone="run"
                size={34}
                active
              />
              <div className="gk-now-body">
                <div className="gk-now-who">
                  <span className="gk-now-who-name">{d.who}</span>
                  {showRole && <span className="gk-now-kind">{role}</span>}
                </div>
                <div className="gk-now-does">{d.does}</div>
              </div>
              <span className="gk-now-time">
                <span className="gk-live-pulse" aria-hidden="true" />
                <span>{formatSince(d.since, now)}</span>
              </span>
            </>
          )
          const row = onSelect ? (
            <button
              key={d.key}
              type="button"
              className="gk-now-row"
              onClick={e => {
                feel("open", { el: e.currentTarget })
                onSelect(d)
              }}
            >
              {body}
            </button>
          ) : (
            <div key={d.key} className="gk-now-row">{body}</div>
          )
          return tip ? <TipView key={d.key} block text={tip} title={showRole ? `${d.who} (${role})` : d.who}>{row}</TipView> : row
        })}
      </div>
    </section>
  )
}

export type LeftProps = {
  items: readonly Line[]
  /** Kept for caller compatibility; ETA lives once in the head (Hud) so time is not repeated. */
  eta?: EtaWithMid
  why?: string
  max?: number
  label?: string
  onItem?: (line: Line) => void
  className?: string
}

/** Flat engraved checklist on the ground (at most 5 lines), with `why`. */
export function Left({ items, why, max = 5, label = "Left", onItem, className }: LeftProps) {
  if (!items.length && !why) return null
  const shown = items.slice(0, max)
  const extraCount = Math.max(0, items.length - shown.length)

  return (
    <section className={`gk-left${className ? ` ${className}` : ""}`} aria-label={label}>
      <div className="gk-section-head">
        <span>{label}</span>
        <span className="gk-num">{items.length} left</span>
      </div>
      {why && <p className="gk-left-why">{why}</p>}
      <div className="gk-lines">
        {shown.map(l => {
          const iconName: GlyphName =
            l.state === "done" ? "check" : l.state === "now" ? "now" : l.state === "repair" ? "repair" : "next"
          const content = (
            <>
              <span className={l.state === "done" && l.proof ? "gk-proof-check" : "gk-line-mark"} aria-hidden="true">
                <Glyph name={iconName} size={14} />
              </span>
              <span className="gk-line-text">{l.text}</span>
              <span className="gk-line-meta">
                {l.ms !== undefined && <span>{formatMs(l.ms)}</span>}
              </span>
            </>
          )
          const el = onItem ? (
            <button
              key={l.key}
              type="button"
              className="gk-line"
              data-state={l.state}
              onClick={e => {
                feel("tick", { el: e.currentTarget })
                onItem(l)
              }}
            >
              {content}
            </button>
          ) : (
            <div key={l.key} className="gk-line" data-state={l.state}>{content}</div>
          )
          return l.proof ? <TipView key={l.key} block text={l.proof} title="Proof">{el}</TipView> : el
        })}
        {extraCount > 0 && (
          <div className="gk-line" data-state="next">
            <span className="gk-line-mark" aria-hidden="true">+</span>
            <span className="gk-line-text gk-num">+{extraCount} more steps</span>
            <span className="gk-line-meta" />
          </div>
        )}
      </div>
    </section>
  )
}

export type DoneProps = {
  items: readonly Line[]
  label?: string
  defaultOpen?: boolean
  onItem?: (line: Line) => void
  className?: string
}

/** Folded single engraved line on the ground with tabular number; green check only on verified proof. */
export function Done({ items, label = "Done", defaultOpen = false, onItem, className }: DoneProps) {
  const [open, setOpen] = useState(defaultOpen)
  const panelId = useId()
  if (!items.length) return null

  return (
    <section className={className} aria-label={label}>
      <button
        type="button"
        className="gk-done-toggle"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={e => {
          const next = !open
          feel(next ? "open" : "close", { el: e.currentTarget })
          setOpen(next)
        }}
      >
        <span className="gk-done-left">
          <span className="gk-proof-check" aria-hidden="true">
            <Glyph name="check" size={13} />
          </span>
          <span>{label}</span>
          <span className="gk-tab-count">{items.length}</span>
        </span>
        <Glyph name="down" size={14} className="gk-done-chev" />
      </button>
      {open && (
        <div id={panelId} className="gk-lines">
          {items.map(l => {
            const content = (
              <>
                <span className={l.proof ? "gk-proof-check" : "gk-line-mark"} aria-hidden="true">
                  <Glyph name="check" size={13} />
                </span>
                <span className="gk-line-text">{l.text}</span>
                <span className="gk-line-meta">
                  {l.ms !== undefined && <span>{formatMs(l.ms)}</span>}
                </span>
              </>
            )
            const el = onItem ? (
              <button
                key={l.key}
                type="button"
                className="gk-line"
                data-state="done"
                onClick={e => {
                  feel("open", { el: e.currentTarget })
                  onItem(l)
                }}
              >
                {content}
              </button>
            ) : (
              <div key={l.key} className="gk-line" data-state="done">{content}</div>
            )
            return l.proof ? <TipView key={l.key} block text={l.proof} title="Proof">{el}</TipView> : el
          })}
        </div>
      )}
    </section>
  )
}

export type StatsProps = {
  items: readonly Stat[]
  onSelect?: (stat: Stat) => void
  dense?: boolean
  label?: string
  className?: string
}

/** Flat engraved developer stats ledger on the ground; small green check ONLY on passed proof/checks stats. */
export function Stats({ items, onSelect, dense, label = "Developer stats", className }: StatsProps) {
  if (!items.length) return null
  return (
    <div className={`gk-stats${className ? ` ${className}` : ""}`} data-dense={dense || undefined} role="group" aria-label={label}>
      {items.map(s => {
        const isPassedProof = s.tone === "done" && (s.key === "checks" || s.key === "tests" || s.key === "parts" || s.key === "streak")
        const inner = (
          <>
            <span className="gk-stat-name">{s.name}</span>
            <span className="gk-stat-val">
              {isPassedProof && (
                <span className="gk-proof-check" aria-hidden="true">
                  <Glyph name="check" size={12} />
                </span>
              )}
              <span>{s.value}</span>
            </span>
          </>
        )
        const cell = onSelect ? (
          <button
            type="button"
            className="gk-stat"
            data-tone={s.tone === "done" ? "calm" : (s.tone ?? "calm")}
            onClick={e => {
              feel("open", { el: e.currentTarget })
              onSelect(s)
            }}
          >
            {inner}
          </button>
        ) : (
          <div className="gk-stat" data-tone={s.tone === "done" ? "calm" : (s.tone ?? "calm")} tabIndex={0}>
            {inner}
          </div>
        )
        return (
          <TipView key={s.key} block={!dense} text={s.tip} title={s.name} tone={s.tone === "done" ? "calm" : s.tone}>
            {cell}
          </TipView>
        )
      })}
    </div>
  )
}
