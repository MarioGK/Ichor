import { useEffect, useRef, useState } from "react"
import { isOwner } from "../../../rights.ts"
import type { Project, User } from "../../../types.ts"
import { Button, Dialog, Tag } from "../../game/kit.tsx"
import { change, useLiveSlice, type Answer } from "../../live.ts"
import { Icon, Person } from "../../ui.tsx"
import { Own, Section } from "../row.tsx"
import { items, type Role, type Tab, type ViewProps } from "../tab.ts"

const S = items({
  people: {
    name: "Who shares this God",
    what: "Shared chat from the first message, quests, and roles for this God.",
    help: "Members share history and quests. Project Owners manage Members and approve releases here. Only the global owner can assign or change Owners.",
    words: "members users team share access remove role owner promote demote permissions",
  },
  add: {
    name: "Let somebody in",
    what: "They sign in with TerraScale and this address.",
    help: "New invitations default to Member. Members share this God's history from the first message without keys or other Gods. Only the global owner can invite an Owner.",
    words: "invite email member owner person share access role",
    who: "projectOwner",
  },
})

type PeopleProject = Project & { expectedOwners?: string[] }
type ProjectRole = "owner" | "member"

type PeopleRow = {
  id: string
  name?: string
  email?: string
  role?: ProjectRole
  isHere: boolean
  isGlobalOwner: boolean
  isProtected: boolean
}

type InviteRow = {
  email: string
  role: ProjectRole
  isProtected: boolean
}

type PendingAction =
  | {
      kind: "invite"
      email: string
      role: ProjectRole
      project: string
      projectName: string
      peopleRev?: number
      snapshot: string
    }
  | {
      kind: "role"
      userId: string
      person: string
      currentRole: ProjectRole
      nextRole: ProjectRole
      project: string
      projectName: string
      peopleRev: number
      snapshot: string
    }
  | {
      kind: "remove"
      userId: string
      person: string
      currentRole?: ProjectRole
      project: string
      projectName: string
      snapshot: string
    }
  | {
      kind: "uninvite"
      email: string
      intendedRole: ProjectRole
      project: string
      projectName: string
      snapshot: string
    }

function peopleSnapshot(p: PeopleProject | undefined, canManage: boolean, globalOwner: boolean): string {
  if (!p) return "none"
  return JSON.stringify({
    id: p.id,
    name: p.name,
    rev: p.peopleRev ?? 0,
    canManage,
    globalOwner,
    members: p.members ?? [],
    owners: p.owners ?? [],
    expected: p.expected ?? [],
    expectedOwners: p.expectedOwners ?? [],
    archived: !!p.archived,
  })
}

async function normalizeAnswer(raw: unknown): Promise<Answer> {
  if (raw && typeof raw === "object" && "ok" in raw) return raw as Answer
  if (raw === false) return { ok: false, why: "Could not save the change. Try again." }
  return { ok: true }
}

function personLabel(name: string | undefined, email: string | undefined): string {
  if (name && email) return `${name} (${email})`
  return name || email || "this person"
}

function confirmCopy(action: PendingAction): {
  title: string
  confirmLabel: string
  danger: boolean
  person: string
  intended: string
  consequence: string
} {
  switch (action.kind) {
    case "invite":
      return {
        title: action.role === "owner" ? "Invite as Owner?" : "Invite as Member?",
        confirmLabel: action.role === "owner" ? "Invite Owner" : "Invite Member",
        danger: false,
        person: action.email,
        intended: action.role === "owner" ? "Owner (when they sign in)" : "Member (when they sign in)",
        consequence: action.role === "owner"
          ? `They will see all shared history in ${action.projectName} from the first message, answer all project questions alongside the global owner (including sensitive questions), approve releases, and manage Members (inviting, removing, and cancelling Member invitations).`
          : `They will see all shared history in ${action.projectName} from the first message and work on shared quests, without keys or access to other Gods.`,
      }
    case "role":
      return action.nextRole === "owner"
        ? {
            title: "Make project Owner?",
            confirmLabel: "Make owner",
            danger: false,
            person: action.person,
            intended: "Owner",
            consequence: `They will immediately be able to answer all project questions alongside the global owner (including sensitive questions), approve releases, and manage Members (inviting, removing, and cancelling Member invitations) in ${action.projectName}.`,
          }
        : {
            title: "Change to Member?",
            confirmLabel: "Make member",
            danger: true,
            person: action.person,
            intended: "Member",
            consequence: `They will immediately lose Owner powers in ${action.projectName}, including answering all project questions (including sensitive questions), approving releases, and managing Members. They keep Member access.`,
          }
    case "remove":
      return {
        title: "Take person out?",
        confirmLabel: "Take out",
        danger: true,
        person: action.person,
        intended: "No access",
        consequence: action.currentRole === "owner"
          ? `They will lose both Owner and Member access to ${action.projectName} immediately, including on open pages. Inviting them back restores Member access only.`
          : `They will lose access to ${action.projectName} immediately, including on open pages. Any pending invitation for their address is also removed.`,
      }
    case "uninvite":
      return {
        title: "Take invitation back?",
        confirmLabel: "Take back",
        danger: true,
        person: action.email,
        intended: "Invitation cancelled",
        consequence: action.intendedRole === "owner"
          ? `This pending Owner invitation for ${action.projectName} will be cancelled before they sign in.`
          : `This pending Member invitation for ${action.projectName} will be cancelled before they sign in.`,
      }
  }
}

export type PeopleViewProps = {
  p?: Project
  liveMe?: User
  hereUsers?: readonly string[]
  users: readonly User[]
  onRemove?: (project: string, user: string) => Promise<Answer> | unknown
  onUninvite?: (project: string, email: string) => Promise<Answer> | unknown
  onInvite?: (project: string, email: string, role: ProjectRole, peopleRev?: number) => Promise<Answer>
  onRole?: (project: string, user: string, role: ProjectRole, peopleRev: number) => Promise<Answer>
}

export function PeopleView({
  p: rawProject,
  liveMe,
  hereUsers,
  users,
  onRemove = (project, user) => change("people.remove", { project, user }),
  onUninvite = (project, email) => change("people.unadd", { project, email }),
  onInvite = (project, email, role, peopleRev) =>
    change("people.add", peopleRev === undefined ? { project, email, role } : { project, email, role, peopleRev }),
  onRole = (project, user, role, peopleRev) =>
    change("people.role", { project, user, role, peopleRev }),
}: PeopleViewProps) {
  const p = rawProject as PeopleProject | undefined
  const [inviteEmail, setInviteEmail] = useState("")
  const [inviteRole, setInviteRole] = useState<ProjectRole>("member")
  const [inviteError, setInviteError] = useState("")
  const [actionError, setActionError] = useState("")
  const [pending, setPending] = useState<PendingAction>()
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const globalOwner = isOwner(liveMe)
  const canManage = !!p && (globalOwner || p.projectOwner === true)
  const snapshot = peopleSnapshot(p, canManage, globalOwner)

  useEffect(() => {
    if (!canManage) {
      setInviteError("")
      setActionError("")
      setPending(undefined)
      setInviteRole("member")
    }
  }, [canManage, p?.id])

  useEffect(() => {
    if (pending && pending.snapshot !== snapshot) {
      setPending(undefined)
      setActionError("People changed before you confirmed. Review the updated list and try again.")
    }
  }, [pending, snapshot])

  if (!p) return null
  const here = hereUsers ?? []
  const viewRole: Role = globalOwner ? "owner" : liveMe?.role ?? "guest"
  const roleKnown = globalOwner || p.projectOwner === true || Array.isArray(p.owners)
  // The owner may be signed in in more than one way, and is one person.
  const owners = users.filter(u => u.role === "owner")
  const globalOwnerIds = new Set(owners.map(u => u.id))
  const primaryOwner = owners.find(u => u.id === liveMe?.id) ?? owners.find(u => here.includes(u.id)) ?? owners[0]
  const projectOwnerIds = new Set(p.owners ?? [])
  const expectedOwnerSet = new Set(p.expectedOwners ?? [])
  const isGlobalOwnerRow = (id: string, role?: User["role"]) =>
    id === "owner" || role === "owner" || globalOwnerIds.has(id)
  const isProjectOwnerRow = (id: string) =>
    projectOwnerIds.has(id) || (p.projectOwner === true && id === liveMe?.id)

  const authorizedEmail = (id: string, user?: User): string | undefined => {
    if (globalOwner && user?.email) return user.email
    if (id === liveMe?.id && liveMe?.email) return liveMe.email
    return undefined
  }

  const rows: PeopleRow[] = [
    ...(primaryOwner ? [{
      id: primaryOwner.id,
      name: primaryOwner.name,
      email: authorizedEmail(primaryOwner.id, primaryOwner),
      role: "owner" as const,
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
        const role: ProjectRole | undefined = isGlobal ? "owner" : roleKnown ? (isProjOwner ? "owner" : "member") : undefined
        return {
          id,
          name: u?.name,
          email: authorizedEmail(id, u),
          role,
          isHere: here.includes(id),
          isGlobalOwner: isGlobal,
          isProtected: isGlobal || isProjOwner,
        }
      }),
  ]

  const invites: InviteRow[] = canManage
    ? (p.expected ?? []).map(email => {
        const role: ProjectRole = expectedOwnerSet.has(email) ? "owner" : "member"
        return { email, role, isProtected: !globalOwner && role === "owner" }
      })
    : []

  const canRemove = (r: PeopleRow) => globalOwner ? !r.isGlobalOwner : canManage && !r.isProtected
  const canChangeRole = (r: PeopleRow) => globalOwner && !r.isGlobalOwner && !!r.role
  const canUninvite = (inv: InviteRow) => globalOwner || (canManage && inv.role !== "owner")

  async function runInvite(email: string, role: ProjectRole, peopleRev?: number) {
    if (!p || busyRef.current || !canManage) return
    busyRef.current = true
    setBusy(true)
    setInviteError("")
    setActionError("")
    try {
      const res = await onInvite(p.id, email, role, peopleRev)
      if (!res.ok) {
        setInviteError(res.why)
        return
      }
      setInviteEmail("")
      setInviteRole("member")
      setPending(undefined)
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  async function confirmPending() {
    if (!pending || busyRef.current || !canManage) return
    if (pending.snapshot !== snapshot) {
      setPending(undefined)
      setActionError("People changed before you confirmed. Review the updated list and try again.")
      return
    }
    const action = pending
    busyRef.current = true
    setBusy(true)
    setActionError("")
    if (action.kind === "invite") setInviteError("")
    try {
      let res: Answer
      if (action.kind === "invite") {
        res = await onInvite(action.project, action.email, action.role, action.peopleRev)
      } else if (action.kind === "role") {
        res = await onRole(action.project, action.userId, action.nextRole, action.peopleRev)
      } else if (action.kind === "remove") {
        res = await normalizeAnswer(await onRemove(action.project, action.userId))
      } else {
        res = await normalizeAnswer(await onUninvite(action.project, action.email))
      }
      if (!res.ok) {
        if (action.kind === "invite") setInviteError(res.why)
        else setActionError(res.why)
        setPending(undefined)
        return
      }
      if (action.kind === "invite") {
        setInviteEmail("")
        setInviteRole("member")
      }
      setPending(undefined)
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  const dialog = pending ? confirmCopy(pending) : undefined

  return <Section wide>
    <Own s={S.people} p={p} role={viewRole}>
      <div className="people-guide">
        <p className="people-guide-summary">Owners answer all questions including sensitive ones, approve releases and manage Members.</p>
        <details className="people-guide-details">
          <summary className="fold-sum"><Icon name="down" size={14} />Role details</summary>
          <div className="people-guide-more">
            <p><strong>Shared history:</strong> Everyone here sees the same chat from the first message and the same quests.</p>
            <p><strong>Member:</strong> Works on shared quests here, with no keys or access to other Gods.</p>
            <p><strong>Project Owner:</strong> Includes Member access, inviting or removing Members, and cancelling Member invitations—scoped to this project only.</p>
            <p><strong>Global owner only:</strong> Only the global owner can invite, assign, change, or remove Owners. The global owner is permanent and cannot be demoted or removed.</p>
          </div>
        </details>
      </div>
      {actionError && <p className="st-note" data-bad="" role="alert">{actionError}</p>}
      <ul className="st-list people-section">
        {rows.map(r => {
          const personName = r.name || r.email || "this person"
          const roleLabel = r.role === "owner" ? "Owner" : r.role === "member" ? "Member" : undefined
          const editableRole = canChangeRole(r)
          const removable = canRemove(r)
          return <li
            key={r.id}
            className="people-row"
            data-person={r.id}
            data-role={r.role}
            data-protected={r.isProtected || undefined}
            data-global-owner={r.isGlobalOwner || undefined}
          >
            <span className="people-avatar"><Person id={r.id} /></span>
            <span className="st-grow people-identity">
              <span className="people-name-row">
                <b>{r.name || "Somebody"}{r.id === liveMe?.id && " (you)"}</b>
              </span>
              {(r.email || r.isHere) && <span className="people-meta">
                {r.email && <span className="people-email">{r.email}</span>}
                {r.isHere && <span className="people-presence"><span className="people-presence-dot" aria-hidden="true" />Here now</span>}
              </span>}
            </span>
            {(editableRole || roleLabel) && <div className="people-role-col">
              {editableRole ? <div
                className="people-role-group"
                role="group"
                aria-label={`Role for ${personName}`}
              >
                {(["member", "owner"] as const).map(roleOption => {
                  const selected = r.role === roleOption
                  const label = roleOption === "owner" ? "Owner" : "Member"
                  return <button
                    key={roleOption}
                    type="button"
                    className="people-role-choice"
                    aria-pressed={selected}
                    aria-label={selected ? undefined : `Make ${roleOption}`}
                    data-role-option={roleOption}
                    disabled={busy}
                    onClick={() => {
                      if (selected || busy) return
                      setPending({
                        kind: "role",
                        userId: r.id,
                        person: personLabel(r.name, r.email),
                        currentRole: r.role!,
                        nextRole: roleOption,
                        project: p.id,
                        projectName: p.name,
                        peopleRev: p.peopleRev ?? 0,
                        snapshot,
                      })
                    }}
                  >{label}</button>
                })}
              </div> : <Tag tone={r.role === "owner" ? "wait" : "calm"} shape="none">{r.isGlobalOwner ? <>Owner · Permanent<span className="sr-only"> global owner, cannot be demoted or removed</span></> : roleLabel}</Tag>}
            </div>}
            {removable ? <div className="people-remove">
              <Button
                kind="danger"
                asksFirst={false}
                disabled={busy}
                onClick={() => setPending({
                  kind: "remove",
                  userId: r.id,
                  person: personLabel(r.name, r.email),
                  currentRole: r.role,
                  project: p.id,
                  projectName: p.name,
                  snapshot,
                })}
              >Take out</Button>
            </div> : canManage && <div className="people-remove people-remove-empty" aria-hidden="true" />}
          </li>
        })}
        {invites.map(inv => <li
          key={inv.email}
          className="people-row people-row-invite"
          data-invite={inv.email}
          data-role={inv.role}
          data-protected={inv.isProtected || undefined}
        >
          <span className="people-avatar"><Person id={inv.email} /></span>
          <span className="st-grow people-identity">
            <span className="people-name-row">
              <b>{inv.email}</b>
            </span>
            <span className="people-meta">
              <span>Invited as {inv.role === "owner" ? "Owner" : "Member"}</span>
              <span className="people-meta-note">Has not signed in yet</span>
              {inv.isProtected && <span className="people-meta-note">Only the global owner can cancel</span>}
            </span>
          </span>
          <div className="people-role-col">
            <Tag tone={inv.role === "owner" ? "wait" : "calm"} shape="none">{inv.role === "owner" ? "Owner · Pending" : "Member · Pending"}</Tag>
          </div>
          {canUninvite(inv) ? <div className="people-remove">
            <Button
              kind="danger"
              asksFirst={false}
              disabled={busy}
              onClick={() => setPending({
                kind: "uninvite",
                email: inv.email,
                intendedRole: inv.role,
                project: p.id,
                projectName: p.name,
                snapshot,
              })}
            >Take back</Button>
          </div> : canManage && <div className="people-remove people-remove-empty" aria-hidden="true" />}
        </li>)}
      </ul>
    </Own>
    <Own s={S.add} p={p} role={viewRole}>
      <form className="joined add-person people-invite-form" onSubmit={e => {
        e.preventDefault()
        if (!canManage || busyRef.current) return
        const email = inviteEmail.trim()
        if (!email) return
        const role: ProjectRole = globalOwner ? inviteRole : "member"
        const peopleRev = globalOwner ? (p.peopleRev ?? 0) : undefined
        if (role === "owner") {
          setPending({
            kind: "invite",
            email,
            role,
            project: p.id,
            projectName: p.name,
            peopleRev,
            snapshot,
          })
          return
        }
        void runInvite(email, role, peopleRev)
      }}>
        <input
          name="email"
          type="email"
          required
          maxLength={254}
          value={inviteEmail}
          onChange={e => setInviteEmail(e.target.value)}
          placeholder="name@example.com"
          aria-label="Email address of the person"
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          enterKeyHint="done"
          disabled={busy}
        />
        {globalOwner && <select
          name="role"
          className="people-role-select"
          aria-label="Role for invitation"
          value={inviteRole}
          onChange={e => setInviteRole(e.target.value === "owner" ? "owner" : "member")}
          disabled={busy}
        >
          <option value="member">Member</option>
          <option value="owner">Owner</option>
        </select>}
        <Button kind="main" type="submit" className="go" disabled={busy} loading={busy}>Add</Button>
      </form>
      {inviteError && <p className="st-note" data-bad="" role="alert">{inviteError}</p>}
    </Own>
    <Dialog
      open={!!pending && !!dialog}
      onClose={() => { if (!busyRef.current) setPending(undefined) }}
      title={dialog?.title ?? ""}
      tone={dialog?.danger ? "bad" : "calm"}
      footer={dialog && <div className="people-confirm-actions">
        <Button disabled={busy} onClick={() => setPending(undefined)}>Cancel</Button>
        <Button kind={dialog.danger ? "danger" : "main"} asksFirst={false} disabled={busy} loading={busy} onClick={() => void confirmPending()}>
          {dialog.confirmLabel}
        </Button>
      </div>}
    >
      {pending && dialog && <div className="people-confirm-body">
        <dl className="people-confirm-facts">
          <div><dt>Person</dt><dd>{dialog.person}</dd></div>
          <div><dt>Project</dt><dd>{pending.projectName}</dd></div>
          <div><dt>Intended access</dt><dd>{dialog.intended}</dd></div>
          <div><dt>What happens</dt><dd>{dialog.consequence}</dd></div>
        </dl>
      </div>}
    </Dialog>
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
