/**
 * Schedules: one owner-only page for Ichor's three built-in schedules (Tighten the memory, Learn, Clear away threads),
 * open care suggestions, own-server quiet thread controls, and all owner routines grouped by workspace.
 */
import { Button } from "./game/kit.tsx"
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react"
import { threadText } from "../schedule-text.ts"
import type { Habit, Message, Project, Routine, Schedule, ScheduleId, ScheduleOwn, Server } from "../types.ts"
import { ALL_DAYS, normalizeWhen, sayWhen, validZone } from "../when.ts"
import { feel } from "./effects/feel.ts"
import { ArtIcon } from "./game/world.tsx"
import {
  allZones,
  clockInZone,
  draftFromWhen,
  evaluateDraft,
  formatRun,
  HabitForm,
  HabitRow,
  WhenFields,
  type WhenDraft,
} from "./habits.tsx"
import { order, useLiveSlice } from "./live.ts"
import { interruptedReason, scheduleKinds, scheduleStatus } from "./schedule-status.ts"
import { SuggestionCard } from "./suggestion.tsx"
import { go, Icon, span, Sure, Tile } from "./ui.tsx"
import schedulesCss from "./schedules.css" with { type: "text" }

type BuiltinMeta = {
  id: ScheduleId
  title: string
  what: string
  fallbackWhen: Schedule["when"]
}

const BUILTINS: readonly BuiltinMeta[] = [
  {
    id: "memory",
    title: "Tighten the memory",
    what: "Shortens notes and instructions, joins doubles, and drops what is outdated.",
    fallbackWhen: { days: [...ALL_DAYS], at: "03:00" },
  },
  {
    id: "learn",
    title: "Learn",
    what: "Reads ended quests, Angel findings, and your corrections to propose lessons and skills.",
    fallbackWhen: { days: [...ALL_DAYS], at: "03:30" },
  },
  {
    id: "threads",
    title: "Clear away threads",
    what: "Settles finished Ichor threads and clears safe folders.",
    fallbackWhen: { days: [...ALL_DAYS], every: 360 },
  },
]

function lowerLead(why: string): string {
  const s = why.trim()
  if (!s) return ""
  if (/^(Quest|Another|A |No )/.test(s)) return s[0]!.toLowerCase() + s.slice(1)
  return s
}

function retryTime(at: number, tz: string) {
  const day = new Intl.DateTimeFormat([], { timeZone: validZone(tz) ? tz : undefined })
  return day.format(at) === day.format(Date.now()) ? clockInZone(at, tz) : formatRun(at, tz)
}

function canTakeBack(r: Routine): boolean {
  if (r.undoneAt !== undefined) return false
  if (r.kind === "threads") return (r.state === "done" || r.state === "failed" || r.state === "interrupted") && Boolean(r.threads?.length)
  return r.state === "done" && Boolean(r.undo?.length || r.folder?.save || r.threads?.length)
}

function ownCountLine(own?: ScheduleOwn): string {
  if (!own) return "Not counted yet."
  if (own.why) return ""
  const noun = own.quiet === 1 ? "thread is" : "threads are"
  const dayWord = own.days === 1 ? "day" : "days"
  return `${own.quiet} of your own ${noun} older than ${own.days} ${dayWord} and quiet`
}

export function SchedulesPage() {
  const live = useLiveSlice(s => ({
    state: s.state,
    project: s.project,
    server: s.server,
    message: s.message,
    schedule: s.schedule,
    habit: s.habit,
    routine: s.routine,
    quest: s.quest,
  }))
  const connected = live.state === "open"
  const zones = useMemo(allZones, [])

  const projectById = useMemo(() => new Map(live.project.map(p => [p.id, p])), [live.project])
  const activeProjects = useMemo(
    () => live.project.filter(p => !p.archived).sort((a, b) => a.name.localeCompare(b.name)),
    [live.project],
  )
  const ownServers = useMemo(
    () => live.server.filter(s => !s.rented).sort((a, b) => a.id.localeCompare(b.id)),
    [live.server],
  )

  // Open care suggestion cards stand at the top of the page.
  const openSuggestions = useMemo(
    () => live.message
      .filter(m => m.suggest?.state === "open")
      .sort((a, b) => b.at - a.at || b.id.localeCompare(a.id)),
    [live.message],
  )

  const scheduleById = useMemo(
    () => new Map(live.schedule.map(s => [s.id, s])),
    [live.schedule],
  )

  // Newest message per owner routine (for "what came of the last run").
  const lastHabitMsg = useMemo(() => {
    const map = new Map<string, Message>()
    for (const m of live.message) {
      if (!m.habit) continue
      const prev = map.get(m.habit)
      if (!prev || m.at > prev.at) map.set(m.habit, m)
    }
    return map
  }, [live.message])

  // Group owner routines by workspace.
  const habitGroups = useMemo(() => {
    const byProject = new Map<string, Habit[]>()
    for (const h of live.habit) {
      let arr = byProject.get(h.project)
      if (!arr) byProject.set(h.project, arr = [])
      arr.push(h)
    }
    for (const arr of byProject.values()) arr.sort((a, b) => a.at - b.at)
    return [...byProject.entries()]
      .map(([projectId, list]) => ({ projectId, project: projectById.get(projectId), list }))
      .sort((a, b) => (a.project?.name ?? a.projectId).localeCompare(b.project?.name ?? b.projectId))
  }, [live.habit, projectById])

  const habitCounts = useMemo(() => {
    const map = new Map<string, number>()
    for (const g of habitGroups) map.set(g.projectId, g.list.length)
    return map
  }, [habitGroups])

  const [editingHabit, setEditingHabit] = useState<string | null>(null)

  return (
    <div className="sched-page" data-page-root="schedules">
      <style>{schedulesCss}</style>
      <datalist id="ichor-zones">{zones.map(z => <option key={z} value={z} />)}</datalist>

      <header className="sched-head">
        <div className="sched-head-left">
          <button
            type="button"
            className="icon-button sched-back"
            aria-label="Back to the menu"
            title="Back to the menu"
            onClick={() => {
              feel("switch")
              go("menu")
            }}
          >
            <Icon name="back" />
          </button>
          <ArtIcon name="schedule" size={20} />
          <h1 className="sched-head-title">Schedules</h1>
        </div>
      </header>

      <div className="sched-body">
        {!connected && (
          <p className="sched-offline" role="status">
            Ichor is offline right now. Changes cannot be saved until it connects.
          </p>
        )}

        {openSuggestions.length > 0 && (
          <section className="sched-sec" aria-label="Proposals from care">
            <div className="sched-sec-head">
              <h2>Waiting for your decision</h2>
              <span className="sched-sec-sub">{openSuggestions.length} open</span>
            </div>
            <div className="sched-suggests">
              {openSuggestions.map(m => {
                const p = projectById.get(m.project)
                return (
                  <div key={m.id} className="sched-suggest-wrap">
                    {p && (
                      <div className="sched-suggest-space">
                        <Tile kind="workspace" id={p.id} size={20} />
                        <span>{p.name}</span>
                      </div>
                    )}
                    <SuggestionCard m={m} />
                  </div>
                )
              })}
            </div>
          </section>
        )}

        <section className="sched-sec" aria-label="Built-in schedules">
          <div className="sched-cards">
            {BUILTINS.map(meta => {
              const sched: Schedule = scheduleById.get(meta.id) ?? {
                id: meta.id,
                on: true,
                tz: "UTC",
                when: meta.fallbackWhen,
                from: 0,
              }
              const runs = live.routine
                .filter(r => r.kind === scheduleKinds[meta.id])
                .sort((a, b) => b.at - a.at)
              return (
                <ScheduleCard
                  key={meta.id}
                  meta={meta}
                  schedule={sched}
                  status={scheduleStatus(meta.id, sched, live.routine, live.project)}
                  runs={runs}
                  projectById={projectById}
                  activeProjects={activeProjects}
                  ownServers={meta.id === "threads" ? ownServers : undefined}
                  connected={connected}
                />
              )
            })}
          </div>
        </section>

        <section className="sched-sec" aria-label="Your routines">
          <div className="sched-sec-head">
            <h2>Your routines</h2>
            <span className="sched-sec-sub">Recurring wishes sent to each workspace’s God</span>
          </div>

          {habitGroups.length > 0 ? (
            <div className="sched-ws-groups">
              {habitGroups.map(({ projectId, project, list }) => (
                <div key={projectId} className="sched-ws-group">
                  <div className="sched-ws-head">
                    {project && <Tile kind="workspace" id={project.id} size={24} />}
                    <h3>{project?.name ?? projectId}{project?.archived ? " (archived)" : ""}</h3>
                    <span className="sched-ws-count">{list.length}</span>
                  </div>
                  <ul className="habits">
                    {list.map(h => editingHabit === h.id ? (
                      <li key={h.id} className="habit">
                        <HabitForm
                          project={h.project}
                          initial={h}
                          onDone={() => setEditingHabit(null)}
                          connected={connected}
                        />
                      </li>
                    ) : (
                      <HabitRow
                        key={h.id}
                        h={h}
                        onEdit={() => setEditingHabit(h.id)}
                        lastMessage={lastHabitMsg.get(h.id)}
                        quests={live.quest}
                        projectArchived={!!project?.archived}
                        connected={connected}
                      />
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          ) : (
            <p className="dim">No routines of your own yet.</p>
          )}

          {activeProjects.length > 0 ? (
            <>
              <h3 className="sched-add-head">Add a routine</h3>
              <HabitForm
                projects={activeProjects}
                countsByProject={habitCounts}
                connected={connected}
              />
            </>
          ) : (
            <p className="dim">Add a workspace first to create your own routines.</p>
          )}
        </section>
      </div>
    </div>
  )
}

function ScheduleCard({
  meta,
  schedule,
  status,
  runs,
  projectById,
  activeProjects,
  ownServers,
  connected,
}: {
  meta: BuiltinMeta
  schedule: Schedule
  status: ReturnType<typeof scheduleStatus>
  runs: readonly Routine[]
  projectById: ReadonlyMap<string, Project>
  activeProjects: readonly Project[]
  ownServers?: readonly Server[]
  connected: boolean
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<WhenDraft>(() => draftFromWhen(schedule.when, schedule.tz))

  const { running, failed, workspaceWait, retryAt, retryReason, lastAt, summary } = status

  const placeEntries = useMemo(() => {
    const out: { pid: string; name: string; waits?: { since: number; why: string }; skipped?: { at: number; why: string } }[] = []
    for (const [pid, pl] of Object.entries(schedule.places ?? {})) {
      const p = projectById.get(pid)
      if (p?.archived || p?.care === false) continue
      if (pl.waits || pl.skipped) {
        out.push({ pid, name: p?.name ?? pid, waits: pl.waits, skipped: pl.skipped })
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name))
  }, [schedule.places, projectById])

  const lastSaid = meta.id === "threads" && summary ? threadText(summary) : summary
  const needsWorkspace = meta.id === "memory" || meta.id === "learn"
  const careOff = needsWorkspace ? activeProjects.filter(p => p.care === false).map(p => p.name) : []
  const canRunNow = connected && !running && (!needsWorkspace || activeProjects.length > 0)

  const openEditor = () => {
    setDraft(draftFromWhen(schedule.when, schedule.tz))
    setEditing(true)
  }

  const { when, error } = evaluateDraft(draft)

  const saveTime = (e: FormEvent) => {
    e.preventDefault()
    if (!connected || error) return
    if (order("schedule", { id: schedule.id, when: normalizeWhen(when), tz: draft.tz.trim() })) {
      feel("send")
      setEditing(false)
    }
  }

  // Group folded runs by workspace for memory/learn; flat list for threads.
  const runsByWorkspace = useMemo(() => {
    if (meta.id === "threads") return []
    const map = new Map<string, Routine[]>()
    for (const r of runs) {
      let arr = map.get(r.project)
      if (!arr) map.set(r.project, arr = [])
      if (arr.length < 6) arr.push(r)
    }
    return [...map.entries()]
      .map(([pid, list]) => ({ pid, name: projectById.get(pid)?.name ?? pid, list }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [meta.id, runs, projectById])

  const cardState = running ? "running" : failed ? "failed" : retryAt !== undefined ? "waiting" : undefined

  return (
    <article
      className="sched-card"
      data-schedule={schedule.id}
      data-off={!schedule.on || undefined}
      data-state={cardState}
    >
      <div className="sched-card-head">
        <div className="sched-card-title">
          <h3>
            <span>{meta.title}</span>
            {running && <span className="sched-pill" data-tone="run">Running</span>}
            {!running && failed && <span className="sched-pill" data-tone="bad">Failed</span>}
            {!running && !failed && (workspaceWait || retryAt !== undefined) && (
              <span className="sched-pill" data-tone={retryAt !== undefined ? "quiet" : "wait"}>Waiting</span>
            )}
          </h3>
          <p className="sched-card-desc">{meta.what}</p>
        </div>
        <label className="switch sched-toggle">
          <input
            type="checkbox"
            role="switch"
            checked={schedule.on}
            disabled={!connected}
            aria-label={`${schedule.on ? "Turn off" : "Turn on"} ${meta.title}`}
            onChange={e => {
              feel("switch")
              order("schedule", { id: schedule.id, on: e.target.checked })
            }}
          />
        </label>
      </div>

      <div className="sched-meta">
        <p className="sched-when-line">
          <span>{sayWhen(schedule.when)}</span>
          <span className="sched-tz">{schedule.tz}</span>
        </p>
        <p className="sched-run-line" data-failed={failed || undefined}>
          {retryAt !== undefined ? (
            <span role="status">{meta.id === "threads" ? threadText(retryReason) : retryReason} Trying again at {retryTime(retryAt, schedule.tz)}.</span>
          ) : lastAt ? (
            <><b>Last:</b> {formatRun(lastAt, schedule.tz)}{lastSaid ? ` — ${lastSaid}` : ""}</>
          ) : (
            <>Not run yet.</>
          )}
        </p>
        <p className="sched-run-line">
          {schedule.on && schedule.next ? (
            <><b>Next:</b> {formatRun(schedule.next, schedule.tz)}</>
          ) : (
            <>Off</>
          )}
        </p>
      </div>

      {careOff.length > 0 && (
        <p className="sched-skip-line">Off for {careOff.join(", ")}: only when you press Run now.</p>
      )}

      {placeEntries.length > 0 && (
        <div className="sched-notices">
          {placeEntries.map(pl => (
            <div key={pl.pid} style={{ display: "grid", gap: "var(--space-2)" }}>
              {pl.waits && (
                <p className="sched-wait-line" role="status">
                  <b>{pl.name}:</b> waits since {clockInZone(pl.waits.since, schedule.tz)}, {lowerLead(pl.waits.why)}
                </p>
              )}
              {pl.skipped && (
                <p className="sched-skip-line">
                  <b>{pl.name}:</b> skipped {formatRun(pl.skipped.at, schedule.tz)} — {pl.skipped.why}
                </p>
              )}
            </div>
          ))}
        </div>
      )}

      <div className="sched-actions">
        <Button kind="main" feelKind={false}
          type="button"
          className="go"
          disabled={!canRunNow}
          onClick={() => {
            feel("send")
            order("schedule.run", { id: schedule.id })
          }}
        >
          {running ? "Running…" : "Run now"}
        </Button>
        <Button kind="quiet" feelKind={false}
          type="button"
          className="quiet"
          disabled={!connected}
          aria-expanded={editing}
          onClick={() => (editing ? setEditing(false) : openEditor())}
        >
          {editing ? "Close" : "Change time"}
        </Button>
      </div>

      {editing && (
        <form className="sched-editor" onSubmit={saveTime}>
          <WhenFields draft={draft} onChange={setDraft} disabled={!connected} />
          <div className="orders">
            <Button kind="main" type="submit" className="go" disabled={!connected || !!error}>Save time</Button>
            <Button kind="quiet" feelKind={false} type="button" className="quiet" onClick={() => setEditing(false)}>Cancel</Button>
          </div>
        </form>
      )}

      {ownServers !== undefined && (
        <OwnThreadsSection
          servers={ownServers}
          ownMap={schedule.own}
          connected={connected}
        />
      )}

      <details className="sched-fold">
        <summary className="fold-sum"><Icon name="down" size={14} />Last runs ({runs.length})</summary>
        {!runs.length ? (
          <p className="dim" style={{ marginTop: 8 }}>Nothing has run yet.</p>
        ) : meta.id === "threads" ? (
          <ul className="sched-runs" style={{ marginTop: 8 }}>
            {runs.slice(0, 10).map(r => (
              <RunItem key={r.id} r={r} tz={schedule.tz} connected={connected} />
            ))}
          </ul>
        ) : (
          <div className="sched-runs-groups">
            {runsByWorkspace.map(group => (
              <div key={group.pid} className="sched-runs-ws">
                <h4 className="sched-runs-ws-title">{group.name}</h4>
                <ul className="sched-runs">
                  {group.list.map(r => (
                    <RunItem key={r.id} r={r} tz={schedule.tz} connected={connected} />
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}
      </details>
    </article>
  )
}

function RunItem({ r, tz, connected }: { r: Routine; tz: string; connected: boolean }) {
  const statusText = r.state === "interrupted" ? "interrupted" : r.state === "running"
    ? "under way"
    : r.state === "failed"
      ? "failed"
      : r.state === "undone"
        ? "taken back"
        : r.ended
          ? `took ${span(r.ended - r.at)}`
          : "done"

  const undoable = canTakeBack(r)
  const reason = r.state === "interrupted" ? interruptedReason : r.why

  return (
    <li className="sched-run-item" data-state={r.state} data-routine={r.id}>
      <div className="sched-run-top">
        <div className="sched-run-who">
          <b>{formatRun(r.at, tz)}</b>
          <small>{statusText}</small>
        </div>
        {undoable && (
          <div className="sched-undo-box">
            <Sure
              className="quiet"
              ask={r.kind === "threads" ? "Bring threads back?" : "Take this back?"}
              onYes={() => {
                if (connected) order("routine.undo", { id: r.id })
              }}
            >
              Take back
            </Sure>
          </div>
        )}
      </div>

      {undoable && r.kind === "threads" && (
        <p className="sched-undo-note">
          Threads come back; removed folders do not, and their work is on origin.
        </p>
      )}

      {r.changes?.length ? (
        <ul className="sched-run-changes">
          {r.changes.map((c, i) => <li key={i}>{r.kind === "threads" ? threadText(c) : c}</li>)}
        </ul>
      ) : r.state === "done" && !r.why ? (
        <small>Nothing had to change.</small>
      ) : null}

      {(r.state === "undone" || r.undoneAt !== undefined) && <small>Taken back.</small>}
      {reason && <p className={r.state === "failed" ? "why" : "dim"}>{r.kind === "threads" ? threadText(reason) : reason}</p>}
    </li>
  )
}

function OwnThreadsSection({
  servers,
  ownMap,
  connected,
}: {
  servers: readonly Server[]
  ownMap?: Record<string, ScheduleOwn>
  connected: boolean
}) {
  return (
    <div className="sched-own">
      <div className="sched-own-head">
        <h4>Your own threads</h4>
        <p className="dim" style={{ fontSize: "var(--size-2)" }}>
          They are only put out of the way, never deleted, and their folders are not touched.
        </p>
      </div>
      {!servers.length ? (
        <p className="dim" style={{ fontSize: "var(--size-2)" }}>No own servers yet.</p>
      ) : (
        <ul className="sched-own-list">
          {servers.map(s => (
            <OwnServerRow key={s.id} server={s} own={ownMap?.[s.id]} connected={connected} />
          ))}
        </ul>
      )}
    </div>
  )
}

function OwnServerRow({
  server,
  own,
  connected,
}: {
  server: Server
  own?: ScheduleOwn
  connected: boolean
}) {
  const quietOn = server.quietThreads?.on ?? false
  const storedDays = server.quietThreads?.days ?? 7
  const [daysText, setDaysText] = useState(String(storedDays))
  const [daysError, setDaysError] = useState("")
  const focusedRef = useRef(false)
  const prevStored = useRef(storedDays)

  // Sync from server only when the stored value actually changes and the user is not typing.
  useEffect(() => {
    if (storedDays !== prevStored.current) {
      prevStored.current = storedDays
      if (!focusedRef.current) {
        setDaysText(String(storedDays))
        setDaysError("")
      }
    }
  }, [storedDays])

  const parseDays = (raw: string): number | undefined => {
    const trimmed = raw.trim()
    if (!/^\d+$/.test(trimmed)) return undefined
    const n = Number(trimmed)
    return Number.isInteger(n) && n >= 1 && n <= 365 ? n : undefined
  }

  const commitDays = (raw: string) => {
    const n = parseDays(raw)
    if (n === undefined) {
      setDaysError("Days must be a whole number from 1 to 365.")
      return
    }
    setDaysError("")
    if (n !== storedDays) {
      order("server.quiet", { id: server.id, on: quietOn, days: n })
    }
  }

  const countText = ownCountLine(own)

  return (
    <li className="sched-own-row" data-server={server.id}>
      <div className="sched-own-top">
        <span className="sched-own-name">{server.id}</span>
        {own?.why ? (
          <p className="why" style={{ fontSize: "var(--size-2)" }}>{threadText(own.why)}</p>
        ) : (
          <span className="sched-own-count">{countText}</span>
        )}
      </div>
      <div className="sched-own-controls">
        <label className="switch">
          <input
            type="checkbox"
            role="switch"
            checked={quietOn}
            disabled={!connected}
            aria-label={`Settle your own quiet threads on ${server.id}`}
            onChange={e => {
              const valid = parseDays(daysText) ?? storedDays
              order("server.quiet", { id: server.id, on: e.target.checked, days: valid })
            }}
          />
          <span>Settle them too</span>
        </label>
        <label className="sched-days-field">
          <span>Older than (days)</span>
          <input
            type="number"
            min={1}
            max={365}
            step={1}
            inputMode="numeric"
            value={daysText}
            disabled={!connected}
            aria-label={`Quiet thread days on ${server.id}`}
            onFocus={() => { focusedRef.current = true }}
            onBlur={e => {
              focusedRef.current = false
              commitDays(e.currentTarget.value)
            }}
            onChange={e => {
              setDaysText(e.target.value)
              setDaysError("")
            }}
            onKeyDown={e => {
              if (e.key === "Enter") {
                e.preventDefault()
                e.currentTarget.blur()
              } else if (e.key === "Escape") {
                setDaysText(String(storedDays))
                setDaysError("")
                e.stopPropagation()
              }
            }}
          />
        </label>
      </div>
      {daysError && <p className="why" role="alert">{daysError}</p>}
    </li>
  )
}
