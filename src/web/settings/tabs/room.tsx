import { useState } from "react"
import { change, forgetInvite, order, useLive } from "../../live.ts"
import { Button } from "../../game/kit.tsx"
import { go, Icon, Person, Sure, Tile } from "../../ui.tsx"
import { Own, Section, Several, Text, useRole } from "../row.tsx"
import { items, type Tab, type ViewProps } from "../tab.ts"

const S = items({
  name: { name: "Name", what: "What this room is called for everybody in it.", help: "Everybody sees the new name at once.", words: "title rename", who: "owner" },
  gods: { name: "Gods in it", what: "Whom the people in this room can talk to.", help: "Each God keeps what is said here apart from your own chat with it.", words: "workspace add remove", who: "owner" },
  people: { name: "Who is in it", what: "They see this room and nothing else.", help: "Somebody who is taken out loses the room at once. What they wrote stays.", words: "members guests users remove" },
  add: { name: "Let somebody in", what: "They sign in with TerraScale and this address.", help: "They get in as soon as they sign in. You do not have to send them anything.", words: "invite email member guest person", who: "owner" },
  link: { name: "Invitation link", what: "Lets in whoever has it, for seven days.", help: "Send it only to people you trust. It opens this room and nothing else.", words: "invite share url", who: "owner" },
  archive: { name: "Archive this room", what: "Nobody can write in it any more, and guests do not see it.", help: "Quests that run go on. You can bring it back at any time.", words: "remove delete hide close", who: "owner" },
  leave: { name: "Leave this room", what: "You no longer see it.", help: "The owner can let you in again.", words: "exit out" },
})
function View({ room }: ViewProps) {
  const live = useLive(), owner = useRole() === "owner", [copied, setCopied] = useState(false), [why, say] = useState("")
  if (!room) return null
  const invite = live.invite?.room === room.id ? live.invite.url : undefined
  const gods = live.project.filter(p => !p.archived).sort((a, b) => a.name.localeCompare(b.name))
  return <>
    <Section title="Room" who="owner">
      <Text s={S.name} value={room.name} max={60} need="A name" save={name => change("room", { id: room.id, name })} />
      <Several s={S.gods} value={room.gods} empty="There is no God yet." options={gods.map(p => ({ id: p.id, label: <><Tile kind="workspace" id={p.id} size={20} />{p.name}</> }))} save={gods => change("room", { id: room.id, gods })} />
    </Section>
    <Section title="People">
      <Own s={S.people}><ul className="st-list">
        {[...new Set([room.owner, ...room.members])].map(id => { const u = live.user.find(u => u.id === id); return <li key={id}><Person id={id} /><span className="st-grow"><b>{u?.name ?? "Somebody"}{id === live.me?.id && " (you)"}</b><small>{id === room.owner || u?.role === "owner" ? "Owner" : "Guest"}{live.here[room.id]?.users.includes(id) ? ", here now" : ""}</small></span>
          {owner && id !== room.owner && <Sure ask="Remove from room?" onYes={() => order("room.kick", { id: room.id, user: id })}>Remove</Sure>}</li> })}
        {owner && room.expected?.map(email => <li key={email}><Person id={email} /><span className="st-grow"><b>{email}</b><small>Can sign in, has not come yet</small></span><Sure ask="Do not let in?" onYes={() => order("room.unadd", { id: room.id, email })}>Remove</Sure></li>)}
      </ul></Own>
      <Own s={S.add}><form className="joined" onSubmit={e => { e.preventDefault(); const f = e.currentTarget, email = String(new FormData(f).get("email")).trim(); if (email) void change("room.add", { id: room.id, email }).then(a => { say(a.ok ? "" : a.why); if (a.ok) f.reset() }) }}>
        <input name="email" type="email" required maxLength={254} placeholder="name@example.com" aria-label="Email address of the person" autoCapitalize="none" autoComplete="off" spellCheck={false} enterKeyHint="done" /><button className="go">Add</button></form>
        {why && <p className="st-note" data-bad="" role="alert">{why}</p>}</Own>
      <Own s={S.link}><button onClick={() => { setCopied(false); forgetInvite(); order("room.invite", { id: room.id }) }}><Icon name="plus" size={15} />Make a link</button>
        {invite && <div className="joined"><input readOnly value={invite} aria-label="Invitation link" onFocus={e => e.target.select()} /><button onClick={() => void navigator.clipboard.writeText(invite).then(() => setCopied(true), () => setCopied(false))}>{copied ? "Copied" : "Copy"}</button></div>}</Own>
      {!owner && <Own s={S.leave}><Sure ask="Yes, leave this room" onYes={() => { if (order("room.leave", { id: room.id })) go("menu") }}>Leave the room</Sure></Own>}
    </Section>
    <Section title="Archive" who="owner"><Own s={S.archive}>
      {room.archived ? <Button kind="main" onClick={() => order("room", { id: room.id, archived: false })}>Bring it back</Button> : <Button kind="danger" confirmLabel={`Yes, archive ${room.name}`} onClick={() => order("room", { id: room.id, archived: true })}>Archive</Button>}
    </Own></Section>
  </>
}
export const room: Tab = { id: "room", place: "room", name: "Room and people", what: "Who is in this room, and which Gods.", icon: "room", who: "all", items: S, now: ({ room }) => room && `${new Set([room.owner, ...room.members]).size} people`, View }
