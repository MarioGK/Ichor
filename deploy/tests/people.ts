/** Who belongs to a God: letting in, taking out, what an older copy may not bring back, and the people of the rooms of before (`shared.ts` tests the whole move). */
import type { Me } from "../../src/auth.ts"
import type { Project, User } from "../../src/types.ts"

process.env.ICHOR_OWNER = "configured@example.com"
const { sha, live } = await import("../../src/auth.ts")
const { privateTable } = await import("../../src/private-store.ts")
const { admits, arrive, belongs, godsOf, invitePerson, movePeople, myGod, NOT_HERE, projectRole, removePerson, setProjectRole, uninvitePerson } = await import("../../src/access.ts")
const { docsFor } = await import("../../src/shared.ts")
const { get, save, saveQuiet, show, listen } = await import("../../src/store.ts")
const { orders } = await import("../../src/orders/people.ts")

function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what) }
const same = (a: unknown, b: unknown, what: string) => need(JSON.stringify(a) === JSON.stringify(b), `${what}: ${JSON.stringify(a)} instead of ${JSON.stringify(b)}`)
const says = (f: () => unknown) => { try { f() } catch (e) { return (e as Error).message } return "nothing" }

const models = { god: "p/m", leader: "p/m", party: "p/m", judge: "p/m", helper: "p/m" }
const god = (id: string, name: string) => save("project", { id, name, url: `https://example.invalid/${id}.git`, branch: "main", rule: "any", servers: [], push: "ask", models } as Project)
const user = (id: string, email: string, role: User["role"] = "guest") => save("user", { id, name: id, email, role, at: 1 })
const sessions = privateTable<{ hash: string; user: string; email: string; via: string; until: number }>("sessions")
function signedIn(id: string, email: string) {
  const hash = sha(id + email)
  sessions.set(hash, { hash, user: id, email, via: "ts", until: Date.now() + 60_000 })
  return live(hash)!
}
const me = (id: string): Me => ({ id, owner: false, session: "" }), owner: Me = { id: "owner", owner: true, session: "" }
const people = (id: string) => [get("project", id)?.members ?? [], get("project", id)?.expected ?? []]

god("g1", "One"); god("g2", "Two")
user("owner", "", "owner"); user("boss", "boss@example.com", "owner"); user("ann", "ann@example.com"); user("bob", "bob@example.com")
const ann = signedIn("ann", "ann@example.com")
signedIn("boss", "boss@example.com")

// Nobody belongs to anything at first, and only the owner to everything.
need(!belongs(me("ann"), "g1") && belongs(owner, "g1") && !belongs(owner, "nowhere") && !belongs(me("ann"), undefined), "Wrong people at the start.")
same(says(() => myGod(me("ann"), "g1")), NOT_HERE, "A God that is not theirs")
same(says(() => myGod(me("ann"), "nowhere")), NOT_HERE, "A God that is not there")

// Somebody known is in at once, somebody unknown when they sign in, and only in that God.
invitePerson(owner, "g1", "ann@example.com"); invitePerson(owner, "g1", "ann@example.com")
same(people("g1"), [["ann"], []], "Known")
invitePerson(owner, "g1", "bob@example.com"); invitePerson(owner, "g1", "bob@example.com")
same(people("g1"), [["ann"], ["bob@example.com"]], "Invited")
need(admits("bob", "bob@example.com") && !admits("bob", "") && !admits("eve", "eve@example.com"), "The door opens for the wrong people.")
need(!belongs(me("bob"), "g1"), "An invitation alone lets in.")
arrive("bob", "bob@example.com")
same(people("g1"), [["ann", "bob"], []], "Arrived")
need(belongs(me("bob"), "g1") && !belongs(me("bob"), "g2"), "Bob is in the wrong Gods.")
same(godsOf(me("bob")).map(p => p.id), ["g1"], "Gods of Bob")
same(says(() => invitePerson(owner, "g1", "boss@example.com")), "The owner is always in.", "The owner needs no invitation")
invitePerson(owner, "g2", "cat@example.com"); uninvitePerson(owner, "g2", "cat@example.com")
same(people("g2"), [[], []], "Taken back")
need(!admits("cat", "cat@example.com"), "An invitation that was taken back still lets in.")

// Whoever still holds an older copy of the God, as its turns and undo do, brings nobody back and loses nobody.
const older = get("project", "g1")!
removePerson(owner, "g1", "bob")
save("project", { ...older, name: "One again" })
same(people("g1"), [["ann"], []], "After an older copy was saved")
same(get("project", "g1")!.name, "One again", "The rest is saved")
const { members: _, ...bare } = get("project", "g1")!
save("project", bare as Project)
same(people("g1"), [["ann"], []], "After a copy without people was saved")
need(!admits("bob", "bob@example.com"), "Somebody who was taken out gets in again.")

// The move from rooms: people and invitations, not the owner's own two sign-ins. Whom the owner takes out later stays out.
const room = (id: string, name: string, gods: string[], members: string[], more = {}) => save("room", { id, name, gods, members, ...more })
room("r2", "two", ["g2"], ["owner", "boss", "ann"], { expected: ["dan@example.com"] })
room("r3", "Something else", ["g1"], ["owner", "bob"])
room("r4", "One", ["g1"], ["owner", "bob"], { archived: 5 })
// Ichor ends after the God was written and before the room was marked: the next start repeats it.
movePeople()
same(people("g2"), [["ann"], ["dan@example.com"]], "Moved")
same(projectRole(me("ann"), "g2"), "member", "Room membership gives no grant")
same(people("g1"), [["ann"], []], "A room of another name, or an archived one, moves nobody")
const { moved, ...unmarked } = get("room", "r2")!
need(moved, "The room is not marked.")
save("room", unmarked); movePeople()
same(people("g2"), [["ann"], ["dan@example.com"]], "Moved again after a cut")
removePerson(owner, "g2", "ann")
need(!belongs(me("ann"), "g2") && belongs(me("ann"), "g1"), "Ann was taken out of the wrong God.")
movePeople()
same(people("g2"), [[], ["dan@example.com"]], "The next start brings nobody back")

// A member is told who else is in it, but not who is invited, and nothing of another God.
const seen = JSON.stringify(docsFor(me("ann")))
need(seen.includes('"members":["ann"]') && !seen.includes("expected") && !seen.includes("dan@") && !seen.includes("example.invalid") && !seen.includes("Two"), `A member sees too much: ${seen}`)

// Independent sessions, including a configured owner whose stored account still says guest.
user("admin", "configured@example.com")
user("eve", "eve@example.com")
const admin = signedIn("admin", "configured@example.com")
const eve = signedIn("eve", "eve@example.com")
need(admin.owner && !ann.owner && !eve.owner, "Wrong session authority.")
const rev = () => get("project", "g1")!.peopleRev ?? 0
const role = (id: string) => projectRole(me(id), "g1")
const denied = (change: () => void, why: string) => {
  const before = JSON.stringify(get("project", "g1"))
  need(says(change) !== "nothing", why)
  same(JSON.stringify(get("project", "g1")), before, why)
}
same([projectRole(owner, "g1"), projectRole(admin, "g2"), projectRole(owner, "missing")], ["owner", "owner", undefined], "Implicit ownership")
same(says(() => setProjectRole(admin, "missing", "ann", "owner", 0)), NOT_HERE, "Missing project")
for (const id of ["owner", "boss", "admin"]) {
  denied(() => setProjectRole(admin, "g1", id, "member", rev()), "Global owner demoted")
  denied(() => removePerson(owner, "g1", id), "Global owner removed")
}
for (const actor of [eve, ann, { ...admin, trying: true } as Me]) {
  denied(() => setProjectRole(actor, "g1", "ann", "owner", rev()), "Unauthorized grant")
}
for (const invalid of [-1, NaN, 0.5, Number.MAX_SAFE_INTEGER + 1, undefined, String(rev())]) {
  denied(() => setProjectRole(admin, "g1", "ann", "owner", invalid as number), "Invalid revision")
}
denied(() => setProjectRole(admin, "g1", "ann", "admin" as "owner", rev()), "Invalid role")
invitePerson(owner, "g1", "bob@example.com")
for (const id of ["missing", "eve", "bob", "bob@example.com"]) {
  denied(() => setProjectRole(admin, "g1", id, "owner", rev()), "Target outside membership")
}
arrive("bob", "bob@example.com")
invitePerson(owner, "g2", "ann@example.com")
const other = JSON.stringify(get("project", "g2"))
const first = rev()
setProjectRole(admin, "g1", "ann", "owner", first)
denied(() => setProjectRole(admin, "g1", "ann", "owner", first), "Stale repeated grant")
denied(() => setProjectRole(ann, "g1", "bob", "owner", rev()), "Project Owner promoted Bob")
const staleRemoval = () => removePerson(ann, "g1", "bob")
setProjectRole(owner, "g1", "bob", "owner", rev())
denied(staleRemoval, "Removal after promotion")
for (const id of ["ann", "admin", "owner", "boss", "eve", "missing"]) {
  denied(() => removePerson(ann, "g1", id), "Protected or unrelated target removed")
}
for (const email of ["ann@example.com", "bob@example.com", "configured@example.com"]) {
  denied(() => invitePerson(ann, "g1", email), "Protected account invited")
  denied(() => uninvitePerson(ann, "g1", email), "Protected account invitation changed")
}
denied(() => invitePerson(ann, "g2", "new@example.com"), "Ownership crossed workspaces")
invitePerson(ann, "g1", "new@example.com")
need(admits("new", "new@example.com"), "Owner could not invite")
uninvitePerson(ann, "g1", "new@example.com")
need(!admits("new", "new@example.com"), "Owner could not cancel")
invitePerson(ann, "g1", "eve@example.com")
same(role("eve"), "member", "Invited account gained authority")
removePerson(ann, "g1", "eve")
same(role("eve"), undefined, "Member retained access")
same([projectRole(ann, "g1"), role("bob"), projectRole(ann, "g2"), projectRole(me("bob"), "g2")], ["owner", "owner", "member", undefined], "Independent roles")
need(!live(ann.session)!.owner && get("user", "ann")!.role === "guest", "Global authority changed.")
denied(() => setProjectRole(ann, "g1", "bob", "member", rev()), "Project Owner demoted Bob")
const both = get("project", "g1")!
setProjectRole(admin, "g1", "ann", "member", rev())
for (const actor of [ann, eve, { ...admin, trying: true } as Me]) {
  denied(() => invitePerson(actor, "g1", "new@example.com"), "Unauthorized invitation")
  denied(() => uninvitePerson(actor, "g1", "new@example.com"), "Unauthorized cancellation")
  denied(() => removePerson(actor, "g1", "ann"), "Unauthorized removal")
}
save("project", { ...both })
same([role("ann"), role("bob")], ["member", "owner"], "Demotion survives stale save")
denied(() => setProjectRole(admin, "g1", "ann", "owner", first), "Replayed grant after demotion")

// Ann has a verified session. Bob must accept a pending invitation again.
const grant = rev()
setProjectRole(admin, "g1", "ann", "owner", grant)
removePerson(owner, "g1", "ann")
same(role("ann"), undefined, "Removed Owner")
need(!get("project", "g1")!.owners?.includes("ann"), "Grant survived removal.")
invitePerson(owner, "g1", "ann@example.com")
same([role("ann"), role("bob")], ["member", "owner"], "Known reinvitation")
denied(() => setProjectRole(admin, "g1", "ann", "owner", grant), "Replayed grant after rejoining")
const beforeRemoval = rev()
removePerson(owner, "g1", "bob")
invitePerson(owner, "g1", "bob@example.com")
same(role("bob"), undefined, "Pending reinvitation")
arrive("bob", "bob@example.com")
same(role("bob"), "member", "Arrival restored a grant")
denied(() => setProjectRole(admin, "g1", "bob", "owner", beforeRemoval), "Stale write after arrival")

setProjectRole(admin, "g1", "bob", "owner", rev())
removePerson(owner, "g1", "bob")
setProjectRole(admin, "g1", "ann", "owner", rev())
room("legacy", "One again", ["g1"], ["bob", "admin"])
movePeople()
same([role("ann"), role("bob"), role("admin")], ["owner", "member", undefined], "Legacy membership changed ownership")
// Re-inviting a Member cannot promote them, even without a live verified session.
const add = (actor: Me, email: string, fields: Record<string, unknown> = {}) =>
  orders["people.add"]({ project: "g1", email, ...fields }, actor)
const appointment = () => ({ role: "owner", peopleRev: rev() })
denied(() => add(admin, "bob@example.com", appointment()), "Promoted a Member by email")
denied(() => add(ann, "eve@example.com", appointment()), "Project Owner invited a known Owner")
denied(() => add(admin, "eve@example.com", { role: "owner" }), "Missing Owner revision")
denied(() => add(admin, "eve@example.com", { role: "admin", peopleRev: rev() }), "Unknown role")
denied(() => add(admin, "eve@example.com", { role: "member", peopleRev: rev() - 1 }), "Stale Member invite")
for (const email of ["configured@example.com", "boss@example.com"]) {
  denied(() => add(admin, email, appointment()), "Invited a global owner")
}
const changes: Project[] = []
const stop = listen(c => { if (c.kind === "project" && !("gone" in c) && c.doc.id === "g1") changes.push(c.doc) })
const knownGrant = appointment()
add(admin, " EVE@example.com ", knownGrant)
same([changes.length, rev(), role("eve"), get("user", "eve")!.role], [1, knownGrant.peopleRev + 1, "owner", "guest"], "Atomic known grant")
denied(() => add(admin, "eve@example.com", knownGrant), "Stale duplicate Owner invitation")
denied(() => orders["people.remove"]({ project: "g1", user: "eve", peopleRev: knownGrant.peopleRev }, admin), "Stale removal")
removePerson(admin, "g1", "eve")
add(ann, "eve@example.com", { role: "member", peopleRev: rev() })
same(role("eve"), "member", "Reinvitation retained ownership")
denied(() => add(admin, "eve@example.com", appointment()), "Promoted verified Member by email")
removePerson(ann, "g1", "eve")

const waiting = "waiting@example.com"
user("waiting", waiting)
add(ann, waiting)
need(!get("project", "g1")!.expectedOwners, "Legacy invitation stored a grant")
denied(() => add(admin, waiting, appointment()), "Replaced pending Member invitation")
uninvitePerson(ann, "g1", waiting)
const pendingGrant = appointment()
add(admin, " Waiting@Example.com ", pendingGrant)
const pending = get("project", "g1")!
same([pending.expected, pending.expectedOwners, rev()], [[waiting], [waiting], pendingGrant.peopleRev + 1], "Pending Owner")
need(!admits("waiting", "") && admits("waiting", waiting), "Unverified invitation admitted")
denied(() => add(ann, waiting, appointment()), "Repeated Owner grant")
denied(() => add(ann, waiting), "Project Owner replaced pending Owner")
denied(() => add(admin, waiting), "Replaced Owner invitation with Member")
denied(() => uninvitePerson(ann, "g1", waiting), "Project Owner cancelled Owner invitation")
denied(() => orders["people.unadd"]({ project: "g1", email: waiting, peopleRev: pendingGrant.peopleRev }, admin), "Stale cancellation")
uninvitePerson(admin, "g1", waiting)
for (const replace of [save, saveQuiet, show]) replace("project", { ...pending })
arrive("waiting", waiting)
same([role("waiting"), get("project", "g1")!.expectedOwners], [undefined, undefined], "Cancelled grant returned")
add(admin, waiting, appointment())
const beforeArrival = rev(), count = changes.length
arrive("waiting", waiting)
same(role("waiting"), undefined, "Missing verified session granted ownership")
signedIn("waiting", waiting)
arrive("waiting", waiting)
arrive("waiting", waiting)
same([role("waiting"), rev(), changes.length], ["owner", beforeArrival + 1, count + 1], "Verified arrival must grant exactly once")
need(!get("project", "g1")!.expected && !get("project", "g1")!.expectedOwners, "Accepted invitation survived")
removePerson(admin, "g1", "waiting")
add(ann, waiting)
arrive("waiting", waiting)
same(role("waiting"), "member", "A new Member invitation revived a consumed grant")
removePerson(ann, "g1", "waiting")
stop()

// The last explicit grant can end because the global owner is permanent.
setProjectRole(admin, "g1", "ann", "member", rev())
need(!get("project", "g1")!.owners && projectRole(admin, "g1") === "owner", "Lost the permanent owner")
denied(() => removePerson(admin, "g1", admin.id), "Removed the last owner")
denied(() => setProjectRole(admin, "g1", "owner", "member", rev()), "Demoted the permanent owner")
setProjectRole(admin, "g1", "ann", "owner", rev())

// A later sign-in as global owner must not freeze changes to everyone else.
user("ann", "configured@example.com", "owner")
const globalAnn = signedIn("ann", "configured@example.com")
need(globalAnn.owner, "Ann did not sign in as global owner.")
denied(() => removePerson(globalAnn, "g1", "ann"), "Removed the new global owner")
denied(() => setProjectRole(globalAnn, "g1", "ann", "member", rev()), "Demoted the new global owner")
invitePerson(globalAnn, "g1", "eve@example.com")
setProjectRole(globalAnn, "g1", "eve", "owner", rev())
removePerson(globalAnn, "g1", "bob")
same([role("ann"), role("eve"), role("bob")], ["owner", "owner", undefined], "Changing others lost a prior grant")
same(JSON.stringify(get("project", "g2")), other, "Another project changed")
console.log("People of a God: all good.")
process.exit(0)
