/** Who belongs to a God. This is the only place that says it, and the only one that changes it. The owner belongs to all of them. */
import { isOwnerEmail, normalizeEmail, signedInAs, type Me } from "./auth.ts"
import { all, get, save, savePeople, type OwnerInvitation } from "./store.ts"
import type { Project } from "./types.ts"

const MOST = 100
/** The same words for "not yours" and "not there", so that nobody can look for Gods. */
export const NOT_HERE = "There is no such workspace."

export function projectRole(me: Pick<Me, "id" | "owner">, project: string): "owner" | "member" | undefined {
  const p = get("project", project)
  if (!p) return
  if (me.owner) return "owner"
  if (p.members?.includes(me.id)) return p.owners?.includes(me.id) ? "owner" : "member"
}

/** Whether somebody belongs to a God. False for one that is not there. */
export function belongs(me: Pick<Me, "id" | "owner">, project: string | undefined): boolean {
  return !!project && projectRole(me, project) !== undefined
}
/** The Gods that somebody belongs to, also archived ones. */
export const godsOf = (me: Pick<Me, "id" | "owner">): Project[] => all("project").filter(p => me.owner || p.members?.includes(me.id))
/** A God that this user may use. */
export function myGod(me: Pick<Me, "id" | "owner">, project: string): Project {
  if (!belongs(me, project)) throw new Error(NOT_HERE)
  return get("project", project)!
}

// --- Owners let people in and take them out ---

const there = (project: string) => get("project", project) ?? (() => { throw new Error(NOT_HERE) })()
const without = (list: string[] | undefined, x: string) => list?.filter(e => e !== x) ?? []
const many = (p: Project) => (p.members?.length ?? 0) + (p.expected?.length ?? 0)

function globalOwner(user: string) {
  const account = get("user", user)
  return user === "owner" || account?.role === "owner" || isOwnerEmail(account?.email ?? "")
}

// Only uninterrupted membership carries a grant through a change of people.
function continuingOwners(p: Project, members: string[]) {
  return (p.owners ?? []).filter(id => p.members?.includes(id) && members.includes(id))
}

function changePeople(p: Project, members: string[], expected: string[], invitation?: OwnerInvitation) {
  savePeople(p.id, members, expected, continuingOwners(p, members), p.peopleRev ?? 0, invitation)
}

function checkRevision(p: Project, peopleRev: number | undefined) {
  if (peopleRev === undefined || !Number.isSafeInteger(peopleRev) || peopleRev < 0 || peopleRev !== (p.peopleRev ?? 0)) {
    throw new Error("People have changed. Refresh and try again.")
  }
}

export function setProjectRole(me: Me, project: string, user: string, role: "owner" | "member", peopleRev: number): void {
  if (!me.owner || me.trying) throw new Error("Only the global owner can change project roles.")
  const p = there(project)
  if (role !== "owner" && role !== "member") throw new Error("Choose Owner or Member.")
  checkRevision(p, peopleRev)
  if (globalOwner(user)) throw new Error("The owner is always in.")
  if (!get("user", user) || !p.members?.includes(user)) throw new Error("Choose a current member.")
  if (!!p.owners?.includes(user) === (role === "owner")) return
  const current = continuingOwners(p, p.members)
  const owners = role === "owner" ? [...current, user] : without(current, user)
  savePeople(p.id, p.members, p.expected ?? [], owners, peopleRev)
}

function managedProject(me: Me, project: string) {
  const p = there(project)
  if (me.trying || projectRole(me, project) !== "owner" || (!me.owner && p.archived)) throw new Error(NOT_HERE)
  return p
}

// A verified session can expire while its account still has a protected role.
function checkAddress(me: Me, p: Project, email: string) {
  const known = signedInAs(email)
  if (isOwnerEmail(email) || (known && globalOwner(known)) || all("user").some(u => u.role === "owner" && u.email === email)) throw new Error("The owner is always in.")
  if (!me.owner && (p.expectedOwners?.includes(email) || [me.id, ...(p.owners ?? [])].some(id => id === known || get("user", id)?.email === email))) {
    throw new Error("Only the global owner can change project Owners.")
  }
  return known
}

/** Lets one person in by address: at once when they are signed in here, else as soon as they sign in with it. */
export function invitePerson(me: Me, project: string, email: string, role: "owner" | "member" = "member", peopleRev?: number) {
  const p = managedProject(me, project)
  if (role !== "owner" && role !== "member") throw new Error("Choose Owner or Member.")
  const owner = role === "owner"
  if (owner && !me.owner) throw new Error("Only the owner can do that.")
  if (owner || peopleRev !== undefined) checkRevision(p, peopleRev)
  email = normalizeEmail(email)
  const known = checkAddress(me, p, email)
  if (p.expected?.includes(email)) {
    if (!!p.expectedOwners?.includes(email) !== owner) throw new Error("Cancel the existing invitation before changing its role.")
    return
  }
  const member = p.members?.find(id => id === known || get("user", id)?.email === email)
  if (member) {
    if (!!p.owners?.includes(member) !== owner) throw new Error("Change this person's role in People.")
    return
  }
  if (many(p) >= MOST) throw new Error("This God has too many people already.")
  if (known) changePeople(p, [...(p.members ?? []), known], p.expected ?? [], owner ? { admitOwner: known } : undefined)
  else changePeople(p, p.members ?? [], [...(p.expected ?? []), email], owner ? { inviteOwner: email } : undefined)
}
/** Takes back an invitation that nobody has used yet. */
export function uninvitePerson(me: Me, project: string, email: string, peopleRev?: number) {
  const p = managedProject(me, project)
  if (peopleRev !== undefined) checkRevision(p, peopleRev)
  email = normalizeEmail(email)
  checkAddress(me, p, email)
  if (p.expected?.includes(email)) changePeople(p, p.members ?? [], without(p.expected, email))
}
/** Takes somebody out. An invitation of their address would let them in again, so it ends too. */
export function removePerson(me: Me, project: string, user: string, peopleRev?: number) {
  const p = managedProject(me, project)
  if (peopleRev !== undefined) checkRevision(p, peopleRev)
  if (!me.owner && (user === me.id || !p.members?.includes(user) || p.owners?.includes(user))) {
    throw new Error("Choose a current Member.")
  }
  const email = get("user", user)?.email ?? ""
  if (globalOwner(user)) throw new Error("The owner is always in.")
  if (!me.owner && p.expectedOwners?.includes(email)) throw new Error("Only the global owner can cancel an Owner invitation.")
  if (p.members?.includes(user) || (email && p.expected?.includes(email))) changePeople(p, without(p.members, user), without(p.expected, email))
}

/** Gods that wait for this address. It has to be one that TerraScale has checked: whoever has it gets in. */
const waitFor = (email: string) => email ? all("project").filter(p => p.expected?.includes(email)) : []
export const admits = (user: string, email = "") => godsOf({ id: user, owner: false }).length > 0 || waitFor(email).length > 0
/** Somebody whom the owner let in by address has signed in. */
export function arrive(user: string, email: string) {
  email = normalizeEmail(email)
  const owner = isOwnerEmail(email) || globalOwner(user)
  for (const p of waitFor(email)) {
    const joining = !owner && !p.members?.includes(user)
    const members = p.members ?? []
    changePeople(p, joining ? [...members, user] : members, without(p.expected, email),
      joining && p.expectedOwners?.includes(email) ? { admitOwner: user } : undefined)
  }
}

// --- From rooms to Gods ---

/** The people of a room become people of the God of the same name. Each room gives them only once, so whom the owner takes out later stays out.
 *  The God is written before the room is marked, so when Ichor ends in between, the next start does it again and changes nothing. */
export function movePeople() {
  for (const room of all("room")) {
    if (room.moved || room.archived || room.gods.length !== 1) continue
    const p = get("project", room.gods[0]!)
    if (!p || p.name.trim().toLowerCase() !== room.name.trim().toLowerCase()) continue
    const people = room.members.filter(m => get("user", m)?.role === "guest" && !globalOwner(m))
    const members = [...new Set([...(p.members ?? []), ...people])], expected = [...new Set([...(p.expected ?? []), ...(room.expected ?? [])])]
    if (members.length + expected.length !== many(p)) changePeople(p, members, expected)
    save("room", { ...room, moved: Date.now() })
    console.log(`The people of the room ${room.id} belong to its God now: ${members.length}, and ${expected.length} invited.`)
  }
}
