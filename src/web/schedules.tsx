/**
 * Schedules: one owner-only surface (embedded inline in Settings > Schedules and reachable via #schedules)
 * for Ichor's three built-in schedules (Tighten the memory, Learn, Clear away threads),
 * open care suggestions, own-server quiet thread controls, and all owner routines grouped by workspace.
 * Layout, progressive disclosure, natural schedule choices, and starter templates mirror T3 Code's
 * Scheduled Tasks settings surface inside Ichor's forged dark War Table UI.
 */
import { Button, Tabs, Tag } from "./game/kit.tsx"
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react"
import { isOwner } from "../rights.ts"
import { threadText } from "../schedule-text.ts"
import type { Habit, Message, Project, Routine, Schedule, ScheduleId, ScheduleOwn, Server, When } from "../types.ts"
import { ALL_DAYS, normalizeWhen, sayWhen, validZone } from "../when.ts"
import { feel } from "./effects/feel.ts"
import {
  allZones,
  browserZone,
  clockInZone,
  draftFromWhen,
  evaluateDraft,
  formatRun,
  HabitForm,
  HabitRow,
  WhenFields,
  type WhenDraft,
} from "./habits.tsx"
import { change, order, useLiveSlice } from "./live.ts"
import { Unfinished, useUnfinished } from "./settings/unfinished.tsx"
import { scheduleWorkspace, settingsReturn, settingsWorkspace } from "./settings/origin.ts"
import { scheduleAttention } from "./settings/schedule-summary.ts"
import { RoutineCreateDialog } from "./routine-create.tsx"
import {
  CareRunModelDetails,
  RoutineErrorText,
  RoutineModelField,
  routineModelPayload,
  RoutineSavedModel,
  UNCHANGED_MODEL_DRAFT,
  type RoutineModelDraft,
} from "./routine-model.tsx"
import {
  interruptedReason,
  scheduleKinds,
  scheduleStatus,
  type ThreadRunProjection,
  type ThreadRunStatus,
} from "./schedule-status.ts"
import { SuggestionCard } from "./suggestion.tsx"
import { go, Icon, span, Sure, Tile } from "./ui.tsx"
import habitsCss from "./habits.css" with { type: "text" }
import schedulesCss from "./schedules.css" with { type: "text" }

type BuiltinMeta = {
  id: ScheduleId
  title: string
  what: string
  fallbackWhen: Schedule["when"]
  presets: readonly SchedulePreset[]
}

type SchedulePreset = {
  id: string
  label: string
  when: When
}

type RoutineTemplate = {
  id: string
  icon: "inbox" | "check" | "repair"
  title: string
  badge: string
  wish: string
  when: When
}

const CARE_PRESETS: readonly SchedulePreset[] = [
  { id: "daily-0300", label: "Daily 03:00", when: { days: [...ALL_DAYS], at: "03:00" } },
  { id: "daily-0330", label: "Daily 03:30", when: { days: [...ALL_DAYS], at: "03:30" } },
  { id: "weekdays-0800", label: "Weekdays 08:00", when: { days: [1, 2, 3, 4, 5], at: "08:00" } },
  { id: "every-6h", label: "Every 6 hours", when: { days: [...ALL_DAYS], every: 360 } },
]

const THREAD_PRESETS: readonly SchedulePreset[] = [
  { id: "every-30m", label: "Every 30 min", when: { days: [...ALL_DAYS], every: 30 } },
  { id: "every-1h", label: "Every hour", when: { days: [...ALL_DAYS], every: 60 } },
  { id: "every-4h", label: "Every 4 hours", when: { days: [...ALL_DAYS], every: 240 } },
  { id: "every-6h", label: "Every 6 hours", when: { days: [...ALL_DAYS], every: 360 } },
]

const ROUTINE_TEMPLATES: readonly RoutineTemplate[] = [
  {
    id: "morning-checkin",
    icon: "inbox",
    title: "Morning check-in",
    badge: "Weekdays at 08:30",
    wish: "Tell me which quests are open, waiting on me, or stuck overnight.",
    when: { days: [1, 2, 3, 4, 5], at: "08:30" },
  },
  {
    id: "daily-summary",
    icon: "check",
    title: "Daily delivery summary",
    badge: "Daily at 18:00",
    wish: "Summarize what went live today and flag any follow-ups.",
    when: { days: [...ALL_DAYS], at: "18:00" },
  },
  {
    id: "watch-checks",
    icon: "repair",
    title: "Watch failing checks",
    badge: "Every 6 hours",
    wish: "Check for recent failed runs or regressions and list what needs fixing.",
    when: { days: [...ALL_DAYS], every: 360 },
  },
]

const BUILTINS: readonly BuiltinMeta[] = [
  {
    id: "memory",
    title: "Tighten the memory",
    what: "Shortens notes and instructions, joins doubles, and drops what is outdated.",
    fallbackWhen: { days: [...ALL_DAYS], at: "03:00" },
    presets: CARE_PRESETS,
  },
  {
    id: "learn",
    title: "Learn",
    what: "Reads ended quests, Angel findings, and your corrections to propose lessons and skills.",
    fallbackWhen: { days: [...ALL_DAYS], at: "03:30" },
    presets: CARE_PRESETS,
  },
  {
    id: "threads",
    title: "Clear away threads",
    what: "Settles finished Ichor threads and clears safe folders.",
    fallbackWhen: { days: [...ALL_DAYS], every: 360 },
    presets: THREAD_PRESETS,
  },
]

function matchesPreset(draft: WhenDraft, preset: SchedulePreset): boolean {
  const target = draftFromWhen(preset.when, draft.tz)
  if (draft.mode !== target.mode) return false
  if (draft.days.length !== target.days.length || draft.days.some((d, i) => d !== target.days[i])) return false
  if (draft.mode === "at") return draft.at.trim() === target.at
  if (draft.mode === "hours") return draft.hours.trim() === target.hours && !draft.from.trim() && !draft.to.trim()
  return draft.minutes.trim() === target.minutes && !draft.from.trim() && !draft.to.trim()
}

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

export function SchedulesPage({ setting }: { setting?: string }) {
  const embedded = Boolean(setting)
  const project = embedded ? settingsWorkspace() : scheduleWorkspace()
  const scope = embedded
    ? JSON.stringify(["schedules", project])
    : (project || settingsReturn("schedules"))
      ? JSON.stringify(["schedules", project])
      : undefined
  return <Unfinished scope={scope}><Schedules project={project} setting={setting} /></Unfinished>
}

function Schedules({ project: launch, setting }: { project?: string; setting?: string }) {
  const live = useLiveSlice(s => ({
    me: s.me,
    state: s.state,
    project: s.project,
    server: s.server,
    message: s.message,
    schedule: s.schedule,
    habit: s.habit,
    routine: s.routine,
    quest: s.quest,
  }))
  const embedded = Boolean(setting)
  const back = !embedded ? settingsReturn("schedules") : undefined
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

  const messagesById = useMemo(() => new Map(live.message.map(m => [m.id, m])), [live.message])

  // Group habit messages by workspace and habit, newest first, for recent history and model facts.
  const habitMsgs = useMemo(() => {
    const map = new Map<string, Message[]>()
    for (const m of live.message) {
      if (!m.habit) continue
      const key = `${m.project}\0${m.habit}`
      let arr = map.get(key)
      if (!arr) map.set(key, arr = [])
      arr.push(m)
    }
    for (const arr of map.values()) arr.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id))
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

  const [filter, setFilter] = useUnfinished("filter", "all")
  const [creating, setCreating] = useState(false)
  const [, setNewHabitDraft] = useUnfinished<unknown>("editing:habit:new", undefined)
  const cards = useMemo(() => BUILTINS.map(meta => {
    const schedule = scheduleById.get(meta.id) ?? {
      id: meta.id, on: false, tz: "UTC", when: meta.fallbackWhen, from: 0,
    }
    const status = scheduleStatus(meta.id, schedule, live.routine, live.project)
    const runs = live.routine.filter(r => r.kind === scheduleKinds[meta.id]).sort((a, b) => b.at - a.at)
    const attention = status.failed || status.workspaceFailures.length > 0 || status.workspaceWait || status.retryAt !== undefined
      || (schedule.on && (Object.entries(schedule.places ?? {}).some(([pid, place]) =>
        !!place.skipped && projectById.has(pid) && !projectById.get(pid)?.archived && projectById.get(pid)?.care !== false)
      || ownServers.some(server => meta.id === "threads" && !!schedule.own?.[server.id]?.why)))
    return { meta, schedule, status, runs, attention }
  }).sort((a, b) => Number(b.attention) - Number(a.attention)), [scheduleById, live.routine, live.project, projectById, ownServers])
  const habitAttention = (h: Habit) => {
    const msgs = habitMsgs.get(`${h.project}\0${h.id}`) ?? []
    const gw = projectById.get(h.project)?.godWait
    return !!h.skipped || msgs[0]?.became?.kind === "dropped" || !!gw?.notes?.some(id => msgs.some(m => m.id === id))
  }
  const show = (attention: boolean, on: boolean) => filter === "all" || (filter === "attention" && attention) || (filter === "paused" && !on)
  const attentionCount = cards.filter(c => c.attention).length + live.habit.filter(habitAttention).length
  const pausedCount = cards.filter(c => !c.schedule.on).length
    + live.habit.filter(h => !h.on || projectById.get(h.project)?.archived).length
  const [editingHabit, setEditingHabit] = useUnfinished<string | null>("habit", null)
  const summaryAttention = useMemo(() => scheduleAttention(live), [live])

  if (!isOwner(live.me)) return null

  const createButton = activeProjects.length > 0 && (
    <Button kind="main" size="sm" className="sched-create" icon={<Icon name="plus" size={14} />}
      aria-haspopup="dialog" onClick={event => {
        event.currentTarget.focus({ preventScroll: true })
        setCreating(true)
      }}>New routine</Button>
  )

  const useTemplate = (tpl: RoutineTemplate, trigger: HTMLElement) => {
    trigger.focus({ preventScroll: true })
    setNewHabitDraft({
      sentence: "",
      wish: tpl.wish,
      wishEdited: true,
      draft: draftFromWhen(tpl.when, browserZone()),
      modelDraft: UNCHANGED_MODEL_DRAFT,
    })
    setCreating(true)
  }

  return (
    <div className="sched-page" data-page-root="schedules" data-embedded={embedded ? "" : undefined}>
      <style>{schedulesCss}</style>
      <style>{habitsCss}</style>
      <datalist id="ichor-zones">{zones.map(z => <option key={z} value={z} />)}</datalist>

      {!embedded && (
        <header className="sched-head">
          <div className="sched-head-left">
            <Button kind="quiet" size="sm" className="sched-back" aria-label={back ? "Back to Settings" : "Back to the menu"}
              icon={<Icon name="back" />} onClick={() => go(settingsReturn("schedules") ?? "menu")}>Back</Button>
            <h1 className="sched-head-title">Schedules</h1>
          </div>
          {createButton}
        </header>
      )}

      <div className="sched-body">
        {!connected && (
          <p className="sched-offline" role="status">
            Ichor is offline right now. Changes cannot be saved until it connects.
          </p>
        )}

        {embedded && connected && summaryAttention && (
          <p className="st-note sched-status-note" data-bad={summaryAttention.tone === "bad" ? "" : undefined} role="status">
            {summaryAttention.label}.
          </p>
        )}

        <div className="sched-toolbar" data-setting={setting}>
          <Tabs className="sched-filters" label="Filter schedules" value={filter} onChange={setFilter}
            items={[
              { id: "all", label: "All" },
              { id: "attention", label: "Needs attention", count: attentionCount, tone: attentionCount ? "bad" : undefined },
              { id: "paused", label: "Paused", count: pausedCount },
            ]} />
          {embedded && createButton}
        </div>

        {filter === "attention" && !attentionCount && <p className="dim sched-empty-filter" role="status">No schedules need attention.</p>}
        {filter === "paused" && !pausedCount && <p className="dim sched-empty-filter" role="status">No paused schedules.</p>}

        {openSuggestions.length > 0 && (
          <section className="sched-sec" aria-label="Proposals from care" hidden={filter !== "all"}>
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

        <section className="sched-sec" aria-label="Built-in schedules"
          hidden={!cards.some(c => show(c.attention, c.schedule.on))}>
          <div className="sched-sec-head">
            <h2>Built-in schedules</h2>
            <span className="sched-sec-sub">Automatic maintenance and thread cleanup</span>
          </div>
          <div className="sched-cards">
            {cards.map(({ meta, schedule, status, runs, attention }) => (
              <ScheduleCard key={meta.id} meta={meta} schedule={schedule} status={status} runs={runs}
                projectById={projectById} activeProjects={activeProjects}
                ownServers={meta.id === "threads" ? ownServers : undefined}
                connected={connected} hidden={!show(attention, schedule.on)} />
            ))}
          </div>
        </section>

        <section className="sched-sec" aria-label="Your routines"
          hidden={filter !== "all" && !habitGroups.some(g => g.list.some(h => show(habitAttention(h), h.on && !g.project?.archived)))}>
          <div className="sched-sec-head">
            <h2>Your routines</h2>
            <span className="sched-sec-sub">Recurring wishes sent to each workspace’s God</span>
          </div>

          {habitGroups.length > 0 ? (
            <div className="sched-ws-groups">
              {habitGroups.map(({ projectId, project, list }) => (
                <div key={projectId} className="sched-ws-group"
                  hidden={!list.some(h => show(habitAttention(h), h.on && !project?.archived))}>
                  <div className="sched-ws-head">
                    {project && <Tile kind="workspace" id={project.id} size={22} />}
                    <h3>{project?.name ?? projectId}{project?.archived ? " (archived)" : ""}</h3>
                    <span className="sched-ws-count">{list.length}</span>
                  </div>
                  <ul className="habits">
                    {list.map(h => editingHabit === h.id ? (
                      <li key={h.id} className="habit" hidden={!show(habitAttention(h), h.on && !project?.archived)}>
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
                        hidden={!show(habitAttention(h), h.on && !project?.archived)}
                        h={h}
                        onEdit={() => setEditingHabit(h.id)}
                        messages={habitMsgs.get(`${h.project}\0${h.id}`) ?? []}
                        project={project}
                        messagesById={messagesById}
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
            <div className="sched-empty-block">
              <div className="sched-empty-card">
                <p className="sched-empty-title">No routines of your own yet.</p>
                <p className="dim">
                  {activeProjects.length > 0
                    ? "A routine sends a recurring wish to a workspace’s God on your schedule."
                    : "Add a workspace first to create your own routines."}
                </p>
              </div>
              {activeProjects.length > 0 && (
                <div className="sched-templates-wrap">
                  <h3 className="sched-templates-head">Start from an example</h3>
                  <div className="sched-templates">
                    {ROUTINE_TEMPLATES.map(tpl => (
                      <div key={tpl.id} className="sched-template">
                        <div className="sched-template-top">
                          <Icon name={tpl.icon} size={15} />
                          <Tag tone="calm">{tpl.badge}</Tag>
                        </div>
                        <p className="sched-template-title">{tpl.title}</p>
                        <p className="sched-template-desc">{tpl.wish}</p>
                        <div className="sched-template-foot">
                          <Button kind="quiet" size="sm" onClick={e => useTemplate(tpl, e.currentTarget)}>Use template</Button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </section>
      </div>
      <RoutineCreateDialog project={launch} open={creating} close={() => setCreating(false)} projects={activeProjects}
        counts={habitCounts} connected={connected} />
    </div>
  )
}

const THREAD_PAGE_INITIAL = 10
const THREAD_PAGE_STEP = 20

function threadTagTone(status: ThreadRunStatus): "run" | "done" | "bad" | "wait" | "calm" {
  if (status === "running" || status === "recovering") return "run"
  if (status === "recovered" || status === "done") return "done"
  if (status === "failed") return "bad"
  if (status === "paused_for_update" || status === "waiting" || status === "unresolved") return "wait"
  return "calm"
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
  hidden,
}: {
  meta: BuiltinMeta
  schedule: Schedule
  status: ReturnType<typeof scheduleStatus>
  runs: readonly Routine[]
  projectById: ReadonlyMap<string, Project>
  activeProjects: readonly Project[]
  ownServers?: readonly Server[]
  connected: boolean
  hidden: boolean
}) {
  const [pending, setPending] = useUnfinished<"run" | "save" | "toggle" | null>(`pending:${meta.id}`, null)
  const sending = useRef(false)
  const [feedback, setFeedback] = useUnfinished<{ text: string; error?: boolean; offline?: boolean } | undefined>(`feedback:${meta.id}`, undefined)
  const [editing, setEditing] = useUnfinished(`editing:${meta.id}`, false)
  const [visibleRuns, setVisibleRuns] = useState(THREAD_PAGE_INITIAL)
  const [draft, setDraft] = useUnfinished<WhenDraft>(`time:${meta.id}`, () => draftFromWhen(schedule.when, schedule.tz))
  const [modelDraft, setModelDraft] = useUnfinished<RoutineModelDraft>(`model:${meta.id}`, UNCHANGED_MODEL_DRAFT)

  const { running, recovering, failed, workspaceWait, retryAt, retryReason, lastAt, summary, threadHistory } = status

  const placeEntries = useMemo(() => {
    const out: { pid: string; name: string; waits?: { since: number; why: string }; skipped?: { at: number; why: string } }[] = []
    if (!schedule.on) return out
    for (const [pid, pl] of Object.entries(schedule.places ?? {})) {
      const p = projectById.get(pid)
      if (p?.archived || p?.care === false) continue
      if (pl.waits || pl.skipped) {
        out.push({ pid, name: p?.name ?? pid, waits: pl.waits, skipped: pl.skipped })
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name))
  }, [schedule.on, schedule.places, projectById])

  const lastSaid = meta.id === "threads" && summary ? threadText(summary) : summary
  const needsWorkspace = meta.id === "memory" || meta.id === "learn"
  const careOff = schedule.on && needsWorkspace ? activeProjects.filter(p => p.care === false).map(p => p.name) : []
  const canRunNow = connected && !running && (!needsWorkspace || activeProjects.length > 0)

  const openEditor = () => {
    setDraft(draftFromWhen(schedule.when, schedule.tz))
    setModelDraft(UNCHANGED_MODEL_DRAFT)
    setEditing(true)
  }

  const { when, error } = evaluateDraft(draft)

  const send = async (action: NonNullable<typeof pending>, fields: object = {}) => {
    // A second tap can arrive before React renders the disabled controls.
    if (!connected || sending.current) return
    sending.current = true
    setPending(action)
    setFeedback(undefined)
    let result
    try {
      result = await change(action === "run" ? "schedule.run" : "schedule", { id: schedule.id, ...fields })
    } finally {
      sending.current = false
      setPending(null)
    }
    if (!result.ok) {
      setFeedback({ text: result.why, error: true, offline: result.offline })
      return
    }
    if (action === "save") {
      feel("send")
      setModelDraft(UNCHANGED_MODEL_DRAFT)
      setEditing(false)
      setFeedback({ text: "Schedule saved." })
    } else if (action === "run") {
      setFeedback({ text: "Run requested. See Last runs for the result." })
    }
  }

  const saveTime = (e: FormEvent) => {
    e.preventDefault()
    if (error) return
    const modelPatch = needsWorkspace ? routineModelPayload(modelDraft, schedule.model) : {}
    void send("save", { when: normalizeWhen(when), tz: draft.tz.trim(), ...modelPatch })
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

  const cardState = running ? "running" : failed ? "failed" : workspaceWait || retryAt !== undefined ? "waiting" : undefined

  return (
    <article
      className="sched-card"
      hidden={hidden}
      data-schedule={schedule.id}
      data-off={!schedule.on || undefined}
      data-state={cardState}
    >
      <div className="sched-row-main">
        <div className="sched-row-body">
          <div className="sched-card-head">
            <div className="sched-card-title">
              <h3>
                <span>{meta.title}</span>
                {running && <span className="sched-pill" data-tone="run">{meta.id === "threads" && recovering ? "Recovering" : "Running"}</span>}
                {!running && failed && <span className="sched-pill" data-tone="bad">Failed</span>}
                {!running && !failed && (workspaceWait || retryAt !== undefined) && (
                  <span className="sched-pill" data-tone={retryAt !== undefined ? "quiet" : "wait"}>Waiting</span>
                )}
              </h3>
            </div>
            <label className="switch sched-toggle sched-toggle-narrow">
              <input
                type="checkbox"
                role="switch"
                checked={schedule.on}
                disabled={!connected || !!pending}
                aria-label={`${schedule.on ? "Turn off" : "Turn on"} ${meta.title}`}
                onChange={e => {
                  feel("switch")
                  void send("toggle", { on: e.target.checked })
                }}
              />
              <span>{schedule.on ? "On" : "Paused"}</span>
            </label>
          </div>

          <div className="sched-meta">
            <p className="sched-when-line">
              <span>{sayWhen(schedule.when)}</span>
              <span className="sched-tz">{schedule.tz}</span>
            </p>
            {needsWorkspace && (
              <p className="sched-run-line">
                <RoutineSavedModel model={schedule.model} />
              </p>
            )}
            {(schedule.on || lastAt !== undefined || retryAt !== undefined) && <p className="sched-run-line" data-failed={failed || undefined}>
              {retryAt !== undefined ? (
                <><span role="status" className="sched-run-reason">{meta.id === "threads" ? threadText(retryReason) : retryReason}</span>{" "}<b>Trying again at {retryTime(retryAt, schedule.tz)}.</b></>
              ) : lastAt ? (
                <><b>Last:</b> {formatRun(lastAt, schedule.tz)}{lastSaid && <span className="sched-run-reason">{lastSaid}</span>}</>
              ) : (
                <>Not run yet.</>
              )}
            </p>}
            {schedule.on && <p className="sched-run-line">
              {schedule.next ? <><b>Next:</b> {formatRun(schedule.next, schedule.tz)}</> : "Next run pending"}
            </p>}
          </div>
        </div>

        <div className="sched-row-controls">
          <div className="sched-actions">
            <Button kind="quiet" size="sm" feelKind={false}
              type="button"
              className="go"
              disabled={!canRunNow || !!pending}
              onClick={() => {
                feel("send")
                void send("run")
              }}
            >
              {running || pending === "run" ? "Running…" : "Run now"}
            </Button>
            <Button kind="quiet" size="sm" feelKind={false}
              type="button"
              className="quiet"
              disabled={pending === "save"}
              aria-expanded={editing}
              onClick={() => (editing ? setEditing(false) : openEditor())}
            >
              {editing ? "Close" : "Change time"}
            </Button>
          </div>
        </div>
      </div>

      {careOff.length > 0 && (
        <p className="sched-skip-line">Off for {careOff.join(", ")}: only when you press Run now.</p>
      )}

      {placeEntries.length > 0 && (
        <div className="sched-notices">
          {placeEntries.map(pl => (
            <div key={pl.pid} className="sched-notice-group">
              {pl.waits && (
                <p className="sched-wait-line" role="status">
                  <b>{pl.name}:</b> waits{Number.isFinite(pl.waits.since) && ` since ${clockInZone(pl.waits.since, schedule.tz)}`}
                  {typeof pl.waits.why === "string" && pl.waits.why.trim() ? `, ${lowerLead(pl.waits.why)}` : "."}
                </p>
              )}
              {pl.skipped && (
                <p className="sched-skip-line">
                  <b>{pl.name}:</b> skipped{Number.isFinite(pl.skipped.at) && ` ${formatRun(pl.skipped.at, schedule.tz)}`}
                  {typeof pl.skipped.why === "string" && pl.skipped.why.trim() ? ` — ${pl.skipped.why}` : "."}
                </p>
              )}
            </div>
          ))}
        </div>
      )}

      {feedback && (feedback.error
        ? <RoutineErrorText why={feedback.text} offline={feedback.offline} />
        : <p className="sched-run-line" role="status">{feedback.text}</p>)}

      {status.workspaceFailures.length > 0 && (
        <details className="sched-fold sched-workspace-failures">
          <summary className="fold-sum">
            <Icon name="down" size={14} />
            {status.workspaceFailures.length === 1 ? "1 workspace failed" : `${status.workspaceFailures.length} workspaces failed`}
          </summary>
          <ul className="sched-runs">
            {status.workspaceFailures.map(failure => (
              <li key={failure.id} className="sched-run-item" data-state="failed">
                <b>{failure.name}</b>
                <p>{failure.reason}</p>
                {projectById.has(failure.id) && <div className="sched-actions">
                  <Button kind="quiet" size="sm" disabled={!connected || !!pending || running}
                    aria-label={`Try again in ${failure.name}`}
                    onClick={() => void send("run", { project: failure.id })}>Try again</Button>
                </div>}
              </li>
            ))}
          </ul>
        </details>
      )}

      {editing && (
        <form className="sched-editor" onSubmit={saveTime}>
          <div className="sched-presets" role="group" aria-label={`Quick schedule choices for ${meta.title}`}>
            {meta.presets.map(preset => (
              <button
                key={preset.id}
                type="button"
                className="sched-preset"
                disabled={pending === "save"}
                aria-pressed={matchesPreset(draft, preset)}
                onClick={() => setDraft(draftFromWhen(preset.when, draft.tz))}
              >
                {preset.label}
              </button>
            ))}
          </div>
          <WhenFields draft={draft} onChange={setDraft} disabled={pending === "save"} />
          {needsWorkspace && (
            <RoutineModelField
              saved={schedule.model}
              draft={modelDraft}
              onChange={setModelDraft}
              label={`Model for ${meta.title}`}
              disabled={pending === "save"}
            />
          )}
          <div className="orders">
            <Button kind="main" type="submit" className="go" disabled={!connected || !!error || !!pending}>{pending === "save" ? "Saving…" : "Save time"}</Button>
            <Button kind="quiet" feelKind={false} type="button" className="quiet" disabled={pending === "save"} onClick={() => setEditing(false)}>Cancel</Button>
          </div>
        </form>
      )}

      {ownServers !== undefined && (
        <details className="sched-fold sched-server-settings">
          <summary className="fold-sum"><Icon name="down" size={14} />Server settings</summary>
          <OwnThreadsSection servers={ownServers} ownMap={schedule.own} connected={connected} />
        </details>
      )}

      <details className="sched-fold">
        <summary className="fold-sum"><Icon name="down" size={14} />Last runs ({runs.length})</summary>
        <p className="sched-card-desc">{meta.what}</p>
        {!runs.length ? (
          <p className="dim">{schedule.said
            ? (meta.id === "threads" ? threadText(schedule.said) : schedule.said)
            : "Nothing has run yet."}</p>
        ) : meta.id === "threads" ? (() => {
          const orderedRuns = threadHistory?.ordered ?? runs
          const shownCount = Math.min(visibleRuns, orderedRuns.length)
          const remaining = orderedRuns.length - shownCount
          const hist = threadHistory?.summary
          const runById = new Map(orderedRuns.map(item => [item.id, item]))
          const summaryBits = hist ? [
            hist.recovering ? `${hist.recovering} recovering` : "",
            hist.pausedForUpdate ? `${hist.pausedForUpdate} paused for update` : "",
            hist.waiting ? `${hist.waiting} waiting to retry` : "",
            hist.recovered ? `${hist.recovered} recovered` : "",
            hist.superseded ? `${hist.superseded} superseded` : "",
            hist.unresolved ? `${hist.unresolved} unresolved` : "",
            hist.failed ? `${hist.failed} failed` : "",
          ].filter(Boolean) : []
          return (
            <div className="sched-thread-history">
              {summaryBits.length > 0 && (
                <p className="sched-thread-summary" aria-label="Cleanup history summary">
                  {summaryBits.join(" · ")}
                </p>
              )}
              <ul className="sched-runs">
                {orderedRuns.slice(0, shownCount).map(r => (
                  <RunItem
                    key={r.id}
                    r={r}
                    tz={schedule.tz}
                    connected={connected}
                    projection={threadHistory?.byId.get(r.id)}
                    runById={runById}
                  />
                ))}
              </ul>
              {orderedRuns.length > THREAD_PAGE_INITIAL && (
                <div className="sched-runs-more">
                  <span className="sched-runs-count" role="status">
                    Showing {shownCount} of {orderedRuns.length} runs
                  </span>
                  <div className="sched-actions">
                    {remaining > 0 && (
                      <Button
                        kind="quiet"
                        size="sm"
                        onClick={() => setVisibleRuns(v => Math.min(orderedRuns.length, v + THREAD_PAGE_STEP))}
                      >
                        {remaining <= THREAD_PAGE_STEP
                          ? `Show ${remaining} older ${remaining === 1 ? "run" : "runs"}`
                          : `Show ${THREAD_PAGE_STEP} older runs`}
                      </Button>
                    )}
                    {remaining > THREAD_PAGE_STEP && (
                      <Button
                        kind="quiet"
                        size="sm"
                        onClick={() => setVisibleRuns(orderedRuns.length)}
                      >
                        Show all {orderedRuns.length} runs
                      </Button>
                    )}
                    {shownCount > THREAD_PAGE_INITIAL && (
                      <Button
                        kind="quiet"
                        size="sm"
                        onClick={() => setVisibleRuns(THREAD_PAGE_INITIAL)}
                      >
                        Show fewer
                      </Button>
                    )}
                  </div>
                </div>
              )}
            </div>
          )
        })() : (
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

function RunItem({
  r,
  tz,
  connected,
  projection,
  runById,
}: {
  r: Routine
  tz: string
  connected: boolean
  projection?: ThreadRunProjection
  runById?: ReadonlyMap<string, Routine>
}) {
  const defaultStatusText = r.state === "interrupted" ? (r.pausedForDeploy ? "paused for update" : "interrupted") : r.state === "running"
    ? "under way"
    : r.state === "failed"
      ? "failed"
      : r.state === "undone"
        ? "taken back"
        : r.ended
          ? `took ${span(r.ended - r.at)}`
          : "done"
  const statusText = projection
    ? (projection.status === "done" && r.ended ? `took ${span(r.ended - r.at)}` : projection.label)
    : defaultStatusText

  const undoable = canTakeBack(r)
  const reason = r.state === "interrupted" ? interruptedReason(r) : r.why
  const recoveredRun = projection?.recoveredBy ? runById?.get(projection.recoveredBy) : undefined
  const supersededRun = projection?.supersededBy ? runById?.get(projection.supersededBy) : undefined

  return (
    <li
      className="sched-run-item"
      data-state={r.state}
      data-routine={r.id}
      data-thread-status={projection?.status}
    >
      <div className="sched-run-top">
        <div className="sched-run-who">
          <b>{formatRun(r.at, tz)}</b>
          {projection ? (
            <Tag tone={threadTagTone(projection.status)} shape={projection.status === "recovered" ? "check" : "none"}>
              {statusText}
            </Tag>
          ) : (
            <small>{statusText}</small>
          )}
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

      {projection?.note && (
        <p className="sched-run-proj-note">
          {recoveredRun
            ? `Interrupted run recovered by ${formatRun(recoveredRun.at, tz)}.`
            : supersededRun && projection.status === "superseded"
              ? `${projection.note} (${formatRun(supersededRun.at, tz)})`
              : projection.note}
          {projection.retryAt !== undefined && ` Trying again at ${retryTime(projection.retryAt, tz)}.`}
        </p>
      )}

      {r.kind === "threads" && r.pendingThread && (
        <p className="sched-pending-note">
          Outcome not yet confirmed for {threadText(r.pendingThread.title || r.pendingThread.thread)} on {r.pendingThread.server}.
        </p>
      )}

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

      {r.kind !== "threads" && <CareRunModelDetails r={r} />}

      {(r.state === "undone" || r.undoneAt !== undefined) && <small>Taken back.</small>}
      {reason && (r.kind !== "threads" && (r.state === "failed" || r.state === "interrupted")
        ? <RoutineErrorText why={reason} tone={r.state === "interrupted" ? "wait" : "bad"} />
        : <p className={r.state === "failed" ? "why" : "dim"}>{r.kind === "threads" ? threadText(reason) : reason}</p>)}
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
        <p className="dim sched-own-desc">
          They are only put out of the way, never deleted, and their folders are not touched.
        </p>
      </div>
      {!servers.length ? (
        <p className="dim sched-own-desc">No own servers yet.</p>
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
          <p className="why sched-own-desc">{threadText(own.why)}</p>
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
