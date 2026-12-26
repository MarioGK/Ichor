/** What both tabs about rented machines show: the sizes with their price, the machines that are there, and the key of a God. */
import { useRef, useState, type FormEvent } from "react"
import { fits, hourly, SHAPES, type RentType, type Size } from "../../rent-sizes.ts"
import { RentControls } from "./rent-controls.tsx"
import { running } from "../runs.ts"
import type { Project, RentImage, Server, Settings } from "../../types.ts"
import { change, useAllTasks, useLiveSlice, useLiveStore, useShallow, type Answer } from "../live.ts"
import { Button } from "../game/kit.tsx"
import { Icon, money, span, useNow } from "../ui.tsx"
import { Choice, Num, Own } from "./row.tsx"
import type { Named } from "./tab.ts"

export type Rent = Settings["rent"]
/** What a new machine brings along, and whether each of it worked at the last test. What does not work stands first. */
export function Tools({ image, s }: { image?: RentImage; s: Named }) {
  const now = useNow() || Date.now(), tools = [...image?.tools ?? []].sort((a, b) => Number(!!b.why) - Number(!!a.why)), broken = tools.filter(t => t.why).length
  return <Own s={s}>
    {image?.use
      ? <p>{broken ? `${tools.length - broken} of ${tools.length} work.` : `All ${tools.length} work.`} Tested {span(now - (image.tested ?? 0))} ago.</p>
      : <p>{image?.building ? "The first image is being built. Until then a new machine fetches its tools at the start." : "There is no image yet. A new machine fetches its tools at the start."}</p>}
    {image?.use && image.building && <p className="dim">A newer one is being built. It is used when it has passed its test.</p>}
    {image?.bad && <p className="st-note">{image.use ? "The newest image is not used, the last good one is. " : ""}{image.bad.why}</p>}
    {tools.length > 0 && <details className="st-fold"><summary className="fold-sum"><Icon name="down" size={14} />Show each tool</summary><ul className="st-tools">{tools.map(t => <li key={t.name} data-bad={t.why ? "" : undefined}><b>{t.name}</b><span>{t.version ?? ""}</span><small>{t.why ?? "works"}</small></li>)}</ul></details>}
  </Own>
}
/** Small amounts need a third digit: a small machine costs $0.014 an hour. */
export const price = (n: number) => `$${n.toFixed(n < 0.1 ? 3 : 2)}`
const kinds: [RentType, string][] = [["default", "Shared"], ["vm", "Its own"], ["performance", "Fast"]]
const offered = (type: RentType) => SHAPES.filter(s => s.types.includes(type))
/** What to send for this kind and size, with a disk that fits. */
const machine = (type: RentType, cpu: number, memory_gb: number, disk: number) => {
  const shape = offered(type).find(s => s.cpu === cpu && s.memory_gb === memory_gb) ?? offered(type).find(s => s.cpu === cpu) ?? offered(type)[0]!
  return { type, cpu: shape.cpu, memory_gb: shape.memory_gb, disk_gb: Math.min(disk, shape.disk[type]) }
}

type Machine = Pick<Rent, "cpu" | "memory_gb" | "disk_gb"> & { type: RentType }
/** Kind, size and disk are one machine. Each change builds on what was chosen just before, also while that is still on its way. */
function useMachine(rent: Rent, send: (m: Machine) => Promise<Answer>) {
  const now: Machine = { type: rent.type ?? "default", cpu: rent.cpu, memory_gb: rent.memory_gb, disk_gb: rent.disk_gb }
  const want = useRef(now), going = useRef(0), heard = useRef(now)
  heard.current = now
  if (!going.current) want.current = now
  return async (choose: (m: Machine) => Machine) => {
    const next = want.current = choose(want.current)
    going.current++
    const a = await send(next)
    going.current--
    if (!a.ok && !going.current) want.current = heard.current
    return a
  }
}

const CORES: Record<RentType, string> = { default: "shared processors", vm: "processors of its own", performance: "fast processors of its own" }
const words = (s: Size) => `${s.cpu} ${CORES[s.type ?? "default"]}, ${s.memory_gb} GB`

/** Kind, size and disk of a machine with their prices. `most_gb` is what the account may have awake at once. */
export function MachineRows({ rent, usual, most_gb, s, send }: { rent: Rent; usual: Rent; most_gb?: number; s: { type: Named; size: Named; disk_gb: Named }; send: (m: Machine) => Promise<Answer> }) {
  const type = rent.type ?? "default", choose = useMachine(rent, send)
  return <>
    <Choice follows s={s.type} value={type} usual={usual.type ?? "default"} options={kinds} save={t => choose(m => machine(t, m.cpu, m.memory_gb, m.disk_gb))} />
    <Choice follows s={s.size} value={`${rent.cpu}/${rent.memory_gb}`} options={offered(type).filter(o => !most_gb || o.memory_gb <= most_gb).map(o => { const hour = hourly({ type, cpu: o.cpu, memory_gb: o.memory_gb, disk_gb: Math.min(rent.disk_gb, o.disk[type]) }); return [`${o.cpu}/${o.memory_gb}`, `${o.cpu} processors, ${o.memory_gb} GB`, `${price(hour)} an hour, ${money(hour * 24)} for 24 hours`] as const })} save={v => { const [cpu, gb] = v.split("/").map(Number) as [number, number]; return choose(m => machine(m.type, cpu, gb, m.disk_gb)) }} />
    <Num follows s={s.disk_gb} value={rent.disk_gb} usual={usual.disk_gb} save={disk_gb => choose(m => ({ ...m, disk_gb }))} least={2} most={SHAPES.find(o => o.cpu === rent.cpu && o.memory_gb === rent.memory_gb)?.disk[type] || 100} unit="GB" step={2} />
  </>
}

/** How far the limits reach with this size, in words. */
export function reaches(rent: Rent): string {
  const { day, month } = fits(rent), h = (n: number) => n.toFixed(n < 10 ? 1 : 0)
  return `The day is enough for ${day >= 24 ? "24" : h(day)} hours, the month for ${month >= 24 ? "all of them" : `about ${h(month)} hours a day`}`
}

/** How full it was while it was awake, and what each test cost. */
export function Usage({ r }: { r: NonNullable<Server["rented"]> }) {
  const u = r.used
  if (!u) return null
  const part = (n: number) => `${Math.round(n * 100)} %`
  return <>{u.now !== undefined && `${part(u.now)} of its processors at work now · `}{part(u.today)} today while awake{u.tests > 0 && ` · ${u.tests} ${u.tests === 1 ? "test" : "tests"} today, $${(u.usd / u.tests).toFixed(3)} each`}</>
}

const STATE = { making: "Being made ready", awake: "Awake", asleep: "Asleep", leaving: "Being ended" } as const
/** The machines that are there now, what they do and what they cost. */
export function Machines({ list, named }: { list: Server[]; named?: boolean }) {
  const live = useLiveSlice(s => ({ project: s.project, quest: s.quest })), tasks = useAllTasks(), now = useNow() || Date.now()
  if (!list.length) return <p className="dim">No machine is there now. That is normal: one comes when there is work for it.</p>
  const sleeping = list.filter(s => s.rented?.state === "asleep")
  const saved = sleeping.reduce((sum, s) => sum + (s.rented?.size ? hourly(s.rented.size) - hourly(s.rented.size, true) : 0), 0)
  const total = list.reduce((n,s) => n + (s.rented?.used?.tests ?? 0), 0)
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
      {size && <small>{words(size)} · {price(hourly(size, asleep))} an hour{asleep ? " while asleep" : ""}</small>}
      {r.used && <small><Usage r={r} /></small>}
      {r.state === "awake" && r.net?.ip && <small>In your network as {s.id}, {r.net.ip}</small>}
      {r.net?.why && <small>Not in your network: {r.net.why} It works all the same.</small>}
      {r.state === "awake" && !s.on && !r.drain && <small>No new work. Sleeps when idle.</small>}
      {r.why && <p className="st-note" data-bad="">{r.why}</p>}
      <RentControls key={r.state} server={s} named={named} rate={size && price(hourly(size))} />
    </li>
  })}</ul></>
}

/** The key of one God. Its value goes out once and is never shown, kept in the page or written anywhere. */
export function OwnKey({ p, s }: { p: Project; s: Named }) {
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
