import type { Settings } from "../../../types.ts"
import { hourly } from "../../../rent-sizes.ts"
import { change, order, useLive } from "../../live.ts"
import { money } from "../../ui.tsx"
import { Button } from "../../game/kit.tsx"
import { Num, Own, Section, Switch } from "../row.tsx"
import { items, type Tab } from "../tab.ts"

const S = items({
  on: { name: "Rent machines when yours are full", what: "Ichor rents a machine by itself, so that work does not wait.", help: "It costs money by the hour, never more than your limits below. Off means that work waits until your own servers have room.", words: "agent 37 cloud automatic renting" },
  day_usd: { name: "Most money in a day", what: "Nothing more is rented when this is spent.", help: "Machines go to sleep when it is reached, and work goes on at your own servers. It begins anew each day.", words: "limit cost budget dollars price" },
  month_usd: { name: "Most money in a month", what: "The limit for all days of a month together.", help: "It counts beside the limit of a day. Whatever is reached first stops the renting.", words: "limit cost budget dollars price" },
  most: { name: "Machines at the same time", what: "How many may be awake together.", help: "More machines finish more at once, and spend the money of the day sooner.", words: "amount number count servers" },
  cpu: { name: "Processors of each", what: "More of them compile and test faster.", help: "Counts for machines that are made from now on. Those that are there keep their size.", words: "size cores cpu" },
  memory_gb: { name: "Memory of each", what: "How much an agent and its tests may hold at once.", help: "With too little, tests are ended in the middle. Counts for new machines.", words: "size ram gb" },
  disk_gb: { name: "Disk of each", what: "Room for the repository and what is built from it.", help: "It costs a little also while a machine sleeps. Counts for new machines.", words: "size storage gb space" },
  idle_min: { name: "Sleep when idle for", what: "A sleeping machine costs only its disk.", help: "Waking takes a moment, so very short times slow the work down.", words: "pause idle time minutes" },
  delete_days: { name: "Delete after sleeping for", what: "Then it costs nothing any more.", help: "What was worked on is saved before. The next work gets a new machine.", words: "remove days end" },
  stop: { name: "Stop everything now", what: "Ends all work on rented machines and puts them to sleep.", help: "Nothing is rented again until you start it. Use it when something costs more than it should.", words: "emergency sleep all halt" },
})
type Rent = Settings["rent"]
// The values of `defaults` in src/elastic.ts, which the page cannot load. deploy/tests/settings.ts compares them.
export const usual: Rent = { on: false, most: 2, day_usd: 1, month_usd: 10, type: "default", cpu: 4, memory_gb: 8, disk_gb: 20, idle_min: 10, delete_days: 3 }

function View() {
  const main = useLive().settings.find(s => s.id === "main"), rent = main?.rent ?? usual, now = main?.rent_state, hour = hourly(rent)
  const keep = <K extends keyof Rent>(k: K) => ({ s: S[k as keyof typeof S], value: rent[k] as number, usual: usual[k] as number, save: (v: number) => change("rent", { [k]: v }) })
  return <>
    <Section title="Renting">
      {now?.halted && <div className="st-note" role="status"><p>You stopped renting. Nothing is rented until you start it again.</p><div><Button kind="you" onClick={() => order("rent.go")}>Start renting again</Button></div></div>}
      {now?.why && !now.halted && <p className="st-note">{now.why}</p>}
      <Switch s={S.on} value={rent.on} usual={usual.on} save={v => change("rent", { on: v })} ask={v => v ? `Ichor may then spend up to ${money(rent.day_usd)} a day and ${money(rent.month_usd)} a month.` : undefined} />
      <div className="st-facts"><div><small>Left</small><b>{money(now?.balance_usd)}</b></div><div><small>Today</small><b>{money(now?.day_usd)}</b></div><div><small>This month</small><b>{money(now?.month_usd)}</b></div></div>
      <Own s={S.stop}><Button kind="danger" confirmLabel="Yes, stop all of it" onClick={() => order("rent.stop")}>Stop and sleep all</Button></Own>
    </Section>
    <Section title="Limits">
      <Num {...keep("day_usd")} least={0} most={1000} before="$" />
      <Num {...keep("month_usd")} least={0} most={10000} before="$" step={5} />
      <Num {...keep("most")} least={0} most={20} />
    </Section>
    <Section title="Size of a machine" note={`${money(hour)} an hour, ${rent.day_usd >= hour * 24 ? "a whole day fits" : `${(rent.day_usd / hour).toFixed(1)} hours a day fit`} your limit`}>
      <Num {...keep("cpu")} least={1} most={64} />
      <Num {...keep("memory_gb")} least={1} most={256} unit="GB" step={2} />
      <Num {...keep("disk_gb")} least={1} most={2000} unit="GB" step={10} />
    </Section>
    <Section title="When there is nothing to do">
      <Num {...keep("idle_min")} least={1} most={10080} unit="minutes" step={5} />
      <Num {...keep("delete_days")} least={0} most={365} unit="days" />
    </Section>
  </>
}
export const rent: Tab = { id: "rent", place: "ichor", name: "Rented machines", what: "Machines that Ichor rents when your own are full, and what they may cost.", icon: "rent-cloud", who: "owner", items: S, now: ({ live }) => { const m = live.settings.find(s => s.id === "main"); return m?.rent_state?.halted ? "Stopped by you" : m?.rent.on ? `On, at most ${money(m.rent.day_usd)} a day` : "Off" }, View }
