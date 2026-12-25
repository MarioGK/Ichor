/** Who belongs to a God. Everybody in it sees who that is; only the owner lets in and takes out. */
import { isOwner } from "../rights.ts"
import type { Project } from "../types.ts"
import { order, useLive } from "./live.ts"
import { Person, Sure } from "./ui.tsx"

export function People({ project }: { project: Project }) {
  const live = useLive()
  const owner = isOwner(live.me), here = live.here[project.id]?.users ?? []
  // The owner may be signed in in more than one way, and is one person.
  const owners = live.user.filter(u => u.role === "owner")
  const me = owners.find(u => u.id === live.me?.id) ?? owners.find(u => here.includes(u.id)) ?? owners[0]
  const rows = [
    ...(me ? [{ id: me.id, name: me.name, what: "Owner", isHere: owners.some(u => here.includes(u.id)) }] : []),
    ...(project.members ?? []).map(id => ({ id, name: live.user.find(u => u.id === id)?.name, what: owner ? live.user.find(u => u.id === id)?.email || "Member" : "Member", isHere: here.includes(id) })),
  ]
  return <section className="people-section" id="people"><h2>People</h2>
    <p className="dim">Everybody here shares this God: the same chat from the first message, the same quests.{owner && " What waits for you still waits only for you."}</p>
    <ul className="people">
      {rows.map(r => <li key={r.id}><Person id={r.id} /><span><b>{r.name || "Somebody"}{r.id === live.me?.id && " (you)"}</b><small>{r.what}{r.isHere && project.members?.length ? ", here now" : ""}</small></span>
        {owner && r.what !== "Owner" && <Sure className="quiet" ask={`Take out ${r.name || "this person"}?`} onYes={() => order("people.remove", { project: project.id, user: r.id })}>Take out</Sure>}</li>)}
      {owner && project.expected?.map(email => <li key={email}><Person id={email} /><span><b>{email}</b><small>Invited, has not signed in yet</small></span>
        <Sure className="quiet" ask="Take the invitation back?" onYes={() => order("people.unadd", { project: project.id, email })}>Take back</Sure></li>)}
    </ul>
    {owner && <>
      <form className="joined add-person" onSubmit={e => {
        e.preventDefault()
        const form = e.currentTarget, email = String(new FormData(form).get("email")).trim()
        if (email && order("people.add", { project: project.id, email })) form.reset()
      }}>
        <input name="email" type="email" required maxLength={254} placeholder="name@example.com" aria-label="Email address of the person" autoCapitalize="none" autoComplete="off" spellCheck={false} enterKeyHint="done" /><button className="go">Add</button>
      </form>
      <p className="dim">They sign in with TerraScale and this address. They get no keys, and nothing of your other Gods.</p>
    </>}
  </section>
}
