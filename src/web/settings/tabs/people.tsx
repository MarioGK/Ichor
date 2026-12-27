import { useEffect, useState } from "react"
import { isOwner } from "../../../rights.ts"
import type { Project, User } from "../../../types.ts"
import { Button } from "../../game/kit.tsx"
import { change, order, useLiveSlice } from "../../live.ts"
import { Person, Sure } from "../../ui.tsx"
import { Own, Section } from "../row.tsx"
import { items, type Role, type Tab, type ViewProps } from "../tab.ts"

const S = items({
  people: {
    name: "Who shares this God",
    what: "The same chat from the first message, and the same quests.",
    help: "Everybody here sees who else is in. Owners can invite and remove Members; only the global owner can change Owners.",
    words: "members users team share access remove",
  },
  add: {
    name: "Let somebody in",
    what: "They sign in with TerraScale and this address.",
    help: "They get in as soon as they sign in as a Member. They get no keys, and nothing of other Gods.",
    words: "invite email member person share access",
    who: "projectOwner",
  },
})

type PeopleRow = {
  id: string
  name?: string
  what: string
  isHere: boolean
  isGlobalOwner: boolean
  isProtected: boolean
}

export type PeopleViewProps = {
  p?: Project
  liveMe?: User
  hereUsers?: readonly string[]
  users: readonly User[]
  onRemove?: (project: string, user: string) => unknown
  onUninvite?: (project: string, email: string) => unknown
  onInvite?: (project: string, email: string) => Promise<{ ok: true } | { ok: false; why: string }>
}

export function PeopleView({
  p,
  liveMe,
  hereUsers,
  users,
  onRemove = (project, user) => order("people.remove", { project, user }),
  onUninvite = (project, email) => order("people.unadd", { project, email }),
  onInvite = (project, email) => change("people.add", { project, email }),
}: PeopleViewProps) {
  const [why, say] = useState("")
  const globalOwner = isOwner(liveMe)
  const canManage = !!p && (globalOwner || p.projectOwner === true)

  useEffect(() => {
    if (!canManage) say("")
  }, [canManage, p?.id])

  if (!p) return null
  const here = hereUsers ?? []
  const viewRole: Role = globalOwner ? "owner" : liveMe?.role ?? "guest"
  // The owner may be signed in in more than one way, and is one person.
  const owners = users.filter(u => u.role === "owner")
  const globalOwnerIds = new Set(owners.map(u => u.id))
  const primaryOwner = owners.find(u => u.id === liveMe?.id) ?? owners.find(u => here.includes(u.id)) ?? owners[0]
  const projectOwnerIds = new Set(p.owners ?? [])
  const isGlobalOwnerRow = (id: string, role?: User["role"]) =>
    id === "owner" || role === "owner" || globalOwnerIds.has(id)
  const isProjectOwnerRow = (id: string) =>
    projectOwnerIds.has(id) || (p.projectOwner === true && id === liveMe?.id)

  const rows: PeopleRow[] = [
    ...(primaryOwner ? [{
      id: primaryOwner.id,
      name: primaryOwner.name,
      what: "Owner",
      isHere: owners.some(u => here.includes(u.id)),
      isGlobalOwner: true,
      isProtected: true,
    }] : []),
    ...(p.members ?? [])
      .filter(id => id !== primaryOwner?.id)
      .map(id => {
        const u = users.find(x => x.id === id)
        const isGlobal = isGlobalOwnerRow(id, u?.role)
        const isProjOwner = !isGlobal && isProjectOwnerRow(id)
        const email = globalOwner && u?.email ? u.email : undefined
        const what = isGlobal || isProjOwner
          ? (email ? `Owner · ${email}` : "Owner")
          : (email || "Member")
        return {
          id,
          name: u?.name,
          what,
          isHere: here.includes(id),
          isGlobalOwner: isGlobal,
          isProtected: isGlobal || isProjOwner,
        }
      }),
  ]

  const canRemove = (r: PeopleRow) => globalOwner ? !r.isGlobalOwner : canManage && !r.isProtected

  return <Section>
    <Own s={S.people} p={p} role={viewRole}><ul className="st-list people-section">
      {rows.map(r => <li key={r.id} data-person={r.id} data-role={r.isProtected ? "owner" : "member"} data-protected={r.isProtected || undefined}>
        <Person id={r.id} />
        <span className="st-grow">
          <b>{r.name || "Somebody"}{r.id === liveMe?.id && " (you)"}</b>
          <small>{r.what}{r.isHere && p.members?.length ? ", here now" : ""}</small>
        </span>
        {canRemove(r) && <Sure key={`remove:${p.id}:${r.id}`} ask={`Take out ${r.name || "this person"}?`} onYes={() => onRemove(p.id, r.id)}>Take out</Sure>}
      </li>)}
      {canManage && p.expected?.map(email => <li key={email} data-invite={email}>
        <Person id={email} />
        <span className="st-grow">
          <b>{email}</b>
          <small>Invited, has not signed in yet</small>
        </span>
        <Sure key={`unadd:${p.id}:${email}`} ask="Take the invitation back?" onYes={() => onUninvite(p.id, email)}>Take back</Sure>
      </li>)}
    </ul></Own>
    <Own s={S.add} p={p} role={viewRole}><form className="joined add-person" onSubmit={e => {
      e.preventDefault()
      if (!canManage) return
      const f = e.currentTarget, email = String(new FormData(f).get("email")).trim()
      if (email) void onInvite(p.id, email).then(a => {
        if (!canManage) return
        say(a.ok ? "" : a.why)
        if (a.ok) f.reset()
      })
    }}>
      <input name="email" type="email" required maxLength={254} placeholder="name@example.com" aria-label="Email address of the person" autoCapitalize="none" autoComplete="off" spellCheck={false} enterKeyHint="done" />
      <Button kind="main" type="submit" className="go">Add</Button>
    </form>
      {why && <p className="st-note" data-bad="" role="alert">{why}</p>}</Own>
  </Section>
}

function View({ p }: ViewProps) {
  const { me: liveMe, hereUsers, users } = useLiveSlice(s => ({ me: s.me, hereUsers: p ? s.here[p.id]?.users : undefined, users: s.user }))
  return <PeopleView p={p} liveMe={liveMe} hereUsers={hereUsers} users={users} />
}

export const people: Tab = {
  id: "people",
  place: "god",
  name: "People",
  what: "Who shares this God with you.",
  icon: "user-add",
  who: "member",
  items: S,
  now: ({ p, role }) => {
    const n = p?.members?.length ?? 0
    const canSeeInvites = role === "owner" || p?.projectOwner === true
    const more = canSeeInvites ? (p?.expected?.length ?? 0) : 0
    return `${n ? `${n + 1} people` : "Only you"}${more ? `, ${more} invited` : ""}`
  },
  View,
}
