import type { Settings } from "../../../types.ts"
import { defaults, hourly } from "../../../rent-sizes.ts"
import { change, order, useLiveSlice } from "../../live.ts"
import { go, money } from "../../ui.tsx"
import { Button } from "../../game/kit.tsx"
import { MachineRows, Machines, price, reaches, Tools } from "../rent-parts.tsx"
import { Choice, Num, Own, Section, Switch } from "../row.tsx"
import { items, type Tab } from "../tab.ts"

const S = items({
  on: { name: "Rent when yours are full", what: "Ichor rents a machine by itself, so that work does not wait.", help: "It costs money by the hour, never more than your limits below. Off means that work waits until your own servers have room.", words: "agent 37 cloud automatic renting" },
  day_usd: { name: "Most money in a day", what: "For each God. Nothing more is rented for it when this is spent.", help: "Machines go to sleep when it is reached, and work goes on at your own servers. It begins anew each day.", words: "limit cost budget dollars price" },
  month_usd: { name: "Most money in a month", what: "For each God. The limit for all days of a month together.", help: "It counts beside the limit of a day. Whatever is reached first stops the renting. A God can have its own limits, in its own settings.", words: "limit cost budget dollars price" },
  all_day_usd: { name: "All Gods together in a day", what: "However many Gods rent, it is never more than this.", help: "Usual is as much as one God may spend. Raise it when several should rent on the same day.", words: "limit cost budget dollars total" },
  all_month_usd: { name: "All Gods together in a month", what: "The most that renting can cost you in a month.", help: "Usual is as much as one God may spend in a month.", words: "limit cost budget dollars total" },
  type: { name: "Kind of machine", what: "Whether it shares its processors with strangers.", help: "Shared is the cheapest and fine for writing. An own or a fast one compiles and tests sooner, and has more sizes.", words: "shared vm performance fast dedicated" },
  size: { name: "Size", what: "Bigger ones compile and test faster, and cost more.", help: "Only sizes that Agent 37 really has. A machine of another size is ended at its next sleep, and a new one takes its place.", words: "cpu cores processors memory ram gb big small" },
  disk_gb: { name: "Disk of each", what: "Room for the repository and what is built from it.", help: "It costs a little also while a machine sleeps. Counts for new machines.", words: "size storage gb space" },
  machines: { name: "Machines now", what: "What is rented at this moment, and what it does.", help: "Sleep after work lets current jobs finish. New work may wake the machine again. Wake now uses your existing limits.", words: "agent37 list awake asleep instances copy ip tailscale wake sleep terminal diagnostics logs usage savings models" },
  tools: { name: "Tools on a machine", what: "The same programs and versions as on your own servers.", help: "Ichor builds an image with all of them by itself, tests it on a real machine, and only then uses it. It holds no key: each machine gets its own short one at its start.", words: "image versions programs docker codex opencode claude browser" },
  use: { name: "What they are for", what: "Choose whether writing agents can use these machines too.", help: "Adaptive scheduling can place writing agents on a compatible machine that is already awake.", words: "purpose compile testing agents" },
  adaptive: { name: "Adaptive scheduling", what: "Use paid capacity first and prepare for upcoming tests.", help: "When local servers are busy and two builders have tests ahead, one sleeping machine may wake early. Idle machines release memory to other workspaces without sharing their files. Quiet workspaces sleep after two minutes or sooner.", words: "forecast prewarm speed cost capacity balance" },
  wait_s: { name: "Wait for your own servers", what: "So long work waits before a machine is made for it.", help: "Making one takes about a minute, so waiting a little often saves the money. One that sleeps is woken after 20 seconds at the latest.", words: "patience seconds delay" },
  idle_min: { name: "Sleep when idle for", what: "A sleeping machine costs only its disk.", help: "Waking takes up to two minutes, so very short times slow the work down.", words: "pause idle time minutes" },
  delete_days: { name: "Delete after sleeping for", what: "Then it costs nothing any more.", help: "What was worked on is saved before. The next work gets a new machine.", words: "remove days end" },
  stop: { name: "Stop everything now", what: "Ends all work on rented machines. Nothing is rented until you start it again.", help: "Asleep they keep their work and cost only their disk. Ended they cost nothing, and one whose work could not be saved stays asleep.", words: "emergency sleep all halt end delete" },
})
type Rent = Settings["rent"]
export const usual: Rent = defaults
/** The one thing that puts it right, when there is one. */
function fix(why: string) {
  if (/github|repositor/i.test(why)) return <Button kind="you" onClick={() => go("settings/github")}>Open GitHub settings</Button>
  if (/past due|balance/i.test(why)) return <a className="button" href="https://www.agent37.com/dashboard/cloud/billing" target="_blank" rel="noreferrer">Open the wallet at Agent 37</a>
}

function View() {
  const { main, server, project } = useLiveSlice(s => ({ main: s.settings.find(x => x.id === "main"), server: s.server, project: s.project })), rent: Rent = { ...usual, ...(main?.rent ?? {}), type: main?.rent ? main.rent.type ?? "default" : usual.type }, now = main?.rent_state
  const list = server.filter(s => s.rented).sort((a, b) => Number(a.rented!.state === "asleep") - Number(b.rented!.state === "asleep") || a.rented!.made - b.rented!.made)
  const costs = list.reduce((n, s) => n + (s.rented!.size ? hourly(s.rented!.size, s.rented!.state === "asleep") : 0), 0)
  const troubles = project.filter(p => !p.archived).flatMap(p => { const why = main?.rents?.[p.id]?.state?.why; return why ? [{ p, why }] : [] })
  const keep = <K extends keyof Rent>(k: K) => ({ s: S[k as keyof typeof S], value: rent[k] as number, usual: usual[k] as number, save: (v: number) => change("rent", { [k]: v }) })
  return <>
    <Section title="Renting">
      {now?.halted && <div className="st-note" role="status"><p>You stopped renting. Nothing is rented until you start it again.</p><div><Button kind="you" onClick={() => order("rent.go")}>Start renting again</Button></div></div>}
      {now?.why && !now.halted && <div className="st-note" data-bad="" role="status"><p>{now.why}</p>{fix(now.why) && <div>{fix(now.why)}</div>}</div>}
      {troubles.map(({ p, why }) => <div key={p.id} className="st-note"><p><b>{p.name}:</b> {why}</p><div><a className="button" href={`#w/${p.id}/setup/rent`}>Its own limits</a></div></div>)}
      <Switch s={S.on} value={rent.on} usual={usual.on} save={v => change("rent", { on: v })} ask={v => v ? `Ichor may then spend up to ${money(rent.all_day_usd ?? rent.day_usd)} a day and ${money(rent.all_month_usd ?? rent.month_usd)} a month.` : undefined} />
      <div className="st-facts"><div><small>An hour now</small><b>{price(costs)}</b></div><div><small>In the wallet</small><b>{money(now?.balance_usd)}</b></div><div><small>Today</small><b>{money(now?.day_usd)}</b></div><div><small>Left for today</small><b>{money(Math.max(0, (rent.all_day_usd ?? rent.day_usd) - (now?.day_usd ?? 0)))}</b></div><div><small>This month</small><b>{money(now?.month_usd)}</b></div></div>
      <Own s={S.machines}><Machines list={list} named /></Own>
      <Own s={S.stop}><div className="orders"><Button kind="danger" confirmLabel="Yes, stop all of it" onClick={() => order("rent.stop")}>Stop and sleep all</Button><Button kind="danger" confirmLabel="Yes, stop all and end them" onClick={() => order("rent.end")}>End all machines now</Button></div></Own>
    </Section>
    <Section title="Limits" note={`Only money limits how many there are. Agent 37 itself lets this account have ${now?.memory_gb ?? 40} GB of memory awake at once.`}>
      <Num {...keep("day_usd")} least={0} most={1000} before="$" />
      <Num {...keep("month_usd")} least={0} most={10000} before="$" step={5} />
      <Num follows {...keep("all_day_usd")} value={rent.all_day_usd ?? rent.day_usd} usual={rent.day_usd} least={0} most={10000} before="$" />
      <Num follows {...keep("all_month_usd")} value={rent.all_month_usd ?? rent.month_usd} usual={rent.month_usd} least={0} most={100000} before="$" step={5} />
    </Section>
    <Section title="Size of a machine" note={reaches(rent)}>
      <MachineRows rent={rent} usual={usual} most_gb={now?.memory_gb} s={S} send={m => change("rent", m)} />
      <Tools s={S.tools} image={main?.rent_images?.shared} />
    </Section>
    <Section title="When they work">
      <Choice s={S.use} value={rent.use ?? "both"} usual={usual.use} options={[["both", "Tests and writing"], ["tests", "Only tests"]]} save={use => change("rent", { use })} />
      <Switch s={S.adaptive} value={!!rent.adaptive} usual={false} save={adaptive => change("rent", { adaptive })} ask={on => on ? "Early wakes use your current spending limits." : undefined} />
      <Num {...keep("wait_s")} least={0} most={3600} unit="seconds" step={5} />
    </Section>
    <Section title="When there is nothing to do">
      <Num {...keep("idle_min")} least={1} most={10080} unit="minutes" step={5} />
      <Num {...keep("delete_days")} least={0} most={365} unit="days" />
    </Section>
  </>
}
export const rent: Tab = { id: "rent", place: "ichor", name: "Rented machines", what: "Machines that Ichor rents when your own are full, and what they may cost.", icon: "rent-cloud", who: "owner", items: S, now: ({ live }) => { const m = live.settings.find(s => s.id === "main"); return m?.rent_state?.halted ? "Stopped by you" : m?.rent.on ? `On, at most ${money(m.rent.day_usd)} a day` : "Off" }, View }
