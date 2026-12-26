import { Button } from "../../game/kit.tsx"
import { useState } from "react"
import { isOwner } from "../../../rights.ts"
import { change, order, useLiveSlice } from "../../live.ts"
import { Person, Sure } from "../../ui.tsx"
import { Own, Section } from "../row.tsx"
import { items, type Tab, type ViewProps } from "../tab.ts"

const S = items({
  people: { name: "Who shares this God", what: "The same chat from the first message, and the same quests.", help: "Everybody here sees who else is in. What waits for the owner still waits only for the owner, and nobody sees the owner’s other Gods.", words: "members users team share access remove" },
  add: { name: "Let somebody in", what: "They sign in with TerraScale and this address.", help: "They get in as soon as they sign in. They get no keys, and nothing of your other Gods.", words: "invite email member person share access", who: "owner" },
})
function View({ p }: ViewProps) {
  const { me: liveMe, hereUsers, users } = useLiveSlice(s => ({ me: s.me, hereUsers: p ? s.here[p.id]?.users : undefined, users: s.user })), [why, say] = useState("")
  if (!p) return null
  const owner = isOwner(liveMe), here = hereUsers ?? []
  // The owner may be signed in in more than one way, and is one person.
  const owners = users.filter(u => u.role === "owner"), me = owners.find(u => u.id === liveMe?.id) ?? owners.find(u => here.includes(u.id)) ?? owners[0]
  const rows = [
    ...(me ? [{ id: me.id, name: me.name, what: "Owner", isHere: owners.some(u => here.includes(u.id)) }] : []),
    ...(p.members ?? []).map(id => { const u = users.find(u => u.id === id); return { id, name: u?.name, what: owner && u?.email || "Member", isHere: here.includes(id) } }),
  ]
  return <Section>
    <Own s={S.people}><ul className="st-list people-section">
      {rows.map(r => <li key={r.id}><Person id={r.id} /><span className="st-grow"><b>{r.name || "Somebody"}{r.id === liveMe?.id && " (you)"}</b><small>{r.what}{r.isHere && p.members?.length ? ", here now" : ""}</small></span>
        {owner && r.what !== "Owner" && <Sure ask={`Take out ${r.name || "this person"}?`} onYes={() => order("people.remove", { project: p.id, user: r.id })}>Take out</Sure>}</li>)}
      {owner && p.expected?.map(email => <li key={email}><Person id={email} /><span className="st-grow"><b>{email}</b><small>Invited, has not signed in yet</small></span>
        <Sure ask="Take the invitation back?" onYes={() => order("people.unadd", { project: p.id, email })}>Take back</Sure></li>)}
    </ul></Own>
    <Own s={S.add}><form className="joined add-person" onSubmit={e => { e.preventDefault(); const f = e.currentTarget, email = String(new FormData(f).get("email")).trim(); if (email) void change("people.add", { project: p.id, email }).then(a => { say(a.ok ? "" : a.why); if (a.ok) f.reset() }) }}>
      <input name="email" type="email" required maxLength={254} placeholder="name@example.com" aria-label="Email address of the person" autoCapitalize="none" autoComplete="off" spellCheck={false} enterKeyHint="done" /><Button kind="main" type="submit" className="go">Add</Button></form>
      {why && <p className="st-note" data-bad="" role="alert">{why}</p>}</Own>
  </Section>
}
export const people: Tab = { id: "people", place: "god", name: "People", what: "Who shares this God with you.", icon: "user-add", who: "member", items: S, now: ({ p }) => { const n = p?.members?.length ?? 0, more = p?.expected?.length ?? 0; return `${n ? `${n + 1} people` : "Only you"}${more ? `, ${more} invited` : ""}` }, View }
