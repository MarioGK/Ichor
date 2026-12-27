import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Kept } from "../../src/engine/kept.ts"
import { BALANCED } from "../../src/model-sets.ts"

const home = mkdtempSync("/tmp/ichor-decision-recovery-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { get, save, all } = await import("../../src/store.ts")
  const { orders } = await import("../../src/orders/quest.ts")
  const { act } = await import("../../src/quests.ts")
  const { deleteQuest } = await import("../../src/engine/delete.ts")
  const { deletedQuests } = await import("../../src/deleted-quests.ts")
  const p = save("project", { id: "roads", name: "Roads", url: "https://example.invalid/roads", branch: "main",
    push: "ask", rule: "any", servers: [], models: BALANCED })
  const owner = { id: "owner", session: "session", owner: true }
  save("user", { id: owner.id, name: "Mira", role: "owner", email: "mira@example.invalid", at: 1 })
  const quest = (n: number, patch: Partial<Kept> = {}) => save("quest", {
    id: "road-" + n, n, project: p.id, title: "Route " + n, goal: "Map route " + n,
    at: Date.now(), round: 1, state: "stuck", ...patch,
  } as Kept) as Kept
  const current = (q: Kept) => get("quest", q.id) as Kept
  const decide = (q: Kept, what: string, text?: string) => orders.quest({ id: q.id, what, text }, owner)
  const decisions = (q: { id: string }) => get("quest", q.id)!.events?.filter(e => e.decision) ?? []
  const one = (q: Kept, action: string, event: string) => {
    const entries = decisions(q)
    assert.deepEqual(entries.map(e => [e.what, e.decision?.action]), [[event, action]])
    assert.ok(entries[0]!.at >= q.at)
    assert.ok(entries[0]!.decision!.actor)
    return entries[0]!.decision!.actor
  }

  const retry = quest(1)
  decide(retry, "again")
  const actor = one(retry, "again", "resumed")
  const automatic = quest(2)
  act(automatic, "again")
  assert.ok(current(automatic).events?.some(e => e.what === "resumed"))
  assert.deepEqual(decisions(automatic), [])
  const pending = quest(3, { workerStart: { server: "one", model: "codex/test", title: "Pending", key: "plan",
    token: "leader", branch: "ichor/q3-plan-1", base: "origin/ichor/q3", had: 0 } })
  decide(pending, "again")
  assert.equal(current(pending).state, "planning")
  one(pending, "again", "resumed")
  const pushed = quest(4, { pushed: 1, commit: "a".repeat(40) })
  decide(pushed, "again")
  assert.equal(current(pushed).state, "delivered")
  one(pushed, "again", "decision")

  const voice = quest(5, { voiceHold: { state: "working" } })
  decide(voice, "again")
  assert.equal(current(voice).state, "working")
  one(voice, "again", "resumed")
  const held = quest(6, { voiceHold: { state: "planning", unknown: "pending" } })
  decide(held, "again")
  assert.equal(current(held).state, "stuck")
  assert.deepEqual(decisions(held), [])
  const stale = quest(7, { voiceHold: { state: "planning", check: { fingerprints: [],
    run: { server: "missing", model: "codex/test", thread: "one", started: 1, link: "" } } } })
  decide(stale, "again")
  save("quest", { ...stale, state: "stopped" })
  await Bun.sleep(0)
  assert.equal(current(stale).state, "stopped")
  assert.deepEqual(decisions(stale), [])

  const from = quest(8, { state: "posted" }), into = quest(9, { state: "posted" })
  decide(from, "join", String(into.n))
  assert.equal(current(from).joined, into.n)
  assert.deepEqual(one(from, "join", "decision"), actor)
  assert.deepEqual(decisions(into), [])
  assert.equal(deleteQuest(p.id, from.id, owner.id).ok, true)
  assert.equal(get("quest", from.id), undefined)
  assert.deepEqual(deletedQuests().get(from.id), { project: p.id, n: from.n })
  assert.deepEqual(decisions(into), [])

  const rollback = quest(10, { state: "delivered", commit: "b".repeat(40) })
  decide(rollback, "back", "yes")
  assert.deepEqual(decisions(rollback), [])
  save("quest", { ...rollback, undo: { state: "asks", at: 1,
    found: { main: rollback.commit!, can: "yes", newer: [], payments: "no", data: "no" } } })
  decide(rollback, "back", "yes")
  assert.equal(current(rollback).undo?.state, "taking")
  assert.deepEqual(one(rollback, "back", "decision"), actor)

  const later = quest(11, { state: "delivered", findings: [
    { n: 1, text: "Show alternate roads", weight: "later", rounds: [1], open: true },
  ] })
  decide(later, "later")
  assert.deepEqual(one(later, "later", "decision"), actor)
  const child = all("quest").find(q => q.n === current(later).laterQuest)
  assert.ok(child)
  assert.deepEqual(decisions(child), [])
  console.log("Manual retries, joins, rollback and deferred work each kept one decision on the source quest.")
  console.log("Automatic, failed and stale retries, secondary actions and deletion left no extra attribution.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
