/** Suggestion card rendered inside a God chat bubble when nightly care proposes a setting change or Ichor wish. */
import { useEffect, useState } from "react"
import type { Message, Project, Suggest, Tier } from "../types.ts"
import { order, useLive } from "./live.ts"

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
  const live = useLive()
  const [busy, setBusy] = useState<"do" | "no" | null>(null)
  const connected = live.state === "open"
  const project = live.project.find(p => p.id === m.project)

  useEffect(() => {
    setBusy(null)
  }, [s?.state, live.wrong, live.state])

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
          ? s.text || "Remove"
          : s.text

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
      ) : s.kind === "skill" ? (
        <div className="suggest-diff" data-wish="">
          <div className="suggest-row">
            <span className="suggest-label">Skill</span>
            <span className="suggest-val">{s.description}</span>
          </div>
          <div className="suggest-row">
            <span className="suggest-label">Steps</span>
            <p className="suggest-wish">{toValue}</p>
          </div>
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
            <button type="button" className="go" disabled={!connected || !!busy} onClick={() => send("do")}>
              {busy === "do" ? "Doing it…" : "Do it"}
            </button>
            <button type="button" className="quiet" disabled={!connected || !!busy} onClick={() => send("no")}>
              {busy === "no" ? "Declining…" : "No"}
            </button>
          </div>
          {!connected && <small className="suggest-wait" role="status">Waiting for connection…</small>}
        </div>
      ) : (
        <p className="suggest-result" role="status">{outcome}</p>
      )}
    </article>
  )
}
