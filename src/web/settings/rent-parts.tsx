/** Shared rented-machine display helpers kept for Servers (manual rental knobs and Settings tabs removed). */
import { useState, type FormEvent } from "react"
import { hourly, type RentType, type Size } from "../../rent-sizes.ts"
import type { Project, Server, Settings } from "../../types.ts"
import { Button } from "../game/kit.tsx"
import { change, useAllTasks, useLiveSlice, useLiveStore, useShallow } from "../live.ts"
import { running } from "../runs.ts"
import { span, useNow } from "../ui.tsx"
import { RentControls } from "./rent-controls.tsx"

export type Rent = Settings["rent"]

/** Small amounts need a third digit: a small machine costs $0.014 an hour. */
export const price = (n: number) => `$${n.toFixed(n < 0.1 ? 3 : 2)}`

const CORES: Record<RentType, string> = { default: "shared processors", vm: "processors of its own", performance: "fast processors of its own" }
export const machineWords = (s: Size) => `${s.cpu} ${CORES[s.type ?? "default"]}, ${s.memory_gb} GB`

/** How full it was while it was awake, and what each test cost. */
export function Usage({ r }: { r: NonNullable<Server["rented"]> }) {
  const u = r.used
  if (!u) return null
  const part = (n: number) => `${Math.round(n * 100)} %`
  return <>{u.now !== undefined && `${part(u.now)} of its processors at work now · `}{part(u.today)} today while awake{u.tests > 0 && ` · ${u.tests} ${u.tests === 1 ? "test" : "tests"} today, $${(u.usd / u.tests).toFixed(3)} each`}</>
}

const STATE = { making: "Being made ready", awake: "Awake", asleep: "Asleep", leaving: "Being ended" } as const

/** The rented machines present now, their usage, cost and safe recovery controls. */
export function Machines({ list, named }: { list: Server[]; named?: boolean }) {
  const live = useLiveSlice(s => ({ project: s.project, quest: s.quest })), tasks = useAllTasks(), now = useNow() || Date.now()
  if (!list.length) return <p className="dim">No machine is there now. That is normal: one comes when there is work for it.</p>
  const sleeping = list.filter(s => s.rented?.state === "asleep")
  const saved = sleeping.reduce((sum, s) => sum + (s.rented?.size ? hourly(s.rented.size) - hourly(s.rented.size, true) : 0), 0)
  const total = list.reduce((n, s) => n + (s.rented?.used?.tests ?? 0), 0)
  return <>
    <p>{list.filter(s => s.rented?.state === "awake").length} awake · {sleeping.length} asleep · {total} tests today</p>
    {saved > 0 && <p className="dim">Sleep saves {price(saved)}/hour compared with keeping these machines awake.</p>}
    <ul className="st-machines">{list.map(s => {
      const r = s.rented!, size = r.size, asleep = r.state === "asleep", n = running(live, tasks, s.id)
      const does = r.job ? r.job : n ? `${n} ${n === 1 ? "agent works" : "agents work"} there` : r.drain ? "Hardly used, so it sleeps soon" : r.state === "awake" ? "Nothing to do, so it sleeps soon" : undefined
      return <li key={s.id} data-awake={!asleep || undefined}>
        <b>{named ? r.project === "image" ? "Test of the image" : live.project.find(p => p.id === r.project)?.name ?? "From before" : s.id}</b>
        <span>{STATE[r.state]}{asleep && r.idle_since ? ` for ${span(now - r.idle_since)}` : ` · ${span(now - r.made)} old`}</span>
        <small>{named && `${s.id} · `}Agent 37 · {r.instance}</small>
        {does && <p>{does}</p>}
        {size && <small>{machineWords(size)} · {price(hourly(size, asleep))} an hour{asleep ? " while asleep" : ""}</small>}
        {r.used && <small><Usage r={r} /></small>}
        {r.state === "awake" && r.net?.ip && <small>In your network as {s.id}, {r.net.ip}</small>}
        {r.net?.why && <small>Not in your network: {r.net.why} It works all the same.</small>}
        {r.state === "awake" && !s.on && !r.drain && <small>No new work. Sleeps when idle.</small>}
        {r.why && <p className="st-note" data-bad="">{r.why}</p>}
        <RentControls key={r.state} server={s} named={named} />
      </li>
    })}</ul>
  </>
}

/** The Agent 37 key of one workspace. Its value goes out once and is never shown, kept in the page or written anywhere. */
export function OwnKey({ p }: { p: Project }) {
  const k = useLiveStore(s => s.settings.find(x => x.id === "main")?.rents?.[p.id]?.key), own = !!k?.own
  /** Machines that Ichor cannot end itself, because their key is refused. */
  const stuck = useLiveStore(useShallow(s => k?.why?.includes("cannot end") ? s.server.filter(m => m.rented?.project === p.id && k.why!.includes(m.rented.instance || m.id)) : []))
  const [open, setOpen] = useState(false), [text, setText] = useState(""), [state, setState] = useState<{ busy?: string; bad?: string; good?: string }>({})
  const old = k?.old ? `${k.old === 1 ? "One machine still runs" : `${k.old} machines still run`} with an older key. It is erased when ${k.old === 1 ? "that one has" : "those have"} ended.` : undefined
  const send = async (order: string, x: object, busy: string, good: string) => {
    setState({ busy })
    const a = await change(order, { project: p.id, ...x }, 25_000)
    if (a.ok) { setText(""); setOpen(false); setState({ good }) }
    else setState({ bad: a.offline ? `${a.why} ${text ? "What you wrote is still here." : "Try it again."}` : a.why })
  }
  const enter = (e: FormEvent) => { e.preventDefault(); if (text.trim() && !state.busy) void send("rent.key", { key: text.trim() }, "Trying the key…", "The key works and is used from now on.") }
  return <>
    <p className="st-key"><b>{own ? "This God uses its own key." : "This God uses the shared key."}</b></p>
    {old && <p className="st-note">{old}</p>}
    {k?.why && <div className="st-note" data-bad="" role="alert"><p>{k.why}</p>
      {stuck.map(m => <div key={m.id}><Button size="sm" asksFirst confirmLabel="Yes, it is ended at Agent 37" disabled={!!state.busy} onClick={() => void send("server.gone", { id: m.id }, "Removing it…", "It is gone from Ichor.")}>I ended {m.rented!.instance || m.id} there</Button></div>)}</div>}
    {state.good && <p className="st-note" role="status">{state.good}</p>}
    {open ? <form className="st-keyform" onSubmit={enter}>
      <input type="password" aria-label={own ? "The new key of Agent 37" : "The key of Agent 37"} placeholder="Paste the key here" value={text} onChange={e => { setText(e.target.value); if (state.bad) setState({}) }} autoFocus autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} data-1p-ignore="" data-lpignore="true" enterKeyHint="done" maxLength={500} />
      {state.bad && <p className="st-note" data-bad="" role="alert">{state.bad}</p>}
      <div className="orders"><Button kind="main" type="submit" disabled={!text.trim() || !!state.busy}>{state.busy ?? "Try and use it"}</Button><Button disabled={!!state.busy} onClick={() => { setOpen(false); setText(""); setState({}) }}>Cancel</Button></div>
    </form> : <div className="orders">
      <Button size="sm" onClick={() => { setOpen(true); setState({}) }}>{own ? "Replace the key" : "Use a key of its own"}</Button>
      {own && <Button size="sm" kind="danger" asksFirst confirmLabel={old ? "Yes, go back to the shared key when its machines have ended" : "Yes, erase it and use the shared key"} disabled={!!state.busy} onClick={() => void send("rent.key.gone", {}, "Removing it…", "It uses the shared key again.")}>Remove</Button>}
      {state.bad && <p className="st-note" data-bad="" role="alert">{state.bad}</p>}
    </div>}
  </>
}
