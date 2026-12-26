import { useRef } from "react"
import type { Settings } from "../../../types.ts"
import { hourly, SHAPES, type RentType } from "../../../rent-sizes.ts"
import { change, order, useLive } from "../../live.ts"
import { money } from "../../ui.tsx"
import { Button } from "../../game/kit.tsx"
import { Choice, Num, Own, Section, Switch } from "../row.tsx"
import { items, type Tab } from "../tab.ts"

const S = items({
  on: { name: "Rent when yours are full", what: "Ichor rents a machine by itself, so that work does not wait.", help: "It costs money by the hour, never more than your limits below. Off means that work waits until your own servers have room.", words: "agent 37 cloud automatic renting" },
  day_usd: { name: "Most money in a day", what: "For each God. Nothing more is rented for it when this is spent.", help: "Machines go to sleep when it is reached, and work goes on at your own servers. It begins anew each day.", words: "limit cost budget dollars price" },
  month_usd: { name: "Most money in a month", what: "For each God. The limit for all days of a month together.", help: "It counts beside the limit of a day. Whatever is reached first stops the renting. A God can have its own limits, in its own settings.", words: "limit cost budget dollars price" },
  all_day_usd: { name: "All Gods together in a day", what: "However many Gods rent, it is never more than this.", help: "Usual is as much as one God may spend. Raise it when several should rent on the same day.", words: "limit cost budget dollars total" },
  all_month_usd: { name: "All Gods together in a month", what: "The most that renting can cost you in a month.", help: "Usual is as much as one God may spend in a month.", words: "limit cost budget dollars total" },
  most: { name: "Machines at the same time", what: "How many one God may have awake together.", help: "More machines finish more at once, and spend the money of the day sooner.", words: "amount number count servers" },
  type: { name: "Kind of machine", what: "Whether it shares its processors with strangers.", help: "Shared is the cheapest and fine for writing. An own or a fast one compiles and tests sooner, and has more sizes.", words: "shared vm performance fast dedicated" },
  size: { name: "Size", what: "Bigger ones compile and test faster, and cost more.", help: "Only sizes that Agent 37 really has. A machine of another size is ended at its next sleep, and a new one takes its place.", words: "cpu cores processors memory ram gb big small" },
  disk_gb: { name: "Disk of each", what: "Room for the repository and what is built from it.", help: "It costs a little also while a machine sleeps. Counts for new machines.", words: "size storage gb space" },
  idle_min: { name: "Sleep when idle for", what: "A sleeping machine costs only its disk.", help: "Waking takes a moment, so very short times slow the work down.", words: "pause idle time minutes" },
  delete_days: { name: "Delete after sleeping for", what: "Then it costs nothing any more.", help: "What was worked on is saved before. The next work gets a new machine.", words: "remove days end" },
  stop: { name: "Stop everything now", what: "Ends all work on rented machines and puts them to sleep.", help: "Nothing is rented again until you start it. Use it when something costs more than it should.", words: "emergency sleep all halt" },
})
type Rent = Settings["rent"]
// The values of `defaults` in src/elastic.ts, which the page cannot load. deploy/tests/settings.ts compares them.
export const usual: Rent = { on: false, most: 2, day_usd: 1, month_usd: 10, type: "default", cpu: 4, memory_gb: 8, disk_gb: 20, idle_min: 10, delete_days: 3 }
const kinds: [RentType, string][] = [["default", "Shared"], ["vm", "Its own"], ["performance", "Fast"]]
const offered = (type: RentType) => SHAPES.filter(s => s.types.includes(type))
/** What to send for this kind and size, with a disk that fits. */
const machine = (type: RentType, cpu: number, memory_gb: number, disk: number) => {
  const shape = offered(type).find(s => s.cpu === cpu && s.memory_gb === memory_gb) ?? offered(type).find(s => s.cpu === cpu) ?? offered(type)[0]!
  return { type, cpu: shape.cpu, memory_gb: shape.memory_gb, disk_gb: Math.min(disk, shape.disk[type]) }
}

type Machine = Pick<Rent, "cpu" | "memory_gb" | "disk_gb"> & { type: RentType }
/** Kind, size and disk are one machine. Each change builds on what was chosen just before, also while that is still on its way. */
function useMachine(rent: Rent) {
  const now: Machine = { type: rent.type ?? "default", cpu: rent.cpu, memory_gb: rent.memory_gb, disk_gb: rent.disk_gb }
  const want = useRef(now), going = useRef(0), heard = useRef(now)
  heard.current = now
  if (!going.current) want.current = now
  return async (choose: (m: Machine) => Machine) => {
    const next = want.current = choose(want.current)
    going.current++
    const a = await change("rent", next)
    going.current--
    if (!a.ok && !going.current) want.current = heard.current
    return a
  }
}

function View() {
  const main = useLive().settings.find(s => s.id === "main"), rent = main?.rent ?? usual, now = main?.rent_state, hour = hourly(rent), type = rent.type ?? "default", size = `${rent.cpu}/${rent.memory_gb}`, choose = useMachine(rent)
  const keep = <K extends keyof Rent>(k: K) => ({ s: S[k as keyof typeof S], value: rent[k] as number, usual: usual[k] as number, save: (v: number) => change("rent", { [k]: v }) })
  return <>
    <Section title="Renting">
      {now?.halted && <div className="st-note" role="status"><p>You stopped renting. Nothing is rented until you start it again.</p><div><Button kind="you" onClick={() => order("rent.go")}>Start renting again</Button></div></div>}
      {now?.why && !now.halted && <p className="st-note">{now.why}</p>}
      <Switch s={S.on} value={rent.on} usual={usual.on} save={v => change("rent", { on: v })} ask={v => v ? `Ichor may then spend up to ${money(rent.all_day_usd ?? rent.day_usd)} a day and ${money(rent.all_month_usd ?? rent.month_usd)} a month.` : undefined} />
      <div className="st-facts"><div><small>Left</small><b>{money(now?.balance_usd)}</b></div><div><small>Today</small><b>{money(now?.day_usd)}</b></div><div><small>This month</small><b>{money(now?.month_usd)}</b></div></div>
      <Own s={S.stop}><Button kind="danger" confirmLabel="Yes, stop all of it" onClick={() => order("rent.stop")}>Stop and sleep all</Button></Own>
    </Section>
    <Section title="Limits">
      <Num {...keep("day_usd")} least={0} most={1000} before="$" />
      <Num {...keep("month_usd")} least={0} most={10000} before="$" step={5} />
      <Num {...keep("most")} least={0} most={20} />
      <Num follows {...keep("all_day_usd")} value={rent.all_day_usd ?? rent.day_usd} usual={rent.day_usd} least={0} most={10000} before="$" />
      <Num follows {...keep("all_month_usd")} value={rent.all_month_usd ?? rent.month_usd} usual={rent.month_usd} least={0} most={100000} before="$" step={5} />
    </Section>
    <Section title="Size of a machine" note={rent.day_usd >= hour * 24 ? "Your limit is enough for a whole day" : `Your limit is enough for ${(rent.day_usd / hour).toFixed(1)} hours a day`}>
      <Choice follows s={S.type} value={type} usual="default" options={kinds} save={t => choose(m => machine(t, m.cpu, m.memory_gb, m.disk_gb))} />
      <Choice follows s={S.size} value={size} options={offered(type).map(o => [`${o.cpu}/${o.memory_gb}`, `${o.cpu} processors, ${o.memory_gb} GB`, `${money(hourly({ type, cpu: o.cpu, memory_gb: o.memory_gb, disk_gb: Math.min(rent.disk_gb, o.disk[type]) }) * 24)} for 24 hours`] as const)} save={v => { const [cpu, gb] = v.split("/").map(Number) as [number, number]; return choose(m => machine(m.type, cpu, gb, m.disk_gb)) }} />
      <Num follows {...keep("disk_gb")} save={disk_gb => choose(m => ({ ...m, disk_gb }))} least={2} most={SHAPES.find(o => o.cpu === rent.cpu && o.memory_gb === rent.memory_gb)?.disk[type] || 100} unit="GB" step={2} />
    </Section>
    <Section title="When there is nothing to do">
      <Num {...keep("idle_min")} least={1} most={10080} unit="minutes" step={5} />
      <Num {...keep("delete_days")} least={0} most={365} unit="days" />
    </Section>
  </>
}
export const rent: Tab = { id: "rent", place: "ichor", name: "Rented machines", what: "Machines that Ichor rents when your own are full, and what they may cost.", icon: "rent-cloud", who: "owner", items: S, now: ({ live }) => { const m = live.settings.find(s => s.id === "main"); return m?.rent_state?.halted ? "Stopped by you" : m?.rent.on ? `On, at most ${money(m.rent.day_usd)} a day` : "Off" }, View }
