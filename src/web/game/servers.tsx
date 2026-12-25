/**
 * Servers: the machines of a base.
 * Shows load, memory, disk, every active agent (with what it does and since when), away vs fine status,
 * rented machines with costs & limits, and all orders of today with what they cause.
 * Drop-in replacement for src/web/servers.tsx.
 */
import { useMemo, useState, type FormEvent } from "react"
import { eventReason } from "../../status.ts"
import type { Server, Settings, Task } from "../../types.ts"
import { feel } from "../effects/feel.ts"
import { order, useAllTasks, useLive, type State } from "../live.ts"
import { questPath } from "../quest.tsx"
import { clock, go, Icon, money, span } from "../ui.tsx"
import { serverGlance } from "./glance.ts"
import {
  Button,
  Empty,
  formatSince,
  Glyph,
  Hud,
  Meter,
  Now,
  Plate,
  SigilFrame,
  Stats,
  Tag,
  useClock,
  You,
  type Stat,
  type Tone,
} from "./kit.tsx"
import { activeDoingAll, isSameDay, type ActiveDoingEntry } from "./world.tsx"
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
  tone: Tone
  href?: string
  undoRoutineId?: string
}

/** Collects real orders and triggered actions from today along with what each caused. */
export function buildTodayOrders(live: State, tasks: readonly Task[], now: number): TodayOrderItem[] {
  const out: TodayOrderItem[] = []
  const projectMap = new Map(live.project.map(p => [p.id, p]))
  const roomMap = new Map(live.room.map(r => [r.id, r]))

  // 1. Quest events from today (owner actions, deliveries, Judge rounds, pauses, retries, waits)
  const interesting = new Set([
    "posted", "go", "paused", "resumed", "stopped", "delivered", "stuck", "pushing", "passed", "back", "waits",
  ])
  for (const q of live.quest) {
    const p = projectMap.get(q.project)
    if (!p || p.archived) continue
    const r = q.room ? roomMap.get(q.room) : undefined
    const href = questPath(q, r)
    const qTasks = tasks.filter(t => t.quest === q.id)
    for (let i = 0; i < (q.events ?? []).length; i++) {
      const ev = q.events![i]!
      if (!isSameDay(ev.at, now) || !interesting.has(ev.what)) continue
      const detail = eventReason(ev, qTasks)
      let title = ""
      let cause = ""
      let tone: Tone = "calm"
      switch (ev.what) {
        case "posted":
          title = `Posted #${q.n}: ${q.title}`
          cause = `Queued for a Leader to plan${ev.server ? ` on ${ev.server}` : ""}.`
          tone = "run"
          break
        case "go":
          title = `Approved #${q.n}: ${q.title}`
          cause = `Builders started working on the plan${ev.server ? ` on ${ev.server}` : ""}.`
          tone = "run"
          break
        case "paused":
          title = `Paused #${q.n}: ${q.title}`
          cause = detail || "Work halted until you press Resume."
          tone = "wait"
          break
        case "resumed":
          title = `Resumed #${q.n}: ${q.title}`
          cause = "Quest returned to active execution."
          tone = "run"
          break
        case "stopped":
          title = `Stopped #${q.n}: ${q.title}`
          cause = "Quest closed permanently; agents freed."
          tone = "calm"
          break
        case "pushing":
          title = `Pushing #${q.n}: ${q.title}`
          cause = "Sending judged changes to main."
          tone = "run"
          break
        case "passed":
          title = `Judge passed #${q.n}`
          cause = q.state === "push?" ? "Waiting for your Push approval." : "Moving straight to live."
          tone = "done"
          break
        case "back":
          title = `Judge sent #${q.n} back`
          cause = detail || "Opened a repair pass before another Judge round."
          tone = "you"
          break
        case "delivered":
          title = `Delivered #${q.n}: ${q.title}`
          cause = q.built || "Live on main."
          tone = "done"
          break
        case "stuck":
          title = `Quest #${q.n} stuck`
          cause = detail || q.why || "Paused until you retry or steer it."
          tone = "bad"
          break
        case "waits":
          title = `Quest #${q.n} waiting`
          cause = detail || ev.why || "Waiting for capacity or another quest."
          tone = "wait"
          break
      }
      if (title) {
        out.push({
          id: `ev:${q.id}:${i}:${ev.at}`,
          at: ev.at,
          title,
          cause,
          place: ev.server ? `${p.name} · ${ev.server}` : p.name,
          tone,
          href,
        })
      }
    }
  }

  // 2. Care routines run today (tidy / improve) with undo support
  for (const r of live.routine) {
    if (!isSameDay(r.at, now)) continue
    const p = projectMap.get(r.project)
    const kindWord = r.kind === "tidy" ? "Tidy care" : "Improve care"
    const changes = r.changes?.length ?? 0
    out.push({
      id: `routine:${r.id}`,
      at: r.ended ?? r.at,
      title: `${kindWord} on ${p?.name ?? r.project}`,
      cause:
        r.state === "running"
          ? `Running${r.run?.server ? ` on ${r.run.server}` : ""}.`
          : r.state === "undone"
            ? "Changes were rolled back."
            : r.state === "failed"
              ? r.why || "Care run failed."
              : changes > 0
                ? `${changes} ${changes === 1 ? "change" : "changes"} applied.`
                : "Checked workspace — nothing needed changing.",
      place: r.run?.server ? `${p?.name ?? r.project} · ${r.run.server}` : (p?.name ?? r.project),
      tone: r.state === "failed" ? "bad" : r.state === "running" ? "run" : r.state === "done" ? "done" : "calm",
      href: p ? `w/${p.id}/setup` : undefined,
      undoRoutineId: r.state === "done" && r.undo?.length ? r.id : undefined,
    })
  }

  // 3. Rented machines created today
  for (const s of live.server) {
    if (!s.rented || !isSameDay(s.rented.made, now)) continue
    out.push({
      id: `rented:${s.id}:${s.rented.made}`,
      at: s.rented.made,
      title: `Rented machine ${s.id}`,
      cause: s.rented.why || `Started on Agent 37 (now ${s.rented.state}) to absorb overflow work.`,
      place: "Agent 37",
      tone: s.rented.state === "awake" ? "run" : "wait",
    })
  }

  // 4. Habits triggered today
  for (const h of live.habit) {
    if (!h.last || !isSameDay(h.last, now)) continue
    const p = projectMap.get(h.project)
    out.push({
      id: `habit:${h.id}:${h.last}`,
      at: h.last,
      title: `Routine sent to ${p?.name ?? h.project}`,
      cause: h.text.slice(0, 120),
      place: p?.name ?? h.project,
      tone: "calm",
      href: p ? `w/${p.id}` : undefined,
    })
  }

  // 5. Owner messages today that produced an outcome
  for (const m of live.message) {
    if (m.from !== "you" || !m.became || !isSameDay(m.at, now)) continue
    const p = projectMap.get(m.project)
    if (!p || p.archived) continue
    const kindNote =
      m.became.kind === "quest" ? "Created a quest from your message."
      : m.became.kind === "steer" ? "Steered an active quest."
      : m.became.kind === "answer" ? "God answered directly."
      : m.became.why || "Handled by God."
    out.push({
      id: `msg:${m.id}`,
      at: m.at,
      title: `Message to ${p.name}`,
      cause: `${kindNote} “${m.text.slice(0, 80)}”`,
      place: p.name,
      tone: m.became.kind === "quest" ? "run" : "calm",
      href: m.room ? `r/${m.room}/chat/${m.id}` : `w/${m.project}/chat/${m.id}`,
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
  const nav = onGo ?? go

  const [adding, setAdding] = useState(false)
  const [showAllAgents, setShowAllAgents] = useState(false)
  const [showAllOrders, setShowAllOrders] = useState(false)

  const byName = (a: Server, b: Server) => a.id.localeCompare(b.id)
  const own = useMemo(() => live.server.filter(s => !s.rented).sort(byName), [live.server])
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
  const totalCores = awakeAll.reduce((n, s) => n + (s.load?.cores ?? 0), 0)
  const totalLoad = awakeAll.reduce((n, s) => n + (s.load?.load1 ?? 0), 0)
  const totalFreeGb = awakeAll.reduce((n, s) => n + (s.load?.freeGb ?? 0), 0)

  const hudTone: Tone =
    awayOwn.length > 0 ? "bad"
    : settings?.rent_state?.halted ? "you"
    : allAgents.length > 0 ? "run"
    : awakeAll.length > 0 ? "done"
    : "wait"

  const hudState =
    awayOwn.length > 0 ? `${awayOwn.length} away`
    : settings?.rent_state?.halted ? "Renting halted"
    : allAgents.length > 0 ? `${allAgents.length} agents running`
    : awakeAll.length > 0 ? `${awakeAll.length} awake`
    : "No servers awake"

  const hudGets =
    awayOwn.length > 0
      ? `${awayOwn.map(s => s.id).join(", ")} cannot be reached. ${awakeAll.length} other ${awakeAll.length === 1 ? "machine is" : "machines are"} awake.`
      : awakeAll.length > 0
        ? `${awakeAll.length} base ${awakeAll.length === 1 ? "machine" : "machines"} awake, ${allAgents.length} ${allAgents.length === 1 ? "agent" : "agents"} at work, ${todayOrders.length} orders today.`
        : "Add your own server or turn on renting so Gods and builders have room to run."

  const baseStats: Stat[] = [
    { key: "awake", name: "Awake", value: `${awakeAll.length}/${live.server.length}`, tip: "Machines currently online and ready for turns.", tone: awayOwn.length > 0 ? "bad" : awakeAll.length > 0 ? "done" : "wait" },
    { key: "agents", name: "Agents now", value: String(allAgents.length), tip: "Gods, Leaders, builders, checkers and Judges actively running.", tone: allAgents.length > 0 ? "run" : "calm" },
    { key: "cpu", name: "CPU load", value: totalCores > 0 ? `${totalLoad.toFixed(1)}/${totalCores}` : "—", tip: "Total 1-minute load average across awake cores." },
    { key: "ram", name: "Free RAM", value: totalCores > 0 ? `${totalFreeGb.toFixed(0)} GB` : "—", tip: "Available memory across awake machines." },
    { key: "rent", name: "Rented today", value: settings?.rent_state ? money(settings.rent_state.day_usd) : "$0.00", tip: "Amount spent today on Agent 37 rented machines." },
    { key: "orders", name: "Orders today", value: String(todayOrders.length), tip: "Total orders, deliveries, care runs and rentals today." },
  ]

  const visibleAgents = showAllAgents ? allAgents : allAgents.slice(0, 3)
  const visibleOrders = showAllOrders ? todayOrders : todayOrders.slice(0, 6)

  return (
    <div className="sv-page" data-servers="true">
      <div className="sv-shell">
        <Hud
          title="Servers"
          gets={hudGets}
          state={hudState}
          tone={hudTone}
          back={undefined}
          crumb={
            <Button
              kind="quiet"
              size="sm"
              className="sv-back-phone"
              aria-label="Back to the menu"
              icon={<Glyph name="back" size={14} />}
              onClick={() => (onBack ? onBack() : nav("menu"))}
            >
              Menu
            </Button>
          }
          extra={
            <Button
              kind="main"
              size="sm"
              icon={<Icon name="plus" size={14} />}
              onClick={() => setAdding(v => !v)}
            >
              {adding ? "Cancel" : "Add server"}
            </Button>
          }
        />

        {/* Immediate gold alert if any own server is away or renting is halted */}
        {awayOwn.length > 0 && (
          <You
            title="Server unreachable"
            text={`${awayOwn.map(s => `${s.id}${s.load?.error ? ` (${s.load.error})` : ""}`).join(" · ")}. Pause it so new work skips straight to healthy machines.`}
            moves={awayOwn.map(s => ({
              id: `pause:${s.id}`,
              say: `Pause ${s.id}`,
              tip: `Pause ${s.id} until SSH recovers.`,
              main: awayOwn.length === 1,
            }))}
            onMove={m => {
              const sid = m.id.slice(6)
              order("server", { id: sid, on: false })
            }}
          />
        )}

        {settings?.rent_state?.halted && (
          <You
            title="Rented machines halted"
            text="Everything rented is stopped. No machine will be rented until you start renting again."
            moves={[{ id: "rent.go", say: "Start renting again", tip: "Resume automatic renting when own servers are full.", main: true }]}
            onMove={() => { order("rent.go") }}
          />
        )}

        <Stats items={baseStats} label="Base capacity" />

        <div className="sv-grid">
          <div className="sv-main">
            {/* ADD SERVER FORM */}
            {adding && (
              <Plate tone="run" cut="md" className="sv-sec">
                <span className="sv-sec-title" data-tone="run">Add a machine</span>
                <form
                  className="sv-form"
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
              </Plate>
            )}

            {/* YOUR OWN MACHINES */}
            <section className="sv-sec" aria-label="Own servers">
              <div className="sv-sec-head">
                <span className="sv-sec-title">Your base machines ({own.length})</span>
              </div>

              {own.length === 0 ? (
                <Empty
                  title="No server of your own yet"
                  text="Work waits until you add a server of your own, or turn on rented machines below."
                  tone="wait"
                  action={<Button kind="main" size="sm" onClick={() => setAdding(true)}>Add a server</Button>}
                />
              ) : (
                <div className="sv-machines">
                  {own.map(s => (
                    <MachineCard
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

            {/* RENTED MACHINES & LIMITS */}
            <RentSection
              settings={settings}
              machines={rented}
              live={live}
              tasks={tasks}
              agentsByServer={agentsByServer}
              now={now}
              onOpenAgent={a => nav(a.href)}
            />
          </div>

          <div className="sv-side">
            {/* ALL AGENTS AT WORK */}
            <Plate tone={allAgents.length > 0 ? "run" : "calm"} cut="md" className="sv-sec">
              <div className="sv-sec-head">
                <span className="sv-sec-title" data-tone={allAgents.length > 0 ? "run" : "calm"}>
                  Agents at work
                </span>
                <span className="gk-num" style={{ fontSize: 11.5, color: "var(--dim)" }}>
                  {allAgents.length > visibleAgents.length ? `${visibleAgents.length} of ${allAgents.length} active` : `${allAgents.length} active`}
                </span>
              </div>
              {allAgents.length > 0 ? (
                <>
                  <Now
                    items={visibleAgents}
                    label="Agents at work"
                    now={now}
                    onSelect={d => {
                      const entry = allAgents.find(x => x.key === d.key)
                      if (entry?.href) nav(entry.href)
                    }}
                  />
                  {allAgents.length > 3 && (
                    <Button kind="quiet" size="sm" onClick={() => setShowAllAgents(v => !v)}>
                      {showAllAgents ? "Show fewer" : `Show all ${allAgents.length} active`}
                    </Button>
                  )}
                </>
              ) : (
                <Empty
                  title="All machines idle"
                  text="No God, Leader, builder or Judge is running a turn right now."
                  tone="calm"
                />
              )}
            </Plate>

            {/* ALL ORDERS OF TODAY WITH WHAT THEY CAUSE */}
            <Plate tone="calm" cut="md" className="sv-sec" aria-label="Orders of today">
              <div className="sv-sec-head">
                <span className="sv-sec-title">Orders of today ({todayOrders.length})</span>
                {todayOrders.length > 6 && (
                  <Button kind="quiet" size="sm" onClick={() => setShowAllOrders(v => !v)}>
                    {showAllOrders ? "Show fewer" : `All ${todayOrders.length}`}
                  </Button>
                )}
              </div>
              {visibleOrders.length === 0 ? (
                <p style={{ fontSize: 13, color: "var(--dim)" }}>No orders recorded yet today.</p>
              ) : (
                <div className="sv-orders">
                  {visibleOrders.map(item => (
                    <div key={item.id} className="sv-order" data-tone={item.tone}>
                      <div className="sv-order-top">
                        <span className="sv-order-title">{item.title}</span>
                        <time className="sv-order-time">{clock(item.at)}</time>
                      </div>
                      <p className="sv-order-cause">{item.cause}</p>
                      <div className="sv-order-foot">
                        <Tag tone={item.tone}>{item.place}</Tag>
                        <div style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>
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
                    </div>
                  ))}
                </div>
              )}
            </Plate>
          </div>
        </div>
      </div>
    </div>
  )
}

function MachineCard({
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
  const [expandAgents, setExpandAgents] = useState(false)
  const sg = useMemo(
    () => serverGlance(s, { quests: live.quest, tasks, projects: live.project, leaders: live.leader, now }),
    [s, live.quest, tasks, live.project, live.leader, now],
  )
  const l = s.load
  const r = s.rented
  const up = !!(l?.online && (!r || r.state === "awake"))
  const away = !!(s.on && !r && l && !l.online)
  const turns = up ? Math.max(agents.length, sg.running.length, l?.turns ?? 0) : 0
  const shownAgents = expandAgents ? agents : agents.slice(0, 3)

  const stateLabel =
    up && turns > 0
      ? `${sg.state} · ${turns} ${turns === 1 ? "agent" : "agents"}`
      : sg.state

  const tone: Tone = sg.tone

  const cpuRatio = up && l ? l.load1 / Math.max(1, l.cores) : 0
  const memRatio = up && l ? 1 - l.freeGb / Math.max(1, l.totalGb) : 0
  const diskLow = up && l?.diskGb !== undefined && l.diskGb < 10

  return (
    <Plate
      as="article"
      tone={tone}
      cut="md"
      className="sv-machine machine"
      data-down={!up || !s.on || undefined}
      data-away={away || undefined}
    >
      <div className="sv-mhead">
        <div className="sv-mhead-left">
          <h3 className="sv-mname">{s.id}</h3>
          <span className="sv-mssh">{r ? `Agent 37 · ${r.instance}` : s.ssh ? `ssh ${s.ssh}` : "This machine"}</span>
        </div>
        <Tag
          tone={tone}
          pulse={up && s.on && turns > 0}
          shape={tone === "done" ? "check" : tone === "bad" ? "repair" : "dot"}
        >
          {stateLabel}
        </Tag>
      </div>

      {up && l && (
        <div className="sv-meters">
          <Meter
            label={`Processors · ${l.load1.toFixed(1)} of ${l.cores}`}
            value={cpuRatio}
            tone={cpuRatio > 0.85 ? "you" : "run"}
            size="sm"
            showPercent
          />
          <Meter
            label={`Memory · ${l.freeGb.toFixed(0)} GB free of ${l.totalGb.toFixed(0)} GB`}
            value={memRatio}
            tone={memRatio > 0.85 ? "you" : "calm"}
            size="sm"
            showPercent
          />
          {l.diskGb !== undefined && (
            <div className="sv-disk-row">
              <span>Disk free</span>
              <span className="sv-disk-val" data-hot={diskLow || undefined}>
                {l.diskGb.toFixed(0)} GB{diskLow ? " · Low" : ""}
              </span>
            </div>
          )}
        </div>
      )}

      {l?.error && !r && <p className="sv-m-why">{l.error}</p>}
      {r?.why && <p className="sv-m-why">{r.why}</p>}
      {r && (
        <p className="sv-m-meta">
          Rented at Agent 37 · made {span(now - r.made)} ago
          {r.state === "asleep" && r.idle_since ? ` · asleep ${span(now - r.idle_since)}` : ""}
        </p>
      )}

      {/* Active agents running specifically on this machine */}
      {agents.length > 0 && (
        <div className="sv-m-agents">
          <span className="sv-m-agents-head">
            {up ? `Running here (${agents.length})` : `Assigned before disconnect (${agents.length})`}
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
              <SigilFrame sigil={a.sigil} kind={a.kind} tone="run" size={26} active={up} />
              <span className="sv-m-agent-body">
                <span className="sv-m-agent-who">{a.who} · {a.projectName}</span>
                <span className="sv-m-agent-does">{a.does}</span>
              </span>
              <span className="sv-m-agent-time">{formatSince(a.since, now)}</span>
            </button>
          ))}
          {agents.length > 3 && (
            <Button kind="quiet" size="sm" onClick={() => setExpandAgents(v => !v)}>
              {expandAgents ? "Show fewer" : `+ ${agents.length - 3} more on ${s.id}`}
            </Button>
          )}
        </div>
      )}

      <div className="sv-m-actions">
        <Button
          kind={s.on ? "quiet" : "main"}
          size="sm"
          onClick={() => order("server", { id: s.id, on: !s.on })}
        >
          {s.on ? "Pause" : "Use again"}
        </Button>
        {!r && (
          <Button
            kind="danger"
            size="sm"
            asksFirst
            confirmLabel={`Remove ${s.id}?`}
            onClick={() => order("server.gone", { id: s.id })}
          >
            Remove
          </Button>
        )}
      </div>
    </Plate>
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

  const dayCap = rent?.day_usd ?? 0
  const monthCap = rent?.month_usd ?? 0
  const dayRatio = state && dayCap > 0 ? Math.min(1, state.day_usd / dayCap) : 0
  const monthRatio = state && monthCap > 0 ? Math.min(1, state.month_usd / monthCap) : 0

  return (
    <Plate as="section" tone={state?.halted ? "you" : rent?.on ? "calm" : "wait"} cut="lg" className="sv-sec rent" aria-label="Rented machines">
      <div className="sv-sec-head">
        <span className="sv-sec-title">Rented machines ({machines.length})</span>
        <Tag tone={state?.halted ? "you" : rent?.on ? "done" : "wait"}>
          {state?.halted ? "Halted" : rent?.on ? "Auto-rent on" : "Renting off"}
        </Tag>
      </div>

      <p style={{ fontSize: 13.5, color: "var(--dim)", lineHeight: 1.45 }}>
        {rent?.on
          ? "When your own servers are full, Ichor rents machines at Agent 37 and puts them to sleep when idle. They never hold your keys."
          : "Renting is off. Work waits when your own servers are full."}
      </p>

      {state?.why && !state.halted && <p className="sv-m-why">{state.why}</p>}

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
        <div className="sv-costs">
          <div className="sv-cost">
            <span className="sv-cost-label">Balance</span>
            <b className="sv-cost-val">{money(state.balance_usd)}</b>
            <span className="sv-cost-cap">Agent 37 credit</span>
          </div>
          <div className="sv-cost">
            <span className="sv-cost-label">Today</span>
            <b className="sv-cost-val">{money(state.day_usd)}</b>
            {rent?.day_usd !== undefined && (
              <>
                <span className="sv-cost-cap">of {money(rent.day_usd)}</span>
                <Meter value={dayRatio} tone={dayRatio > 0.85 ? "you" : "run"} size="sm" label="Daily spend" />
              </>
            )}
          </div>
          <div className="sv-cost">
            <span className="sv-cost-label">This month</span>
            <b className="sv-cost-val">{money(state.month_usd)}</b>
            {rent?.month_usd !== undefined && (
              <>
                <span className="sv-cost-cap">of {money(rent.month_usd)}</span>
                <Meter value={monthRatio} tone={monthRatio > 0.85 ? "you" : "run"} size="sm" label="Monthly spend" />
              </>
            )}
          </div>
        </div>
      )}

      {machines.length > 0 && (
        <div className="sv-machines">
          {machines.map(s => (
            <MachineCard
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
          kind="danger"
          size="lg"
          asksFirst
          confirmLabel="Yes, stop all work on rented machines"
          icon={<Icon name="stop" size={15} />}
          onClick={() => order("rent.stop")}
        >
          Stop and sleep all
        </Button>
      </div>

      <details className="sv-limits-fold">
        <summary>Limits of renting</summary>
        <form onSubmit={save} style={{ display: "grid", gap: 12 }}>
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
            <Button type="submit" kind="main" disabled={!Object.keys(draft).length}>
              Save limits
            </Button>
            {Object.keys(draft).length > 0 && (
              <Button kind="quiet" onClick={() => setDraft({})}>
                Undo typing
              </Button>
            )}
          </div>
        </form>
      </details>
    </Plate>
  )
}
