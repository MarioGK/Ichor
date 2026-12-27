import { useId, type KeyboardEvent } from "react"
import type { AnswerSuggestion } from "../../types.ts"
import { Button } from "./kit.tsx"

export function suggestedDraft(current: string, suggestion: AnswerSuggestion, singleLine = false): string {
  const { text } = suggestion
  if (current.includes(text)) return current
  const next = current ? current + (singleLine ? " " : "\n") + text : text
  return next.length <= 20_000 ? next : current
}

// Called only on the answer field. Shift can change the printed key, so match its physical code.
export function useSuggestionKey(e: KeyboardEvent, onUse: () => void, disabled: boolean): boolean {
  if (disabled || e.defaultPrevented || e.repeat || e.nativeEvent.isComposing || e.keyCode === 229 ||
    e.code !== "Period" || !e.shiftKey || e.ctrlKey === e.metaKey || e.altKey || e.getModifierState("AltGraph")) return false
  e.preventDefault()
  onUse()
  return true
}

export function AnswerSuggestionControl({ suggestion, disabled, onUse }: {
  suggestion: AnswerSuggestion
  disabled: boolean
  onUse: () => void
}) {
  const id = useId()
  return (
    <div className="gask-suggestion">
      <div id={id} className="gask-suggestion-text">
        {suggestion.text}
        {suggestion.why && <div>{suggestion.why}</div>}
      </div>
      <div className="gask-actions">
        <Button kind="you" size="sm" type="button" disabled={disabled} onClick={onUse} feelKind="press"
          aria-describedby={id} aria-keyshortcuts="Control+Shift+Period Meta+Shift+Period">
          Use suggestion
        </Button>
        <span className="gask-hint">Ctrl/Cmd + Shift + Period</span>
      </div>
    </div>
  )
}
