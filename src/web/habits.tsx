/** Owner routines ("habits") in workspace settings: list, on/off switch, sentence parser form, manual overrides, and delete. */
import { useMemo, useState, type FormEvent } from "react"
import type { Habit, Project, When } from "../types.ts"
import { ALL_DAYS, checkWhen, normalizeWhen, readWhen, sayWhen, validZone } from "../when.ts"
import { order, useLive } from "./live.ts"
import { Sure } from "./ui.tsx"

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const
const MAX_HABITS = 20

function browserZone() {
  try {
    const z = Intl.DateTimeFormat().resolvedOptions().timeZone
    return validZone(z) ? z : "UTC"
  } catch {
    return "UTC"
  }
}

function allZones(): string[] {
  try {
    const supported = (Intl as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone")
    if (supported?.length) return supported
  } catch {}
  return ["UTC", "America/Sao_Paulo", "America/New_York", "America/Los_Angeles", "Europe/London", "Europe/Berlin", "Asia/Tokyo"]
}

function formatRun(at: number, tz: string): string {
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

export function Habits({ project }: { project: Project }) {
  const live = useLive()
  const list = live.habit.filter(h => h.project === project.id).sort((a, b) => a.at - b.at)
  const [editing, setEditing] = useState<string | null>(null)
  const zones = useMemo(allZones, [])

  return <section>
    <h2>Routines</h2>
    <p className="dim">Your own recurring wishes, sent to the God on schedule. Care below is Ichor’s own nightly work.</p>
    <datalist id="ichor-zones">{zones.map(z => <option key={z} value={z} />)}</datalist>
    {!list.length && <p><small>No routines yet.</small></p>}
    {list.length > 0 && <ul className="habits">
      {list.map(h => editing === h.id
        ? <li key={h.id} className="habit"><HabitForm project={project.id} initial={h} onDone={() => setEditing(null)} /></li>
        : <HabitRow key={h.id} h={h} onEdit={() => setEditing(h.id)} />)}
    </ul>}
    {list.length < MAX_HABITS
      ? <HabitForm project={project.id} />
      : <p><small>This workspace has reached the limit of {MAX_HABITS} routines.</small></p>}
  </section>
}

function HabitRow({ h, onEdit }: { h: Habit; onEdit: () => void }) {
  return <li className="habit" data-off={!h.on || undefined}>
    <div className="habit-head">
      <p className="habit-text">{h.text}</p>
      <label className="switch habit-toggle">
        <input type="checkbox" role="switch" checked={h.on} aria-label={`${h.on ? "Turn off" : "Turn on"} routine: ${h.text}`}
          onChange={e => order("habit", { id: h.id, on: e.target.checked })} />
      </label>
    </div>
    <p className="habit-meta">
      <span>{sayWhen(h.when)}</span>
      <span>{h.tz}</span>
    </p>
    <p className="habit-runs">
      <small>{h.last ? `Last: ${formatRun(h.last, h.tz)}` : "Not run yet"}</small>
      <small>{h.on && h.next ? `Next: ${formatRun(h.next, h.tz)}` : "Off"}</small>
    </p>
    {h.skipped && <p className="why">{h.skipped}</p>}
    <div className="orders">
      <button type="button" className="quiet" onClick={onEdit}>Change</button>
      <Sure className="quiet" ask="Delete routine?" onYes={() => order("habit.gone", { id: h.id })}>Delete</Sure>
    </div>
  </li>
}

function HabitForm({ project, initial, onDone }: { project: string; initial?: Habit; onDone?: () => void }) {
  const defaultTz = useMemo(browserZone, [])
  const [sentence, setSentence] = useState("")
  const [wish, setWish] = useState(initial?.text ?? "")
  const [wishEdited, setWishEdited] = useState(!!initial)
  const [mode, setMode] = useState<"at" | "every">(initial && "every" in initial.when ? "every" : "at")
  const [days, setDays] = useState<number[]>(initial ? [...initial.when.days] : [1, 2, 3, 4, 5])
  const [at, setAt] = useState(initial && "at" in initial.when ? initial.when.at : "08:00")
  const [every, setEvery] = useState(initial && "every" in initial.when ? String(initial.when.every) : "60")
  const [from, setFrom] = useState(initial && "every" in initial.when ? (initial.when.from ?? "") : "")
  const [to, setTo] = useState(initial && "every" in initial.when ? (initial.when.to ?? "") : "")
  const [tz, setTz] = useState(initial?.tz ?? defaultTz)

  const onSentence = (val: string) => {
    setSentence(val)
    const parsed = readWhen(val)
    if (parsed) {
      setDays([...parsed.when.days])
      if ("at" in parsed.when) {
        setMode("at")
        setAt(parsed.when.at)
      } else {
        setMode("every")
        setEvery(String(parsed.when.every))
        setFrom(parsed.when.from ?? "")
        setTo(parsed.when.to ?? "")
      }
      if (!wishEdited && parsed.rest) setWish(parsed.rest)
    } else if (!wishEdited && !initial) {
      setWish(val.trim())
    }
  }

  const toggleDay = (d: number) => {
    setDays(prev => prev.includes(d) ? prev.filter(x => x !== d) : [...prev, d].sort((a, b) => a - b))
  }

  const when: When = mode === "at"
    ? { days, at }
    : { days, every: Number(every), ...(from ? { from } : {}), ...(to ? { to } : {}) }

  const whenError = checkWhen(when)
  const zoneError = validZone(tz.trim()) ? undefined : "Enter a valid IANA time zone (for example, America/Sao_Paulo)."
  const wishText = wish.trim()
  const problem = whenError ?? zoneError

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (problem || !wishText) return
    const payload = {
      ...(initial ? { id: initial.id } : { project, on: true }),
      text: wishText,
      tz: tz.trim(),
      when: normalizeWhen(when),
    }
    if (!order("habit", payload)) return
    if (initial) {
      onDone?.()
    } else {
      setSentence("")
      setWish("")
      setWishEdited(false)
      setMode("at")
      setDays([1, 2, 3, 4, 5])
      setAt("08:00")
      setEvery("60")
      setFrom("")
      setTo("")
      setTz(defaultTz)
    }
  }

  return <form className="stack boxed habit-form" onSubmit={submit}>
    <label>
      {initial ? "Replace from a sentence (optional)" : "Routine in one sentence"}
      <input
        value={sentence}
        onChange={e => onSentence(e.target.value)}
        placeholder="Every weekday at 8, tell me what is open"
        maxLength={2_000}
      />
    </label>
    <label>
      Wish sent to the God
      <input
        value={wish}
        onChange={e => { setWish(e.target.value); setWishEdited(true) }}
        placeholder="Tell me what is open"
        maxLength={2_000}
        required
      />
    </label>
    <div className="habit-days" role="group" aria-label="Days of the week">
      {DAYS.map((name, i) => (
        <button key={name} type="button" className="habit-day" aria-pressed={days.includes(i)} onClick={() => toggleDay(i)}>
          {name}
        </button>
      ))}
    </div>
    <div className="two">
      <label>
        Repeat
        <select value={mode} onChange={e => {
          const next = e.target.value as "at" | "every"
          setMode(next)
          if (!days.length) setDays([...ALL_DAYS])
        }}>
          <option value="at">At a time</option>
          <option value="every">Every N minutes</option>
        </select>
      </label>
      {mode === "at" ? (
        <label>
          Time
          <input type="time" value={at} onChange={e => setAt(e.target.value)} required />
        </label>
      ) : (
        <label>
          Every (minutes)
          <input type="number" min={15} max={1440} step={1} value={every} onChange={e => setEvery(e.target.value)} required />
        </label>
      )}
    </div>
    {mode === "every" && (
      <div className="two">
        <label>
          From (optional)
          <input type="time" value={from} onChange={e => setFrom(e.target.value)} />
        </label>
        <label>
          To (optional)
          <input type="time" value={to} onChange={e => setTo(e.target.value)} />
        </label>
      </div>
    )}
    <label>
      Time zone
      <input value={tz} list="ichor-zones" spellCheck={false} autoCapitalize="none" onChange={e => setTz(e.target.value)} required />
    </label>
    {problem ? <p className="why">{problem}</p> : <small>{sayWhen(when)} · {tz.trim()}</small>}
    <div className="orders">
      <button type="submit" className="go" disabled={!!problem || !wishText}>{initial ? "Save" : "Add routine"}</button>
      {initial && onDone && <button type="button" className="quiet" onClick={onDone}>Cancel</button>}
    </div>
  </form>
}
