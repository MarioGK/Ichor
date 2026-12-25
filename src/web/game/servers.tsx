/**
 * Servers: machines as forges of the base (Round 2).
 * - Short <=64px head + one tabular line of numbers without boxes.
 * - Working machines sit on quiet steel (two meters + agents as beings with elapsed time).
 * - Red frame ONLY on a broken/away machine, said once.
 * - Quiet two-tap Remove; rented machines with inline spend & folded limits.
 * - Orders of today in plain human words.
 */
import { useMemo, useState, type FormEvent } from "react"
import { isOwner } from "../../rights.ts"
import { eventReason } from "../../status.ts"
import type { Server, Settings, Task } from "../../types.ts"
import { feel } from "../effects/feel.ts"
import { order, useAllTasks, useLive, type State } from "../live.ts"
import { questPath } from "../ui.tsx"
import { clock, go, money, span } from "../ui.tsx"
import { BeingArt } from "./art.tsx"
import { useArtTone } from "./gate.tsx"
import { serverGlance } from "./glance.ts"
import { Button, formatSince, Meter, useClock } from "./kit.tsx"
import { activeDoingAll, angelWords, ArtIcon, hashStr, isSameDay, type ActiveDoingEntry } from "./world.tsx"
import "./servers.css"

type Limit = Exclude<keyof Settings["rent"], "on">

const LIMITS: [Limit, string, string][] = [
  ["most", "Machines at the same time", ""],
  ["day_usd", "Most in a day", "$"],
  ["month_usd", "Most in a month", "$"],
  ["cpu", "Processors of each", ""],
  ["memory_gb", "Memory of each", "GB"],
  ["disk_gb", "Disk of each", "GB"],
  ["idle_min", "Sleep after being idle", "minutes"],
  ["delete_days", "Delete after sleeping", "days"],
]

export type TodayOrderItem = {
  id: string
  at: number
  title: string
  cause: string
  place: string
  href?: string
  undoRoutineId?: string
}

/** Collects today's real orders and events in plain human words. */
export function buildTodayOrders(live: State, tasks: readonly Task[], now: number): TodayOrderItem[] {
  const out: TodayOrderItem[] = []
  const projectMap = new Map(live.project.map(p => [p.id, p]))

  const interesting = new Set([
    "posted", "go", "paused", "resumed", "stopped", "delivered", "stuck", "pushing", "passed", "back", "waits",
  ])
  for (const q of live.quest) {
    const p = projectMap.get(q.project)
    if (!p || p.archived) continue
    const href = questPath(q)
    const qTasks = tasks.filter(t => t.quest === q.id)
    for (let i = 0; i < (q.events ?? []).length; i++) {
      const ev = q.events![i]!
      if (!isSameDay(ev.at, now) || !interesting.has(ev.what)) continue
      const detail = eventReason(ev, qTasks)
      let title = ""
      let cause = ""
      switch (ev.what) {
        case "posted":
          title = `Asked for #${q.n}: ${q.title}`
          cause = `Waiting for a Leader to plan it${ev.server ? ` on ${ev.server}` : ""}.`
          break
        case "go":
          title = `Started #${q.n}: ${q.title}`
          cause = `Builders began working on the plan${ev.server ? ` on ${ev.server}` : ""}.`
          break
        case "paused":
          title = `Paused #${q.n}: ${q.title}`
          cause = detail || "Work stopped until you resume it."
          break
        case "resumed":
          title = `Resumed #${q.n}: ${q.title}`
          cause = "Work picked up where it left off."
          break
        case "stopped":
          title = `Stopped #${q.n}: ${q.title}`
          cause = "Closed without shipping; builders freed."
          break
        case "pushing":
          title = `Shipping #${q.n}: ${q.title}`
          cause = "The Angel passed it; putting it live now."
          break
        case "passed":
          title = `Angel passed #${q.n}: ${q.title}`
          cause = q.state === "push?" ? "Ready for your go-live tap." : "Moving straight to live."
          break
        case "back":
          title = `Angel asked #${q.n} for fixes`
          cause = detail ? angelWords(detail) : "Opened a repair pass before the next round."
          break
        case "delivered":
          title = `#${q.n} went live: ${q.title}`
          cause = q.built || "Live for everyone."
          break
        case "stuck":
          title = `#${q.n} got stuck`
          cause = angelWords(detail || q.why || "Stopped until you retry or steer it.")
          break
        case "waits":
          title = `#${q.n} waited`
          cause = angelWords(detail || ev.why || "All machines were busy.")
          break
      }
      if (title) {
        out.push({
          id: `ev:${q.id}:${i}:${ev.at}`,
          at: ev.at,
          title,
          cause,
          place: ev.server ? `${p.name} · ${ev.server}` : p.name,
          href,
        })
      }
    }
  }

  for (const r of live.routine) {
    if (!isSameDay(r.at, now)) continue
    const p = projectMap.get(r.project)
    const verb = r.kind === "tidy" ? "Tidied" : "Improved"
    const changes = r.changes?.length ?? 0
    out.push({
      id: `routine:${r.id}`,
      at: r.ended ?? r.at,
      title: `${verb} ${p?.name ?? r.project}`,
      cause:
        r.state === "running"
          ? `Running${r.run?.server ? ` on ${r.run.server}` : ""}.`
          : r.state === "undone"
            ? "Changes were taken back."
            : r.state === "failed"
              ? r.why || "Could not finish."
              : changes > 0
                ? `${changes} ${changes === 1 ? "cleanup" : "cleanups"} made.`
                : "Everything was already clean.",
      place: r.run?.server ? `${p?.name ?? r.project} · ${r.run.server}` : (p?.name ?? r.project),
      href: p ? `w/${p.id}/setup` : undefined,
      undoRoutineId: r.state === "done" && r.undo?.length ? r.id : undefined,
    })
  }

  for (const s of live.server) {
    if (!s.rented || !isOwner(live.me) || !isSameDay(s.rented.made, now)) continue
    out.push({
      id: `rented:${s.id}:${s.rented.made}`,
      at: s.rented.made,
      title: `Woke rented machine ${s.id}`,
      cause: s.rented.why || `Your own machines were full (now ${s.rented.state}).`,
      place: "Agent 37",
    })
  }

  for (const h of live.habit) {
    if (!h.last || !isSameDay(h.last, now)) continue
    const p = projectMap.get(h.project)
    out.push({
      id: `habit:${h.id}:${h.last}`,
      at: h.last,
      title: `Scheduled wish to ${p?.name ?? h.project}`,
      cause: h.text.slice(0, 120),
      place: p?.name ?? h.project,
      href: p ? `w/${p.id}` : undefined,
    })
  }

  for (const m of live.message) {
    if (m.from !== "you" || !m.became || !isSameDay(m.at, now)) continue
    const p = projectMap.get(m.project)
    if (!p || p.archived) continue
    const result =
      m.became.kind === "quest" ? "Turned into a quest."
      : m.became.kind === "steer" ? "Steered an active quest."
      : m.became.kind === "answer" ? "God answered directly."
      : m.became.why || "Handled by God."
    out.push({
      id: `msg:${m.id}`,
      at: m.at,
      title: `Told ${p.name}`,
      cause: `${result} “${m.text.slice(0, 72)}”`,
      place: p.name,
      href: `w/${m.project}/chat/${m.id}`,
    })
  }

  return out.sort((a, b) => b.at - a.at)
}

export type ServersProps = {
  live?: State
  tasks?: Task[]
  now?: number
  onBack?: () => void
  onGo?: (to: string) => void
}

export function Servers({ live: propLive, tasks: propTasks, now: propNow, onBack, onGo }: ServersProps) {
  const liveStore = useLive()
  const tasksStore = useAllTasks()
  const live = propLive ?? liveStore
  const tasks = propTasks ?? tasksStore
  const now = useClock(propNow)
  const tone = useArtTone()
  const nav = onGo ?? go

  const owner = isOwner(live.me)
  const [adding, setAdding] = useState(false)
  const [showAllOrders, setShowAllOrders] = useState(false)

  const byName = (a: Server, b: Server) => a.id.localeCompare(b.id)
  const own = useMemo(() => live.server.filter(s => !owner || !s.rented).sort(byName), [live.server, owner])
  const rented = useMemo(() => live.server.filter(s => s.rented).sort(byName), [live.server])

  const allAgents = useMemo(() => activeDoingAll(live, tasks, now), [live, tasks, now])
  const agentsByServer = useMemo(() => {
    const map = new Map<string, ActiveDoingEntry[]>()
    for (const a of allAgents) {
      if (!a.server) continue
      let list = map.get(a.server)
      if (!list) map.set(a.server, list = [])
      list.push(a)
    }
    return map
  }, [allAgents])

  const todayOrders = useMemo(() => buildTodayOrders(live, tasks, now), [live, tasks, now])

  const settings = live.settings.find(s => s.id === "main")
  const awayOwn = own.filter(s => s.on && s.load && !s.load.online)
  const awakeAll = live.server.filter(s => s.on && s.load?.online && (!s.rented || s.rented.state === "awake"))
  const totalFreeGb = awakeAll.reduce((n, s) => n + (s.load?.freeGb ?? 0), 0)
  const otherAgents = live.server.reduce((n, s) => n + (s.other ?? 0), 0)
  const spentToday = settings?.rent_state?.day_usd ?? 0

  const visibleOrders = showAllOrders ? todayOrders : todayOrders.slice(0, 7)

  return (
    <div className="sv-page" data-servers="true">
      {/* Short calm head (<= 64px on desktop) */}
      <header className="sv-head">
        <div className="sv-head-left">
          <Button
            kind="quiet"
            size="sm"
            className="sv-back-phone"
            aria-label="Back to the menu"
            icon={<ArtIcon name="back" size={14} tone={tone} />}
            onClick={() => (onBack ? onBack() : nav("menu"))}
          >
            Menu
          </Button>
          <h1 className="sv-head-title">Servers</h1>
        </div>
        {owner && <Button
          kind="main"
          size="sm"
          icon={<ArtIcon name="plus" size={14} tone="dark" />}
          onClick={() => setAdding(v => !v)}
        >
          {adding ? "Cancel" : "Add server"}
        </Button>}
      </header>

      <div className="sv-body">
        {/* One line of numbers without boxes */}
        <p className="sv-line">
          <span><strong>{awakeAll.length} of {live.server.length}</strong> awake</span>
          <span>·</span>
          <span><strong>{allAgents.length}</strong> {allAgents.length === 1 ? "agent" : "agents"}</span>
          {otherAgents > 0 && <><span>·</span><span><strong>{otherAgents}</strong> other work</span></>}
          {awakeAll.length > 0 && <><span>·</span><span><strong>{totalFreeGb.toFixed(0)} GB</strong> free</span></>}
          {settings?.rent_state && <><span>·</span><span><strong>{money(spentToday)}</strong> today</span></>}
          {awayOwn.length > 0 && <><span>·</span><span className="sv-line-bad">{awayOwn.map(s => s.id).join(", ")} away</span></>}
        </p>

        <div className="sv-grid">
          <div className="sv-main">
            {/* Add server inline form (Escape closes form without leaving Servers) */}
            {adding && owner && (
              <form
                className="sv-form-box"
                onKeyDown={e => {
                  if (e.key === "Escape") {
                    e.preventDefault()
                    e.stopPropagation()
                    setAdding(false)
                  }
                }}
                onSubmit={e => {
                  e.preventDefault()
                  const form = new FormData(e.currentTarget)
                  const id = String(form.get("id")).trim()
                  const ssh = String(form.get("ssh")).trim()
                  if (order("server", { id, ssh: ssh || id, on: true })) {
                    feel("send")
                    setAdding(false)
                  }
                }}
              >
                <span className="sv-sec-title">Add a machine</span>
                <div className="sv-form-grid">
                  <label className="sv-field">
                    Short name
                    <input
                      className="sv-input"
                      name="id"
                      autoFocus
                      required
                      pattern="[a-z0-9\-]+"
                      placeholder="delta"
                      autoCapitalize="none"
                    />
                  </label>
                  <label className="sv-field">
                    SSH name (if different)
                    <input
                      className="sv-input"
                      name="ssh"
                      pattern="[\w.@\-]+"
                      placeholder="me@delta"
                      autoCapitalize="none"
                    />
                  </label>
                </div>
                <div className="sv-m-actions">
                  <Button type="submit" kind="main">Add the server</Button>
                  <Button kind="quiet" onClick={() => setAdding(false)}>Cancel</Button>
                </div>
              </form>
            )}

            {/* OWN FORGES */}
            <section className="sv-sec" aria-label="Own servers">
              <div className="sv-sec-head">
                <span className="sv-sec-title">
                  <ArtIcon name="server" size={14} tone={tone} />
                  <span>{owner ? "Your machines" : "Machines"} ({own.length})</span>
                </span>
              </div>

              {own.length === 0 ? (
                <p style={{ fontSize: 13.5, color: "var(--dim)" }}>
                  {owner ? "No server of your own yet. Work waits until you add one, or turn on renting below." : "No server yet. Work waits until the owner adds one."}
                </p>
              ) : (
                <div className="sv-machines">
                  {own.map(s => (
                    <ForgeCard
                      key={s.id}
                      s={s}
                      live={live}
                      tasks={tasks}
                      agents={agentsByServer.get(s.id) ?? []}
                      now={now}
                      onOpenAgent={a => nav(a.href)}
                    />
                  ))}
                </div>
              )}
            </section>

            {/* RENTED FORGES & LIMITS */}
            {owner && <RentSection
              settings={settings}
              machines={rented}
              live={live}
              tasks={tasks}
              agentsByServer={agentsByServer}
              now={now}
              onOpenAgent={a => nav(a.href)}
            />}
          </div>

          <div className="sv-side">
            {/* ORDERS OF TODAY IN HUMAN WORDS */}
            <section className="sv-sec" aria-label="Orders of today">
              <div className="sv-sec-head">
                <span className="sv-sec-title">
                  <ArtIcon name="history" size={14} tone={tone} />
                  <span>Orders of today ({todayOrders.length})</span>
                </span>
                {todayOrders.length > 7 && (
                  <Button kind="quiet" size="sm" onClick={() => setShowAllOrders(v => !v)}>
                    {showAllOrders ? "Show fewer" : `All ${todayOrders.length}`}
                  </Button>
                )}
              </div>
              {visibleOrders.length === 0 ? (
                <p style={{ fontSize: 13, color: "var(--dim)" }}>Nothing ordered yet today.</p>
              ) : (
                <div className="sv-orders">
                  {visibleOrders.map(item => (
                    <div key={item.id} className="sv-order">
                      <div className="sv-order-top">
                        <span className="sv-order-title">{item.title}</span>
                        <time className="sv-order-time">{clock(item.at)}</time>
                      </div>
                      <p className="sv-order-cause">{item.cause}</p>
                      <div className="sv-order-foot">
                        <span>{item.place}</span>
                        {item.undoRoutineId && (
                          <Button
                            kind="quiet"
                            size="sm"
                            onClick={() => order("routine.undo", { id: item.undoRoutineId })}
                          >
                            Undo
                          </Button>
                        )}
                        {item.href && (
                          <button
                            type="button"
                            className="sv-order-link"
                            onClick={() => {
                              feel("open")
                              nav(item.href!)
                            }}
                          >
                            Open
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        </div>
      </div>
    </div>
  )
}

function ForgeCard({
  s,
  live,
  tasks,
  agents,
  now,
  onOpenAgent,
}: {
  s: Server
  live: State
  tasks: readonly Task[]
  agents: ActiveDoingEntry[]
  now: number
  onOpenAgent: (a: ActiveDoingEntry) => void
}) {
  const tone = useArtTone()
  const [expandAgents, setExpandAgents] = useState(false)
  const sg = useMemo(
    () => serverGlance(s, { quests: live.quest, tasks, projects: live.project, leaders: live.leader, now }),
    [s, live.quest, tasks, live.project, live.leader, now],
  )
  const l = s.load
  const r = s.rented
  const up = !!(l?.online && (!r || r.state === "awake"))
  const away = !!(s.on && !r && l && !l.online)
  const owner = isOwner(live.me), other = s.other ?? 0
  const turns = up ? Math.max(agents.length, sg.running.length, l?.turns ?? 0) + other : 0
  const shownAgents = expandAgents ? agents : agents.slice(0, 4)

  const stateLabel =
    away ? "Away"
    : up && turns > 0 ? `${turns} ${turns === 1 ? "agent" : "agents"}`
    : sg.state

  const cpuRatio = up && l ? l.load1 / Math.max(1, l.cores) : 0
  const memRatio = up && l ? 1 - l.freeGb / Math.max(1, l.totalGb) : 0
  const diskLow = up && l?.diskGb !== undefined && l.diskGb < 10

  return (
    <article
      className="sv-machine machine"
      data-down={(!up || !s.on) && !away ? "true" : undefined}
      data-away={away ? "true" : undefined}
    >
      <div className="sv-mhead">
        <div className="sv-mhead-left">
          <h3 className="sv-mname">
            {up && turns > 0 && <span className="sv-live-dot" aria-hidden="true" />}
            <span>{s.id}</span>
          </h3>
          {(owner || r) && <span className="sv-mssh">{!owner ? "Rented" : r ? `Agent 37 · ${r.instance}` : s.ssh ? `ssh ${s.ssh}` : "This machine"}</span>}
        </div>
        <span
          className="sv-mstate"
          data-live={up && turns > 0 ? "true" : undefined}
          data-away={away ? "true" : undefined}
        >
          {stateLabel}
        </span>
      </div>

      {/* Two meters (CPU + Memory) + quiet disk readout */}
      {up && l && (
        <div className="sv-meters">
          <Meter
            label={`CPU · ${l.load1.toFixed(1)} / ${l.cores}`}
            value={cpuRatio}
            tone={cpuRatio > 0.85 ? "run" : "calm"}
            size="sm"
            showPercent
          />
          <Meter
            label={`Memory · ${l.freeGb.toFixed(0)} GB free`}
            value={memRatio}
            tone={memRatio > 0.85 ? "run" : "calm"}
            size="sm"
            showPercent
          />
          {l.diskGb !== undefined && (
            <div className="sv-disk-row">
              <span>Disk</span>
              <span className="sv-disk-val" data-hot={diskLow || undefined}>
                {l.diskGb.toFixed(0)} GB free{diskLow ? " · Low" : ""}
              </span>
            </div>
          )}
        </div>
      )}

      {/* Fault shown ONCE right here on the broken machine */}
      {l?.error && !r && <p className="sv-m-error">{l.error}</p>}
      {r?.why && <p className="sv-m-error">{r.why}</p>}
      {s.quiet && up && !r && <p className="sv-m-meta">Not live now: Ichor looks every few seconds instead. {s.quiet}</p>}
      {r && (
        <p className="sv-m-meta">
          Made {span(now - r.made)} ago
          {r.state === "asleep" && r.idle_since ? ` · asleep ${span(now - r.idle_since)}` : ""}
        </p>
      )}

      {/* Agents as sculptural beings with what they do and since when */}
      {agents.length > 0 && (
        <div className="sv-m-agents">
          <span className="sv-m-agents-head">
            {up ? `At work (${agents.length})` : `Last assigned (${agents.length})`}
          </span>
          {shownAgents.map(a => (
            <button
              key={a.key}
              type="button"
              className="sv-m-agent"
              onClick={() => {
                feel("open")
                onOpenAgent(a)
              }}
            >
              <span
                className="sv-being"
                aria-hidden="true"
                ><BeingArt being={a.sigil ?? hashStr(a.who) + 1} level={a.level ?? 1} state={up ? "working" : "resting"} theme={tone === "light" ? "light" : "dark"} size={26} /></span>
              <span className="sv-m-agent-body">
                <span className="sv-m-agent-who">{a.who} · {a.projectName}</span>
                <span className="sv-m-agent-does">{a.does}</span>
                {a.here && <span className="sv-m-agent-here">{a.here}</span>}
              </span>
              <span className="sv-m-agent-time">{formatSince(a.since, now)}</span>
            </button>
          ))}
          {agents.length > 4 && (
            <Button kind="quiet" size="sm" onClick={() => setExpandAgents(v => !v)}>
              {expandAgents ? "Show fewer" : `+ ${agents.length - 4} more`}
            </Button>
          )}
        </div>
      )}

      {other > 0 && <p className="sv-m-meta">{other} {other === 1 ? "agent" : "agents"} of other work {other === 1 ? "runs" : "run"} here too.</p>}

      <div className="sv-m-actions">
        <Button
          kind={away ? "you" : s.on ? "quiet" : "main"}
          size="sm"
          tip={s.on ? "Nothing new starts here. Who works here now goes on." : "New work may start here again."}
          asksFirst={!owner && s.on}
          confirmLabel={other > 0 ? `Pause? ${other} other ${other === 1 ? "agent works" : "agents work"} here` : "Pause for everybody?"}
          onClick={() => order("server", { id: s.id, on: !s.on })}
        >
          {s.on ? (away ? `Pause ${s.id}` : "Pause") : "Use again"}
        </Button>
        {owner && !r && (
          <Button
            kind="quiet"
            size="sm"
            asksFirst
            confirmLabel={`Remove ${s.id}?`}
            onClick={() => order("server.gone", { id: s.id })}
          >
            Remove
          </Button>
        )}
      </div>
    </article>
  )
}

function RentSection({
  settings,
  machines,
  live,
  tasks,
  agentsByServer,
  now,
  onOpenAgent,
}: {
  settings?: Settings
  machines: Server[]
  live: State
  tasks: readonly Task[]
  agentsByServer: Map<string, ActiveDoingEntry[]>
  now: number
  onOpenAgent: (a: ActiveDoingEntry) => void
}) {
  const tone = useArtTone()
  const rent = settings?.rent
  const state = settings?.rent_state
  const [draft, setDraft] = useState<Partial<Record<Limit, string>>>({})

  const save = (e: FormEvent) => {
    e.preventDefault()
    const changed = Object.fromEntries(
      Object.entries(draft)
        .filter(([, v]) => v !== "" && Number.isFinite(Number(v)))
        .map(([k, v]) => [k, Number(v)]),
    )
    if (Object.keys(changed).length && order("rent", changed)) {
      feel("send")
      setDraft({})
    }
  }

  return (
    <section className="sv-rent rent" aria-label="Rented machines">
      <div className="sv-sec-head">
        <span className="sv-sec-title">
          <ArtIcon name="rent-cloud" size={14} tone={tone} />
          <span>Rented ({machines.length})</span>
        </span>
      </div>

      {state?.halted ? (
        <div className="sv-halted">
          <span><strong>Renting is stopped.</strong> No machine will be rented until you resume it.</span>
          <Button kind="you" size="sm" onClick={() => order("rent.go")}>Start renting again</Button>
        </div>
      ) : (
        <p style={{ fontSize: 13, color: "var(--dim)", lineHeight: 1.45 }}>
          {rent?.on
            ? "Rents Agent 37 machines automatically when your own are full, and sleeps them when idle."
            : "Renting is off. Work waits when your own machines are full."}
        </p>
      )}

      {state?.why && !state.halted && <p className="sv-m-error">{state.why}</p>}
      {live.project.filter(p => !p.archived).flatMap(p => [settings?.rents?.[p.id]?.state?.why, settings?.rents?.[p.id]?.key?.why].filter(Boolean).map(w => <p key={`${p.id} ${w}`} className="sv-m-error">{p.name}: {w}</p>))}

      <label className="sv-rent-toggle switch">
        <span>Rent machines when yours are full</span>
        <input
          type="checkbox"
          role="switch"
          checked={!!rent?.on}
          onChange={e => {
            feel("switch")
            order("rent", { on: e.target.checked })
          }}
        />
      </label>

      {state && (
        <div className="sv-spend-line">
          <span>Balance <strong>{money(state.balance_usd)}</strong></span>
          <span>Today <strong>{money(state.day_usd)}</strong>{rent?.day_usd !== undefined ? ` / ${money(rent.day_usd)}` : ""}</span>
          <span>Month <strong>{money(state.month_usd)}</strong>{rent?.month_usd !== undefined ? ` / ${money(rent.month_usd)}` : ""}</span>
        </div>
      )}

      {machines.length > 0 && (
        <div className="sv-machines">
          {machines.map(s => (
            <ForgeCard
              key={s.id}
              s={s}
              live={live}
              tasks={tasks}
              agents={agentsByServer.get(s.id) ?? []}
              now={now}
              onOpenAgent={onOpenAgent}
            />
          ))}
        </div>
      )}

      <div className="sv-m-actions">
        <Button
          kind="quiet"
          size="md"
          asksFirst
          confirmLabel="Yes, stop all work on rented machines"
          icon={<ArtIcon name="stop" size={14} tone={tone} />}
          onClick={() => order("rent.stop")}
        >
          Stop and sleep all
        </Button>
      </div>

      <details className="sv-limits-fold">
        <summary>Limits of renting</summary>
        <form onSubmit={save} style={{ display: "grid", gap: 10 }}>
          <div className="sv-limits-grid">
            {LIMITS.map(([k, label, unit]) => (
              <label key={k} className="sv-field">
                {label}
                <span className="sv-limit-input">
                  <input
                    className="sv-input"
                    type="number"
                    min={0}
                    step="any"
                    inputMode="decimal"
                    value={draft[k] ?? rent?.[k] ?? ""}
                    placeholder="usual"
                    onChange={e => setDraft({ ...draft, [k]: e.target.value })}
                  />
                  {unit && <small>{unit}</small>}
                </span>
              </label>
            ))}
          </div>
          <div className="sv-m-actions">
            <Button type="submit" kind="main" size="sm" disabled={!Object.keys(draft).length}>
              Save limits
            </Button>
            {Object.keys(draft).length > 0 && (
              <Button kind="quiet" size="sm" onClick={() => setDraft({})}>
                Undo typing
              </Button>
            )}
          </div>
        </form>
      </details>
    </section>
  )
}
