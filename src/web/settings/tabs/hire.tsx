import { change, useLive } from "../../live.ts"
import { money } from "../../ui.tsx"
import { Num, Section, Switch } from "../row.tsx"
import { items, type Seen, type Tab, type ViewProps } from "../tab.ts"
import { usual } from "./rent.tsx"

const S = items({
  on: { name: "May use rented machines", what: "Off means that this God works only on your own servers.", help: "Renting itself is switched on for all Gods in their common settings. This only takes this God out of it.", words: "agent 37 cloud rent" },
  day_usd: { name: "Most money in a day", what: "Only what this God rents counts.", help: "When it is reached, only this God waits. The others go on.", words: "limit cost budget dollars" },
  month_usd: { name: "Most money in a month", what: "All days of a month together.", help: "Whatever is reached first, the day or the month, stops the renting for this God.", words: "limit cost budget dollars" },
  most: { name: "Machines at the same time", what: "How many it may have awake together.", help: "More finish more at once, and spend its money sooner.", words: "amount number count" },
})
const of = ({ live, p }: Pick<Seen, "live" | "p">) => { const m = live.settings.find(s => s.id === "main"), all = m?.rent ?? usual, mine = p && m?.rents?.[p.id]; return { all, own: mine?.own ?? {}, now: mine?.state } }

function View({ p }: ViewProps) {
  const { all, own, now } = of({ live: useLive(), p })
  if (!p) return null
  // The value for all is the usual one. Going back to it takes the own one away, so that it follows again.
  const keep = (k: "day_usd" | "month_usd" | "most") => ({ s: S[k], value: own[k] ?? all[k], usual: all[k], save: (v: number) => change("rent.of", { project: p.id, [k]: v === all[k] ? null : v }) })
  return <>
    <Section>
      {!all.on && <div className="st-note"><p>Renting is off for all Gods. What you choose here counts as soon as it is on.</p><div><a className="button" href="#settings/rent">Go there</a></div></div>}
      {now?.why && <p className="st-note">{now.why}</p>}
      <Switch s={S.on} value={own.on !== false} usual={true} save={on => change("rent.of", { project: p.id, on: on ? null : false })} />
      <div className="st-facts"><div><small>Today</small><b>{money(now?.day_usd ?? 0)}</b></div><div><small>This month</small><b>{money(now?.month_usd ?? 0)}</b></div></div>
    </Section>
    <Section title="Its own limits">
      <Num {...keep("day_usd")} least={0} most={1000} before="$" />
      <Num {...keep("month_usd")} least={0} most={10000} before="$" step={5} />
      <Num {...keep("most")} least={0} most={20} />
    </Section>
  </>
}
export const hire: Tab = { id: "rent", place: "god", name: "Rented machines", what: "What this God may rent when your own servers are full.", icon: "rent-cloud", who: "owner", items: S, now: s => { const { all, own } = of(s); return own.on === false ? "Never" : !all.on ? "Off for all Gods" : `At most ${money(own.day_usd ?? all.day_usd)} a day` }, View }
