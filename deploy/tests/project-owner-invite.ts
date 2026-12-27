/** An Owner invitation is scoped to one project and one verified identity. */
import { deepStrictEqual, equal, throws } from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Me } from "../../src/auth.ts"
import type { Project } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-owner-invite-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_OWNER = "global@example.invalid"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.on("exit", () => rmSync(home, { recursive: true, force: true }))
const { save, saveQuiet, show, get, savePeople } = await import("../../src/store.ts")
const { privateTable } = await import("../../src/private-store.ts")
const { live } = await import("../../src/auth.ts")
const { arrive, projectRole } = await import("../../src/access.ts")
const { orders } = await import("../../src/orders/people.ts")
const { ORDERS } = await import("../../src/rights.ts")
const { docsFor } = await import("../../src/shared.ts")
const admin: Me = { id: "owner", owner: true, session: "" }
const sessions = privateTable("sessions")
const address = (id: string) => id + "@example.invalid"
function account(id: string, email = address(id)) {
  save("user", { id, name: id, role: "guest", email, at: 1 })
  return { id, session: id, owner: false }
}
function verify(user: string, email = address(user), until = Date.now() + 60_000) {
  sessions.set(user, { hash: user, user, email, until, via: "ts" })
}
function workspace(id: string, members: string[] = []) {
  const models = { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" }
  return save("project", { id, name: id, members, models, servers: [], branch: "main", rule: "any", push: "ask",
    url: "https://example.invalid/repo.git", expectedOwners: [address("forged")] } as Project)
}
const a = account("a"), b = account("b", address("different")), c = account("c")
const claim = account("claim", address("c"))
verify("a")
verify("b")
verify("c", address("c"), 1)
const other = workspace("other")
equal(other.expectedOwners, undefined)
workspace("bay", ["a", "claim"])
const read = () => get("project", "bay")!
const request = (email: string) => ({ project: "bay", email, peopleRev: read().peopleRev ?? 0 })
const invite = orders["people.inviteOwner"]
equal(ORDERS["people.inviteOwner"].who, "owner")
const first = request(" A@EXAMPLE.INVALID ")
for (const bad of [{ extra: true }, { email: [address("a")] }, { email: "bad" }, { email: "K@example.invalid" }, { project: [] },
  { peopleRev: "0" }, { peopleRev: undefined }, { peopleRev: -1 }, { peopleRev: 0.5 }, { peopleRev: 2 ** 53 }]) {
  throws(() => invite({ ...first, ...bad }, admin))
}
throws(() => invite(request(address("global")), admin))
equal(read().peopleRev, undefined)
invite(first, admin)
equal(projectRole(a, "bay"), "owner")
throws(() => invite(first, admin), /Refresh/)
invite(request(address("b")), admin)
equal(read().peopleRev, 2)
deepStrictEqual(read().owners, ["a", "b"])
equal(projectRole(b, "bay"), "owner")
invite(request(address("b")), admin)
equal(read().peopleRev, 2)
const pending = request(address("c"))
for (const actor of [a, claim, c, { ...admin, trying: true } as Me]) throws(() => invite(pending, actor))
orders["people.add"](pending, admin)
throws(() => invite(pending, admin), /Refresh/)
invite(request(address("c")), admin)
invite(request(address("c")), admin)
equal(read().peopleRev, 4)
deepStrictEqual(read().expected, [address("c")])
const waiting = read()
for (const replace of [save, saveQuiet, show]) {
  replace("project", { ...waiting, expectedOwners: [] })
  deepStrictEqual(read().expectedOwners, [address("c")])
}
for (const actor of [a, claim]) {
  const visible = docsFor(actor).project[0]!
  equal(visible.expectedOwners, undefined)
  equal(visible.expected, undefined)
}
for (const order of ["people.add", "people.unadd"] as const) throws(() => orders[order](request(address("c")), a))
throws(() => orders["people.remove"]({ project: "bay", user: "claim" }, a))
arrive("c", address("c"))
equal(projectRole(c, "bay"), undefined)
verify("c")
arrive("claim", address("c"))
equal(projectRole(claim, "bay"), "member")
equal(read().peopleRev, 4)
arrive("c", address("c"))
arrive("c", address("c"))
equal(read().peopleRev, 5)
deepStrictEqual(read().owners, ["a", "b", "c"])
equal(read().expected, undefined)
equal(read().expectedOwners, undefined)
equal(projectRole(c, "bay"), "owner")
equal(live("c")!.owner, false)
equal(get("user", "c")!.role, "guest")
equal(projectRole(c, "other"), undefined)
equal(projectRole(admin, "bay"), "owner")
orders["people.remove"]({ project: "bay", user: "c" }, admin)
save("project", waiting)
throws(() => orders["people.add"](pending, admin), /Refresh/)
orders["people.add"](request(address("c")), admin)
equal(projectRole(c, "bay"), "member")
deepStrictEqual(read().owners, ["a", "b"])

for (const id of ["cancel", "remove"]) {
  const guest = account(id)
  const email = address(id)
  invite(request(email), admin)
  const stale = read()
  if (id === "cancel") orders["people.unadd"]({ project: "bay", email }, admin)
  else orders["people.remove"]({ project: "bay", user: id }, admin)
  orders["people.add"]({ project: "bay", email }, a)
  saveQuiet("project", stale)
  equal(read().expectedOwners, undefined)
  verify(id)
  arrive(id, email)
  equal(projectRole(guest, "bay"), "member")
}
equal(get("project", "other"), other)
workspace("full", Array.from({ length: 99 }, (_, i) => String(i)))
savePeople("full", get("project", "full")!.members!, [address("last")])
const last = { project: "full", email: address("last"), peopleRev: 1 }
throws(() => invite({ ...last, email: address("overflow") }, admin), /too many/)
invite(last, admin)
const final = account("last")
verify("last")
invite({ ...last, peopleRev: 2 }, admin)
equal(projectRole(final, "full"), "owner")
equal(get("project", "full")!.members!.length, 100)
console.log("Project Owner invitations: verified activation, privacy, cancellation, capacity and scoped roles passed.")
process.exit(0)
