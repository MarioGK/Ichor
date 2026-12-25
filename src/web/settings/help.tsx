/** Setting help trigger ("?"): opens the kit's Tip and keeps the help text in the DOM for aria-describedby. */
import { Tip } from "../game/kit.tsx"
import { settingById, type SettingId } from "./list.ts"

/** Stable DOM id for the screen-reader help text of a setting. */
export function helpId(id: SettingId): string {
  return `st-help-${id.replace(/[^a-zA-Z0-9_-]/g, "-")}`
}

export type HelpProps = {
  id: SettingId
  /** Optional display name override (defaults to the setting's name in list.ts). */
  name?: string
  /** Optional help text override (defaults to the setting's help in list.ts). */
  text?: string
  /** DOM id of the visually hidden description element referenced by the field's aria-describedby. */
  describedById?: string
  className?: string
}

/**
 * Small "?" beside a setting label (never inside `<label>`).
 * Uses the kit's Tip directly for hover, focus, tap, Escape and visualViewport clamping,
 * and keeps the help sentence in the DOM for screen readers via `aria-describedby`.
 */
export function Help({ id, name, text, describedById, className }: HelpProps) {
  const def = settingById[id]
  const label = name ?? def.name
  const helpText = text ?? def.help
  const descId = describedById ?? helpId(id)

  return (
    <span className={`st-help${className ? ` ${className}` : ""}`}>
      <Tip
        text={helpText}
        title={label}
        triggerLabel={`What is ${label}?`}
        trigger={<span className="st-help-q" aria-hidden="true">?</span>}
      />
      <span id={descId} className="gk-sr">{helpText}</span>
    </span>
  )
}
