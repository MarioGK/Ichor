import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import type { AdminCase } from "../admin-fixture.ts"
import type { Entry } from "../../src/capabilities/types.ts"

if (!existsSync("src/admin/writers.ts")) throw Error("Missing administration writer setting.god.models.fallback")
const selected = process.argv[2] ?? "all"
assert.ok(["all", "workspace", "work", "fleet", "device"].includes(selected), "Unknown writer domain")
const only = process.argv[3]
const { adminFixture } = await import("../admin-fixture.ts")
const f = await adminFixture(only)
const { registry, exclusions, sourceKey } = await import("../../src/capabilities/registry.ts")
const { writers, buildWriters } = await import("../../src/admin/writers.ts")
const { obligations, excludedSources } = await import("../admin-inventory.ts")

function domain(entry: Entry) {
  const intent = entry.adapter.intent.kind
  return intent === "move" ? "work" : intent === "personal" ? "fleet" : intent
}

async function cases(group: string): Promise<AdminCase[]> {
  switch (group) {
    case "workspace": return [...(await import("../admin-workspace-cases.ts")).workspaceCases]
    case "work": {
      const { actionCases, workCases } = await import("../admin-work-cases.ts")
      return [...actionCases, ...workCases]
    }
    case "fleet": {
      const { fleetCases, personalCases } = await import("../admin-fleet-cases.ts")
      return [...fleetCases, ...personalCases]
    }
    case "device": return [...(await import("../admin-device-cases.ts")).deviceCases]
    default: throw Error("Unknown case group " + group)
  }
}

function disposition(e: Entry) {
  const next = "Open " + e.title + " at " + e.link
  if (e.risk === "read") return { kind: "inspect", reason: e.description, next }
  if (e.risk === "protected") return {
    kind: e.adapter.intent.kind === "fleet" ? "protected rental preview" : "protected-ui",
    reason: [e.description, ...e.consequences].join(" "), next,
  }
  if (e.adapter.intent.kind === "device") return { kind: "device",
    reason: e.title + " requires an acknowledgement and independent readback from the originating browser.",
    next: next + " on that device" }
  return { kind: "write", reason: e.consequences.join(" "), next }
}

async function inventory() {
  const { discover, audit } = await import("../capability-audit.ts")
  const { required } = await discover()
  audit(required, registry, exclusions)
  const rows = registry.map(e => [e.id, e.risk, e.adapter.intent.kind, e.reversibility,
    ...e.sources.map(sourceKey).sort()].join(" "))
  assert.deepEqual(rows.sort(), obligations.trim().split("\n").sort(), "Review changed execution obligations")
  assert.deepEqual(exclusions.map(e => sourceKey(e.source) + " " + e.kind).sort(),
    excludedSources.trim().split("\n").sort(), "Review changed exclusions")
  const counts = new Map<string, number>()
  const report = (id: string, kind: string, reason: string, next: string) => {
    assert.ok(reason.trim() && next.trim(), id)
    counts.set(kind, (counts.get(kind) ?? 0) + 1)
    if (process.env.ADMIN_DISPOSITIONS === "1") console.log(id, kind, reason, next)
  }
  for (const e of registry) {
    const { kind, reason, next } = disposition(e)
    report(e.id, kind, reason, next)
    assert.equal(writers.has(e.id), kind === "write" || kind === "device", e.id)
    if (e.adapter.intent.kind === "move") assert.equal(e.id, "move." + e.adapter.intent.what)
  }
  for (const e of exclusions) {
    const id = sourceKey(e.source)
    assert.ok(!writers.has(id), id)
    report(id, e.kind, e.reason, e.kind === "internal" ? "Use the owning Ichor workflow." :
      "Review the original control in the control index under excluded-" + id.replace(":", "--field--"))
  }
  console.log("Execution inventory", registry.length, "entries", exclusions.length, "exclusions", Object.fromEntries(counts))

  const id = "setting.god.models.fallback"
  const all = [...new Set(writers.values())]
  const missing = all.map(w => ({ ...w, ids: w.ids.filter(key => key !== id) })).filter(w => w.ids.length)
  assert.throws(() => buildWriters(registry, [missing]), /Missing writer setting\.god\.models\.fallback/)
  console.log("Rejected missing writer", id)
  const writer = writers.get(id)!
  const { exercise } = await import("../admin-effects.ts")
  const entry = registry.find(e => e.id === id)!
  for (const response of [undefined, "unsupported"]) {
    // Even a case which ignores the handler outcome must fail on unchanged data.
    const substitute = { ...writer, async apply() { if (response) throw Error(response) } }
    const ignored: AdminCase = { id, async run(fixture) {
      const current = fixture.context
      const w: typeof writer = substitute
      await w.apply(current(), { id, value: "ask" }, { operation: crypto.randomUUID(), recheck: current })
        .catch(() => undefined)
    } }
    await assert.rejects(exercise(f, entry, substitute, ignored), /No observed mutation/)
    console.log("Rejected", response ?? "no-op", id)
  }
  // Make the executor issue real receipts for a lying writer. Neither the
  // document revision nor a change to a neighboring field is the requested edit.
  const initial = f.get("project", f.project.id)! // Preserve the bound run and reading identities.
  const { apply, verify } = writer
  try {
    for (const fault of ["revision-only", "wrong-field"]) {
      writer.apply = async () => {
        f.save("project", { ...initial, branch: fault === "wrong-field" ? "unrelated" : initial.branch })
      }
      writer.verify = () => true
      const misleading: AdminCase = { id, async run(fixture) {
        const receipt = await fixture.execute({ id, value: "ask" })
        assert.equal(receipt.items[0]?.status, "verified")
        assert.equal(fixture.read("project", initial.id).fallback, initial.fallback)
      } }
      await assert.rejects(exercise(f, entry, writer, misleading), /No observed mutation/)
      console.log("Rejected verified receipt for", fault, id)
    }
  } finally {
    writer.apply = apply
    writer.verify = verify
    f.save("project", initial)
  }
  const deviceId = "setting.ichor.look.sound"
  const device = registry.find(e => e.id === deviceId)!
  const fake = { ...writers.get(deviceId)!, verify: () => true }
  const verifyOnly: AdminCase = { id: deviceId, async run() {
    const observed = { value: true, revision: "old", evidence: [] }
    const w: typeof writer = fake
    w.verify(observed, { ...observed, value: false, revision: "new" }, { id: deviceId, value: false })
  } }
  await assert.rejects(exercise(f, device, fake, verifyOnly), /No observed mutation/)
  console.log("Rejected verify-only device readback", deviceId)
  assert.throws(() => buildWriters(registry, [all, [writer]]), /Duplicate writer/)
  assert.throws(() => buildWriters(registry, [[{ ...writer, ids: ["order.unknown"] }]]), /Unknown writer/)
  for (const key of ["setting.ichor.rent.on", "control.quota", "move.push"]) {
    assert.throws(() => buildWriters(registry, [[{ ...writer, ids: [key] }]]), /Forbidden writer/)
    assert.equal((await f.preview({ id: key, value: true })).status, "blocked", key)
  }
  const account = registry.find(e => e.id === "setting.ichor.you.account")!
  assert.equal(account.adapter.inspect(f.context()).current, "Owner")
  assert.equal(f.read("settings", "main").rent.on, false)
  const { scheduleRequested } = await import("../../src/god/schedule-request.ts")
  const { todoScope } = await import("../../src/god/todo-review.ts")
  const note = { ...f.note, text: "Pause the memory schedule" }
  assert.ok(scheduleRequested([note], { name: "memory", on: false }))
  assert.ok(!scheduleRequested([note], { name: "memory", on: true }))
  assert.equal(todoScope(f.project, [note]), "private")
  assert.equal(todoScope(f.project, [{ ...note, by: f.member.id }]), "none")
}

try {
  if (!only) await inventory()
  const failures: string[] = []
  const groups = selected === "all" ? ["workspace", "work", "fleet", "device"] : [selected]
  for (const group of groups) {
    const tests = await cases(group)
    const entries = registry.filter(e => writers.has(e.id) && domain(e) === group)
    assert.deepEqual(tests.map(t => t.id).sort(), entries.map(e => e.id).sort(), "Missing or duplicate " + group + " case")
    if (only) {
      const entry = entries.find(e => e.id === only)
      assert.ok(entry, only)
      const { exercise } = await import("../admin-effects.ts")
      await exercise(f, entry, writers.get(only)!, tests.find(t => t.id === only)!)
    } else {
      let passed = 0
      for (const entry of entries) {
        // A separate store and module cache per control prevent setup, manual
        // edits and accepted turns from leaking between cases.
        const child = Bun.spawnSync([process.execPath, import.meta.path, group, entry.id],
          { stdout: "inherit", stderr: "inherit" })
        if (child.exitCode === 0) passed++
        else {
          failures.push(entry.id)
          console.error("Failed mutation case", entry.id, child.exitCode)
        }
      }
      console.log(group, passed, "of", entries.length, "observed mutations")
    }
  }
  assert.deepEqual(failures, [], "Unproven administration writers")
} finally {
  f.close()
}
