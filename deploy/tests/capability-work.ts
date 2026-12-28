import assert from "node:assert/strict"
import { spyOn } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Context } from "../../src/capabilities/types.ts"
import type { Project } from "../../src/types.ts"

assert.ok(await Bun.file(new URL("../../src/capabilities/work.ts", import.meta.url)).exists(),
  "Ichor must provide scoped work capabilities for people, memory, files, skills and routines.")

const home = mkdtempSync(join(tmpdir(), "ichor-work-"))
process.on("exit", () => rmSync(home, { recursive: true, force: true }))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
const { all, get, save, savePeople, listen } = await import("../../src/store.ts")
const { kinds } = await import("../../src/schema.ts")
const catalog = await import("../../src/catalog.ts")
const { entries, exclusions } = await import("../../src/capabilities/work.ts")
const { BALANCED } = await import("../../src/model-sets.ts")
const now = Date.UTC(2026, 11, 27, 12)
const hidden = "PRIVATE_CANARY"
const manager = "manager"
const members = [manager, "reader"]
for (const id of [...members, "owner"]) save("user", {
  id, email: id + hidden + "@example.invalid", name: hidden, at: now, role: id === "owner" ? "owner" : "guest",
})
const pending = ["member", "owner"].map(role => role + hidden + "@example.invalid")
function project(id: string, users: string[]): Project {
  return save("project", { id, name: id, members: users, url: "https://example.invalid/" + hidden,
    rule: "any", servers: [], branch: "main", models: { ...BALANCED }, push: "ask",
    memory: [{ id: "fact", text: hidden, at: now }] })
}
project("harbor", members)
savePeople("harbor", members, pending, [manager], 0, { invite: pending[1]! })
const harbor = get("project", "harbor")!
const island = project("island", [manager])
const away = project("away", [])
const context = (id: string, project = harbor): Context => ({
  me: { id, session: hidden, owner: id === "owner" }, audience: "private", now, project, snapshot: {},
})
const owner = context("owner")
const lead = context(manager)
const reader = context("reader")
const shared: Context = { ...owner, audience: "shared" }
for (const p of [harbor, island]) {
  save("habit", { id: p.id, project: p.id, by: "owner", text: hidden, tidyOnly: true, on: false,
    model: "codex/unavailable", when: { days: [1], at: "08:00" }, tz: "UTC", at: now })
  save("todo", { id: p.id, project: p.id, text: hidden, by: "you", state: "open", order: 1, at: now, changed: now })
}
const model = "codex/gpt-6.3-astra"
const listing = spyOn(catalog, "modelList").mockReturnValue({
  at: now, servers: [], models: [{ key: model, maker: "OpenAI", name: "Astra", levels: ["medium"], star: false,
    servers: [{ id: "beta", listed: true, can: true, levels: ["medium"] }] }],
})
const snapshot = () => structuredClone(kinds.map(kind => all(kind)))
const before = snapshot()
let writes = 0
const stop = listen(() => writes++)
const results: unknown[] = []
function adapter(id: string) {
  const entry = entries.find(e => e.id === id)
  assert.ok(entry, id)
  return entry.adapter
}
function inspect(id: string, c: Context, target?: string) {
  const result = adapter(id).inspect(c, target)
  results.push(result)
  return result.current
}
function preview(id: string, value: unknown, record?: string, c = owner) {
  const a = adapter(id)
  const change = { id, value: record ? { id: record, ...value as object } : value }
  const validation = a.validate(c, change)
  const result = a.simulate(c, change)
  assert.equal(validation.ok, result.eligible, id)
  results.push(validation, result)
  return result
}

const roster = "setting.god.people.people"
assert.deepEqual(inspect(roster, owner), { role: "global owner", members: 2, pendingMembers: 1,
  pendingOwners: 1, projectOwners: 1, peopleRev: 1 })
assert.deepEqual(inspect(roster, lead), { role: "project Owner", members: 2, pendingMembers: 1, projectOwners: 1 })
assert.deepEqual(inspect(roster, context(manager, island)), { role: "Member", members: 1 })
assert.equal(inspect(roster, context(manager, away)), undefined)
assert.equal(inspect("setting.god.people.add", reader), undefined)
assert.equal(inspect("order.people.role", lead), undefined)
assert.equal(inspect("setting.god.memory.known", reader), 1)
assert.equal(inspect("setting.god.memory.add", lead), undefined)
assert.equal(inspect("order.todo", lead), undefined)
assert.deepEqual(inspect("order.todo", owner), [{ id: "harbor", changed: now, when: null, due: false }])
assert.equal(inspect("order.todo", owner, "island"), undefined)
assert.equal(preview("order.todo", { changed: now, when: { at: now + 60000 } }, "harbor").eligible, false)
assert.equal(preview("order.todo", { changed: now - 1, when: null }, "harbor").eligible, false)
assert.equal(preview("order.todo", { changed: now, when: { after: "missing" } }, "harbor").eligible, false)
assert.equal(preview("order.todo", { changed: now, when: null }, "island").eligible, false)
for (const e of entries) {
  assert.equal(inspect(e.id, shared), undefined)
  assert.equal(e.policyEligible, false)
  if (e.risk === "protected") assert.equal(preview(e.id, { text: hidden, email: pending[0] }).eligible, false)
}
assert.ok(exclusions.every(e => e.reason.length > 20))

const care = "setting.god.routines.night"
assert.equal(preview(care, true, undefined, lead).eligible, false)
assert.equal(preview(care, "false").eligible, false)
assert.deepEqual(preview(care, false).after.effective, { enabled: false, memory: false, learn: false })
const schedule = "order.schedule"
const habit = "order.habit"
assert.equal(inspect(habit, owner, "island"), undefined)
assert.equal(preview(habit, { on: true }, "island").eligible, false)
assert.equal(preview(habit, { on: true }, "harbor", shared).eligible, false)
assert.equal(preview(habit, { text: hidden }, "harbor").eligible, false)
assert.equal(preview(habit, { tidyOnly: false }, "harbor").eligible, false)
const timing = preview(habit, { on: true, when: { days: [1], at: "10:00" } }, "harbor")
assert.deepEqual(timing.after.current, [{ id: "harbor", on: true, when: { days: [1], at: "10:00" }, tz: "UTC",
  model: "codex/unavailable", tidyOnly: true }])
assert.deepEqual(timing.after.effective, [{ id: "harbor", enabled: true, next: Date.UTC(2026, 11, 28, 10), requested: "codex/unavailable" }])
assert.deepEqual(preview(habit, { model: null }, "harbor").after.effective,
  [{ id: "harbor", enabled: false, next: null, requested: "ordinary default" }])
assert.equal(preview(habit, { model: model + ":medium" }, "harbor").eligible, true)
assert.equal(preview(habit, { model: model + ":high" }, "harbor").eligible, false)
assert.equal(preview(schedule, { model }, "threads").eligible, false)
assert.equal(preview(schedule, { model }, "learn").eligible, true)
assert.equal(preview(schedule, { model: "codex/unavailable" }, "memory").eligible, false)
assert.equal(preview(schedule, { on: true, tz: "bad zone" }, "memory").eligible, false)
assert.equal(preview(schedule, { when: { days: [1], every: 1 } }, "memory").eligible, false)
assert.equal(preview(schedule, { on: true, project: "island" }, "memory").eligible, false)
assert.equal(preview(schedule, { on: true }, "unknown").eligible, false)
const cleanup = preview(schedule, { on: true, when: { days: [1], every: 30 } }, "threads")
assert.equal(cleanup.eligible, true)
assert.deepEqual((cleanup.before.current as { id: string }[]).find(row => row.id === "threads"), { id: "threads", on: false, when: { days: [0, 1, 2, 3, 4, 5, 6], every: 360 }, tz: "UTC" })
const combined = { ...owner, snapshot: { overlay: { [JSON.stringify([schedule, null])]:
  preview(schedule, { on: true }, "memory").after.current } } }
assert.deepEqual(preview(care, true, undefined, combined).after.effective, { enabled: true, memory: true, learn: false })
assert.equal(get("schedule", "threads"), undefined)
assert.deepEqual(snapshot(), before)
assert.equal(writes, 0)
stop()
listing.mockRestore()

// A retained context must lose its authority immediately, even with another membership still active.
savePeople("harbor", ["reader"], pending, [], 1)
assert.equal(inspect(roster, lead), undefined)
assert.equal(inspect(roster, owner), undefined)
assert.equal(preview(care, false).eligible, false)
assert.equal(inspect("setting.god.people.add", context(manager, island)), undefined)
assert.equal(JSON.stringify(results).includes(hidden), false)
console.log("Work capabilities respect current roles, pending invitations, private content and read-only previews.")
