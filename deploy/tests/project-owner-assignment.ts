/** Only synthetic identities, a loopback Ichor and a disposable TerraScale. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { createClient } from "@terrascale/sdk"
import { ORDERS } from "../../src/rights.ts"
import type { Project } from "../../src/types.ts"
import { fakeTs } from "../fake-ts.ts"
import { started } from "../pace.ts"
import { freePort } from "../side.ts"

// Check the server contract before loading the operator introduced with it.
assert.equal(ORDERS["people.inviteOwner"]?.who, "owner", "Only the global owner may invite a project Owner")
const { assignment } = await import("../project-owner-assignment.ts")

const home = mkdtempSync("/tmp/ichor-assignment-"), ts = fakeTs()
const port = freePort(), origin = "http://127.0.0.1:" + port
const ids = ["b1", "i2"], email = "verified@example.invalid", pending = "waiting@example.invalid"
const ctx = { origin, ownerCookie: "ichor=admin", db: createClient({ url: ts.url, apiKey: ts.apiKey }).db(ts.database) }
const read = (id: string) => ts.get<Project>("project", id)!
const owner = "admin@example.invalid"
for (const [id, address] of Object.entries({ admin: owner, co: email, previous: "previous@example.invalid", profile: pending })) {
  ts.seed("user", { id, name: id, email: address, role: id === "admin" ? "owner" : "guest", at: 1 })
  ts.seedSession({ token: id, user: id, email: id === "profile" ? "" : address })
}
for (const [id, name] of Object.entries({ b1: "Bryta", i2: "Ichor", other: "Bryta", archived: "Old" })) {
  ts.seed("project", { id, name, url: "https://example.invalid/" + id, branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
    members: id === "b1" ? ["previous", "co"] : ["previous"], owners: ["previous"],
    expected: ["another@example.invalid"], peopleRev: id === "b1" ? 7 : 2, ...(id === "archived" && { archived: 1 }) })
}
const at = Date.now()
ts.seed("quest", { id: "release", project: "b1", n: 1, state: "push?", title: "Private", goal: "Private", round: 1, at,
  questions: [{ id: "approval", n: 1, who: "leader", server: "local", thread: "private", at, kind: "asked", state: "open",
    about: "live", parts: [{ text: "Private release?", choices: ["Release", "Wait"] }] }] })
const app = Bun.spawn([process.execPath, "src/main.ts"], {
  cwd: import.meta.dir + "/../..", stdout: "ignore", stderr: "inherit",
  env: { PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home, ICHOR_PORT: String(port), ICHOR_HOST: "127.0.0.1",
    ICHOR_ORIGIN: origin, ICHOR_OWNER: owner, ICHOR_EMPTY: "1", ICHOR_DEV: "1", ...ts.env },
})
try {
  await started(origin + "/health", app.exited)
  const before = ts.docs("project")
  const initial = await assignment(ctx, email, ids)
  assert.deepEqual(initial.projects.map(p => p.status), ["absent", "absent"])
  assert.equal(initial.accountScope, "unavailable")
  for (const pair of [["b1", "b1"], ["b1", "archived"], ["Bryta", "i2"], ["b1"], [...ids, "other"]]) {
    await assert.rejects(assignment(ctx, email, pair, [7, 2]))
  }
  await assert.rejects(assignment(ctx, email, ids, [7, 1]))
  await assert.rejects(assignment({ ...ctx, ownerCookie: "ichor=previous" }, email, ids, [7, 2]))
  assert.deepEqual(ts.docs("project"), before)

  const waiting = await assignment(ctx, pending, ids, [7, 2])
  assert.deepEqual(waiting.projects.map(p => p.status), ["pending", "pending"])
  assert.equal(waiting.accountScope, "unavailable")
  assert.deepEqual(await assignment(ctx, pending, ids, [8, 3]), waiting)
  for (const id of ids) assert(!read(id).members?.includes("profile"))

  const account = { ...ctx, accountCookie: "ichor=co" }
  const active = await assignment(account, email, ids, [8, 3])
  assert.deepEqual(active.projects.map(p => [p.project, p.status, p.peopleRev]), [["b1", "active", 9], ["i2", "active", 4]])
  assert.equal(active.accountScope, "verified")
  assert.deepEqual(active.projects.map(p => p.openQuestions), [1, 0])
  assert.equal(active.unrelated, "absent")
  assert.doesNotMatch(JSON.stringify(active), /@|ichor=|previous|profile|another|private/i)
  assert.deepEqual(await assignment(account, email, ids, [9, 4]), active)
  assert.deepEqual(await assignment(account, email, ids), active)
  assert.equal((await assignment({ ...ctx, accountCookie: "ichor=previous" }, email, ids)).accountScope, "unavailable")
  for (const id of ids) {
    assert.deepEqual(read(id).owners?.slice().sort(), ["co", "previous"])
    assert.deepEqual(read(id).members?.slice().sort(), ["co", "previous"])
  }
  for (const id of ["other", "archived"]) assert.deepEqual(read(id), before.find(p => p.id === id))
  assert.equal(ts.get<{ role: string }>("user", "co")!.role, "guest")
  assert.equal(ts.get<{ role: string }>("user", "admin")!.role, "owner")
  const mixed = await assignment(ctx, email, ["b1", "other"])
  assert.deepEqual(mixed.projects.map(p => p.status), ["active", "absent"])
  assert.equal(mixed.unrelated, "present")
  ts.seedSession({ token: "conflict", user: "profile", email })
  await assert.rejects(assignment(ctx, email, ids, [9, 4]))
  console.log("Two explicit IDs, pending and verified grants, retries, saved roles and isolated account scope passed.")
} finally {
  app.kill()
  await app.exited
  await ts.close()
  rmSync(home, { recursive: true, force: true })
}
