import assert from "node:assert/strict"
import { isDeepStrictEqual } from "node:util"
import Ajv from "ajv"
import type { AdminRecord } from "../src/admin/journal.ts"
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
      case "move.model": return q.instead?.party // The case starts with a Party model wait.
      case "move.later": return q.laterQuest
      default: return q.state
    }
  }
  switch (id) {
    case "setting.god.models.fallback": return p.fallback
    case "setting.god.models.sets": return [p.models, p.allowed]
    case "setting.god.models.voiceDelivery": {
      assert.ok(value && typeof value === "object" && "model" in value && typeof value.model === "string")
      return p.voiceDelivery?.[value.model]
    }
    case "setting.god.general.name": return p.name
    case "setting.god.general.url": return p.url
    case "setting.god.general.repos": return p.repos ?? []
    case "setting.god.general.branch": return p.branch
    case "setting.god.live.site": return p.live
    case "order.model.star": return f.read("settings", "main").stars ?? []
    case "setting.ichor.voice.words": return f.read("settings", "main").words ?? []
    case "setting.god.servers.rule": return p.rule
    case "setting.god.servers.servers": return p.servers
    case "setting.ichor.servers.use": return f.read("server", target!).on
    case "order.server.quiet": return f.read("server", target!).quietThreads
    case "order.inbox.priority": return f.read("user", c.me.id).inboxPriority?.[p.id] ?? 0
    case "setting.god.routines.night": return p.care
    case "order.habit":
    case "order.schedule": {
      assert.ok(value && typeof value === "object" && "id" in value && typeof value.id === "string")
      const saved = f.get(id === "order.habit" ? "habit" : "schedule", value.id)
      return saved && structuredClone(Object.fromEntries(
        (["on", "when", "tz", "model"] as const).filter(k => Object.hasOwn(value, k)).map(k => [k, saved[k]])))
    }
    default:
      assert.ok(id.startsWith("setting.god.models."))
      return p.models[tier]
  }
}

export async function exercise(f: AdminFixture, entry: Entry, writer: Writer, test: AdminCase) {
  const { catalogFor } = await import("../src/admin/mcp-catalog.ts")
  const { listAdmin } = await import("../src/admin/journal.ts")
  const { resolveAdmin } = await import("../src/admin/binding.ts")
  const device = entry.adapter.intent.kind === "device"
  type Schema = ReturnType<typeof catalogFor>[number]["change"]
  const changes = new Map<string, { before: unknown; after: unknown; x: Change; schema: Schema }>()
  const readbacks = new Set<Change>()
  let storage: (() => unknown) | undefined
  let records: AdminRecord[] = []
  const original = writer.apply, verify = writer.verify
  writer.apply = async function(c, x, guard) {
    if (x.id !== entry.id) return original.call(this, c, x, guard)
    const read = () => device ? storage?.() : persisted(f, c, x)
    const before = read()
    // Capture discovery while the target and originating session are still valid.
    const schema = catalogFor(c).find(row => row.id === x.id)?.change
    await original.call(this, c, x, guard)
    const after = read()
    if (!isDeepStrictEqual(before, after)) changes.set(guard.operation, { before, after, x, schema })
  }
  writer.verify = function(before, after, x) {
    const ok = verify.call(this, before, after, x)
    if (x.id === entry.id && ok && before.revision !== after.revision) readbacks.add(x)
    return ok
  }
  try {
    await test.run(f, (read, journal) => { storage = read; records = journal })
    assert.ok(changes.size, "No observed mutation for " + entry.id)
    if (!device) records = listAdmin(resolveAdmin(f.human))
    const verified = records.flatMap(record => {
      const change = changes.get(record.operationId)
      const item = record.items.find(i => i.id === entry.id && i.result?.phase === "verified")
      if (!item) return []
      assert.ok(change, "No observed mutation for " + entry.id + " in " + record.operationId)
      assert.ok(readbacks.has(change.x), "Missing readback for " + entry.id + " in " + record.operationId)
      return [{ ...change, record, item }]
    })
    const forward = verified.filter(v => !v.record.undoOf)
    assert.ok(forward.length, "Missing verified mutation and executor receipt for " + entry.id)
    const ajv = new Ajv()
    for (const { schema, x, after } of forward) {
      assert.ok(schema && typeof schema === "object", "Missing change schema for " + entry.id)
      const accepts = ajv.compile(schema)
      assert.ok(accepts(x), entry.id + " " + ajv.errorsText(accepts.errors))
      assert.equal(accepts({ ...x, value: { unexpected: true } }), false, entry.id)
      if (device) assert.deepEqual(after, x.value)
    }
    if (entry.reversibility === "undo" || forward.some(v => v.item.inverse !== undefined)) {
      assert.ok(forward.some(change => verified.some(next =>
        next.record.undoOf === change.record.operationId && change.item.reversedBy === next.record.operationId &&
        isDeepStrictEqual(change.after, next.before) && isDeepStrictEqual(change.before, next.after))),
      "No observed linked restoration for " + entry.id)
    }
  } finally {
    writer.apply = original
    writer.verify = verify
  }
}
