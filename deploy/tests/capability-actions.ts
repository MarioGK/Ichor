import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import type { Context, Entry } from "../../src/capabilities/types.ts"
import type { Me } from "../../src/auth.ts"
import type { Quest } from "../../src/types.ts"
import { MOVES, ORDERS } from "../../src/rights.ts"

const home = mkdtempSync("/tmp/ichor-capability-actions-")
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
delete process.env.ICHOR_OWNER
try {
  const { get, save, all, listen } = await import("../../src/store.ts")
  const { setProjectRole } = await import("../../src/access.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { WHAT } = await import("../../src/asked.ts")
  // The pre-registry checkout has zero classified moves. Let coverage report
  // those omissions, while surfacing any import error in an existing registry.
  const { entries, exclusions } = existsSync(new URL("../../src/capabilities/actions.ts", import.meta.url))
    ? await import("../../src/capabilities/actions.ts")
    : { entries: [], exclusions: [] }
  const { view } = await import("../../src/shared.ts")
  const find = (id: string) => {
    const item = entries.find(e => e.id === id)
    assert.ok(item, id)
    return item
  }
  const coverage = (items: Entry[]) => {
    const moves = items.flatMap(e => e.sources.flatMap(s => s.kind === "move" ? [s.what] : []))
    assert.deepEqual(moves.sort(), [...WHAT].sort())
    assert.deepEqual(moves, Object.keys(MOVES).sort())
  }
  coverage(entries)
  for (const what of WHAT) {
    const item = find("move." + what)
    assert.equal(item.audience, MOVES[what])
    assert.throws(() => coverage(entries.filter(e => e !== item)))
  }
  const sources = [...entries.flatMap(e => e.sources), ...exclusions.map(e => e.source)]
  for (const name of ["quest", "answer", "say", "brainstorm", "older", "search", "typing", "feast", "news", "note.retry", "leader", "tavern"])
    assert.equal(sources.filter(s => s.kind === "order" && s.name === name && !s.field).length, 1, name)
  assert.ok(exclusions.every(e => e.reason.trim()))
  assert.ok(entries.every(e => !e.policyEligible && !("execute" in e.adapter)))

  function account(id: string, owner = false): Me {
    save("user", { id, name: id, role: owner ? "owner" : "guest", email: id + "@example.invalid", at: 1 })
    return { id, owner, session: id }
  }
  const owner = account("global", true), scoped = account("scoped"), requester = account("requester"), member = account("member"), outsider = account("outsider")
  const p = save("project", {
    id: "example", name: "Example", url: "https://example.invalid/p", branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
    members: [requester.id, member.id, scoped.id],
  })
  setProjectRole(owner, p.id, scoped.id, "owner", 0)
  const initial: Quest = { id: "wish", n: 1, project: p.id, title: "PRIVATE_TITLE", goal: "PRIVATE_GOAL", by: requester.id, state: "posted", at: 1, round: 1 }
  const update = (patch: Partial<Quest>) => save("quest", { ...initial, ...patch })
  const context = (me = owner): Context => ({
    me, project: p, quest: view(me, "quest", get("quest", initial.id)!), audience: "private", now: 10, snapshot: {},
  })
  function inspect(id: string, me = owner) { return find(id).adapter.inspect(context(me)).effective }
  function simulate(id: string, c = context(), value: unknown = true) {
    return find(id).adapter.simulate(c, { id, value })
  }
  const snapshot = () => JSON.stringify([all("quest"), all("message"), all("user"), all("project"), all("task")])
  function unchanged(check: () => void) {
    const before = snapshot(), writes: string[] = []
    const off = listen(() => writes.push("write"))
    try { check() } finally { off() }
    assert.deepEqual(writes, [])
    assert.equal(snapshot(), before)
  }

  update({})
  unchanged(() => {
    assert.equal(inspect("move.go"), "unavailable")
    assert.equal(inspect("control.quest.reject"), "review in Ichor")
    assert.equal(inspect("control.quest.reject", requester), undefined)
    assert.equal(simulate("move.pause", context(member)).after.current, "paused")
    assert.ok(simulate("move.pause", context(outsider)).conflicts.length)
    assert.ok(simulate("move.pause", { ...context(), me: { ...member, owner: true } }).conflicts.length)
    assert.ok(simulate("move.pause", { ...context(), me: { ...owner, trying: true } }).conflicts.length)
    assert.ok(simulate("move.pause", { ...context(), audience: "shared" }).conflicts.length)
    assert.ok(simulate("move.pause", context(), { what: "push" }).conflicts.length)
    assert.equal(find("move.pause").adapter.inspect(context(), "another").current, undefined)
    const plan = { ...context(), snapshot: { planFirst: true } }
    for (const e of entries) {
      const result = simulate(e.id, plan)
      assert.equal(result.eligible, false, e.id)
      assert.ok(result.conflicts.length, e.id)
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/)
    }
    for (const verb of ["send", "start", "retry", "list", "get"]) assert.ok(simulate("order.brainstorm." + verb).conflicts.length)
  })
  const plans = privateTable<Record<string, unknown>>("planning")
  const draft = { id: "draft", by: requester.id, ownerContext: false, version: 1, updated: 2, projects: [p.id],
    turns: [{ text: "PRIVATE_WISH", reply: { phase: "review", briefs: [{}], proof: "PRIVATE_PROOF" } }] }
  plans.set(draft.id, draft)
  const start = find("order.brainstorm.start").adapter
  unchanged(() => {
    assert.equal(start.inspect(context(requester), draft.id).effective, "review in Ichor")
    assert.equal(start.inspect(context(owner), draft.id).current, undefined)
    assert.equal(start.inspect({ ...context(requester), audience: "shared" }, draft.id).current, undefined)
    assert.equal(start.validate(context(requester), { id: "order.brainstorm.start", target: draft.id, value: true }).ok, false)
    assert.deepEqual(plans.get(draft.id), draft)
  })
  save("message", { id: "failed", from: "you", by: owner.id, at: 1, text: "PRIVATE_NOTE", project: p.id, note: "open", state: "failed" })
  const retry = find("order.note.retry").adapter
  assert.equal(retry.inspect(context(), "failed").effective, "review in Ichor")
  assert.equal(retry.inspect(context(requester), "failed").current, undefined)
  save("project", { ...p, reading: ["failed"] })
  assert.equal(retry.inspect(context(), "failed").effective, "unavailable")
  save("project", p)
  update({ state: "asking" })
  const reviewed = context()
  unchanged(() => {
    assert.equal(inspect("move.go", member), undefined)
    assert.equal(inspect("move.go", requester), "review in Ichor")
    assert.equal(inspect("move.stop", requester), "review in Ichor")
    assert.equal(inspect("move.stop", scoped), undefined)
    assert.equal(inspect("move.change", member), "review in Ichor")
    assert.ok(simulate("move.go").conflicts.length)
  })
  update({ state: "asking", round: 2 })
  assert.equal(find("move.go").adapter.inspect(reviewed).freshness, "stale")
  update({ state: "working", questions: [{ id: "request", n: 1, who: "leader", thread: "thread", server: "local",
    at: 2, parts: [{ text: "PRIVATE_QUESTION", choices: [] }], about: "keys", kind: "approval", state: "open" }] })
  assert.equal(inspect("order.answer", scoped), "review in Ichor")
  assert.equal(inspect("order.answer", requester), undefined)
  update({ state: "paused", before: "working" })
  assert.equal(simulate("move.resume").after.current, "working")
  update({ state: "stuck", help: { state: "asked", n: 1, total: 1, reasons: [], question: "PRIVATE_HELP" } })
  assert.equal(inspect("control.quest.help.retry"), "review in Ichor")
  assert.equal(inspect("control.quest.help", scoped), undefined)
  const wake = context()
  update({ state: "stuck", help: { state: "asked", n: 1, total: 1, reasons: [], question: "Changed" } })
  assert.equal(find("control.quest.help").adapter.inspect(wake).effective, "unavailable")
  update({ state: "stopped" })
  assert.equal(inspect("move.again", requester), "preview")
  assert.equal(inspect("move.again", member), undefined)
  if (Object.hasOwn(ORDERS, "quest.retryPreview")) {
    assert.equal(inspect("order.quest.retryPreview", requester), "view")
    assert.equal(inspect("order.quest.retryPreview", member), undefined)
    assert.equal(find("order.quest.retryPreview").adapter.intent.kind, "inspect")
  }
  update({ state: "stopped", undo: { state: "taken", at: 5 } })
  assert.equal(inspect("move.again"), "unavailable")
  assert.equal(inspect("control.quest.back.repair"), "review in Ichor")
  update({ state: "push?", commit: "one" })
  const release = context(scoped)
  assert.equal(inspect("move.push", scoped), "review in Ichor")
  assert.equal(inspect("move.push", requester), undefined)
  assert.ok(simulate("move.push", release).conflicts.length)
  save("project", { ...p, branch: "changed" })
  assert.equal(find("move.push").adapter.inspect(release).freshness, "stale")
  setProjectRole(owner, p.id, scoped.id, "member", get("project", p.id)!.peopleRev!)
  assert.equal(find("move.push").adapter.inspect(release).current, undefined)
  save("project", p)
  update({ state: "delivered", commit: "one" })
  assert.equal(inspect("move.back"), "review in Ichor")
  assert.equal(inspect("move.back", scoped), undefined)
  assert.equal(inspect("move.pause"), "unavailable")
  assert.equal(inspect("order.answer"), "unavailable")
  update({ state: "delivered", commit: "one", undo: { state: "asks", at: 8,
    found: { main: "one", can: "yes", newer: [], data: "no", payments: "no" } } })
  const takeBack = context()
  assert.equal(inspect("control.quest.back.confirm"), "review in Ichor")
  assert.ok(simulate("control.quest.back.confirm").conflicts.length)
  update({ state: "delivered", commit: "one", undo: { state: "taking", at: 9 } })
  assert.equal(find("control.quest.back.confirm").adapter.inspect(takeBack).freshness, "stale")
  const live = context()
  save("project", { ...p, archived: 10 })
  unchanged(() => {
    for (const what of WHAT) assert.equal(find("move." + what).adapter.inspect(live).current, undefined)
  })
  console.log("Quest actions checked against MOVES, WHAT, live rights, review versions, recovery, Plan first and archive boundaries.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
