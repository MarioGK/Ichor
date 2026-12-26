import { change, useLive } from "../../live.ts"
import { money } from "../../ui.tsx"
import { MachineRows, Machines, OwnKey, reaches, type Rent } from "../rent-parts.tsx"
import { Num, Own, Section, Switch } from "../row.tsx"
import { items, type Seen, type Tab, type ViewProps } from "../tab.ts"
import { usual } from "./rent.tsx"

const S = items({
  on: { name: "May use rented machines", what: "Off means that this God works only on your own servers.", help: "Renting itself is switched on for all Gods in their common settings. This only takes this God out of it.", words: "agent 37 cloud rent" },
  day_usd: { name: "Most money in a day", what: "Only what this God rents counts.", help: "When it is reached, only this God waits. The others go on.", words: "limit cost budget dollars" },
  month_usd: { name: "Most money in a month", what: "All days of a month together.", help: "Whatever is reached first, the day or the month, stops the renting for this God.", words: "limit cost budget dollars" },
  most: { name: "Machines at the same time", what: "How many it may have awake together.", help: "More finish more at once, and spend its money sooner.", words: "amount number count" },
  machines: { name: "Its machines", what: "They work for this God and for no other.", help: "Its code and its work lie on them, so they are never shared.", words: "list awake asleep" },
  type: { name: "Kind of machine", what: "Whether it shares its processors with strangers.", help: "Shared is the cheapest and fine for writing. An own or a fast one compiles and tests sooner, and has more sizes.", words: "shared vm performance fast dedicated" },
  size: { name: "Size", what: "Bigger ones compile and test faster, and cost more.", help: "Usual is the size for all Gods. A machine of another size is ended at its next sleep, and a new one takes its place.", words: "cpu cores processors memory ram gb big small" },
  disk_gb: { name: "Disk of each", what: "Room for the repository and what is built from it.", help: "It costs a little also while a machine sleeps. Counts for new machines.", words: "size storage gb space" },
  key: { name: "Key of Agent 37", what: "With its own key this God pays from its own wallet.", help: "It is tried once when you enter it, and never shown again. Machines keep the key they were made with until they are ended.", words: "api key token account wallet" },
})
const of = ({ live, p }: Pick<Seen, "live" | "p">) => { const m = live.settings.find(s => s.id === "main"), all = m?.rent ?? usual, mine = p && m?.rents?.[p.id]; return { all, own: mine?.own ?? {}, now: mine?.state, own_key: !!mine?.key?.own, most_gb: m?.rent_state?.memory_gb } }

function View({ p }: ViewProps) {
  const live = useLive(), { all, own, now, own_key, most_gb } = of({ live, p })
  if (!p) return null
  // The value for all is the usual one. Going back to it takes the own one away, so that it follows again.
  const keep = (k: "day_usd" | "month_usd" | "most") => ({ s: S[k], value: own[k] ?? all[k], usual: all[k], save: (v: number) => change("rent.of", { project: p.id, [k]: v === all[k] ? null : v }) })
  const kind = (r: Rent) => r.type ?? "default", rent: Rent = { ...all, ...own }
  return <>
    <Section title="Renting">
      {!all.on && <div className="st-note"><p>Renting is off for all Gods. What you choose here counts as soon as it is on.</p><div><a className="button" href="#settings/rent">Go there</a></div></div>}
      {now?.why && <p className="st-note">{now.why}</p>}
      <Switch s={S.on} value={own.on !== false} usual={true} save={on => change("rent.of", { project: p.id, on: on ? null : false })} />
      <div className="st-facts"><div><small>Today</small><b>{money(now?.day_usd ?? 0)}</b></div><div><small>This month</small><b>{money(now?.month_usd ?? 0)}</b></div>{now?.balance_usd !== undefined && <div><small>Left with its key</small><b>{money(now.balance_usd)}</b></div>}</div>
      <Own s={S.machines}><Machines list={live.server.filter(s => s.rented?.project === p.id)} /></Own>
    </Section>
    <Section title="Its own limits">
      <Num {...keep("day_usd")} least={0} most={1000} before="$" />
      <Num {...keep("month_usd")} least={0} most={10000} before="$" step={5} />
      <Num {...keep("most")} least={0} most={20} />
    </Section>
    <Section title="Its own key"><OwnKey key={p.id} p={p} s={S.key} /></Section>
    <Section title="Its own size" note={reaches(rent)}>
      <MachineRows rent={rent} usual={all} most_gb={own_key ? undefined : most_gb} s={S} send={m => {
        const same = m.type === kind(all) && m.cpu === all.cpu && m.memory_gb === all.memory_gb && m.disk_gb === all.disk_gb
        return change("rent.of", { project: p.id, ...(same ? { type: null, cpu: null, memory_gb: null, disk_gb: null } : m) })
      }} />
    </Section>
  </>
}
export const hire: Tab = { id: "rent", place: "god", name: "Rented machines", what: "What this God may rent when your own servers are full.", icon: "rent-cloud", who: "owner", items: S, now: s => { const { all, own } = of(s); return own.on === false ? "Never" : !all.on ? "Off for all Gods" : `At most ${money(own.day_usd ?? all.day_usd)} a day${of(s).own_key ? ", own key" : ""}` }, View }
