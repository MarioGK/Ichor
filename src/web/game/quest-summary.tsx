import { useEffect, useRef, type ReactNode } from "react"
import type { Quest } from "../../types.ts"
import { snippet } from "../../reply.ts"
import type { Wound } from "./fight.tsx"
import { Glyph } from "./kit.tsx"
import css from "./quest-summary.css" with { type: "text" }

export function QuestDetails({ label, children, open, reveal }: {
  label: string
  children: ReactNode
  open?: boolean
  reveal?: number
}) {
  const details = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    if (open && details.current) details.current.open = true
  }, [open, reveal])
  return <details ref={details} className="gq-fold" open={open || undefined}>
    <summary className="gq-fold-head">
      <span className="gq-fold-left">
        <Glyph name="down" size={14} className="gq-fold-chev" />
        <span className="gq-fold-title">{label}</span>
      </span>
    </summary>
    <div className="gq-fold-body">{children}</div>
  </details>
}

export function QuestFindings({ quest, wounds }: { quest: Quest; wounds: readonly Wound[] }) {
  if (!wounds.length) return null
  const unresolved = wounds.filter(w => w.state !== "healed")
  const cleared = wounds.length - unresolved.length
  const allCleared = unresolved.length === 0 && cleared > 0
  const heading = allCleared ? "Cleared problems" : "Problems found"
  const rank = (w: Wound) => w.weight === "later" ? 1 : 0
  const shown = unresolved.sort((a, b) => rank(a) - rank(b)).slice(0, 3)
  const plain = new Map(quest.findings?.map(f => [f.n, f.plain] as const))
  return <section className="gq-findings" aria-label={heading}>
    <style>{css}</style>
    <h2>{heading}</h2>
    {shown.length > 0 && <ul>
      {shown.map(w => <li key={w.key}>
        <span data-weight={w.weight} data-state={w.state}>{w.state === "repairing" ? "Fixing" : w.weight === "must" ? "Open" : "Optional"}</span>
        {snippet(plain.get(w.n)?.trim() || w.text, 160)}
      </li>)}
    </ul>}
    {unresolved.length > shown.length && <p>{unresolved.length - shown.length} more in verification details</p>}
    {cleared > 0 && <p>{allCleared ? `${cleared} cleared in earlier review` : `Cleared (${cleared})`}</p>}
  </section>
}
