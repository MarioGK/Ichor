/** Who belongs to a God: letting in, taking out, what an older copy may not bring back, and the people of the rooms of before (`shared.ts` tests the whole move). */
import { sha, type Me } from "../../src/auth.ts"
import { privateTable } from "../../src/private-store.ts"
import { admits, arrive, belongs, godsOf, invitePerson, movePeople, myGod, NOT_HERE, removePerson, uninvitePerson } from "../../src/access.ts"
import { docsFor } from "../../src/shared.ts"
import { get, save } from "../../src/store.ts"
import type { Project, User } from "../../src/types.ts"

function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what) }
const same = (a: unknown, b: unknown, what: string) => need(JSON.stringify(a) === JSON.stringify(b), `${what}: ${JSON.stringify(a)} instead of ${JSON.stringify(b)}`)
const says = (f: () => unknown) => { try { f() } catch (e) { return (e as Error).message } return "nothing" }

const models = { god: "p/m", leader: "p/m", party: "p/m", judge: "p/m", helper: "p/m" }
const god = (id: string, name: string) => save("project", { id, name, url: `https://example.invalid/${id}.git`, branch: "main", rule: "any", servers: [], push: "ask", models } as Project)
const user = (id: string, email: string, role: User["role"] = "guest") => save("user", { id, name: id, email, role, at: 1 })
const sessions = privateTable<{ hash: string; user: string; email: string; via: string; until: number }>("sessions")
const signedIn = (id: string, email: string) => { const hash = sha(id + email); sessions.set(hash, { hash, user: id, email, via: "ts", until: Date.now() + 60_000 }) }
const me = (id: string): Me => ({ id, owner: false, session: "" }), owner: Me = { id: "owner", owner: true, session: "" }
const people = (id: string) => [get("project", id)?.members ?? [], get("project", id)?.expected ?? []]

god("g1", "One"); god("g2", "Two")
user("owner", "", "owner"); user("boss", "boss@example.com", "owner"); user("ann", "ann@example.com"); user("bob", "bob@example.com")
signedIn("ann", "ann@example.com"); signedIn("boss", "boss@example.com")

// Nobody belongs to anything at first, and only the owner to everything.
need(!belongs(me("ann"), "g1") && belongs(owner, "g1") && !belongs(owner, "nowhere") && !belongs(me("ann"), undefined), "Wrong people at the start.")
same(says(() => myGod(me("ann"), "g1")), NOT_HERE, "A God that is not theirs")
same(says(() => myGod(me("ann"), "nowhere")), NOT_HERE, "A God that is not there")

// Somebody known is in at once, somebody unknown when they sign in, and only in that God.
invitePerson("g1", "ann@example.com"); invitePerson("g1", "ann@example.com")
same(people("g1"), [["ann"], []], "Known")
invitePerson("g1", "bob@example.com"); invitePerson("g1", "bob@example.com")
same(people("g1"), [["ann"], ["bob@example.com"]], "Invited")
need(admits("bob", "bob@example.com") && !admits("bob", "") && !admits("eve", "eve@example.com"), "The door opens for the wrong people.")
need(!belongs(me("bob"), "g1"), "An invitation alone lets in.")
arrive("bob", "bob@example.com")
same(people("g1"), [["ann", "bob"], []], "Arrived")
need(belongs(me("bob"), "g1") && !belongs(me("bob"), "g2"), "Bob is in the wrong Gods.")
same(godsOf(me("bob")).map(p => p.id), ["g1"], "Gods of Bob")
same(says(() => invitePerson("g1", "boss@example.com")), "The owner is always in.", "The owner needs no invitation")
invitePerson("g2", "cat@example.com"); uninvitePerson("g2", "cat@example.com")
same(people("g2"), [[], []], "Taken back")
need(!admits("cat", "cat@example.com"), "An invitation that was taken back still lets in.")

// Whoever still holds an older copy of the God, as its turns and undo do, brings nobody back and loses nobody.
const older = get("project", "g1")!
removePerson("g1", "bob")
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
same(people("g1"), [["ann"], []], "A room of another name, or an archived one, moves nobody")
const { moved, ...unmarked } = get("room", "r2")!
need(moved, "The room is not marked.")
save("room", unmarked); movePeople()
same(people("g2"), [["ann"], ["dan@example.com"]], "Moved again after a cut")
removePerson("g2", "ann")
need(!belongs(me("ann"), "g2") && belongs(me("ann"), "g1"), "Ann was taken out of the wrong God.")
movePeople()
same(people("g2"), [[], ["dan@example.com"]], "The next start brings nobody back")

// A member is told who else is in it, but not who is invited, and nothing of another God.
const seen = JSON.stringify(docsFor(me("ann")))
need(seen.includes('"members":["ann"]') && !seen.includes("expected") && !seen.includes("dan@") && !seen.includes("example.invalid") && !seen.includes("Two"), `A member sees too much: ${seen}`)
console.log("People of a God: all good.")
process.exit(0)
