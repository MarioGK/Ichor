/** What both tabs about rented machines show: the sizes with their price, the machines that are there, and the key of a God. */
import { useState, type FormEvent } from "react"
import { fits, hourly, SHAPES, type RentType, type Size } from "../../rent-sizes.ts"
import { running } from "../runs.ts"
import type { Project, Server, Settings } from "../../types.ts"
import { change, useAllTasks, useLive } from "../live.ts"
import { Button } from "../game/kit.tsx"
import { span, useNow } from "../ui.tsx"
import { Choice, Num, Own } from "./row.tsx"
import type { Kept } from "./save.ts"
import type { Named } from "./tab.ts"

export type Rent = Settings["rent"]
/** Small amounts need a third digit: a small machine costs $0.014 an hour. */
export const price = (n: number) => `$${n.toFixed(n < 0.1 ? 3 : 2)}`
const PRESETS: [id: string, name: string, size: Required<Size>][] = [
  ["small", "Small", { type: "default", cpu: 4, memory_gb: 8, disk_gb: 20 }],
  ["middle", "Middle", { type: "default", cpu: 4, memory_gb: 16, disk_gb: 40 }],
  ["large", "Large", { type: "performance", cpu: 4, memory_gb: 16, disk_gb: 40 }],
  ["biggest", "Biggest", { type: "performance", cpu: 8, memory_gb: 32, disk_gb: 40 }],
]
const CORES: Record<RentType, string> = { default: "shared cores", vm: "cores of its own", performance: "fast cores of its own" }
type Shape = Omit<Size, "disk_gb">
const keyOf = (s: Shape) => `${s.type ?? "default"} ${s.cpu} ${s.memory_gb}`
const words = (s: Shape) => `${s.cpu} ${CORES[s.type ?? "default"]}, ${s.memory_gb} GB`
const presetOf = (s: Shape) => PRESETS.find(([, , x]) => keyOf(x) === keyOf(s))?.[0] ?? ""

/** The size, first as four choices, then every other one that Agent 37 offers, and the disk. `most_gb` is what the account may have awake at once. */
export function Sizes({ rent, usual, most_gb, s, save }: { rent: Rent; usual: Rent; most_gb?: number; s: { size: Named; other: Named; disk_gb: Named }; save: (x: Partial<Rent>) => Kept | Promise<Kept> }) {
  const all = SHAPES.flatMap(x => x.types.map(type => ({ type, cpu: x.cpu, memory_gb: x.memory_gb, disk: x.disk[type] }))).filter(x => !most_gb || x.memory_gb <= most_gb)
    .sort((a, b) => hourly({ ...a, disk_gb: 0 }) - hourly({ ...b, disk_gb: 0 }))
  const pick = (id: string) => { const x = all.find(x => keyOf(x) === id); return x ? save({ type: x.type, cpu: x.cpu, memory_gb: x.memory_gb, disk_gb: Math.min(x.disk, Math.max(rent.disk_gb, 20)) }) : { ok: false as const, why: "Agent 37 does not offer this size." } }
  const disk = all.find(x => keyOf(x) === keyOf(rent))?.disk ?? 100
  return <>
    <Choice s={s.size} value={presetOf(rent)} usual={presetOf(usual) || undefined} save={id => { const x = PRESETS.find(p => p[0] === id)?.[2]; return x ? save(x) : { ok: false, why: "There is no such size." } }}
      options={PRESETS.filter(([, , x]) => !most_gb || x.memory_gb <= most_gb).map(([id, name, x]) => [id, `${name} · ${price(hourly(x))} an hour`, words(x)] as const)} />
    <details className="st-more" open={!presetOf(rent) || undefined}><summary>Another size, and the disk</summary>
      <Choice s={s.other} value={keyOf(rent)} save={pick} options={all.map(x => [keyOf(x), `${x.cpu} ${CORES[x.type]}, ${x.memory_gb} GB · ${price(hourly({ ...x, disk_gb: rent.disk_gb }))}`] as const)} />
      <Num s={s.disk_gb} value={rent.disk_gb} usual={Math.min(usual.disk_gb, disk)} least={2} most={disk} unit="GB" step={10} save={disk_gb => save({ disk_gb })} />
    </details>
  </>
}

/** What the limits mean for this size, in words. */
export function reaches(rent: Rent): string {
  const { day, month } = fits(rent)
  return `${price(hourly(rent))} an hour. ${day >= 24 ? "The day allows it all day" : `The day allows ${day.toFixed(day < 10 ? 1 : 0)} hours`}, the month ${month >= 24 ? "too" : `about ${month.toFixed(month < 10 ? 1 : 0)} hours a day`}.`
}

const STATE = { making: "Being made ready", awake: "Awake", asleep: "Asleep", leaving: "Being ended" } as const
/** The machines that are there now, what they do and what they cost. */
export function Machines({ list, named }: { list: Server[]; named?: boolean }) {
  const live = useLive(), tasks = useAllTasks(), now = useNow() || Date.now()
  if (!list.length) return <p className="dim">No machine is there now. That is normal: one comes when there is work for it.</p>
  return <ul className="st-machines">{list.map(s => {
    const r = s.rented!, size = r.size, asleep = r.state === "asleep", n = running(live, tasks, s.id)
    const does = r.job ? r.job : n ? `${n} ${n === 1 ? "agent works" : "agents work"} there` : r.state === "awake" ? "Nothing to do, so it sleeps soon" : undefined
    return <li key={s.id} data-awake={!asleep || undefined}>
      <b>{named ? live.project.find(p => p.id === r.project)?.name ?? "From before" : s.id}</b>
      <span>{STATE[r.state]}{asleep && r.idle_since ? ` for ${span(now - r.idle_since)}` : ` · ${span(now - r.made)} old`}</span>
      {does && <p>{does}</p>}
      {size && <small>{words(size)} · {price(hourly(size, asleep))} an hour{asleep ? " while asleep" : ""}</small>}
      {r.why && <p className="st-note" data-bad="">{r.why}</p>}
    </li>
  })}</ul>
}

/** The key of one God. Its value goes out once and is never shown, kept in the page or written anywhere. */
export function OwnKey({ p, s }: { p: Project; s: Named }) {
  const live = useLive(), k = live.settings.find(x => x.id === "main")?.rents?.[p.id]?.key, own = !!k?.own
  /** Machines that Ichor cannot end itself, because their key is refused. */
  const stuck = k?.why?.includes("cannot end") ? live.server.filter(m => m.rented?.project === p.id && k.why!.includes(m.rented.instance || m.id)) : []
  const [open, setOpen] = useState(false), [text, setText] = useState(""), [state, setState] = useState<{ busy?: string; bad?: string; good?: string }>({})
  const old = k?.old ? `${k.old === 1 ? "One machine still runs" : `${k.old} machines still run`} with an older key. It is erased when ${k.old === 1 ? "that one has" : "those have"} ended.` : undefined
  const send = async (order: string, x: object, busy: string, good: string) => {
    setState({ busy })
    const a = await change(order, { project: p.id, ...x }, 25_000)
    if (a.ok) { setText(""); setOpen(false); setState({ good }) }
    else setState({ bad: a.offline ? `${a.why} ${text ? "What you wrote is still here." : "Try it again."}` : a.why })
  }
  const enter = (e: FormEvent) => { e.preventDefault(); if (text.trim() && !state.busy) void send("rent.key", { key: text.trim() }, "Trying the key…", "The key works and is used from now on.") }
  return <Own s={s}>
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
      <Button onClick={() => { setOpen(true); setState({}) }}>{own ? "Replace the key" : "Use a key of its own"}</Button>
      {own && <Button kind="danger" asksFirst confirmLabel={old ? "Yes, go back to the shared key when its machines have ended" : "Yes, erase it and use the shared key"} disabled={!!state.busy} onClick={() => void send("rent.key.gone", {}, "Removing it…", "It uses the shared key again.")}>Remove</Button>}
      {state.bad && <p className="st-note" data-bad="" role="alert">{state.bad}</p>}
    </div>}
  </Own>
}
