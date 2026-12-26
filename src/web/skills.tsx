/**
 * Skills page (#skills): owner-only view of centralized skills across all servers.
 * - Top (without scrolling): skills waiting for owner acceptance with who, why, Read it (text / diff), and Accept.
 * - All skills: differing / server-only / bad skills first; skills that are the same everywhere folded.
 * - Phone (< 1080px): cards with zero sideways scrolling; desktop (>= 1080px): skills-by-server table.
 * - Pure presentational views are exported for SSR checks; server code is never imported (type-only imports).
 */
import { useEffect, useId, useMemo, useRef, useState } from "react"
import type { SkillOn, SkillRow, SkillsView } from "../skills.ts"
import { isOwner } from "../rights.ts"
import { feel } from "./effects/feel.ts"
import folderCss from "./folder.css" with { type: "text" }
import { DiffView } from "./folder.tsx"
import { Button } from "./game/kit.tsx"
import { ArtIcon } from "./game/world.tsx"
import { Icon } from "./icons.tsx"
import { onSkills, order, useLive, type SkillText, type State } from "./live.ts"
import skillsCss from "./skills.css" with { type: "text" }
import { clock, day, go, short } from "./ui.tsx"

export const SKILLS_SEARCH_THRESHOLD = 6

export const SKILL_STATE_WORD: Record<SkillOn["state"], string> = {
  same: "Same",
  different: "Different",
  missing: "Missing",
  waiting: "Waits for you",
  "not-allowed": "Not for rented machines",
  unknown: "Not known",
}

export type SkillGroups = {
  waiting: SkillRow[]
  differs: SkillRow[]
  same: SkillRow[]
  totalShown: number
}

/** True when an accepted library skill matches every server that should have it. */
export function isSkillSameEverywhere(row: SkillRow): boolean {
  if (!row.library || !row.accepted || row.bad || row.waiting) return false
  return row.on.every(o => o.state === "same" || o.state === "not-allowed")
}

/** Filters and splits skills into waiting, differing/attention, and same-everywhere groups. */
export function groupSkills(skills: readonly SkillRow[], filter: string): SkillGroups {
  const q = filter.trim().toLowerCase()
  const matches = (row: SkillRow) => {
    if (!q) return true
    if (row.name.toLowerCase().includes(q)) return true
    if (row.description.toLowerCase().includes(q)) return true
    if (row.bad?.toLowerCase().includes(q)) return true
    if (row.waiting && (row.waiting.who.toLowerCase().includes(q) || row.waiting.why.toLowerCase().includes(q))) return true
    return row.on.some(o =>
      o.server.toLowerCase().includes(q)
      || (o.by?.toLowerCase().includes(q) ?? false)
      || SKILL_STATE_WORD[o.state].toLowerCase().includes(q),
    )
  }

  const waiting: SkillRow[] = []
  const differs: SkillRow[] = []
  const same: SkillRow[] = []

  for (const row of skills) {
    if (row.waiting) waiting.push(row)
    if (!matches(row)) continue
    if (isSkillSameEverywhere(row)) same.push(row)
    else differs.push(row)
  }

  // Put bad skills and differing/waiting skills ahead of quiet server-only rows.
  differs.sort((a, b) => {
    const rank = (r: SkillRow) => r.bad ? 0 : r.waiting ? 1 : r.on.some(o => o.state === "different") ? 2 : r.library ? 3 : 4
    return rank(a) - rank(b) || a.name.localeCompare(b.name)
  })
  same.sort((a, b) => a.name.localeCompare(b.name))
  waiting.sort((a, b) => (b.waiting?.at ?? 0) - (a.waiting?.at ?? 0) || a.name.localeCompare(b.name))

  return { waiting, differs, same, totalShown: differs.length + same.length }
}

/** Eligible online servers holding a readable copy of a server-only skill that can be taken into the library. */
export function takeSources(row: SkillRow, servers: SkillsView["servers"]): SkillOn[] {
  if (row.library) return []
  const online = new Set(servers.filter(s => s.online).map(s => s.id))
  const rented = new Set(servers.filter(s => s.rented).map(s => s.id))
  return row.on
    .filter(o => !!o.hash && online.has(o.server) && (o.state === "same" || o.state === "different"))
    .sort((a, b) => Number(rented.has(a.server)) - Number(rented.has(b.server)) || a.server.localeCompare(b.server))
}

function fmtWhen(at: number): string {
  return `${day(at)}, ${clock(at)}`
}

function useWideLayout(override?: "cards" | "table"): "cards" | "table" {
  const [wide, setWide] = useState(() =>
    override ? override === "table"
      : typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(min-width: 1080px)").matches
        : false,
  )
  useEffect(() => {
    if (override || typeof window === "undefined" || typeof window.matchMedia !== "function") return
    const mq = window.matchMedia("(min-width: 1080px)")
    setWide(mq.matches)
    const onChange = (e: MediaQueryListEvent) => setWide(e.matches)
    mq.addEventListener("change", onChange)
    return () => mq.removeEventListener("change", onChange)
  }, [override])
  return override ?? (wide ? "table" : "cards")
}

// --- Subcomponents ---

function SkillStatePill({ entry }: { entry: SkillOn }) {
  return (
    <span className="sk-state" data-state={entry.state}>
      <span className="sk-state-mark" aria-hidden="true" />
      <span>{SKILL_STATE_WORD[entry.state]}</span>
    </span>
  )
}

function SkillTextPreview({
  doc,
  loading,
  changed,
}: {
  doc: SkillText | null | undefined
  loading: boolean
  changed: boolean
}) {
  const [showFull, setShowFull] = useState(false)

  if (loading && doc === undefined) {
    return <p className="sk-dim" role="status">Loading skill text…</p>
  }
  if (doc === null) {
    return <p className="sk-dim">Could not load the text of this skill.</p>
  }
  if (!doc) return null

  const hasDiff = changed && doc.files.some(f => f.was !== undefined && !f.binary)

  return (
    <div className="sk-reader">
      {hasDiff && (
        <div className="sk-reader-bar">
          <div className="folder-seg-tabs" role="tablist" aria-label="Skill text view">
            <button type="button" role="tab" aria-selected={!showFull} onClick={() => setShowFull(false)}>What changed</button>
            <button type="button" role="tab" aria-selected={showFull} onClick={() => setShowFull(true)}>Full text</button>
          </div>
        </div>
      )}
      <div className="sk-reader-files">
        {doc.files.map(f => (
          <div key={f.path} className="sk-reader-file">
            <div className="sk-reader-path">{f.path}</div>
            {f.binary ? (
              <p className="sk-dim">{f.text}</p>
            ) : hasDiff && !showFull && f.was !== undefined ? (
              <DiffView before={f.was} after={f.text} removed={f.text === "" && f.was !== ""} />
            ) : (
              <pre className="sk-code" tabIndex={0}><code>{f.text || "(empty)"}</code></pre>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}

function WhereChoice({
  row,
  disabled,
  confirming,
  onAskRented,
  onCancelRented,
  onSetWhere,
}: {
  row: SkillRow
  disabled?: boolean
  confirming: boolean
  onAskRented: () => void
  onCancelRented: () => void
  onSetWhere: (to: "own" | "rented") => void
}) {
  if (!row.library || !row.accepted || row.bad) return null
  const current = row.to === "rented" ? "rented" : "own"
  return (
    <div className="sk-where">
      <div className="sk-where-group" role="group" aria-label={`Where ${row.name} may go`}>
        <button
          type="button"
          className="sk-where-btn"
          aria-pressed={current === "own"}
          disabled={disabled}
          onClick={() => {
            onCancelRented()
            if (current !== "own") onSetWhere("own")
          }}
        >
          Own servers only
        </button>
        <button
          type="button"
          className="sk-where-btn"
          aria-pressed={current === "rented"}
          disabled={disabled}
          onClick={() => {
            if (current === "rented") return
            onAskRented()
          }}
        >
          Rented machines too
        </button>
      </div>
      {confirming && current === "own" && (
        <div className="sk-where-confirm" role="region" aria-label={`Allow ${row.name} on rented machines`}>
          <p>Rented machines too copies this skill to rented Agent 37 machines outside your own servers. Only allow skills with no private details.</p>
          <div className="sk-actions">
            <Button
              kind="you"
              size="sm"
              disabled={disabled}
              onClick={() => {
                onCancelRented()
                onSetWhere("rented")
              }}
            >
              Allow on rented machines
            </Button>
            <Button kind="quiet" size="sm" onClick={onCancelRented}>Cancel</Button>
          </div>
        </div>
      )}
      {!confirming && current === "rented" && (
        <p className="sk-where-note">Sent to your own servers and rented Agent 37 machines.</p>
      )}
    </div>
  )
}

function TakeControl({
  row,
  sources,
  disabled,
  open,
  busy,
  error,
  onOpen,
  onClose,
  onConfirm,
}: {
  row: SkillRow
  sources: SkillOn[]
  disabled?: boolean
  open: boolean
  busy: boolean
  error?: string
  onOpen: () => void
  onClose: () => void
  onConfirm: (server: string, hash: string) => void
}) {
  const [picked, setPicked] = useState(() => sources[0]?.server ?? "")
  const active = sources.find(s => s.server === picked) ?? sources[0]

  useEffect(() => {
    if (active && active.server !== picked) setPicked(active.server)
  }, [active, picked])

  if (!sources.length) return null

  return (
    <div className="sk-take">
      {!open ? (
        <Button kind="quiet" size="sm" disabled={disabled || busy} onClick={onOpen}>
          Take into the library
        </Button>
      ) : active && (
        <div className="sk-take-confirm" role="region" aria-label={`Take ${row.name} into the library`}>
          <p>
            Take <strong>{row.name}</strong> from <strong>{active.server}</strong> into the library? It will be set to <strong>Own servers only</strong>.
          </p>
          {sources.length > 1 && (
            <label className="sk-take-pick">
              Copy from server
              <select value={active.server} onChange={e => setPicked(e.target.value)}>
                {sources.map(s => <option key={s.server} value={s.server}>{s.server}</option>)}
              </select>
            </label>
          )}
          <div className="sk-actions">
            <Button
              kind="main"
              size="sm"
              loading={busy}
              disabled={disabled || !active.hash}
              onClick={() => active.hash && onConfirm(active.server, active.hash)}
            >
              {busy ? "Taking…" : "Yes, take into the library"}
            </Button>
            <Button kind="quiet" size="sm" disabled={busy} onClick={onClose}>Cancel</Button>
          </div>
        </div>
      )}
      {error && <p className="sk-error" role="alert">{error}</p>}
    </div>
  )
}

function SkillCard({
  row,
  servers,
  disabled,
  confirmWhere,
  takeOpen,
  takeBusy,
  takeError,
  onAskRented,
  onCancelRented,
  onSetWhere,
  onOpenTake,
  onCloseTake,
  onConfirmTake,
}: {
  row: SkillRow
  servers: SkillsView["servers"]
  disabled?: boolean
  confirmWhere: boolean
  takeOpen: boolean
  takeBusy: boolean
  takeError?: string
  onAskRented: () => void
  onCancelRented: () => void
  onSetWhere: (to: "own" | "rented") => void
  onOpenTake: () => void
  onCloseTake: () => void
  onConfirmTake: (server: string, hash: string) => void
}) {
  const sources = takeSources(row, servers)
  const serverById = useMemo(() => new Map(servers.map(s => [s.id, s])), [servers])

  return (
    <li className="sk-card" data-bad={row.bad ? "true" : undefined} data-waiting={row.waiting ? "true" : undefined}>
      <div className="sk-card-head">
        <div className="sk-card-title">
          <h3>{row.name}</h3>
          {!row.library && <span className="sk-tag">Server only</span>}
          {row.bad && <span className="sk-tag" data-tone="bad">Cannot be brought</span>}
        </div>
      </div>

      {row.description && <p className="sk-desc">{row.description}</p>}
      {row.bad && <p className="sk-error" role="alert">{row.bad}</p>}

      {row.on.length > 0 && (
        <ul className="sk-srv-list" aria-label={`Servers for ${row.name}`}>
          {row.on.map(o => {
            const srv = serverById.get(o.server)
            return (
              <li key={o.server} className="sk-srv-row">
                <div className="sk-srv-main">
                  <span className="sk-srv-name">
                    {o.server}
                    {srv?.rented && <span className="sk-srv-kind"> · rented</span>}
                  </span>
                  <SkillStatePill entry={o} />
                </div>
                {o.by && <p className="sk-srv-note">kept by {o.by}</p>}
                {!o.by && o.why && <p className="sk-srv-note">{o.why}</p>}
              </li>
            )
          })}
        </ul>
      )}

      <WhereChoice
        row={row}
        disabled={disabled}
        confirming={confirmWhere}
        onAskRented={onAskRented}
        onCancelRented={onCancelRented}
        onSetWhere={onSetWhere}
      />

      <TakeControl
        row={row}
        sources={sources}
        disabled={disabled}
        open={takeOpen}
        busy={takeBusy}
        error={takeError}
        onOpen={onOpenTake}
        onClose={onCloseTake}
        onConfirm={onConfirmTake}
      />
    </li>
  )
}

function SkillTable({
  rows,
  servers,
  disabled,
  confirmWhereName,
  takeOpenName,
  takeBusyName,
  takeErrors,
  onAskRented,
  onCancelRented,
  onSetWhere,
  onOpenTake,
  onCloseTake,
  onConfirmTake,
}: {
  rows: SkillRow[]
  servers: SkillsView["servers"]
  disabled?: boolean
  confirmWhereName?: string
  takeOpenName?: string
  takeBusyName?: string
  takeErrors: Record<string, string>
  onAskRented: (name: string) => void
  onCancelRented: () => void
  onSetWhere: (name: string, to: "own" | "rented") => void
  onOpenTake: (name: string) => void
  onCloseTake: () => void
  onConfirmTake: (name: string, server: string, hash: string) => void
}) {
  return (
    <div className="sk-table-wrap">
      <table className="sk-table">
        <thead>
          <tr>
            <th scope="col">Skill</th>
            {servers.map(s => (
              <th key={s.id} scope="col">
                <span className="sk-th-srv">{s.id}</span>
                <span className="sk-th-sub">
                  {s.rented ? "Rented" : "Own"}
                  {!s.online ? " · Away" : ""}
                </span>
              </th>
            ))}
            <th scope="col">Where it may go</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(row => {
            const onByServer = new Map(row.on.map(o => [o.server, o]))
            const sources = takeSources(row, servers)
            return (
              <tr key={row.name} data-bad={row.bad ? "true" : undefined}>
                <td className="sk-td-skill">
                  <div className="sk-td-skill-inner">
                    <div className="sk-card-title">
                      <strong>{row.name}</strong>
                      {!row.library && <span className="sk-tag">Server only</span>}
                      {row.bad && <span className="sk-tag" data-tone="bad">Cannot be brought</span>}
                    </div>
                    {row.description && <p className="sk-desc">{row.description}</p>}
                    {row.bad && <p className="sk-error" role="alert">{row.bad}</p>}
                  </div>
                </td>
                {servers.map(s => {
                  const o = onByServer.get(s.id)
                  return (
                    <td key={s.id} className="sk-td-state">
                      {o ? (
                        <div className="sk-cell-state">
                          <SkillStatePill entry={o} />
                          {o.by && <span className="sk-srv-note">kept by {o.by}</span>}
                          {!o.by && o.why && <span className="sk-srv-note">{o.why}</span>}
                        </div>
                      ) : (
                        <span className="sk-dim">Not known</span>
                      )}
                    </td>
                  )
                })}
                <td className="sk-td-where">
                  <WhereChoice
                    row={row}
                    disabled={disabled}
                    confirming={confirmWhereName === row.name}
                    onAskRented={() => onAskRented(row.name)}
                    onCancelRented={onCancelRented}
                    onSetWhere={to => onSetWhere(row.name, to)}
                  />
                  <TakeControl
                    row={row}
                    sources={sources}
                    disabled={disabled}
                    open={takeOpenName === row.name}
                    busy={takeBusyName === row.name}
                    error={takeErrors[row.name]}
                    onOpen={() => onOpenTake(row.name)}
                    onClose={onCloseTake}
                    onConfirm={(srv, hash) => onConfirmTake(row.name, srv, hash)}
                  />
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

// --- Pure presentational Skills page (SSR-safe) ---

export type SkillsContentProps = {
  view?: SkillsView
  loading?: boolean
  looking?: boolean
  offline?: boolean
  filter?: string
  layout?: "cards" | "table"
  openText?: string
  texts?: Record<string, SkillText | null | undefined>
  textLoading?: string
  acceptBusy?: string
  takeOpen?: string
  takeBusy?: string
  takeErrors?: Record<string, string>
  takeNotice?: string
  confirmWhere?: string
  onFilter?: (value: string) => void
  onLook?: () => void
  onRead?: (name: string) => void
  onAccept?: (name: string, hash: string) => void
  onSetWhere?: (name: string, to: "own" | "rented") => void
  onAskRented?: (name: string) => void
  onCancelRented?: () => void
  onOpenTake?: (name: string) => void
  onCloseTake?: () => void
  onConfirmTake?: (name: string, server: string, hash: string) => void
  onBack?: () => void
}

export function SkillsContent({
  view,
  loading = false,
  looking = false,
  offline = false,
  filter = "",
  layout: layoutProp,
  openText,
  texts = {},
  textLoading,
  acceptBusy,
  takeOpen,
  takeBusy,
  takeErrors = {},
  takeNotice,
  confirmWhere,
  onFilter,
  onLook,
  onRead,
  onAccept,
  onSetWhere,
  onAskRented,
  onCancelRented,
  onOpenTake,
  onCloseTake,
  onConfirmTake,
  onBack,
}: SkillsContentProps) {
  const searchId = useId()
  const layout = useWideLayout(layoutProp)
  const grouped = useMemo(() => groupSkills(view?.skills ?? [], filter), [view?.skills, filter])
  const showSearch = (view?.skills.length ?? 0) >= SKILLS_SEARCH_THRESHOLD || filter.length > 0
  const awayServers = useMemo(() => (view?.servers ?? []).filter(s => !s.online), [view?.servers])
  const canAct = !offline && view?.state !== "off"

  const renderGroup = (rows: SkillRow[]) =>
    layout === "table" && (view?.servers.length ?? 0) > 0 ? (
      <SkillTable
        rows={rows}
        servers={view?.servers ?? []}
        disabled={!canAct}
        confirmWhereName={confirmWhere}
        takeOpenName={takeOpen}
        takeBusyName={takeBusy}
        takeErrors={takeErrors}
        onAskRented={name => onAskRented?.(name)}
        onCancelRented={() => onCancelRented?.()}
        onSetWhere={(name, to) => onSetWhere?.(name, to)}
        onOpenTake={name => onOpenTake?.(name)}
        onCloseTake={() => onCloseTake?.()}
        onConfirmTake={(name, server, hash) => onConfirmTake?.(name, server, hash)}
      />
    ) : (
      <ul className="sk-cards">
        {rows.map(row => (
          <SkillCard
            key={row.name}
            row={row}
            servers={view?.servers ?? []}
            disabled={!canAct}
            confirmWhere={confirmWhere === row.name}
            takeOpen={takeOpen === row.name}
            takeBusy={takeBusy === row.name}
            takeError={takeErrors[row.name]}
            onAskRented={() => onAskRented?.(row.name)}
            onCancelRented={() => onCancelRented?.()}
            onSetWhere={to => onSetWhere?.(row.name, to)}
            onOpenTake={() => onOpenTake?.(row.name)}
            onCloseTake={() => onCloseTake?.()}
            onConfirmTake={(server, hash) => onConfirmTake?.(row.name, server, hash)}
          />
        ))}
      </ul>
    )

  return (
    <div className="sk-shell" data-skills="true">
      <header className="sk-head">
        <div className="sk-head-left">
          <Button
            kind="quiet"
            size="sm"
            className="sk-back-phone"
            aria-label="Back to the menu"
            icon={<ArtIcon name="back" size={14} />}
            onClick={() => (onBack ? onBack() : go("menu"))}
          >
            Menu
          </Button>
          <h1 className="sk-head-title">Skills</h1>
        </div>
        {view?.state !== "off" && onLook && (
          <Button
            kind="quiet"
            size="sm"
            loading={looking}
            disabled={offline}
            icon={<ArtIcon name="refresh" size={14} />}
            onClick={onLook}
          >
            {looking ? "Looking…" : "Look again"}
          </Button>
        )}
      </header>

      <div className="page sk-page">
        <div className="sk-wrap">
          {offline && (
            <div className="sk-banner sk-banner-offline" role="status">
              <p>No connection to Ichor right now. Showing what was last loaded.</p>
            </div>
          )}

          {loading && !view && (
            <p className="sk-loading" role="status">Loading skills…</p>
          )}

          {view?.state === "off" && (
            <div className="sk-empty">
              <h2>Skills library is turned off</h2>
              <p>Set the address of the God’s folder so Ichor can keep the same skills on every server.</p>
              <a className="gk-btn" data-kind="main" href="#settings/folder">
                <span className="gk-btn-label">Open folder settings</span>
              </a>
            </div>
          )}

          {view && view.state !== "off" && (
            <div className="sk-body">
              {view.state === "offline" && (
                <div className="sk-banner sk-banner-offline" role="status">
                  <p>
                    Could not reach the library right now.{view.why ? ` ${view.why}` : ""}
                  </p>
                  {onLook && <Button kind="quiet" size="sm" disabled={offline || looking} onClick={onLook}>Try again</Button>}
                </div>
              )}

              {takeNotice && (
                <p className="sk-note" role="status">{takeNotice}</p>
              )}

              {/* Summary line without boxes */}
              <p className="sk-line">
                <span><strong>{view.skills.length}</strong> {view.skills.length === 1 ? "skill" : "skills"}</span>
                {grouped.waiting.length > 0 && (
                  <><span>·</span><span className="sk-line-you"><strong>{grouped.waiting.length}</strong> waiting for you</span></>
                )}
                <span>·</span>
                <span><strong>{view.servers.length}</strong> {view.servers.length === 1 ? "server" : "servers"}</span>
                {view.looked && <><span>·</span><span>Last looked {short(view.looked)}</span></>}
              </p>

              {/* Away servers with last look time */}
              {awayServers.length > 0 && (
                <ul className="sk-away-list" aria-label="Servers that are away">
                  {awayServers.map(srv => (
                    <li key={srv.id} className="sk-away-item">
                      <strong>{srv.id}</strong> is away
                      {srv.at ? ` · last looked ${fmtWhen(srv.at)}` : " · not looked at yet"}
                      {srv.why ? ` — ${srv.why}` : ""}
                    </li>
                  ))}
                </ul>
              )}

              {/* 1. TOP (WITHOUT SCROLLING): WHAT NEEDS THE OWNER */}
              {grouped.waiting.length > 0 && (
                <section className="sk-sec sk-waiting-sec" aria-labelledby="sk-waiting-head">
                  <div className="sk-sec-head">
                    <h2 id="sk-waiting-head">Waiting for you</h2>
                    <span className="sk-count" data-tone="you">{grouped.waiting.length}</span>
                  </div>
                  <p className="sk-sec-note">Skills proposed for the library go to no server until you accept them.</p>
                  <ul className="sk-waiting-list">
                    {grouped.waiting.map(row => {
                      const w = row.waiting!
                      const isOpen = openText === row.name
                      const doc = texts[row.name]
                      const shownHash = isOpen && doc ? doc.hash : w.hash
                      const stalePreview = isOpen && !!doc && doc.hash !== w.hash
                      return (
                        <li key={row.name} className="sk-waiting-card">
                          <div className="sk-card-head">
                            <div className="sk-card-title">
                              <h3>{row.name}</h3>
                              <span className="sk-tag" data-tone="you">{w.changed ? "Changed" : "New"}</span>
                            </div>
                            {w.at ? <time className="sk-time" dateTime={new Date(w.at).toISOString()}>{short(w.at)}</time> : null}
                          </div>
                          {row.description && <p className="sk-desc">{row.description}</p>}
                          <p className="sk-waiting-meta">
                            <span>Proposed by <strong>{w.who}</strong></span>
                            {w.why && <><span>·</span><span>{w.why}</span></>}
                          </p>
                          {stalePreview && (
                            <p className="sk-waiting-note" role="status">
                              This skill changed while you were reading it. Open Read it again to see the newest version.
                            </p>
                          )}
                          <div className="sk-actions">
                            <Button
                              kind="quiet"
                              size="sm"
                              aria-expanded={isOpen}
                              onClick={() => onRead?.(row.name)}
                            >
                              {isOpen ? "Hide text" : "Read it"}
                            </Button>
                            <Button
                              kind="you"
                              size="sm"
                              loading={acceptBusy === row.name}
                              disabled={!canAct || (acceptBusy !== undefined && acceptBusy !== row.name)}
                              onClick={() => onAccept?.(row.name, shownHash)}
                            >
                              {acceptBusy === row.name ? "Accepting…" : "Accept"}
                            </Button>
                          </div>
                          {isOpen && (
                            <SkillTextPreview
                              doc={doc}
                              loading={textLoading === row.name}
                              changed={w.changed}
                            />
                          )}
                        </li>
                      )
                    })}
                  </ul>
                </section>
              )}

              {/* Empty state when library is on but no skills exist anywhere */}
              {view.skills.length === 0 && (
                <div className="sk-empty">
                  <h2>No skills yet</h2>
                  <p>Skills in the God’s folder and on your servers appear here.</p>
                  <a className="gk-btn" data-kind="quiet" href="#folder">
                    <span className="gk-btn-label">Open God’s folder</span>
                  </a>
                </div>
              )}

              {/* 2. ALL SKILLS: SEARCH + DIFFERING FIRST + SAME EVERYWHERE FOLDED */}
              {view.skills.length > 0 && (
                <section className="sk-sec" aria-labelledby="sk-all-head">
                  <div className="sk-toolbar">
                    <div className="sk-sec-head">
                      <h2 id="sk-all-head">All skills</h2>
                      <span className="sk-count">{view.skills.length}</span>
                    </div>
                    {showSearch && (
                      <div className="sk-search">
                        <label htmlFor={searchId} className="sr-only">Search skills</label>
                        <input
                          id={searchId}
                          type="search"
                          value={filter}
                          placeholder="Search skills"
                          aria-label="Search skills"
                          onChange={e => onFilter?.(e.target.value)}
                        />
                      </div>
                    )}
                  </div>

                  <p className="sk-sec-note">
                    Own servers only keeps skills on your own machines. Rented machines too also copies them to rented Agent 37 machines.
                  </p>

                  {grouped.totalShown === 0 && (
                    <div className="sk-empty">
                      <h2>No matching skills</h2>
                      <p>Nothing matches “{filter}”.</p>
                    </div>
                  )}

                  {grouped.differs.length > 0 && (
                    <div className="sk-group">
                      <div className="sk-group-head">
                        <h3>Differs or needs attention</h3>
                        <span>{grouped.differs.length}</span>
                      </div>
                      {renderGroup(grouped.differs)}
                    </div>
                  )}

                  {grouped.same.length > 0 && (
                    <details className="sk-fold" open={filter.trim().length > 0 || undefined}>
                      <summary className="fold-sum">
                        <Icon name="down" size={14} />
                        <strong>Same everywhere</strong>
                        <span>{grouped.same.length} {grouped.same.length === 1 ? "skill" : "skills"}</span>
                      </summary>
                      <div className="sk-fold-body">
                        {renderGroup(grouped.same)}
                      </div>
                    </details>
                  )}
                </section>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

// --- Live stateful SkillsPage ---

export function SkillsPage({ live: propLive, onBack }: { live?: State; onBack?: () => void } = {}) {
  const liveStore = useLive()
  const live = propLive ?? liveStore
  const owner = isOwner(live.me)

  const [view, setView] = useState<SkillsView | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [looking, setLooking] = useState(false)
  const [filter, setFilter] = useState("")
  const [openText, setOpenText] = useState<string | undefined>(undefined)
  const [texts, setTexts] = useState<Record<string, SkillText | null | undefined>>({})
  const [textLoading, setTextLoading] = useState<string | undefined>(undefined)
  const [acceptBusy, setAcceptBusy] = useState<string | undefined>(undefined)
  const [takeOpen, setTakeOpen] = useState<string | undefined>(undefined)
  const [takeBusy, setTakeBusy] = useState<string | undefined>(undefined)
  const takeBusyRef = useRef<string | undefined>(undefined)
  takeBusyRef.current = takeBusy
  const [takeErrors, setTakeErrors] = useState<Record<string, string>>({})
  const [takeNotice, setTakeNotice] = useState<string | undefined>(undefined)
  const [confirmWhere, setConfirmWhere] = useState<string | undefined>(undefined)

  useEffect(() => {
    if (!owner) return
    const off = onSkills(reply => {
      if (reply.skills) {
        setView(reply.skills)
        setLoading(false)
        setLooking(false)
        setAcceptBusy(undefined)
      }
      if ("skillText" in reply && typeof reply.name === "string") {
        setTexts(prev => ({ ...prev, [reply.name!]: reply.skillText ?? null }))
        setTextLoading(cur => (cur === reply.name ? undefined : cur))
      }
      if (reply.skillTaken) {
        const nm = reply.skillTaken.name ?? takeBusyRef.current ?? ""
        setTakeBusy(undefined)
        if (reply.skillTaken.ok) {
          setTakeOpen(undefined)
          if (nm) {
            setTakeErrors(prev => {
              const next = { ...prev }
              delete next[nm]
              return next
            })
            setTakeNotice(`Took ${nm} into the library (own servers only).`)
          }
        } else if (nm) {
          setTakeErrors(prev => ({ ...prev, [nm]: reply.skillTaken!.error || "Could not take this skill into the library." }))
        }
      }
      if (reply.skillsRev !== undefined) {
        order("skills.list")
      }
    })
    return off
  }, [owner])

  // Load the list only when the Skills page opens (and reload after reconnect).
  useEffect(() => {
    if (!owner || live.state !== "open") return
    order("skills.list")
  }, [owner, live.state, live.hellos])

  // Clear in-flight busy states if an error comes back from Ichor.
  useEffect(() => {
    if (!live.wrong) return
    setLooking(false)
    setAcceptBusy(undefined)
    setTakeBusy(undefined)
  }, [live.wrong])

  if (!owner) return null

  const handleLook = () => {
    feel("press")
    if (order("skills.look")) setLooking(true)
  }

  const handleRead = (name: string) => {
    feel("open")
    if (openText === name) {
      setOpenText(undefined)
      return
    }
    setOpenText(name)
    setTextLoading(name)
    order("skills.text", { name })
  }

  const handleAccept = (name: string, hash: string) => {
    feel("send")
    if (order("skills.accept", { name, hash })) {
      setAcceptBusy(name)
      if (openText === name) setOpenText(undefined)
    }
  }

  const handleWhere = (name: string, to: "own" | "rented") => {
    feel("switch")
    order("skills.where", { name, to })
  }

  const handleConfirmTake = (name: string, server: string, hash: string) => {
    feel("send")
    setTakeNotice(undefined)
    setTakeErrors(prev => {
      if (!(name in prev)) return prev
      const next = { ...prev }
      delete next[name]
      return next
    })
    if (order("skills.take", { name, server, hash })) {
      setTakeBusy(name)
    }
  }

  return <>
    {/* The skill reader shares the folder's tabs and diff view. */}
    <style>{folderCss}</style>
    <style>{skillsCss}</style>
    <SkillsContent
      view={view}
      loading={loading}
      looking={looking}
      offline={live.state !== "open"}
      filter={filter}
      openText={openText}
      texts={texts}
      textLoading={textLoading}
      acceptBusy={acceptBusy}
      takeOpen={takeOpen}
      takeBusy={takeBusy}
      takeErrors={takeErrors}
      takeNotice={takeNotice}
      confirmWhere={confirmWhere}
      onFilter={setFilter}
      onLook={handleLook}
      onRead={handleRead}
      onAccept={handleAccept}
      onSetWhere={handleWhere}
      onAskRented={name => setConfirmWhere(name)}
      onCancelRented={() => setConfirmWhere(undefined)}
      onOpenTake={name => {
        setTakeNotice(undefined)
        setTakeOpen(name)
      }}
      onCloseTake={() => setTakeOpen(undefined)}
      onConfirmTake={handleConfirmTake}
      onBack={onBack}
    />
  </>
}
