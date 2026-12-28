/** Shared schedule time fields and owner routines ("habits"): list row, Run now, last-run outcome, and form. */
import { Button, pushToast } from "./game/kit.tsx"
import { useMemo, useRef, useState, type FormEvent } from "react"
import { looksSecret } from "../secret.ts"
import type { Habit, Message, Project, Quest, When } from "../types.ts"
import { ALL_DAYS, checkWhen, normalizeWhen, readWhen, sayWhen, validZone } from "../when.ts"
import { Icon } from "./icons.tsx"
import { RunPreview } from "./game/run-preview.tsx"
import { change, useLiveSlice } from "./live.ts"
import {
  HabitInvocationHistory,
  RoutineErrorText,
  RoutineModelField,
  routineModelPayload,
  RoutineSavedModel,
  UNCHANGED_MODEL_DRAFT,
  useRoutineCatalog,
  type RoutineModelDraft,
} from "./routine-model.tsx"
import { useUnfinished } from "./settings/unfinished.tsx"
import css from "./habits.css" with { type: "text" }

export const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const
export const MAX_HABITS = 20

export type WhenMode = "at" | "hours" | "minutes"

export type WhenDraft = {
  mode: WhenMode
  days: number[]
  at: string
  hours: string
  minutes: string
  from: string
  to: string
  tz: string
}

export function browserZone(): string {
  try {
    const z = Intl.DateTimeFormat().resolvedOptions().timeZone
    return validZone(z) ? z : "UTC"
  } catch {
    return "UTC"
  }
}

export function allZones(): string[] {
  try {
    const supported = (Intl as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone")
    if (supported?.length) return supported
  } catch {}
  return ["UTC", "America/Sao_Paulo", "America/New_York", "America/Los_Angeles", "Europe/London", "Europe/Berlin", "Asia/Tokyo"]
}

export function formatRun(at: number, tz: string): string {
  try {
    return new Intl.DateTimeFormat([], {
      timeZone: validZone(tz) ? tz : undefined,
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(new Date(at))
  } catch {
    return new Date(at).toLocaleString()
  }
}

export function clockInZone(at: number, tz: string): string {
  try {
    return new Intl.DateTimeFormat([], {
      timeZone: validZone(tz) ? tz : undefined,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(new Date(at))
  } catch {
    return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  }
}

/** Builds an editable draft from a stored `When` and time zone. */
export function draftFromWhen(when: When | undefined, tz: string): WhenDraft {
  if (!when) {
    return { mode: "at", days: [1, 2, 3, 4, 5], at: "08:00", hours: "6", minutes: "60", from: "", to: "", tz }
  }
  if ("at" in when) {
    return {
      mode: "at",
      days: [...when.days],
      at: when.at,
      hours: "6",
      minutes: "60",
      from: "",
      to: "",
      tz,
    }
  }
  const wholeHours = when.every >= 60 && when.every % 60 === 0
  return {
    mode: wholeHours ? "hours" : "minutes",
    days: [...when.days],
    at: "08:00",
    hours: wholeHours ? String(when.every / 60) : String(Math.max(1, Math.round(when.every / 60))),
    minutes: String(when.every),
    from: when.from ?? "",
    to: when.to ?? "",
    tz,
  }
}

/** Converts an editable draft back into a `When` and validates both schedule and time zone. */
export function evaluateDraft(d: WhenDraft): { when: When; error?: string } {
  const from = d.from.trim()
  const to = d.to.trim()
  let when: When
  let extraError: string | undefined

  if (d.mode === "at") {
    when = { days: d.days, at: d.at.trim() }
  } else if (d.mode === "hours") {
    const raw = d.hours.trim()
    const n = raw ? Number(raw) : Number.NaN
    if (!Number.isInteger(n) || n < 1 || n > 24) {
      extraError = "Choose a whole number of hours between 1 and 24."
    }
    when = { days: d.days, every: n * 60, ...(from ? { from } : {}), ...(to ? { to } : {}) }
  } else {
    const raw = d.minutes.trim()
    const n = raw ? Number(raw) : Number.NaN
    when = { days: d.days, every: n, ...(from ? { from } : {}), ...(to ? { to } : {}) }
  }

  const whenError = extraError ?? checkWhen(when)
  const zoneError = validZone(d.tz.trim()) ? undefined : "Enter a valid IANA time zone (for example, America/Sao_Paulo)."
  return { when, error: whenError ?? zoneError }
}

/** Shared day-picker, repeat mode (time / hours / minutes), optional window, and time-zone fields. */
export function WhenFields({
  draft,
  onChange,
  zoneListId = "ichor-zones",
  disabled,
  now,
}: {
  draft: WhenDraft
  onChange: (next: WhenDraft) => void
  zoneListId?: string
  disabled?: boolean
  now?: number
}) {
  const toggleDay = (d: number) => {
    const days = draft.days.includes(d)
      ? draft.days.filter(x => x !== d)
      : [...draft.days, d].sort((a, b) => a - b)
    onChange({ ...draft, days })
  }

  const trimmedTz = draft.tz.trim()
  const { when, error } = evaluateDraft(draft)

  return (
    <>
      <div className="habit-days" role="group" aria-label="Days of the week">
        {DAYS.map((name, i) => (
          <button
            key={name}
            type="button"
            className="habit-day"
            disabled={disabled}
            aria-pressed={draft.days.includes(i)}
            onClick={() => toggleDay(i)}
          >
            {name}
          </button>
        ))}
      </div>
      <div className="two">
        <label>
          Repeat
          <select
            value={draft.mode}
            disabled={disabled}
            onChange={e => {
              const mode = e.target.value as WhenMode
              const days = draft.days.length ? draft.days : [...ALL_DAYS]
              onChange({ ...draft, mode, days })
            }}
          >
            <option value="at">At a time</option>
            <option value="hours">Every N hours</option>
            <option value="minutes">Every N minutes</option>
          </select>
        </label>
        {draft.mode === "at" ? (
          <label>
            Time
            <input
              type="time"
              value={draft.at}
              disabled={disabled}
              onChange={e => onChange({ ...draft, at: e.target.value })}
              required
            />
          </label>
        ) : draft.mode === "hours" ? (
          <label>
            Every (hours)
            <input
              type="number"
              min={1}
              max={24}
              step={1}
              inputMode="numeric"
              value={draft.hours}
              disabled={disabled}
              onChange={e => onChange({ ...draft, hours: e.target.value })}
              required
            />
          </label>
        ) : (
          <label>
            Every (minutes)
            <input
              type="number"
              min={15}
              max={1440}
              step={1}
              inputMode="numeric"
              value={draft.minutes}
              disabled={disabled}
              onChange={e => onChange({ ...draft, minutes: e.target.value })}
              required
            />
          </label>
        )}
      </div>
      {draft.mode !== "at" && (
        <div className="two">
          <label>
            From (optional)
            <input
              type="time"
              value={draft.from}
              disabled={disabled}
              onChange={e => onChange({ ...draft, from: e.target.value })}
            />
          </label>
          <label>
            To (optional)
            <input
              type="time"
              value={draft.to}
              disabled={disabled}
              onChange={e => onChange({ ...draft, to: e.target.value })}
            />
          </label>
        </div>
      )}
      <label>
        Time zone
        <input
          value={draft.tz}
          list={zoneListId}
          spellCheck={false}
          autoCapitalize="none"
          disabled={disabled}
          onChange={e => onChange({ ...draft, tz: e.target.value })}
          required
        />
      </label>
      {error ? (
        <p className="why" role="alert">{error}</p>
      ) : (
        <>
          <small>{sayWhen(when)} · {trimmedTz}</small>
          <RunPreview when={when} tz={trimmedTz} now={now} />
        </>
      )}
    </>
  )
}

export function HabitRow({
  h,
  onEdit,
  lastMessage,
  messages,
  project,
  messagesById,
  quests,
  projectArchived,
  hidden,
  connected = true,
}: {
  h: Habit
  onEdit: () => void
  lastMessage?: Message
  messages?: readonly Message[]
  project?: Project
  messagesById?: ReadonlyMap<string, Message>
  quests?: readonly Quest[]
  projectArchived?: boolean
  hidden?: boolean
  connected?: boolean
}) {
  const [pending, setPending] = useState(false)
  const [feedback, setFeedback] = useState<{ why: string; offline?: boolean }>()
  const busy = useRef(false)
  const catalog = useRoutineCatalog()
  const disabled = pending || !connected
  const history = messages ?? (lastMessage ? [lastMessage] : [])
  const latest = history[0]
  const isOpen = latest?.note === "open"

  async function act(name: string, payload: object, success?: string) {
    if (busy.current || disabled) return
    busy.current = true
    setPending(true)
    setFeedback(undefined)
    try {
      const result = await change(name, payload)
      if (!result.ok) setFeedback({ why: result.why, offline: result.offline })
      else if (success) pushToast(success, { tone: "done" })
    } finally {
      busy.current = false
      setPending(false)
    }
  }

  return (
    <li className="habit routine-row" hidden={hidden} data-off={!h.on || undefined}>
      <div className="habit-head">
        <p className="habit-text">{h.text}</p>
        <label className="switch habit-toggle">
          <input
            type="checkbox"
            role="switch"
            checked={h.on}
            disabled={disabled}
            aria-label={`${h.on ? "Turn off" : "Turn on"} routine: ${h.text}`}
            onChange={e => void act("habit", { id: h.id, on: e.target.checked }, e.target.checked ? "Routine enabled." : "Routine paused.")}
          />
        </label>
      </div>
      <p className="habit-meta">
        <span>{sayWhen(h.when)}</span>
        <span>{h.tz}</span>
        <RoutineSavedModel model={h.model} catalog={catalog.models} />
      </p>
      <p className="habit-runs">
        <small>{h.last ? `Last: ${formatRun(h.last, h.tz)}` : "Not run yet"}</small>
        <small>{projectArchived ? "Workspace archived" : !h.on ? "Paused" : h.next ? `Next: ${formatRun(h.next, h.tz)}` : "Next run pending"}</small>
      </p>
      {history.length > 0 && (
        <HabitInvocationHistory
          projectId={h.project}
          tz={h.tz}
          messages={history}
          quests={quests}
          godWait={project?.godWait}
          messagesById={messagesById}
          catalog={catalog.models}
        />
      )}
      {h.skipped && <RoutineErrorText why={h.skipped} tone="wait" />}
      <div className="orders">
        <Button kind="main"
          type="button"
          className="go"
          disabled={disabled || !!projectArchived || isOpen}
          onClick={() => void act("schedule.run", { id: `habit:${h.id}` }, "Routine sent to the God.")}
        >
          Run now
        </Button>
        <Button kind="quiet" feelKind={false} type="button" className="quiet" disabled={pending} onClick={onEdit}>Edit</Button>
        <Button kind="quiet" type="button" className="quiet" asksFirst confirmLabel="Delete routine?" disabled={disabled}
          onClick={() => void act("habit.gone", { id: h.id }, "Routine deleted.")}>Delete</Button>
      </div>
      {feedback && <RoutineErrorText why={feedback.why} offline={feedback.offline} />}
    </li>
  )
}

export function HabitForm({
  project,
  projects,
  countsByProject,
  initial,
  onDone,
  connected = true,
  zoneListId = "ichor-zones",
}: {
  project?: string
  projects?: readonly Project[]
  countsByProject?: ReadonlyMap<string, number>
  initial?: Habit
  onDone?: () => void
  connected?: boolean
  zoneListId?: string
}) {
  const defaultTz = useMemo(browserZone, [])
  const routineCatalog = useRoutineCatalog()
  const key = initial ? JSON.stringify([initial.project, initial.id]) : "new"
  const [saving, setSaving] = useUnfinished(`saving:${key}`, false)
  const [failure, setFailure] = useUnfinished<{ why: string; offline?: boolean } | undefined>(`failure:${key}`, undefined)
  const sending = useRef(false)
  const [selectedProject, setSelectedProject] = useUnfinished(`workspace:${key}`, initial?.project ?? project ?? projects?.[0]?.id ?? "")
  const start = useMemo(() => ({
    sentence: "",
    wish: initial?.text ?? "",
    wishEdited: !!initial,
    draft: draftFromWhen(initial?.when, initial?.tz ?? defaultTz),
    modelDraft: UNCHANGED_MODEL_DRAFT as RoutineModelDraft,
  }), [initial, defaultTz])
  const [edits, setEdits] = useUnfinished<typeof start | undefined>(`editing:habit:${key}`, undefined)
  const { sentence, wish, wishEdited, draft, modelDraft } = edits ?? start
  const edit = (patch: Partial<typeof start>) => setEdits(prev => ({ ...(prev ?? start), ...patch }))

  const available = projects?.some(p => p.id === selectedProject && !p.archived)
  const targetProject = initial?.project ?? (projects ? available ? selectedProject : "" : project ?? "")
  const atLimit = !initial && !!targetProject && (countsByProject?.get(targetProject) ?? 0) >= MAX_HABITS

  const onSentence = (val: string) => {
    const parsed = readWhen(val)
    edit({
      sentence: val,
      draft: parsed ? draftFromWhen(parsed.when, draft.tz) : draft,
      wish: wishEdited ? wish : parsed ? parsed.rest || wish : val.trim(),
    })
  }

  const { when, error } = evaluateDraft(draft)
  const wishText = wish.trim()

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (saving || sending.current || !connected || error || !wishText || !targetProject || atLimit) return
    if (looksSecret(wishText)) {
      setFailure({ why: "Use Settings for credentials. Remove them from the routine before saving." })
      return
    }
    sending.current = true
    setSaving(true)
    setFailure(undefined)
    const modelPatch = routineModelPayload(modelDraft, initial?.model)
    const payload = {
      ...(initial ? { id: initial.id } : { project: targetProject, on: true }),
      ...modelPatch,
      text: wishText,
      tz: draft.tz.trim(),
      when: normalizeWhen(when),
    }
    try {
      const result = await change("habit", payload)
      if (!result.ok) {
        setFailure({
          why: result.offline
            ? "Ichor did not confirm the save. Your draft is still here. Check the routine list before retrying."
            : result.why,
          offline: result.offline,
        })
        return
      }
      pushToast(initial ? "Routine saved." : "Routine added.", { tone: "done" })
      setEdits(undefined)
      onDone?.()
    } finally {
      sending.current = false
      setSaving(false)
    }
  }

  return (
    <form className="stack boxed habit-form routine-form" onSubmit={submit}>
      {!initial && projects && (
        <label>
          Workspace
          <select
            value={targetProject}
            disabled={saving}
            onChange={e => setSelectedProject(e.target.value)}
            required
          >
            {!targetProject && <option disabled value="">Workspace unavailable. Choose another</option>}
            {projects.map(p => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
        </label>
      )}
      <label>
        {initial ? "Replace from a sentence (optional)" : "Routine in one sentence"}
        <input
          value={sentence}
          onChange={e => onSentence(e.target.value)}
          placeholder="Weekdays at 8, list open work"
          maxLength={2_000}
          disabled={saving}
        />
      </label>
      <label>
        Wish sent to the God
        <input
          value={wish}
          onChange={e => { edit({ wish: e.target.value, wishEdited: true }); setFailure(undefined) }}
          placeholder="Tell me what is open"
          maxLength={2_000}
          disabled={saving}
          required
        />
      </label>
      <RoutineModelField
        saved={initial?.model}
        draft={modelDraft}
        onChange={next => { edit({ modelDraft: next }); setFailure(undefined) }}
        label="Model for this routine"
        project={targetProject || undefined}
        disabled={saving}
        catalog={routineCatalog}
      />
      <WhenFields draft={draft} onChange={draft => edit({ draft })} zoneListId={zoneListId} disabled={saving} />
      {atLimit && (
        <p className="why" role="alert">This workspace has reached the limit of {MAX_HABITS} routines.</p>
      )}
      {!connected && <p role="status">Reconnect to save. You can keep editing.</p>}
      {failure && <RoutineErrorText why={failure.why} offline={failure.offline} />}
      <div className="orders">
        <Button kind="main" type="submit" className="go" disabled={saving || !connected || !!error || !wishText || !targetProject || atLimit}>
          {saving ? "Saving…" : initial ? "Save routine" : "Add routine"}
        </Button>
        {initial && onDone && <Button kind="quiet" feelKind={false} type="button" className="quiet" disabled={saving} onClick={() => { setEdits(undefined); setFailure(undefined); onDone() }}>Cancel</Button>}
      </div>
    </form>
  )
}

/** Standalone single-workspace routines section kept exported for compatibility. */
export function Habits({ project }: { project: Project }) {
  const { habit, connected, message, quest } = useLiveSlice(s => ({ habit: s.habit, connected: s.state === "open", message: s.message, quest: s.quest }))
  const list = habit.filter(h => h.project === project.id).sort((a, b) => a.at - b.at)
  const [editing, setEditing] = useState<string | null>(null)
  const zones = useMemo(allZones, [])
  const messagesById = useMemo(() => new Map(message.map(m => [m.id, m])), [message])
  const msgsByHabit = useMemo(() => {
    const map = new Map<string, Message[]>()
    for (const m of message) {
      if (!m.habit || m.project !== project.id) continue
      let arr = map.get(m.habit)
      if (!arr) map.set(m.habit, arr = [])
      arr.push(m)
    }
    for (const arr of map.values()) arr.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id))
    return map
  }, [message, project.id])

  return (
    <section>
      <style>{css}</style>
      <h2>Routines</h2>
      <datalist id="ichor-zones">{zones.map(z => <option key={z} value={z} />)}</datalist>
      {!list.length && <p><small>No routines yet.</small></p>}
      {list.length > 0 && (
        <ul className="habits">
          {list.map(h => editing === h.id
            ? <li key={h.id} className="habit"><HabitForm project={project.id} initial={h} onDone={() => setEditing(null)} connected={connected} /></li>
            : <HabitRow key={h.id} h={h} onEdit={() => setEditing(h.id)} messages={msgsByHabit.get(h.id) ?? []} project={project} messagesById={messagesById} quests={quest} projectArchived={!!project.archived} connected={connected} />)}
        </ul>
      )}
      {list.length < MAX_HABITS
        ? <details className="st-fold" open={!list.length || undefined}><summary className="fold-sum"><Icon name="down" size={14} />Add a routine</summary><HabitForm project={project.id} connected={connected} /></details>
        : <p><small>This workspace has reached the limit of {MAX_HABITS} routines.</small></p>}
    </section>
  )
}
