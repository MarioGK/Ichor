/** Persistent Party assignment order control inside ModelSettings. */
import { useEffect, useId, useRef, useState } from "react"
import { label, levelWords, splitModel } from "../model-words.ts"
import { Button } from "./game/kit.tsx"
import type { Answer } from "./live.ts"
import type { CatalogModel } from "./models.tsx"

export type PartyOrder = "auto" | "configured"

const OPTIONS: readonly { value: PartyOrder; name: string; what: string }[] = [
  {
    value: "auto",
    name: "Auto",
    what: "Uses routing rules, Teach cards, and saved choices. Applies to the next assignments and retries.",
  },
  {
    value: "configured",
    name: "Configured order",
    what: "Uses the saved Party model, account, and effort first. Ignores automatic heuristics and Teach cards. Explicit quest choices still take precedence.",
  },
]

const OPTION_LABEL: Record<PartyOrder, string> = {
  auto: "Auto",
  configured: "Configured order",
}

export function PartyOrderControl({
  projectId,
  value,
  configuredModel,
  catalog,
  owner,
  save,
}: {
  projectId: string
  value: PartyOrder
  configuredModel: string
  catalog: readonly CatalogModel[]
  owner: boolean
  save: (partyOrder: PartyOrder) => Promise<Answer>
}) {
  const groupId = useId()
  const rulesId = `${groupId}-rules`
  const alertId = `${groupId}-alert`
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState<string>()
  const [failedTarget, setFailedTarget] = useState<PartyOrder>()
  const seq = useRef(0)
  const savedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const inputRefs = useRef<Partial<Record<PartyOrder, HTMLInputElement | null>>>({})

  useEffect(() => {
    seq.current++
    clearTimeout(savedTimer.current)
    setSaving(false)
    setSaved(false)
    setError(undefined)
    setFailedTarget(undefined)
  }, [projectId])

  useEffect(() => () => { clearTimeout(savedTimer.current) }, [])

  const apply = async (next: PartyOrder) => {
    if (saving && !failedTarget) return
    if (next === value && !failedTarget) return
    const run = ++seq.current
    clearTimeout(savedTimer.current)
    setSaving(true)
    setSaved(false)
    setError(undefined)
    setFailedTarget(undefined)
    let answer: Answer
    try {
      answer = await save(next)
    } catch {
      answer = { ok: false, why: "Could not reach Ichor." }
    }
    if (run !== seq.current) return
    setSaving(false)
    if (answer.ok) {
      setSaved(true)
      savedTimer.current = setTimeout(() => setSaved(false), 2_500)
    } else {
      setError(answer.why || "Could not save Party order.")
      setFailedTarget(next)
    }
  }

  const trimmed = configuredModel.trim()
  const parts = splitModel(trimmed)
  const route = parts.key || trimmed || "None"
  const effort = parts.level ? levelWords(parts.level) : "Default"
  const displayName = trimmed ? (label(trimmed, catalog) || trimmed) : "None"
  const statusText = saving ? "Saving…" : saved ? "Saved" : ""

  return (
    <div className="ms-party-order" data-party-order={owner ? value : undefined}>
      <div className="ms-party-order-head">
        <b>Party order</b>
        {owner && (
          <span className="ms-party-order-status" role="status" aria-live="polite">
            {statusText}
          </span>
        )}
      </div>

      {owner ? (
        <div
          className="st-choice"
          role="radiogroup"
          aria-label="Party order"
          aria-describedby={error && failedTarget ? `${rulesId} ${alertId}` : rulesId}
          aria-invalid={error && failedTarget ? true : undefined}
          aria-busy={saving || undefined}
          data-tall=""
        >
          {OPTIONS.map(opt => {
            const on = value === opt.value
            return (
              <label key={opt.value} data-on={on || undefined}>
                <input
                  ref={el => { inputRefs.current[opt.value] = el }}
                  type="radio"
                  name={groupId}
                  value={opt.value}
                  checked={on}
                  onChange={() => void apply(opt.value)}
                />
                <b>{opt.name}</b>
                <small>{opt.what}</small>
              </label>
            )
          })}
        </div>
      ) : (
        <p className="ms-party-readonly">
          Only the global owner can see or change the saved mode.
        </p>
      )}

      {owner && error && failedTarget && (
        <div className="st-note" id={alertId} data-bad="" role="alert">
          <p>Not saved. {error} Previous choice kept: {OPTION_LABEL[value]}.</p>
          <div className="orders">
            <Button size="sm" onClick={() => void apply(failedTarget)}>Try again</Button>
            <Button
              size="sm"
              kind="quiet"
              onClick={() => {
                setError(undefined)
                setFailedTarget(undefined)
                inputRefs.current[value]?.focus()
              }}
            >
              Dismiss
            </Button>
          </div>
        </div>
      )}

      <div className="ms-party-effective" data-party-effective="">
        <span className="ms-party-effective-label">Configured preference (not observed execution)</span>
        <b className="ms-party-effective-name">{displayName}</b>
        <div className="ms-party-effective-meta">
          <span>Route: <code>{route}</code></span>
          <span>Effort: <span>{effort}</span></span>
        </div>
      </div>

      <p className="ms-party-rules" id={rulesId}>
        Explicit quest choices come first. In Configured order, the saved account, model, and effort run before alternatives; Teach cards and automatic rules are skipped. Only real quota limits or busy capacity move to allowed alternatives in saved order. Incompatible models wait for a choice with a clear reason. Active and finished runs are unchanged.
      </p>
    </div>
  )
}
