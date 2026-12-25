import { useState } from "react"
import { hide } from "../../../secret.ts"
import type { Project, Tier } from "../../../types.ts"
import { change, useLive } from "../../live.ts"
import { Icon } from "../../ui.tsx"
import { Choice, Section, Text } from "../row.tsx"
import { items, type Named, type Tab, type ViewProps } from "../tab.ts"

const form = "Written as provider/model:effort."
const S = items({
  god: { name: "The God", what: "Listens to you and makes quests of your wishes.", help: `Understanding you matters more here than speed. ${form}`, words: "model ai claude gpt" },
  leader: { name: "The Leader", what: "Plans a quest and leads its party.", help: `A good plan saves many tries, so take a strong one. ${form}`, words: "model ai plan" },
  party: { name: "The party", what: "Builds and tests. It does most of the work.", help: `This one uses most of your quota. ${form}`, words: "model ai builder worker" },
  judge: { name: "The Angel", what: "Tries to break what was built, before it goes live.", help: `Another maker than the party sees other faults. ${form}`, words: "model ai judge check test" },
  helper: { name: "The helpers", what: "Do small jobs on the side.", help: `A quick and cheap one is enough. ${form}`, words: "model ai small" },
  fallback: { name: "When a model reaches its limit", what: "Go on with another one, or wait for you.", help: "The next allowed model takes over. When none is allowed, one of another role does, so that the work never stands still.", words: "quota limit replace switch" },
  routing: { name: "Which model for what", what: "Your own words, which the God and the Leaders follow.", help: "Such as: Opus plans, Haiku writes small tests. They choose only among the models that are allowed above.", words: "rules instructions choose", who: "owner" },
})
const tiers: Tier[] = ["god", "leader", "party", "judge", "helper"]
const said = (m = "") => m.replace(/^[^/]*\//, "").replace(/^claude-/, "")

/** Other models that may take over, in their order. */
function Allowed({ p, tier, s, known }: { p: Project; tier: Tier; s: Named; known: string[] }) {
  const has = p.allowed?.[tier] ?? [], [text, write] = useState("")
  const [why, say] = useState(""), set = async (list: string[]) => { const a = await change("project", { id: p.id, allowed: { [tier]: list } }); say(a.ok ? "" : a.why); return a.ok }
  return <details className="st-fold"><summary>{has.length ? `${has.length} more allowed` : "No other one allowed"}</summary>
    <ul className="st-list">{has.map(m => <li key={m}><span className="st-grow">{m}</span><button className="icon-button" aria-label={`Do not allow ${m}`} onClick={() => void set(has.filter(x => x !== m))}><Icon name="close" size={14} /></button></li>)}</ul>
    <form className="joined" onSubmit={e => { e.preventDefault(); const m = text.trim(); if (m && !has.includes(m)) void set([...has, m]).then(ok => { if (ok) write("") }) }}>
      <input value={text} list="st-models" spellCheck={false} autoCapitalize="none" placeholder="provider/model:effort" aria-label={`Allow another model for ${s.name}`} onChange={e => write(e.target.value)} /><button disabled={!text.trim()}>Allow</button></form>
    {why && <p className="st-note" data-bad="" role="alert">Not saved. {why}</p>}
    <datalist id="st-models">{known.map(m => <option key={m} value={m} />)}</datalist>
  </details>
}
function View({ p }: ViewProps) {
  const live = useLive(), known = [...new Set(live.project.flatMap(x => [...Object.values(x.models ?? {}), ...Object.values(x.allowed ?? {}).flat()]).filter(Boolean))].sort()
  return p ? <>
    <Section title="Understand and plan">{tiers.slice(0, 2).map(row)}</Section>
    <Section title="Build and check">{tiers.slice(2).map(row)}</Section>
    <Section title="When it gets tight">
      <Choice s={S.fallback} value={p.fallback ?? "ask"} usual="ask" options={[["ask", "Ask me"], ["auto", "Go on with another"]]} save={fallback => change("project", { id: p.id, fallback })} />
      <Text s={S.routing} value={p.routing ?? ""} lines={4} max={2000} placeholder="Opus plans. Haiku writes small tests." save={t => change("project", { id: p.id, routing: hide(t) })} />
    </Section>
  </> : null
  function row(tier: Tier) {
    return <Text key={tier} s={S[tier]} value={p!.models[tier] ?? ""} list="st-models" type="url" need="A model" max={120} save={m => change("project", { id: p!.id, models: { [tier]: m } })}><Allowed p={p!} tier={tier} s={S[tier]} known={known} /></Text>
  }
}
export const models: Tab = { id: "models", place: "god", name: "Models", what: "Which model does which work.", icon: "model", who: "member", items: S, now: ({ p }) => p && `God ${said(p.models.god)}`, View }
