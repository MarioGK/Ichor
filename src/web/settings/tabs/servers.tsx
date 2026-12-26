import type { Server } from "../../../types.ts"
import { change, order, useLive } from "../../live.ts"
import { Button } from "../../game/kit.tsx"
import { Own, Section, Switch } from "../row.tsx"
import { items, type Tab } from "../tab.ts"

const S = items({
  use: { name: "Your servers", what: "Switch one off, and it gets no new work.", help: "What runs there is finished first. Use it before you restart a server.", words: "pause machine on off delta gamma" },
  gods: { name: "Only for Gods", what: "All Gods work here, and nothing else does.", help: "Then they answer quickly, however many quests run. While no such server answers or has memory left, a God works on another one and comes back by itself.", words: "god kept reserved chat fast", who: "owner" },
  add: { name: "Add a server", what: "Another machine makes more quests possible at once.", help: "It needs T3 Code, and Ichor has to reach it by SSH. The SSH name is what you write after ssh, such as me@delta.", words: "new machine ssh", who: "owner" },
  remove: { name: "Take a server out", what: "Ichor forgets it. The machine itself stays as it is.", help: "Work that runs there is not counted any more. You can add it again at any time.", words: "delete remove machine", who: "owner" },
})
const state = (s: Server) => !s.on ? "Switched off" : !s.load ? "Not heard yet" : !s.load.online ? "Does not answer" : `${s.load.cores} processors, ${s.load.freeGb.toFixed(0)} of ${s.load.totalGb.toFixed(0)} GB memory free`

function View() {
  const own = useLive().server.filter(s => !s.rented).sort((a, b) => a.id.localeCompare(b.id))
  return <>
    <Section title="Your servers" note="Off means: no new work">
      {own.map(s => <Switch key={s.id} s={{ ...S.use, id: `use.${s.id}`, name: s.id, what: state(s) }} value={s.on} usual={true} save={on => change("server", { id: s.id, on })} />)}
      {!own.length && <p className="dim">No server of your own yet. Work waits until you add one.</p>}
      <p><a className="button" href="#servers">See what they do now</a></p>
    </Section>
    {own.length > 0 && <Section title="Only for Gods" note="All Gods work there, and nothing else" who="owner">
      {own.map(s => <Switch key={s.id} s={{ ...S.gods, id: `gods.${s.id}`, name: s.id, what: s.only === "gods" ? "All Gods work here, and nothing else does." : "All kinds of work go here." }} value={s.only === "gods"} usual={false} save={gods => change("server", { id: s.id, gods })} />)}
    </Section>}
    <Section title="Add or take out" who="owner">
      <Own s={S.add}>
        <form className="stack" onSubmit={e => { e.preventDefault(); const f = e.currentTarget, d = new FormData(f), id = String(d.get("id")).trim(); if (order("server", { id, ssh: String(d.get("ssh")).trim() || id, on: true })) f.reset() }}>
          <label>Short name<input name="id" required pattern="[a-z0-9][a-z0-9\-]*" maxLength={40} placeholder="delta" autoCapitalize="none" autoComplete="off" spellCheck={false} /></label>
          <label>SSH name, if it is different<input name="ssh" pattern="[\w.@:\/\-]+" placeholder="me@delta" autoCapitalize="none" autoComplete="off" spellCheck={false} /></label>
          <div><Button kind="main" type="submit" className="go">Add the server</Button></div>
        </form>
      </Own>
      {own.length > 0 && <Own s={S.remove}><div className="orders">{own.map(s => <Button key={s.id} kind="danger" confirmLabel={`Take ${s.id} out?`} onClick={() => order("server.gone", { id: s.id })}>{s.id}</Button>)}</div></Own>}
    </Section>
  </>
}
export const servers: Tab = { id: "servers", place: "ichor", name: "Servers", what: "Your own machines, on which the agents work.", icon: "server", who: "member", items: S, now: ({ live }) => { const own = live.server.filter(s => !s.rented); return `${own.filter(s => s.on).length} of ${own.length} in use` }, View }
