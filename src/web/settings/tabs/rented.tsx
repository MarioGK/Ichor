import { defaults } from "../../../rent-sizes.ts"
import { change, useLive } from "../../live.ts"
import { money } from "../../ui.tsx"
import { Machines, OwnKey, reaches, Sizes, type Rent } from "../rent-parts.tsx"
import { Num, Own, Section, Switch } from "../row.tsx"
import { items, type Tab, type ViewProps } from "../tab.ts"

const S = items({
  on: { name: "Rent machines for this God", what: "Off means that its work only runs on your own servers.", help: "It counts only while renting is on for all of Ichor. What is there finishes its work and sleeps.", words: "agent 37 cloud renting allowed" },
  machines: { name: "Its machines", what: "They work for this God and for no other.", help: "Its code and its work lie on them, so they are never shared.", words: "list awake asleep" },
  day_usd: { name: "Most money in a day", what: "For this God alone.", help: "When it is reached only this God stops renting, and the others go on. The limit for all Gods together counts beside it.", words: "limit cost budget dollars price" },
  month_usd: { name: "Most money in a month", what: "For this God alone, over all days of a month.", help: "The limit for all Gods together counts beside it. Whatever is reached first stops the renting.", words: "limit cost budget dollars price" },
  most: { name: "Machines", what: "How many it may have, those that sleep too.", help: "None means that it rents nothing. More finish more at once, and spend its money sooner.", words: "amount number count servers" },
  size: { name: "Size", what: "A bigger one tests faster and costs more.", help: "Counts for machines that are made from now on. One of another size works until it sleeps, and is then ended.", words: "small middle large biggest cores cpu memory" },
  other: { name: "Any size that there is", what: "Everything that Agent 37 offers, cheapest first.", help: "Shared cores are cheap and enough for writing. Fast cores of its own are best for compiling and testing.", words: "own numbers cores memory performance" },
  disk_gb: { name: "Disk", what: "Room for the repository and what is built from it.", help: "It costs a little also while a machine sleeps. Counts for new machines.", words: "size storage gb space" },
  key: { name: "Key of Agent 37", what: "With its own key this God pays from its own wallet.", help: "It is tried once when you enter it, and never shown again. Machines keep the key they were made with until they are ended.", words: "api key token account wallet" },
})
const mainOf = (live: ReturnType<typeof useLive>) => live.settings.find(s => s.id === "main")

function View({ p }: ViewProps) {
  const live = useLive(), main = mainOf(live)
  if (!p) return null
  const all: Rent = { ...defaults, ...main?.rent }, mine = main?.rents?.[p.id], rent: Rent = { ...all, ...mine?.own, on: mine?.own?.on ?? true }, state = mine?.state
  /** What is as for all is not kept as its own, so that it follows when that one changes. */
  const save = (x: Partial<Rent>) => {
    const same = (Object.keys(x) as (keyof Rent)[]).every(k => x[k] === (k === "on" ? true : all[k]))
    return change("rent.of", { project: p.id, ...(same ? Object.fromEntries(Object.keys(x).map(k => [k, null])) : x) })
  }
  const keep = (k: "day_usd" | "month_usd" | "most") => ({ s: S[k], value: rent[k], usual: all[k], save: (v: number) => save({ [k]: v }) })
  return <>
    <Section title="Renting">
      {!all.on && <div className="st-note"><p>Renting is off for all of Ichor, so nothing here costs money.</p><div><a className="button" href="#settings/rent">Open Rented machines</a></div></div>}
      {state?.why && <p className="st-note" data-bad="" role="status">{state.why}</p>}
      <Switch s={S.on} value={rent.on} usual save={on => save({ on })} />
      <div className="st-facts"><div><small>Today</small><b>{money(state?.day_usd ?? 0)}</b></div><div><small>This month</small><b>{money(state?.month_usd ?? 0)}</b></div>{state?.balance_usd !== undefined && <div><small>Left with its key</small><b>{money(state.balance_usd)}</b></div>}</div>
      <Own s={S.machines}><Machines list={live.server.filter(s => s.rented?.project === p.id)} /></Own>
    </Section>
    <Section title="Limits" note={reaches(rent)}>
      <Num {...keep("day_usd")} least={0} most={1000} before="$" />
      <Num {...keep("month_usd")} least={0} most={10000} before="$" step={5} />
      <Num {...keep("most")} least={0} most={20} />
    </Section>
    <Section title="Key"><OwnKey key={p.id} p={p} s={S.key} /></Section>
    <Section title="Size of a machine"><Sizes rent={rent} usual={all} most_gb={mine?.key?.own ? undefined : main?.rent_state?.memory_gb} s={S} save={save} /></Section>
  </>
}
export const rented: Tab = {
  id: "rented", place: "god", name: "Rented machines", what: "What this God may rent, what it costs, and with which key.", icon: "rent-cloud", who: "owner", items: S, View,
  now: ({ live, p }) => {
    const m = mainOf(live), own = p && m?.rents?.[p.id]?.own
    return !m?.rent.on ? "Off for all" : own?.on === false ? "Off" : `At most ${money(own?.day_usd ?? m.rent.day_usd)} a day${p && m.rents?.[p.id]?.key?.own ? ", own key" : ""}`
  },
}
