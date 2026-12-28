import assert from "node:assert/strict"
import { isDeepStrictEqual } from "node:util"
import type { Writer } from "../src/admin/contracts.ts"
import type { Entry, Context, Change } from "../src/capabilities/types.ts"
import type { Tier } from "../src/types.ts"
import type { AdminFixture, AdminCase } from "./admin-fixture.ts"

// Read the selected business field directly. Receipt, revision and audit-log
// changes cannot satisfy this check. Setup writes happen outside apply.
function persisted(f: AdminFixture, c: Context, x: Change) {
  const { id, target, value } = x
  const p = f.read("project", c.project!.id)
  const tier = id.split(".").at(-1) as Tier
  if (id.includes(".allowed.")) return p.allowed?.[tier]
  if (id.startsWith("order.quest.model.")) return f.read("quest", c.quest?.id ?? target!).own?.[tier]
  if (id.startsWith("move.")) {
    const q = f.read("quest", c.quest?.id ?? target!)
    switch (id) {
      case "move.first": return c.me.owner ? q.first : q.projectFirst
      case "move.anyway": return q.anyway
      case "move.model": return q.instead
      case "move.later": return q.laterQuest
      default: return q.state
    }
  }
  switch (id) {
    case "setting.god.models.fallback": return p.fallback
    case "setting.god.models.sets": return [p.models, p.allowed]
    case "setting.god.models.voiceDelivery": return p.voiceDelivery ?? {}
    case "setting.god.general.name": return p.name
    case "setting.god.general.url": return p.url
    case "setting.god.general.branch": return p.branch
    case "setting.god.live.site": return p.live
    case "order.model.star": return f.read("settings", "main").stars ?? []
    case "setting.god.servers.rule": return p.rule
    case "setting.god.servers.servers": return p.servers
    case "setting.ichor.servers.use": return f.read("server", target!).on
    case "order.server.quiet": return f.read("server", target!).quietThreads
    case "order.inbox.priority": return f.read("user", c.me.id).inboxPriority?.[p.id] ?? 0
    case "setting.god.routines.night": return p.care
    case "order.habit":
    case "order.schedule":
    case "order.todo": {
      assert.ok(value && typeof value === "object" && "id" in value && typeof value.id === "string")
      if (id === "order.todo") return f.read("todo", value.id).when
      const saved = f.get(id === "order.habit" ? "habit" : "schedule", value.id)
      return saved && structuredClone([saved.on, saved.when, saved.tz, saved.model])
    }
    default:
      assert.ok(id.startsWith("setting.god.models."))
      return p.models[tier]
  }
}

export async function exercise(f: AdminFixture, entry: Entry, writer: Writer, test: AdminCase) {
  const changes: Array<{ before: unknown; after: unknown }> = []
  let readbacks = 0
  const original = writer.apply
  const device = entry.adapter.intent.kind === "device"
  // Observe the production method, including cases invoking the executor directly.
  writer.apply = async function(c, x, guard) {
    if (x.id !== entry.id || device) return original.call(this, c, x, guard)
    const before = persisted(f, c, x)
    await original.call(this, c, x, guard)
    const after = persisted(f, c, x)
    if (!isDeepStrictEqual(before, after)) changes.push({ before, after })
  }
  const verify = writer.verify
  writer.verify = function(before, after, x) {
    const ok = verify.call(this, before, after, x)
    if (x.id === entry.id && ok && before.revision !== after.revision) {
      readbacks++
      // The device cases also assert the independent browser storage or
      // subscription value and the number of actual saves.
      if (device && !isDeepStrictEqual(before.value, after.value))
        changes.push({ before: before.value, after: after.value })
    }
    return ok
  }
  try {
    await test.run(f)
    assert.ok(changes.length, "No observed mutation for " + entry.id)
    assert.ok(readbacks, "No verified readback for " + entry.id)
    if (!device) {
      const { listAdmin } = await import("../src/admin/journal.ts")
      const { resolveAdmin } = await import("../src/admin/binding.ts")
      const records = listAdmin(resolveAdmin(f.human))
      const verified = records.filter(r => r.items.some(item => item.id === entry.id &&
        (item.phase === "verified" || item.phase === "reversed")))
      assert.ok(verified.length, "Missing verified executor receipt for " + entry.id)
      if (entry.reversibility === "undo") {
        assert.ok(verified.some(r => r.undoOf && verified.some(original => original.operationId === r.undoOf)),
          "Missing linked Undo for " + entry.id)
      }
    }
    if (entry.reversibility === "undo") {
      assert.ok(readbacks >= 2, "Missing inverse verification for " + entry.id)
      assert.ok(changes.some((change, i) => changes.slice(i + 1).some(next =>
        isDeepStrictEqual(change.after, next.before) && isDeepStrictEqual(change.before, next.after))),
      "No observed restoration for " + entry.id)
    }
  } finally {
    writer.apply = original
    writer.verify = verify
  }
}
