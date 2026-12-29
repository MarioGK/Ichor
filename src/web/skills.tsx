/** Owner-only skill reviews, inventory and optional worker comparison. */
import { useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { SkillOn, SkillRow, SkillsView } from "../skills.ts"
import { isOwner } from "../rights.ts"
import { feel } from "./effects/feel.ts"
import folderCss from "./folder.css" with { type: "text" }
import { DiffView } from "./folder.tsx"
import { Button, Tabs, Tip } from "./game/kit.tsx"
import { SkillInventory, type GatewayProps } from "./game/skill-inventory.tsx"
import { matchesTask, shelf, status } from "./game/skill-shelf.ts"
import { Icon } from "./icons.tsx"
import { onSkills, order, useLiveSlice, type SkillText, type State } from "./live.ts"
import { Unfinished, useUnfinished } from "./settings/unfinished.tsx"
import { settingsReturn } from "./settings/origin.ts"
import skillsCss from "./skills.css" with { type: "text" }
import { clock, day, go, short } from "./ui.tsx"

export const SKILL_STATE_WORD: Record<SkillOn["state"], string> = {
  same: "Same",
  different: "Different",
  missing: "Missing",
  waiting: "Waits for you",
  unknown: "Not known",
}

export type SkillGroups = {
  waiting: SkillRow[]
  differs: SkillRow[]
  same: SkillRow[]
  totalShown: number
}

// The Skills snapshot carries normal machine states in the same field as scan errors.
const quietStates = new Set(["Asleep.", "Starting...", "Off.", "Offline."])

/** A missing observation on an unavailable machine is not a difference. */
export function isSkillSameEverywhere(row: SkillRow, away?: ReadonlySet<string>): boolean {
  if (!row.library || !row.accepted || row.bad || row.waiting) return false
  return row.on.every(o => o.state === "same"
    || (o.state === "unknown" && away?.has(o.server)))
}

/** Filters and splits skills into waiting, differing/attention, and same-everywhere groups. */
export function groupSkills(skills: readonly SkillRow[], filter: string, servers: SkillsView["servers"] = []): SkillGroups {
  const away = new Set(servers.filter(s => !s.online).map(s => s.id))
  const q = filter.trim().toLowerCase()
  const matches = (row: SkillRow) => {
    if (!q) return true
    return matchesTask([shelf(row).title, "skill worker", row.waiting ? "review inbox" : "", status(row, servers), row.name, row.description, row.bad,
      row.waiting?.who, row.waiting?.why, ...row.on.flatMap(o => [o.server, o.by, o.why, SKILL_STATE_WORD[o.state]])].join(" "), q)
  }

  const waiting: SkillRow[] = []
  const differs: SkillRow[] = []
  const same: SkillRow[] = []

  for (const row of skills) {
    if (!matches(row)) continue
    if (row.waiting) waiting.push(row)
    if (isSkillSameEverywhere(row, away)) same.push(row)
    else differs.push(row)
  }

  // Put bad skills and differing/waiting skills ahead of quiet server-only rows.
  differs.sort((a, b) => {
    const rank = (r: SkillRow) => r.waiting ? 0 : r.bad ? 1 : r.on.some(o => o.state === "different") ? 2 : r.library ? 3 : 4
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

/** Both views use the fleet order, so a server always occupies the same position. */
function SkillDots({ row, servers }: { row: SkillRow; servers: SkillsView["servers"] }) {
  const entries = new Map(row.on.map(o => [o.server, o]))
  return (
    <div className="sk-dots" role="group" aria-label={`Servers for ${row.name}`}>
      {servers.map(s => {
        const entry = entries.get(s.id)
        const state = entry?.state ?? "unknown"
        const note = entry?.by ? `kept by ${entry.by}` : entry?.why
        const details = [SKILL_STATE_WORD[state], s.rented ? "Rented" : "Own", note]
        if (!s.online && (!s.why || note !== s.why)) details.push(s.why || "Away")
        const text = details.filter(Boolean).join(" · ")
        return <Tip key={s.id} title={s.id} text={text} label={`${s.id} · ${text}`}
          mark={<span className="sk-dot" aria-hidden="true" data-state={state} />} />
      })}
    </div>
  )
}

function SkillTextPreview({ doc, changed }: { doc: SkillText; changed: boolean }) {
  const [showFull, setShowFull] = useUnfinished(`full:${doc.name}:${doc.hash}`, false)
  const hasDiff = changed && doc.files.some(f => f.was !== undefined && !f.binary)

  return (
    <div className="sk-reader">
      {hasDiff && (
        <div className="sk-reader-bar">
          <Tabs className="folder-seg-tabs" label="Skill text view" value={showFull ? "full" : "changes"}
            items={[{ id: "changes", label: "What changed" }, { id: "full", label: "Full text" }]}
            onChange={id => setShowFull(id === "full")} />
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
  const [picked, setPicked] = useUnfinished(`copy:${row.name}`, sources[0])
  const active = sources.find(s => s.server === picked?.server && s.hash === picked.hash)
  if (open && !active) return <div className="sk-take">
    <p role="status">The selected copy changed or went offline. Choose a copy again.</p>
    <Button onClick={onClose}>Close</Button>
  </div>
  if (!sources.length) return null

  return (
    <div className="sk-take">
      {!open ? (
        <Button kind="quiet" size="sm" disabled={disabled || busy} onClick={() => { setPicked(sources[0]); onOpen() }}>
          Take into the library
        </Button>
      ) : active && (
        <div className="sk-take-confirm" role="region" aria-label={`Take ${row.name} into the library`}>
          <p>
            Take <strong>{row.name}</strong> from <strong>{active.server}</strong> into the library? It will sync to all servers, including Agent 37 rentals.
          </p>
          {sources.length > 1 && (
            <label className="sk-take-pick">
              Copy from server
              <select value={active.server} onChange={e => setPicked(sources.find(s => s.server === e.target.value))}>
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
  takeOpen,
  takeBusy,
  takeError,
  onOpenTake,
  onCloseTake,
  onConfirmTake,
}: {
  row: SkillRow
  servers: SkillsView["servers"]
  disabled?: boolean
  takeOpen: boolean
  takeBusy: boolean
  takeError?: string
  onOpenTake: () => void
  onCloseTake: () => void
  onConfirmTake: (server: string, hash: string) => void
}) {
  const sources = takeSources(row, servers)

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

      {servers.length > 0 && <SkillDots row={row} servers={servers} />}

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
  takeOpenName,
  takeBusyName,
  takeErrors,
  onOpenTake,
  onCloseTake,
  onConfirmTake,
}: {
  rows: SkillRow[]
  servers: SkillsView["servers"]
  disabled?: boolean
  takeOpenName?: string
  takeBusyName?: string
  takeErrors: Record<string, string>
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
            <th scope="col" className="sk-th-servers"
              style={{ width: `clamp(88px, calc(${servers.length} * var(--dot-target) + var(--space-5)), 248px)` }}>
              Servers
            </th>
            <th scope="col" className="sk-th-take">Library</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(row => {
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
                <td className="sk-td-state">
                  <SkillDots row={row} servers={servers} />
                </td>
                <td className="sk-td-take">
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

export type SkillsContentProps = GatewayProps & {
  /** In Settings, use its title, Back button and scroll pane. The item targets inventory search. */
  setting?: string
  view?: SkillsView
  loading?: boolean
  looking?: boolean
  offline?: boolean
  filter?: string
  layout?: "cards" | "table"
  texts?: Record<string, SkillText | null | undefined>
  textLoading?: string
  acceptBusy?: string
  takeOpen?: string
  takeBusy?: string
  takeErrors?: Record<string, string>
  takeNotice?: string
  onFilter?: (value: string) => void
  onLook?: () => void
  onRead?: (name: string) => void
  onAccept?: (name: string, hash: string) => void
  onOpenTake?: (name: string) => void
  onCloseTake?: () => void
  onConfirmTake?: (name: string, server: string, hash: string) => void
  onBack?: () => void
}

/** Only fold descriptions that actually take more than three lines at this width. */
function SkillDescription({ text }: { text: string }) {
  const id = useId()
  const body = useRef<HTMLParagraphElement>(null)
  const [long, setLong] = useState(false)
  const [open, setOpen] = useState(false)
  useLayoutEffect(() => {
    const el = body.current!
    const measure = () => setLong(el.scrollHeight > 3 * parseFloat(getComputedStyle(el).lineHeight) + 1)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [text])
  function toggle() {
    if (open) body.current?.closest(".si-focus")?.querySelector(".si-bar")?.scrollIntoView({ block: "nearest" })
    setOpen(!open)
  }
  return <div className="si-description">
    <p className="sk-desc" ref={body} id={id} data-folded={long && !open || undefined}>{text}</p>
    {long && <Button className="si-description-toggle" size="sm" kind="quiet" aria-controls={id} aria-expanded={open}
      icon={<Icon name={open ? "up" : "down"} size={14} />} onClick={toggle}>
      {open ? "Show less" : "Read full description"}
    </Button>}
  </div>
}

function SkillDetail({ row, view, texts, onRead, textLoading, offline, onAccept, acceptBusy, takeOpen, takeErrors, takeBusy, onConfirmTake, onOpenTake, onCloseTake }: SkillsContentProps & { row: SkillRow; view: SkillsView }) {
  const waiting = row.waiting
  const doc = texts?.[row.name]
  const loading = textLoading === row.name
  const disabled = offline || view.state !== "ok"
  const stale = waiting && doc && (!doc.hash || doc.name !== row.name || doc.hash !== waiting.hash)
  useEffect(() => {
    if (waiting && !offline && !loading && doc === undefined) onRead?.(row.name)
  }, [waiting, row.name, offline, loading, doc, onRead])

  return <>
    {waiting && <p className="sk-waiting-meta">
      {waiting.changed ? "Update" : "New skill"} from <strong>{waiting.who}</strong>
      {waiting.at ? " · " + short(waiting.at) : ""}
      {waiting.why && <span>{waiting.why}</span>}
    </p>}
    {!waiting && !row.bad && <p className="si-source">{status(row, view.servers)}</p>}
    {!waiting && row.description && <SkillDescription key={row.description} text={row.description} />}
    {row.bad && <p role="alert" className="sk-error">{row.bad}</p>}
    {row.library && !row.bad && <>
      {stale && <p role="status" className="sk-waiting-note">This skill changed. Read the latest version before accepting.</p>}
      {doc && !stale && <SkillTextPreview key={doc.hash} doc={doc} changed={!!waiting?.changed} />}
      {doc === null && <p role="alert">Could not load this skill.</p>}
      {(!doc || stale) && <Button loading={loading} disabled={offline} onClick={() => onRead?.(row.name)}>
        {loading ? "Loading skill…" : stale || doc === null ? "Read latest" : "Read it"}
      </Button>}
      {waiting && <>
        <p className="sk-sec-note">Accepting shares this skill with all servers, including Agent 37 rentals. Check for private details first.</p>
        <Button kind="you" icon={<Icon name="check" size={16} />} loading={acceptBusy === row.name}
          disabled={disabled || !!acceptBusy || loading || !doc || !!stale}
          onClick={() => doc && onAccept?.(row.name, doc.hash)}>Accept</Button>
      </>}
    </>}
    {!row.library && <TakeControl row={row} sources={takeSources(row, view.servers)}
      disabled={disabled || !!takeBusy} busy={takeBusy === row.name} open={takeOpen === row.name} error={takeErrors?.[row.name]}
      onOpen={() => onOpenTake?.(row.name)} onClose={() => onCloseTake?.()}
      onConfirm={(server, hash) => onConfirmTake?.(row.name, server, hash)} />}
    {view.servers.length > 0 && <details className="si-copies" open={row.library && !waiting || undefined}>
      <summary className="fold-sum"><Icon name="down" size={14} />Worker copies ({view.servers.length})</summary>
      {row.on.map(copy => <div className="si-copy" key={copy.server}>
        <strong>{copy.server}</strong><span>{SKILL_STATE_WORD[copy.state]}</span>
        {copy.by && <small>Kept by {copy.by}</small>}
        {copy.why && <small>{copy.why}</small>}
      </div>)}
    </details>}
  </>
}

export function SkillComparison({ grouped, view, offline, layout: layoutProp, takeOpen, takeBusy, takeErrors = {},
  onOpenTake, onCloseTake, onConfirmTake, filter }: SkillsContentProps & { grouped: SkillGroups }) {
  const layout = useWideLayout(layoutProp)
  const canAct = !offline && view?.state === "ok"
  const renderGroup = (rows: SkillRow[]) =>
    layout === "table" && (view?.servers.length ?? 0) > 0 ? (
      <SkillTable
        rows={rows}
        servers={view?.servers ?? []}
        disabled={!canAct}
        takeOpenName={takeOpen}
        takeBusyName={takeBusy}
        takeErrors={takeErrors}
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
            takeOpen={takeOpen === row.name}
            takeBusy={takeBusy === row.name}
            takeError={takeErrors[row.name]}
            onOpenTake={() => onOpenTake?.(row.name)}
            onCloseTake={() => onCloseTake?.()}
            onConfirmTake={(server, hash) => onConfirmTake?.(row.name, server, hash)}
          />
        ))}
      </ul>
    )

  return <div className="sk-sec">
      <p className="sk-sec-note">Accepted skills sync to all servers, including Agent 37 rentals. Offline servers catch up when they reconnect.</p>
      {grouped.differs.length > 0 && <>
        <h3>Differs or needs attention</h3>
        {renderGroup(grouped.differs)}
      </>}
      {grouped.same.length > 0 && <details className="sk-fold" open={!!filter?.trim() || undefined}>
        <summary className="fold-sum"><Icon name="down" size={14} />
          <strong>{grouped.same.some(row => row.on.some(o => o.state === "unknown")) ? "No known differences" : "Same everywhere"}</strong>
          <span>{grouped.same.length}</span>
        </summary>
        {renderGroup(grouped.same)}
      </details>}
    </div>
}

export function SkillsContent(props: SkillsContentProps) {
  const { view, filter = "", offline, loading, looking, onLook, onBack, takeNotice } = props
  const back = !props.setting && !onBack && settingsReturn("skills")
  const query = useDeferredValue(filter)
  const grouped = useMemo(() => groupSkills(view?.skills ?? [], query, view?.servers), [view, query])
  const serverErrors = (view?.servers ?? []).filter(s => !s.online && s.why && !quietStates.has(s.why))

  return <SkillInventory {...props} filter={filter} query={query} grouped={grouped}
    view={view ?? { state: "off", skills: [], servers: [] }}
    backLabel={onBack ? "Back" : back ? "Back to Settings" : "Back to the menu"}
    onBack={() => onBack ? onBack() : go(settingsReturn("skills") ?? "menu")} onLeave={() => props.onCloseTake?.()}
    detail={row => view && <SkillDetail {...props} key={row.name} row={row} view={view} />}
    alerts={<>
      {offline && <div className="sk-banner sk-banner-offline" role="status">
        No connection to Ichor right now. {view ? "Showing what was last loaded." : "Skills will load when you reconnect."}
      </div>}
      {loading && !view && !offline && <p className="sk-loading" role="status">Loading skills…</p>}
      {view?.state === "off" && <div className="sk-empty">
        <h2>Skills library is turned off</h2>
        <p>Set the shared library address in God’s folder to sync skills across workers.</p>
        <a className="gk-btn" data-kind="main" href="#settings/folder/home">Open folder settings</a>
      </div>}
      {view?.state === "offline" && <div className="sk-banner sk-banner-offline" role="status">
        <p>Could not reach the library right now.{view.why ? " " + view.why : ""}</p>
        {onLook && <Button size="sm" disabled={offline || looking} onClick={onLook}>Try again</Button>}
      </div>}
      {takeNotice && <p className="sk-note" role="status">{takeNotice}</p>}
      {serverErrors.length > 0 && <ul className="sk-away-list" aria-label="Server errors">
        {serverErrors.map(srv => <li key={srv.id} className="sk-away-item">
          <strong>{srv.id}</strong> is away{srv.at ? " · last looked " + fmtWhen(srv.at) : " · not looked at yet"} — {srv.why}
        </li>)}
      </ul>}
      {view?.state === "ok" && !view.skills.length && <div className="sk-empty">
        <h2>No skills yet</h2><p>Skills in the God’s folder and on your servers appear here.</p>
        <a className="gk-btn" data-kind="quiet" href="#folder">Open God’s folder</a>
      </div>}
    </>}
    refresh={view && view.state !== "off" && <div className="sk-toolbar">
      <span className="sk-dim">{view.servers.length} servers{view.looked ? " · Last looked " + short(view.looked) : ""}</span>
      {onLook && <Button size="sm" loading={looking} disabled={offline} icon={<Icon name="refresh" size={14} />} onClick={onLook}>
        {looking ? "Looking…" : "Look again"}
      </Button>}
    </div>}
    comparison={<SkillComparison {...props} filter={query} grouped={grouped} />}
  />
}

// --- Live stateful SkillsPage ---

type SkillsPageProps = { live?: State; onBack?: () => void; setting?: string }

export function SkillsPage(props: SkillsPageProps) {
  return <Unfinished><Skills {...props} /></Unfinished>
}

function Skills({ live: propLive, onBack, setting }: SkillsPageProps) {
  const liveStore = useLiveSlice(s => ({ me: s.me, state: s.state, hellos: s.hellos, wrong: s.wrong, project: s.project }))
  const live = propLive ?? liveStore
  const owner = isOwner(live.me)

  const [view, setView] = useState<SkillsView | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [looking, setLooking] = useState(false)
  const [filter, setFilter] = useUnfinished("query", "")
  const [gateway, setGateway] = useState<GatewayProps["gateway"]>()
  const [checking, setChecking] = useState(false)
  const [texts, setTexts] = useState<Record<string, SkillText | null | undefined>>({})
  const [textLoading, setTextLoading] = useState<string | undefined>(undefined)
  const [acceptBusy, setAcceptBusy] = useState<string | undefined>(undefined)
  const [takeOpen, setTakeOpen] = useUnfinished<string | undefined>("take", undefined)
  const [takeBusy, setTakeBusy] = useState<string | undefined>(undefined)
  const takeBusyRef = useRef<string | undefined>(undefined)
  takeBusyRef.current = takeBusy
  const [takeErrors, setTakeErrors] = useState<Record<string, string>>({})
  const [takeNotice, setTakeNotice] = useState<string | undefined>(undefined)

  useEffect(() => {
    if (!owner) return
    const off = onSkills(reply => {
      if (reply.skillGateway) {
        setGateway(reply.skillGateway)
        setChecking(false)
      }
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
            setTakeNotice(`Added ${nm} to the shared library. It will sync to all servers.`)
          }
        } else if (nm) {
          setTakeErrors(prev => ({ ...prev, [nm]: reply.skillTaken!.error || "Could not take this skill into the library." }))
        }
      }
      if (reply.skillsRev !== undefined) {
        setTexts({})
        order("skills.list")
      }
    })
    return off
  }, [owner])

  // Load the list only when the Skills page opens (and reload after reconnect).
  useEffect(() => {
    if (!owner || live.state !== "open") return
    setTexts({})
    setTextLoading(undefined)
    order("skills.list")
    setChecking(order("skills.gateway"))
  }, [owner, live.state, live.hellos])

  // Clear in-flight busy states if an error comes back from Ichor.
  useEffect(() => {
    if (!live.wrong && live.state === "open") return
    setChecking(false)
    setTextLoading(undefined)
    setLooking(false)
    setAcceptBusy(undefined)
    setTakeBusy(undefined)
  }, [live.wrong, live.state])

  if (!owner) return null

  const handleLook = () => {
    feel("press")
    if (order("skills.look")) setLooking(true)
  }

  const handleRead = (name: string) => {
    if (order("skills.text", { name })) setTextLoading(name)
  }

  const handleAccept = (name: string, hash: string) => {
    feel("send")
    if (order("skills.accept", { name, hash })) {
      setAcceptBusy(name)
    }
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
      setting={setting}
      view={view}
      loading={loading}
      looking={looking}
      offline={live.state !== "open"}
      filter={filter}
      gateway={gateway}
      checking={checking}
      onCheck={() => setChecking(order("skills.gateway"))}
      texts={texts}
      textLoading={textLoading}
      acceptBusy={acceptBusy}
      takeOpen={takeOpen}
      takeBusy={takeBusy}
      takeErrors={takeErrors}
      takeNotice={takeNotice}
      onFilter={setFilter}
      onLook={handleLook}
      onRead={handleRead}
      onAccept={handleAccept}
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
