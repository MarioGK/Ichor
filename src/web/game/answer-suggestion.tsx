import { useId, useMemo, type KeyboardEvent } from "react"
import type { AnswerSuggestion } from "../../types.ts"
import { Button } from "./kit.tsx"

export function suggestedDraft(current: string, suggestion: AnswerSuggestion, singleLine = false): string {
  const { text } = suggestion
  if (current.includes(text)) return current
  const next = current ? current + (singleLine ? " " : "\n") + text : text
  return next.length <= 20_000 ? next : current
}

type SuggestionAction = "insert" | "clear" | "select"

// Undo our own append, including the separator. After a view change the
// draft may contain the same words, but we cannot prove who wrote them.
// Offer selection in that case so only the person can replace those words.
export function suggestionEdit(current: string, suggestion: AnswerSuggestion, inserted?: string, singleLine = false) {
  const suffix = (singleLine ? " " : "\n") + suggestion.text
  const clear = current === suggestion.text || (current === inserted && current.endsWith(suffix))
  const action: SuggestionAction = clear ? "clear" : current.endsWith(suffix) ? "select" : "insert"
  const text = clear ? current.slice(0, Math.max(0, current.length - suffix.length)) : suggestedDraft(current, suggestion, singleLine)
  return { text, action, start: clear ? text.length : text.length - suggestion.text.length }
}

// Only mounted answer fields need undo state. Scope it to the exact request
// and keep each written part independent without saving another draft.
export function useSuggestionEdits(identity: string | undefined) {
  const inserted = useMemo(() => new Map<string, string>(), [identity])
  return (id: string, current: string, suggestion: AnswerSuggestion, singleLine = false) => {
    const edit = suggestionEdit(current, suggestion, inserted.get(id), singleLine)
    return { ...edit, apply(field: HTMLInputElement | HTMLTextAreaElement) {
      if (edit.action === "select") {
        field.focus({ preventScroll: true })
        field.setSelectionRange(edit.start, edit.text.length)
        return false
      }
      if (edit.action === "clear") inserted.delete(id)
      else inserted.set(id, edit.text)
      return true
    } }
  }
}

// Called only on the answer field. Shift can change the printed key, so match its physical code.
export function useSuggestionKey(e: KeyboardEvent, onUse: () => void, disabled: boolean): boolean {
  if (disabled || e.defaultPrevented || e.repeat || e.nativeEvent.isComposing || e.keyCode === 229 ||
    e.code !== "Period" || !e.shiftKey || e.ctrlKey === e.metaKey || e.altKey || e.getModifierState("AltGraph")) return false
  e.preventDefault()
  onUse()
  return true
}

export function AnswerSuggestionControl({ suggestion, disabled, onUse, action = "insert", choice, field }: {
  suggestion: AnswerSuggestion
  disabled: boolean
  onUse: () => void
  action?: SuggestionAction
  choice?: boolean
  field?: string
}) {
  const id = useId()
  return (
    <div className="gask-suggestion" data-choice={choice || undefined}>
      <div id={id} className={choice ? "gk-sr" : "gask-suggestion-text"}>
        {!choice && <strong>Recommended answer</strong>}
        {suggestion.text}
        {suggestion.why && <div>{suggestion.why}</div>}
      </div>
      <div className="gask-actions">
        <Button kind={action !== "insert" || choice ? "quiet" : "you"} size="sm" type="button" disabled={disabled} onClick={onUse} feelKind="press"
          aria-controls={field} aria-describedby={id} aria-keyshortcuts={action === "clear" ? undefined : "Control+Shift+Period Meta+Shift+Period"}>
          {action === "clear" ? "Clear suggestion" : action === "select" ? "Select suggestion" : choice ? "Edit recommended answer" : "Use suggestion"}
        </Button>
        {action !== "clear" && <span className="gask-hint">Ctrl/Cmd + Shift + Period</span>}
      </div>
    </div>
  )
}
