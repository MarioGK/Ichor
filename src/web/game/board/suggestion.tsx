/**
 * Suggestion row / card for the forged Quest Board.
 * Drop-in replacement for src/web/suggestion.tsx.
 */
import { useEffect, useState } from "react"
import type { Message, Project, Suggest, Tier } from "../../../types.ts"
import { feel } from "../../effects/feel.ts"
import { order, useConnectionState, useProject } from "../../live.ts"
import { Icon } from "../../ui.tsx"
import { Button, Glyph } from "../kit.tsx"

const tierLabel = (t: Tier): string =>
  t === "god" ? "God" : t === "leader" ? "Leader" : t === "party" ? "Party" : t === "judge" ? "Angel" : "Helpers"

function describeServers(rule: Project["rule"] | undefined, servers: readonly string[] | undefined): string {
  const r = rule ?? "any"
  const sorted = [...new Set(servers ?? [])].sort()
  if (r === "any") return "Any server"
  if (r === "only") return sorted.length ? `Only ${sorted.join(", ")}` : "No server"
  return sorted.length ? `Any except ${sorted.join(", ")}` : "Any server"
}

function suggestTitleOf(s: Suggest): string {
  if (s.kind === "model") return `Model of the ${tierLabel(s.tier)}`
  if (s.kind === "servers") return "Servers"
  if (s.kind === "rule") return `Rule in ${s.place}`
  if (s.kind === "skill") return `Skill "${s.name}"`
  return `Wish for ${s.target || "Ichor"}`
}

function suggestStateLabel(state: Suggest["state"]): string {
  if (state === "done") return "Done"
  if (state === "no") return "Declined"
  return "Suggestion"
}

export type SuggestionCardViewProps = {
  m: Message
  project?: Project
  connected?: boolean
  compact?: boolean
  onAct?: (id: string, what: "do" | "no") => boolean
}

export function SuggestionCardView({ m, project, connected = true, compact, onAct }: SuggestionCardViewProps) {
  const s = m.suggest
  const [busyAct, setBusyAct] = useState<"do" | "no" | null>(null)
  const [open, setOpen] = useState(!compact)

  useEffect(() => {
    setBusyAct(null)
  }, [s?.state, connected])

  if (!s) return null

  const send = (what: "do" | "no") => {
    if (!connected || busyAct || s.state !== "open") return
    if (onAct ? onAct(m.id, what) : order("suggestion", { id: m.id, what })) setBusyAct(what)
  }

  const fromValue =
    s.kind === "model"
      ? (s.was ?? project?.models?.[s.tier] ?? "none") || "none"
      : s.kind === "servers"
        ? describeServers(s.wasRule ?? project?.rule, s.wasServers ?? project?.servers)
        : s.kind === "rule"
          ? s.old
          : undefined

  const toValue =
    s.kind === "model"
      ? s.model
      : s.kind === "servers"
        ? describeServers(s.rule, s.servers)
        : s.kind === "rule"
          ? s.text || "Would be removed"
          : s.text

  const doLabel = s.kind === "skill" ? "Add the skill" : "Do it"
  const doBusyLabel = s.kind === "skill" ? "Adding…" : "Doing it…"
  const noLabel = s.kind === "rule" ? "Keep my words" : "No"
  const noBusyLabel = s.kind === "rule" ? "Keeping…" : "Declining…"

  const outcome =
    s.result || (s.state === "done" ? "Done." : "Declined. Ichor will not suggest this again.")

  const shortLine =
    s.kind === "wish"
      ? toValue
      : s.kind === "skill"
        ? s.description
        : `${fromValue} → ${toValue}`

  return (
    <article
      className="gb-row suggest-card"
      data-row={s.state === "open" ? "wait" : "done"}
      data-state={s.state}
      data-kind={s.kind}
      data-expanded={open || undefined}
      aria-label={`${suggestStateLabel(s.state)}: ${suggestTitleOf(s)}`}
    >
      <div className="gb-row-top">
        <span className="gb-art-svg" aria-hidden="true" style={{ width: 32, height: 32, color: s.state === "open" ? "var(--silver)" : "var(--dim)" }}>
          <Glyph name="bolt" size={18} />
        </span>

        <button
          type="button"
          className="gb-row-main"
          aria-expanded={open}
          onClick={() => {
            feel(open ? "close" : "open")
            setOpen(v => !v)
          }}
        >
          <span className="gb-row-head">
            <span className="gb-row-title">{suggestTitleOf(s)}</span>
            <Glyph name="down" size={13} />
          </span>
          {!open && <span className="gb-row-why">{s.why || shortLine}</span>}
        </button>

        {s.state === "open" && (
          <div className="gb-row-act">
            <Button
              kind="main"
              size="sm"
              loading={busyAct === "do"}
              disabled={!connected || !!busyAct}
              onClick={() => send("do")}
            >
              {busyAct === "do" ? doBusyLabel : doLabel}
            </Button>
          </div>
        )}
      </div>

      {open && (
        <div className="gb-row-detail">
          {s.kind === "wish" ? (
            <div className="gb-suggest-diff" data-wish="">
              <div className="gb-suggest-row">
                <span className="gb-suggest-label">Target</span>
                <span className="gb-suggest-val">{s.target || "Ichor"}</span>
              </div>
              <div className="gb-suggest-row">
                <span className="gb-suggest-label">Wish</span>
                <p className="gb-suggest-val">{toValue}</p>
              </div>
            </div>
          ) : s.kind === "rule" ? (
            <div className="gb-suggest-diff">
              <div className="gb-suggest-row">
                <span className="gb-suggest-label">Your words now</span>
                <span className="gb-suggest-val">{s.old}</span>
              </div>
              <div className="gb-suggest-row">
                <span className="gb-suggest-label">{s.text ? "New words" : "Change"}</span>
                <span className="gb-suggest-val gb-suggest-to">{toValue}</span>
              </div>
            </div>
          ) : s.kind === "skill" ? (
            <div className="gb-suggest-diff" data-wish="">
              <div className="gb-suggest-row">
                <span className="gb-suggest-label">Name</span>
                <span className="gb-suggest-val">{s.name}</span>
              </div>
              <div className="gb-suggest-row">
                <span className="gb-suggest-label">What it is for</span>
                <span className="gb-suggest-val">{s.description}</span>
              </div>
              {s.from?.length > 0 && (
                <div className="gb-suggest-row">
                  <span className="gb-suggest-label">From</span>
                  <span className="gb-suggest-val">{s.from.join(", ")}</span>
                </div>
              )}
              <details className="suggest-fold">
                <summary className="fold-sum"><Icon name="down" size={14} />Read the skill</summary>
                <pre className="suggest-skill-text">{toValue}</pre>
              </details>
            </div>
          ) : (
            <div className="gb-suggest-diff">
              <div className="gb-suggest-row">
                <span className="gb-suggest-label">Now</span>
                <span className={s.kind === "model" ? "gb-suggest-val gk-mono" : "gb-suggest-val"}>{fromValue}</span>
              </div>
              <div className="gb-suggest-row">
                <span className="gb-suggest-label">Proposed</span>
                <span className={s.kind === "model" ? "gb-suggest-val gb-suggest-to gk-mono" : "gb-suggest-val gb-suggest-to"}>{toValue}</span>
              </div>
            </div>
          )}

          {s.why && <p className="gb-suggest-why">{s.why}</p>}

          {s.state === "open" ? (
            <div className="gb-actions">
              <Button
                kind="quiet"
                size="sm"
                loading={busyAct === "no"}
                disabled={!connected || !!busyAct}
                onClick={() => send("no")}
              >
                {busyAct === "no" ? noBusyLabel : noLabel}
              </Button>
              {!connected && <small className="gb-suggest-wait" role="status">Waiting for connection…</small>}
            </div>
          ) : (
            <p className="gb-suggest-result" role="status">{outcome}</p>
          )}
        </div>
      )}
    </article>
  )
}

/** Drop-in live replacement for src/web/suggestion.tsx. */
export function SuggestionCard({ m }: { m: Message }) {
  const project = useProject(m.project)
  const connected = useConnectionState() === "open"
  return <SuggestionCardView m={m} project={project} connected={connected} />
}
