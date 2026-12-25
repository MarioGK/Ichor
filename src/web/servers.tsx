/** The pool: own servers, rented machines with what they cost, and the limits for renting. */
import { useState, type FormEvent } from "react"
import type { Server, Settings } from "../types.ts"
import { order, useAllTasks, useLive } from "./live.ts"
import { busy, go, Icon, money, span, Sure, useNow } from "./ui.tsx"

export function Servers() {
  const live = useLive()
  const tasks = useAllTasks()
  const byName = (a: Server, b: Server) => a.id.localeCompare(b.id)
  const own = live.server.filter(s => !s.rented).sort(byName), rented = live.server.filter(s => s.rented).sort(byName)
  const at = (id: string) => tasks.filter(t => t.state === "running" && t.run?.server === id).length
    + live.quest.filter(q => busy(q) && ((q.leader && !q.leader.ended && q.leader.server === id) || (q.judge && !q.judge.ended && q.judge.server === id))).length
    + live.project.filter(p => p.god && !p.god.ended && p.god.server === id).length
  const [adding, setAdding] = useState(false)
  return <>
    <header className="bar-top"><button className="icon-button back" aria-label="Back to the menu" onClick={() => go("menu")}><Icon name="back" /></button><h1>Servers</h1></header>
    <div className="page"><div className="column">
      <section aria-label="Own servers">
        <h2>Yours</h2>
        {!own.length && <p className="dim">No server of your own yet. Work waits until there is one, or until renting is on.</p>}
        <div className="grid">{own.map(s => <Machine key={s.id} s={s} work={at(s.id)} />)}</div>
        {adding ? <form className="stack boxed" onKeyDown={e => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setAdding(false) } }} onSubmit={e => {
          e.preventDefault()
          const form = new FormData(e.currentTarget), id = String(form.get("id")).trim(), ssh = String(form.get("ssh")).trim()
          if (order("server", { id, ssh: ssh || id, on: true })) setAdding(false)
        }}>
          <label>Short name<input name="id" autoFocus required pattern="[a-z0-9\-]+" placeholder="delta" autoCapitalize="none" /></label>
          <label>SSH name, if it is another one<input name="ssh" pattern="[\w.@\-]+" placeholder="me@delta" autoCapitalize="none" /></label>
          <div className="orders"><button className="go">Add the server</button><button type="button" onClick={() => setAdding(false)}>Cancel</button></div>
        </form> : <button className="quiet" onClick={() => setAdding(true)}><Icon name="plus" size={15} />Add a server</button>}
      </section>
      <Rent settings={live.settings.find(s => s.id === "main")} machines={rented} work={at} />
    </div></div>
  </>
}

function Meter({ label, part, text }: { label: string; part: number; text: string }) {
  return <div className="meter"><span>{label}</span>
    <i role="meter" aria-label={label} aria-valuenow={Math.round(part * 100)} aria-valuemin={0} aria-valuemax={100}><i style={{ width: `${Math.min(1, Math.max(0, part)) * 100}%` }} data-hot={part > 0.85 || undefined} /></i>
    <span>{text}</span></div>
}

function Machine({ s, work }: { s: Server; work: number }) {
  const now = useNow(), l = s.load, r = s.rented
  const state = r && r.state !== "awake" ? { making: "Being made", asleep: "Asleep", leaving: "Being deleted" }[r.state]
    : !s.on ? "Paused" : !l ? "Measuring" : !l.online ? "Away" : (l.turns ?? work) ? `${l.turns ?? work} ${(l.turns ?? work) === 1 ? "turn" : "turns"} at work` : "Free"
  const up = l?.online && (!r || r.state === "awake")
  return <article className="machine" data-down={!up || !s.on || undefined} data-away={(s.on && !r && l && !l.online) || undefined}>
    <header><h3>{s.id}</h3><small>{state}</small></header>
    {up && <>
      <Meter label="Processors" part={l.load1 / Math.max(1, l.cores)} text={`${l.load1.toFixed(1)} of ${l.cores}`} />
      <Meter label="Memory" part={1 - l.freeGb / Math.max(1, l.totalGb)} text={`${l.freeGb.toFixed(0)} GB free`} />
      {l.diskGb !== undefined && <div className="meter"><span>Disk</span><i className="none" /><span data-hot={l.diskGb < 10 || undefined}>{l.diskGb.toFixed(0)} GB free</span></div>}
    </>}
    {l?.error && !r && <p className="why">{l.error}</p>}
    {r && <small>Rented at Agent 37, made {span(now - r.made)} ago{r.state === "asleep" && r.idle_since ? `, asleep for ${span(now - r.idle_since)}` : ""}</small>}
    {r?.why && <p className="why">{r.why}</p>}
    <div className="orders">
      <button onClick={() => order("server", { id: s.id, on: !s.on })}>{s.on ? "Pause" : "Use again"}</button>
      {!r && <Sure className="quiet" ask={`Remove ${s.id}?`} onYes={() => order("server.gone", { id: s.id })}>Remove</Sure>}
    </div>
  </article>
}

function Spent({ label, spent, most }: { label: string; spent: number; most?: number }) {
  const part = most ? Math.min(1, spent / most) : 0
  return <p><small>{label}</small><b>{money(spent)}</b>{most !== undefined && <><small>of {money(most)}</small><span className="spent" aria-hidden="true"><i style={{ width: `${part * 100}%` }} data-hot={part > 0.85 || undefined} /></span></>}</p>
}

type Limit = Exclude<keyof Settings["rent"], "on">
const limits: [Limit, string, string][] = [
  ["most", "Machines at the same time", ""], ["day_usd", "Most in a day", "$"], ["month_usd", "Most in a month", "$"],
  ["cpu", "Processors of each", ""], ["memory_gb", "Memory of each", "GB"], ["disk_gb", "Disk of each", "GB"],
  ["idle_min", "Sleep after being idle", "minutes"], ["delete_days", "Delete after sleeping", "days"],
]

function Rent({ settings, machines, work }: { settings?: Settings; machines: Server[]; work: (id: string) => number }) {
  const rent = settings?.rent, state = settings?.rent_state
  const [draft, setDraft] = useState<Partial<Record<Limit, string>>>({})
  const save = (e: FormEvent) => {
    e.preventDefault()
    const changed = Object.fromEntries(Object.entries(draft).filter(([, v]) => v !== "" && Number.isFinite(Number(v))).map(([k, v]) => [k, Number(v)]))
    if (Object.keys(changed).length && order("rent", changed)) setDraft({})
  }
  return <section aria-label="Rented machines" className="rent">
    <h2>Rented</h2>
    {state?.halted ? <div className="notice"><p><b>Everything is stopped.</b> No machine is rented until you say so.</p><button className="go" onClick={() => order("rent.go")}>Start renting again</button></div>
      : <p className="dim">{rent?.on ? "When your own servers are full, Ichor rents machines at Agent 37 and puts them to sleep when they are idle. They use your models and repositories through Ichor, and never hold your keys." : "Renting is off. Work waits when your own servers are full."}</p>}
    {state?.why && !state.halted && <p className="notice">{state.why}</p>}
    <label className="switch"><input type="checkbox" role="switch" checked={!!rent?.on} onChange={e => order("rent", { on: e.target.checked })} />Rent machines when yours are full</label>
    {state && <div className="costs">
      <p><small>Balance</small><b>{money(state.balance_usd)}</b></p>
      <Spent label="Today" spent={state.day_usd} most={rent?.day_usd} />
      <Spent label="This month" spent={state.month_usd} most={rent?.month_usd} />
    </div>}
    {machines.length > 0 && <div className="grid">{machines.map(s => <Machine key={s.id} s={s} work={work(s.id)} />)}</div>}
    <Sure className="stop-all" ask="Yes, stop all work on rented machines" onYes={() => order("rent.stop")}><Icon name="stop" />Stop and sleep all</Sure>
    <details>
      <summary>Limits of renting</summary>
      <form className="limits" onSubmit={save}>
        {limits.map(([k, label, unit]) => <label key={k}>{label}
          <span><input type="number" min={0} step="any" inputMode="decimal" value={draft[k] ?? rent?.[k] ?? ""} placeholder="usual" onChange={e => setDraft({ ...draft, [k]: e.target.value })} />{unit && <small>{unit}</small>}</span>
        </label>)}
        <div className="orders"><button className="go" disabled={!Object.keys(draft).length}>Save limits</button>{Object.keys(draft).length > 0 && <button type="button" onClick={() => setDraft({})}>Undo typing</button>}</div>
      </form>
    </details>
  </section>
}
