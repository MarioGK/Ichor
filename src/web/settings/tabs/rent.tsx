import { defaults, hourly } from "../../../rent-sizes.ts"
import { change, order, useLive } from "../../live.ts"
import { go, money } from "../../ui.tsx"
import { Button } from "../../game/kit.tsx"
import { Machines, price, reaches, Sizes, type Rent } from "../rent-parts.tsx"
import { Choice, Num, Own, Section, Switch } from "../row.tsx"
import { items, type Tab } from "../tab.ts"

const S = items({
  on: { name: "Rent machines when yours are full", what: "Ichor rents a machine by itself, so that work does not wait.", help: "It costs money by the hour, never more than your limits below. Off means that work waits until your own servers have room.", words: "agent 37 cloud automatic renting" },
  machines: { name: "Machines now", what: "What is rented at this moment, and what it does.", help: "Ichor makes them, puts them to sleep and ends them by itself. You never have to do it.", words: "list awake asleep instances" },
  day_usd: { name: "Most money in a day", what: "For all Gods together. Nothing more is rented when it is spent.", help: "Machines go to sleep when it is reached, and work goes on at your own servers. It begins anew each day. A God can have a smaller limit of its own.", words: "limit cost budget dollars price" },
  month_usd: { name: "Most money in a month", what: "For all Gods together, over all days of a month.", help: "It counts beside the limit of a day. Whatever is reached first stops the renting.", words: "limit cost budget dollars price" },
  most: { name: "Machines for each God", what: "How many one God may have, those that sleep too.", help: "More machines finish more at once, and spend the money of the day sooner. Agent 37 also limits how much memory may be awake at once.", words: "amount number count servers same time" },
  size: { name: "Size", what: "A bigger one tests faster and costs more.", help: "Counts for machines that are made from now on. One of another size works until it sleeps, and is then ended.", words: "small middle large biggest cores cpu memory ram processors" },
  other: { name: "Any size that there is", what: "Everything that Agent 37 offers, cheapest first.", help: "Shared cores are cheap and enough for writing. Fast cores of its own are best for compiling and testing.", words: "own numbers cores memory performance" },
  disk_gb: { name: "Disk", what: "Room for the repository and what is built from it.", help: "It costs a little also while a machine sleeps. Counts for new machines.", words: "size storage gb space" },
  use: { name: "What they are for", what: "Tests, writing, or both.", help: "Tests fill your servers most, so there a machine helps soonest. Agents that write with Gemini cannot work on rented machines.", words: "purpose compile testing agents" },
  always: { name: "Use them beside your own servers", what: "On: at once and equally. Off: only when yours are busy.", help: "On finishes work sooner and costs more. Nothing is ever rented while there is no work.", words: "always first parallel" },
  wait_s: { name: "Wait for your own servers", what: "So long work waits before a machine is made for it.", help: "Making one takes about a minute, so waiting a little often saves the money. One that sleeps is woken after 20 seconds at the latest.", words: "patience seconds delay" },
  idle_min: { name: "Sleep when idle for", what: "A sleeping machine costs only its disk.", help: "Waking takes up to two minutes, so very short times slow the work down.", words: "pause idle time minutes" },
  delete_days: { name: "End after sleeping for", what: "Then it costs nothing any more.", help: "What was worked on is saved before. The next work gets a new machine.", words: "remove delete days" },
  stop: { name: "Stop everything now", what: "Saves the work, stops the agents there, and rents nothing until you say so.", help: "Asleep they keep their work and cost only their disk. Ended they cost nothing, and one whose work could not be saved stays asleep.", words: "emergency sleep all halt end delete" },
})
/** The one thing that puts it right, when there is one. */
function fix(why: string) {
  if (/github|repositor/i.test(why)) return <Button kind="you" onClick={() => go("settings/github")}>Open GitHub settings</Button>
  if (/past due|balance/i.test(why)) return <a className="button" href="https://www.agent37.com/dashboard/cloud/billing" target="_blank" rel="noreferrer">Open the wallet at Agent 37</a>
}

function View() {
  const live = useLive(), main = live.settings.find(s => s.id === "main"), rent: Rent = { ...defaults, ...main?.rent }, now = main?.rent_state
  const list = live.server.filter(s => s.rented).sort((a, b) => a.rented!.made - b.rented!.made)
  const costs = list.reduce((n, s) => n + (s.rented!.size ? hourly(s.rented!.size, s.rented!.state === "asleep") : 0), 0)
  const save = (x: Partial<Rent>) => change("rent", x)
  const keep = (k: "day_usd" | "month_usd" | "most" | "wait_s" | "idle_min" | "delete_days") => ({ s: S[k], value: rent[k]!, usual: defaults[k], save: (v: number) => save({ [k]: v }) })
  const troubles = live.project.filter(p => !p.archived).flatMap(p => { const why = main?.rents?.[p.id]?.state?.why; return why ? [{ p, why }] : [] })
  return <>
    <Section title="Renting">
      {now?.halted && <div className="st-note" role="status"><p>You stopped renting. Nothing is rented until you start it again.</p><div><Button kind="you" onClick={() => order("rent.go")}>Start renting again</Button></div></div>}
      {now?.why && !now.halted && <div className="st-note" data-bad="" role="status"><p>{now.why}</p>{fix(now.why) && <div>{fix(now.why)}</div>}</div>}
      {troubles.map(({ p, why }) => <div key={p.id} className="st-note"><p><b>{p.name}:</b> {why}</p><div><a className="button" href={`#w/${p.id}/setup/rented`}>Its own limits</a></div></div>)}
      <Switch s={S.on} value={rent.on} usual={defaults.on} save={on => save({ on })} ask={v => v ? `Ichor may then spend up to ${money(rent.all_day_usd ?? rent.day_usd)} a day and ${money(rent.all_month_usd ?? rent.month_usd)} a month.` : undefined} />
      <div className="st-facts"><div><small>An hour now</small><b>{price(costs)}</b></div><div><small>Today</small><b>{money(now?.day_usd)}</b></div><div><small>This month</small><b>{money(now?.month_usd)}</b></div><div><small>Left</small><b>{money(now?.balance_usd)}</b></div></div>
      <Own s={S.machines}><Machines list={list} named /></Own>
    </Section>
    <Section title="Limits" note={reaches(rent)}>
      <Num {...keep("day_usd")} least={0} most={1000} before="$" />
      <Num {...keep("month_usd")} least={0} most={10000} before="$" step={5} />
      <Num {...keep("most")} least={0} most={20} />
    </Section>
    <Section title="Size of a machine">
      <Sizes rent={rent} usual={{ ...defaults }} most_gb={now?.memory_gb} s={S} save={save} />
    </Section>
    <Section title="When they work">
      <Choice s={S.use} value={rent.use ?? "both"} usual={defaults.use} options={[["both", "Both"], ["tests", "Tests"], ["write", "Writing"]]} save={use => save({ use })} />
      <Switch s={S.always} value={!!rent.always} usual={defaults.always} save={always => save({ always })} />
      {!rent.always && <Num {...keep("wait_s")} least={0} most={3600} unit="seconds" step={15} />}
    </Section>
    <Section title="When there is nothing to do">
      <Num {...keep("idle_min")} least={1} most={10080} unit="minutes" step={5} />
      <Num {...keep("delete_days")} least={0} most={365} unit="days" />
      <Own s={S.stop}><div className="orders"><Button kind="danger" asksFirst confirmLabel="Yes, stop all and let them sleep" onClick={() => order("rent.stop")}>Stop and sleep all</Button><Button kind="danger" asksFirst confirmLabel="Yes, stop all and end them" onClick={() => order("rent.end")}>End all machines now</Button></div></Own>
    </Section>
  </>
}
export const rent: Tab = { id: "rent", place: "ichor", name: "Rented machines", what: "Machines that Ichor rents when your own are full, and what they may cost.", icon: "rent-cloud", who: "owner", items: S, now: ({ live }) => { const m = live.settings.find(s => s.id === "main"); return m?.rent_state?.halted ? "Stopped by you" : m?.rent.on ? `On, at most ${money(m.rent.all_day_usd ?? m.rent.day_usd)} a day` : "Off" }, View }
