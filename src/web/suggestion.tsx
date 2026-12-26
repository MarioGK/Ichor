/** Suggestion card rendered in God chat and on the Schedules page when care proposes a change, rule edit, skill, or wish. */
import { Button } from "./game/kit.tsx"
import { useEffect, useState } from "react"
import type { Message, Project, Suggest, Tier } from "../types.ts"
import { Icon } from "./icons.tsx"
import { order, useConnectionState, useLiveStore, useProject } from "./live.ts"

const tierLabel = (t: Tier): string =>
  t === "god" ? "God" : t === "leader" ? "Leader" : t === "party" ? "Party" : t === "judge" ? "Angel" : "Helpers"

function describeServers(rule: Project["rule"] | undefined, servers: readonly string[] | undefined): string {
  const r = rule ?? "any"
  const sorted = [...new Set(servers ?? [])].sort()
  if (r === "any") return "Any server"
  if (r === "only") return sorted.length ? `Only ${sorted.join(", ")}` : "No server"
  return sorted.length ? `Any except ${sorted.join(", ")}` : "Any server"
}

function titleOf(s: Suggest): string {
  if (s.kind === "model") return `Model of the ${tierLabel(s.tier)}`
  if (s.kind === "servers") return "Servers"
  if (s.kind === "rule") return `Rule in ${s.place}`
  if (s.kind === "skill") return `Skill "${s.name}"`
  return `Wish for ${s.target || "Ichor"}`
}

function stateLabel(state: Suggest["state"]): string {
  if (state === "done") return "Done"
  if (state === "no") return "Declined"
  return "Suggestion"
}

export function SuggestionCard({ m }: { m: Message }) {
  const s = m.suggest
  const connState = useConnectionState()
  const wrong = useLiveStore(st => st.wrong)
  const project = useProject(m.project)
  const [busy, setBusy] = useState<"do" | "no" | null>(null)
  const connected = connState === "open"

  useEffect(() => {
    setBusy(null)
  }, [s?.state, wrong, connState])

  if (!s) return null

  const send = (what: "do" | "no") => {
    if (!connected || busy || s.state !== "open") return
    if (order("suggestion", { id: m.id, what })) setBusy(what)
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

  return (
    <article className="suggest-card" data-state={s.state} data-kind={s.kind} aria-label={`${stateLabel(s.state)}: ${titleOf(s)}`}>
      <header className="suggest-head">
        <span className="suggest-badge">{stateLabel(s.state)}</span>
        <strong className="suggest-title">{titleOf(s)}</strong>
      </header>

      {s.kind === "wish" ? (
        <div className="suggest-diff" data-wish="">
          <div className="suggest-row">
            <span className="suggest-label">Target</span>
            <span className="suggest-val">{s.target || "Ichor"}</span>
          </div>
          <div className="suggest-row">
            <span className="suggest-label">Wish</span>
            <p className="suggest-wish">{toValue}</p>
          </div>
        </div>
      ) : s.kind === "rule" ? (
        <div className="suggest-diff">
          <div className="suggest-row">
            <span className="suggest-label">Your words now</span>
            <span className="suggest-val">{s.old}</span>
          </div>
          <div className="suggest-row">
            <span className="suggest-label">{s.text ? "New words" : "Change"}</span>
            <span className={s.text ? "suggest-val suggest-to" : "suggest-val suggest-to suggest-removed"}>
              {s.text ? s.text : "Would be removed"}
            </span>
          </div>
        </div>
      ) : s.kind === "skill" ? (
        <div className="suggest-diff" data-wish="">
          <div className="suggest-row">
            <span className="suggest-label">Name</span>
            <span className="suggest-val">{s.name}</span>
          </div>
          <div className="suggest-row">
            <span className="suggest-label">What it is for</span>
            <span className="suggest-val">{s.description}</span>
          </div>
          {s.from?.length > 0 && (
            <div className="suggest-row">
              <span className="suggest-label">From</span>
              <span className="suggest-val">{s.from.join(", ")}</span>
            </div>
          )}
          <details className="suggest-fold">
            <summary className="fold-sum"><Icon name="down" size={14} />Read the skill</summary>
            <pre className="suggest-skill-text">{s.text}</pre>
          </details>
        </div>
      ) : (
        <div className="suggest-diff">
          <div className="suggest-row">
            <span className="suggest-label">Now</span>
            <span className={s.kind === "model" ? "suggest-val suggest-code" : "suggest-val"}>{fromValue}</span>
          </div>
          <div className="suggest-row">
            <span className="suggest-label">Proposed</span>
            <span className={s.kind === "model" ? "suggest-val suggest-code suggest-to" : "suggest-val suggest-to"}>{toValue}</span>
          </div>
        </div>
      )}

      {s.why && <p className="suggest-why">{s.why}</p>}

      {s.state === "open" ? (
        <div className="suggest-actions">
          <div className="orders">
            <Button kind="main" type="button" className="go" disabled={!connected || !!busy} onClick={() => send("do")}>
              {busy === "do" ? doBusyLabel : doLabel}
            </Button>
            <Button kind="quiet" feelKind={false} type="button" className="quiet" disabled={!connected || !!busy} onClick={() => send("no")}>
              {busy === "no" ? noBusyLabel : noLabel}
            </Button>
          </div>
          {!connected && <small className="suggest-wait" role="status">Waiting for connection…</small>}
        </div>
      ) : (
        <p className="suggest-result" role="status">{outcome}</p>
      )}
    </article>
  )
}
