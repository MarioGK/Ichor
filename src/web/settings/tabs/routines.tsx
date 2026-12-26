import type { Routine } from "../../../types.ts"
import { Habits } from "../../habits.tsx"
import { change, order, useLive } from "../../live.ts"
import { short, span } from "../../ui.tsx"
import { Own, Section, Switch, useRole } from "../row.tsx"
import { items, type Tab, type ViewProps } from "../tab.ts"

const S = items({
  own: { name: "Your routines", what: "A wish that the God gets again and again, at the time you choose.", help: "Such as: every weekday at 8, tell me what is open. It uses a turn of the God each time.", words: "habit schedule cron repeat every day recurring" },
  night: { name: "Care at night", what: "Ichor tidies the memory and improves the skills by itself.", help: "It happens between 3 and 5 at night when there is something to do, and uses a little of your quota.", words: "tidy improve nightly automatic off quota", who: "owner" },
  care: { name: "Care now", what: "The same, at once. Each change can be taken back.", help: "Tidy up joins notes that say the same. Improve learns from the last quests.", words: "tidy improve nightly clean undo", who: "owner" },
})
const names = { tidy: "Tidied up", fresh: "Started fresh", improve: "Improved" }
const Done = ({ r }: { r: Routine }) => <li><span className="st-grow"><b>{names[r.kind]}</b>
  <small>{short(r.at)}{r.state === "running" ? ", under way" : r.state === "failed" ? ", did not work" : r.state === "undone" ? ", taken back" : r.ended && r.kind !== "fresh" ? `, took ${span(r.ended - r.at)}` : ""}</small>
  {r.changes?.map((c, i) => <small key={i}>{c}</small>)}{!r.changes?.length && r.state === "done" && <small>Nothing had to change.</small>}{r.why && <small>{r.why}</small>}</span>
  {r.state === "done" && !!r.undo?.length && <button onClick={() => order("routine.undo", { id: r.id })}>Undo</button>}</li>

function View({ p }: ViewProps) {
  const live = useLive(), owner = useRole() === "owner"
  if (!p) return null
  const done = live.routine.filter(r => r.project === p.id).sort((a, b) => b.at - a.at).slice(0, 6)
  return <>
    <Section><Own s={S.own}><Habits project={p} /></Own></Section>
    <Section who="owner"><Switch s={S.night} value={p.care !== false} usual={true} save={care => change("project", { id: p.id, care })} /><Own s={S.care}>
      <div className="orders"><button disabled={!!p.archived || !owner} onClick={() => order("care", { project: p.id, kind: "tidy" })}>Tidy up now</button><button disabled={!!p.archived || !owner} onClick={() => order("care", { project: p.id, kind: "improve" })}>Improve now</button><a className="button" href={`#w/${p.id}/history`}>See the history</a></div>
      {done.length ? <ul className="st-list">{done.map(r => <Done key={r.id} r={r} />)}</ul> : <p className="dim">Nothing has been done yet.</p>}
    </Own></Section>
  </>
}
export const routines: Tab = { id: "routines", place: "god", name: "Routines and care", what: "What happens again and again by itself.", icon: "schedule", who: "member", items: S, now: ({ live, p }) => { const n = live.habit.filter(h => h.project === p?.id && h.on).length; return n ? `${n} ${n === 1 ? "routine" : "routines"} on` : "No routine yet" }, View }
