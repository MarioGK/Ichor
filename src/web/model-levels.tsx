/** Thinking-level column for the model picker. */
import { ProviderLogo } from "./brand/provider-logo.tsx"
import { Button } from "./game/kit.tsx"
import type { KeyboardEvent } from "react"
import { levelWords } from "../model-words.ts"
import type { Tier } from "../types.ts"
import type { CatalogModel } from "./models.tsx"

export type LevelColumnProps = {
  model: CatalogModel
  provider?: string
  level?: string
  tier?: Tier
  limitText?: string
  useLabel?: string
  onUse?: () => void
  onPick: (level: string) => void
  onBack: () => void
}

export function LevelColumn({
  model,
  provider,
  level,
  tier,
  limitText,
  useLabel,
  onUse,
  onPick,
  onBack,
}: LevelColumnProps) {
  const levels = model.levels
  const chosen = level ?? model.level
  const hasSelected = chosen !== undefined && levels.includes(chosen)

  const onGroupKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.altKey || e.metaKey) return
    if (e.key === "Escape") return

    if (e.key === "ArrowLeft") {
      e.preventDefault()
      e.stopPropagation()
      onBack()
      return
    }

    const btns = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button[role='radio']")]
    if (!btns.length) return

    const targetBtn = typeof Element !== "undefined" && e.target instanceof Element
      ? e.target.closest<HTMLButtonElement>("button[role='radio']")
      : null
    const activeEl = typeof document !== "undefined" ? document.activeElement : null
    const curBtn = targetBtn && btns.includes(targetBtn)
      ? targetBtn
      : activeEl && btns.includes(activeEl as HTMLButtonElement)
        ? (activeEl as HTMLButtonElement)
        : null
    const idx = curBtn ? btns.indexOf(curBtn) : -1

    if (e.key === "ArrowDown") {
      e.preventDefault()
      e.stopPropagation()
      const nextIdx = idx >= 0 ? (idx + 1) % btns.length : 0
      btns[nextIdx]?.focus()
      return
    }
    if (e.key === "ArrowUp") {
      e.preventDefault()
      e.stopPropagation()
      const nextIdx = idx >= 0 ? (idx - 1 + btns.length) % btns.length : btns.length - 1
      btns[nextIdx]?.focus()
      return
    }
    if (e.key === "Home") {
      e.preventDefault()
      e.stopPropagation()
      btns[0]?.focus()
      return
    }
    if (e.key === "End") {
      e.preventDefault()
      e.stopPropagation()
      btns[btns.length - 1]?.focus()
      return
    }
    if (e.key === "Enter" || e.key === " ") {
      const lv = idx >= 0 ? levels[idx] : curBtn?.dataset.level
      if (lv !== undefined) {
        e.preventDefault()
        e.stopPropagation()
        onPick(lv)
      }
      return
    }
    if (e.key.length === 1 && /\p{L}/u.test(e.key)) {
      const ch = e.key.toLowerCase()
      const start = idx >= 0 ? idx : -1
      for (let step = 1; step <= levels.length; step++) {
        const cand = (start + step) % levels.length
        const lv = levels[cand]
        if (lv !== undefined && levelWords(lv).trim().toLowerCase().startsWith(ch)) {
          e.preventDefault()
          e.stopPropagation()
          btns[cand]?.focus()
          return
        }
      }
    }
  }

  return <div className="mp-levels" data-tier={tier}>
    <div className="mp-levels-head">
      <b><ProviderLogo name={model.maker} />{model.name}{provider && ` ${provider}`}</b>
      {levels.length > 0 && <small>How hard it thinks</small>}
    </div>
    {limitText && <p className="mp-limit">{limitText}. You can still choose it.</p>}
    {levels.length > 0 ? <div
      className="mp-level-btns"
      role="radiogroup"
      aria-label={`Thinking level for ${model.name}`}
      onKeyDown={onGroupKeyDown}
    >
      {levels.map((lv, idx) => {
        const selected = chosen === lv
        const isDefault = model.level === lv
        const tabIndex = selected || (!hasSelected && idx === 0) ? 0 : -1
        return <button
          key={lv}
          type="button"
          role="radio"
          className="mp-level-btn"
          data-level={lv}
          aria-checked={selected}
          data-default={isDefault || undefined}
          tabIndex={tabIndex}
          onClick={() => onPick(lv)}
        >
          <span>{levelWords(lv)}</span>
          {isDefault && <small>default</small>}
          {selected && <span className="mp-check" aria-hidden="true" />}
        </button>
      })}
    </div> : <p className="mp-levels-none">No levels for this model.</p>}
    {onUse && <Button kind="main" type="button" className="go mp-use-btn" onClick={onUse}>{useLabel ?? "Use"}</Button>}
  </div>
}
