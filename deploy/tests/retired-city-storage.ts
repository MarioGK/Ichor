import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Quest } from "../../src/types.ts"
import { leaders, NOW, project } from "../made-up.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-retired-storage-"))
process.env.ICHOR_HOME = process.env.HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { db, get, save, saveQuiet } = await import("../../src/store.ts")
  assert.equal(db, undefined)
  const me = { id: "reader", owner: false, session: "local" }
  const p = save("project", { ...project, members: [me.id] })
  const q: Quest = { id: "fresh", n: 1, project: p.id, title: "Search", goal: "", at: NOW, round: 1, state: "posted" }
  const fresh = save("quest", q)
  assert.ok(!("city" in fresh), "Fresh quests must have no city assignment")
  for (const state of ["stuck", "stopped"] as const) {
    const ended = save("quest", { ...q, state })
    assert.ok(ended.outcomeId)
    assert.ok(!("city" in ended || "cityIdleAt" in ended))
    assert.equal(save("quest", { ...q, state }).outcomeId, ended.outcomeId)
    assert.equal(save("quest", { ...ended, state: "working" }).outcomeId, undefined)
    assert.notEqual(save("quest", { ...q, state }).outcomeId, ended.outcomeId)
  }

  // Seed old documents without invoking the quest transition logic.
  const city = { key: "search", name: "Search", at: NOW, founder: "former" }
  const places = { search: { slot: 3, founder: city.founder } }
  const legacy = { ...q, id: "past", n: 2, city, cityIdleAt: NOW }
  const previous = { ...p, places }
  saveQuiet("quest", legacy)
  saveQuiet("project", previous)
  const updated = save("quest", { ...get("quest", legacy.id)!, state: "stopped", title: "Updated" })
  assert.ok(updated.outcomeId)
  assert.deepEqual(updated, { ...legacy, state: "stopped", title: "Updated", outcomeId: updated.outcomeId })
  const renamed = save("project", { ...get("project", p.id)!, name: "Renamed" })
  assert.deepEqual(renamed, { ...previous, name: "Renamed" })

  const { ORDERS } = await import("../../src/rights.ts")
  const { allOrders } = await import("../../src/orders.ts")
  const orders = await allOrders()
  assert.ok(!Object.hasOwn(ORDERS, "places") && !Object.hasOwn(orders, "places"))
  const { allow } = await import("../../src/allow.ts")
  const { member, seen } = await import("../../src/member.ts")
  assert.throws(() => allow(me, "project", { id: p.id, places }), /Only the owner/)
  const leader = save("leader", leaders[0]!)
  const edit = { id: leader.id, field: "Search" }
  allow(me, "leader", edit)
  await orders.leader(edit, me)
  assert.equal(get("leader", leader.id)?.field, edit.field)
  assert.equal(get("project", p.id), renamed)
  const view = seen(me)
  const visible = member(view, "quest", updated)
  assert.ok(visible && visible.id === updated.id && !("city" in visible || "cityIdleAt" in visible))
  const workspace = member(view, "project", renamed)
  assert.ok(workspace && workspace.id === p.id && !("places" in workspace))
  assert.equal(member(seen({ id: "outside" }), "quest", updated), undefined)

  const { ensureDefaults, setSchedule } = await import("../../src/schedules.ts")
  ensureDefaults(NOW)
  const skipped = { at: NOW, why: "Busy" }
  save("schedule", { ...get("schedule", "memory")!, on: true,
    places: { [p.id]: { waits: { since: NOW, why: "Busy" }, skipped } } })
  assert.deepEqual(setSchedule({ id: "memory", on: false }).places, { [p.id]: { skipped } })
  assert.equal(ORDERS.schedule.who, "owner")

  const { serviceWorkerSource } = await import("../../src/recovery-style.ts")
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8")
  for (const source of [read("../../src/main.ts"), read("../fake-live.ts"), serviceWorkerSource()]) {
    assert.doesNotMatch(source, /\/(realm|party|companions|weather)-v1\.(png|webp)/)
  }
  console.log("Fresh and historical writes, outcomes, Leader edits, permissions, schedules and asset registrations passed")
} finally {
  rmSync(home, { recursive: true, force: true })
}
