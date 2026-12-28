import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import Ajv from "ajv"
import { MAX_EXTRA_REPOS } from "../../src/repos.ts"
import { adminFixture } from "../admin-fixture.ts"
import { obligations } from "../admin-inventory.ts"

assert.ok(existsSync(new URL("../../src/admin/mcp-catalog.ts", import.meta.url)),
  "God needs a permission-filtered MCP catalog to discover eligible changes by stable ID.")
const f = await adminFixture("move.pause")
try {
  const { catalogFor, describeControl, searchControls } = await import("../../src/admin/mcp-catalog.ts")
  const { writers } = await import("../../src/admin/writers.ts")
  const { registry } = await import("../../src/capabilities/registry.ts")
  const { context } = await import("../../src/capabilities/access.ts")
  const { workspaceCases } = await import("../admin-workspace-cases.ts")
  const { actionCases, workCases } = await import("../admin-work-cases.ts")
  const { fleetCases, personalCases } = await import("../admin-fleet-cases.ts")
  const { deviceCases } = await import("../admin-device-cases.ts")
  const cases = [...workspaceCases, ...actionCases, ...workCases, ...fleetCases, ...personalCases, ...deviceCases]
  assert.deepEqual(cases.map(x => x.id).sort(), [...writers.keys()].sort())
  assert.deepEqual(registry.map(e => [e.id, e.risk, e.adapter.intent.kind].join(" ")).sort(),
    obligations.trim().split("\n").map(line => line.split(" ").slice(0, 3).join(" ")).sort())

  const owner = f.context()
  const member = context(f.member, { project: f.sharedProject.id, audience: "private" })
  const shared = context(f.owner, { project: f.sharedProject.id, audience: "shared" })
  const covered = new Set<string>()
  for (const c of [owner, member, shared]) {
    const rows = catalogFor(c)
    assert.deepEqual(rows.map(r => r.id), registry.filter(e => f.authorized(c, e, undefined, "read")).map(e => e.id))
    assert.ok(!JSON.stringify(rows).includes(f.canary))
    for (const row of rows) {
      const { id } = row
      const entry = registry.find(e => e.id === id)!
      const target = entry.scope === "server" ? "worker" : undefined
      const info = describeControl(c, id, target)
      assert.ok(info, id)
      assert.equal(info.intent, entry.adapter.intent.kind, id)
      assert.equal(info.standingPolicy, "unsupported")
      assert.equal(info.link, f.explain(c, id, target)?.link)
      assert.ok(!JSON.stringify(info).includes(f.canary), id)
      if (row.risk === "protected") {
        assert.equal(info.mode, "human", id)
        assert.ok(info.restriction?.includes(info.title) && info.link, id)
        for (const field of ["current", "effective", "change", "evidence"]) assert.ok(!(field in info), id)
      }
      if (row.mode !== "one-off") {
        assert.ok(!row.change && !info.canChange, id)
        continue
      }
      assert.notEqual(c, shared)
      assert.ok(writers.get(id)?.ids.includes(id), id)
      assert.equal(searchControls(c, id)[0]?.id, id)
      assert.ok(row.change && info.change, id)
      assert.deepEqual(info.change.properties.id, { const: id })
      assert.ok(info.change.properties.value, id)
      assert.equal(info.change.required.includes("target"), ["quest", "server"].includes(entry.scope), id)
      if (entry.adapter.intent.kind === "move") assert.equal(id, "move." + entry.adapter.intent.what)
      covered.add(id)
    }
  }
  assert.deepEqual([...covered].sort(), [...writers.keys()].sort())
  console.log("Registry entries", registry.length, "callable writers", covered.size)

  const fallback = "setting.god.models.fallback"
  const repos = "setting.god.general.repos"
  const docs = { id: "docs", name: "docs", url: "https://example.org/docs.git", branch: "main" }
  const baseline = catalogFor(owner)
  const change = baseline.find(r => r.id === repos)?.change
  assert.ok(change)
  assert.deepEqual(describeControl(owner, repos)?.change, change)
  assert.deepEqual(searchControls(owner, repos)[0]?.change, change)
  const accepts = new Ajv().compile(change)
  for (const value of [[], [docs], [{ url: docs.url }], [{ ...docs, live: "https://example.org/health" }],
    [{ url: "git@example.org:docs.git" }], [{ url: "ssh://example.org/docs.git" }]])
    assert.ok(accepts({ id: repos, value }), JSON.stringify(value))
  for (const value of [docs, [{}], [{ ...docs, extra: true }], [{ ...docs, branch: "../bad" }],
    [{ ...docs, url: "https://user@example.org/docs.git" }], [{ ...docs, url: docs.url + "?private" }],
    [{ ...docs, live: "http://example.org" }], [{ ...docs, live: "https://example.org/#private" }],
    Array(MAX_EXTRA_REPOS + 1).fill(docs)])
    assert.equal(accepts({ id: repos, value }), false, JSON.stringify(value))

  const { writerHints } = await import("../../src/god/admin-catalog.ts")
  const { openIchorMcp } = await import("../../src/admin/mcp.ts")
  const mute = "Please mute the sounds on this phone"
  const sound = writerHints(owner, mute)
  assert.equal(sound.length, 4)
  const entry = registry.find(e => e.id === fallback)!
  const choices = entry.choices
  const saved = await f.execute({ id: fallback, value: "ask" })
  assert.ok(saved.undo && saved.operationId)
  const changes = [{ id: fallback, value: "auto" }]
  const pending = await f.preview(changes)
  assert.ok(pending.previewId && pending.status === "confirmation", pending.reason)
  const host = await openIchorMcp(f.binding, () => true)
  try {
    // Break just the forward enum. The adapter and writer remain valid and authorized.
    entry.choices = []
    assert.ok(entry.adapter.validate(owner, changes[0]!).ok)
    const rows = catalogFor(owner)
    assert.deepEqual(rows.map(r => [r.id, r.mode]), baseline.map(r => [r.id, r.id === fallback ? "read-only" : r.mode]))
    assert.deepEqual(rows.filter(r => r.id !== fallback), baseline.filter(r => r.id !== fallback))
    assert.ok(!rows.find(r => r.id === fallback)?.change)
    const match = searchControls(owner, fallback)[0]
    assert.ok(match && !("current" in match) && !("effective" in match))
    for (const row of [match, describeControl(owner, fallback)]) {
      assert.ok(row && row.id === fallback && row.mode === "read-only" && !row.canChange)
      assert.ok(!row.change && row.restriction && row.link)
    }
    assert.deepEqual(writerHints(owner, fallback), [])
    assert.deepEqual(writerHints(owner, mute), sound)
    for (const name of ["ichor_preview", "ichor_execute"] as const) {
      const reply = await host.call({ name, arguments: { changes } })
      assert.equal(reply.result?.status, "blocked")
    }
    assert.equal((await f.confirm(pending.previewId)).status, "blocked")
    assert.equal(f.read("project", f.project.id).fallback, "ask")
    // The same value is still a legitimate, independently authorized journal inverse.
    const undo = await f.undo(saved.operationId)
    assert.ok(undo.status === "confirmation" && undo.previewId, undo.reason)
    assert.equal((await f.confirm(undo.previewId)).status, "verified")
    assert.equal(f.read("project", f.project.id).fallback, "auto")
  } finally {
    entry.choices = choices
    await host.close()
  }
  assert.deepEqual(catalogFor(owner), baseline)
  assert.ok(writerHints(owner, fallback)[0]?.startsWith(fallback + "|"))
  console.log("Authorized catalog", baseline.length, "sound hints", sound.length, "isolated missing enum", fallback)

  for (const query of ["Stop switching models when I run out of quota", "Why did it switch?"])
    assert.equal(searchControls(owner, query)[0]?.id, fallback)
  for (const query of ["What would happen if I changed it?", "Undo that"])
    assert.equal(searchControls(owner, query, fallback)[0]?.id, fallback)
  assert.deepEqual(searchControls(shared, "Undo that", "order.todo"), [])
  assert.deepEqual(searchControls(owner, "x".repeat(257)), [])
  assert.equal(describeControl(owner, "move.pause", "q1"), undefined)
  assert.equal(describeControl(member, "order.server.quiet", "worker"), undefined)
  assert.equal(describeControl(shared, "setting.ichor.look.read"), undefined)
  assert.equal(describeControl(owner, "move.push")?.link, "#w/private/quest/local")
  const key = searchControls(owner, "change the rental key")[0]
  assert.equal(key?.link, "#w/private/setup/rent/key")
  assert.match(key?.restriction ?? "", /Keep it out of chat/)
  assert.deepEqual(searchControls(member, "change the rental key"), [])
  assert.equal(searchControls(owner, "make text bigger")[0]?.id, "setting.ichor.look.read")
  assert.equal(searchControls(owner, "pause memory schedule")[0]?.id, "order.schedule")
  assert.equal(searchControls(owner, "remind me")[0]?.id, "order.todo")

  const todo = describeControl(owner, "order.todo")
  assert.equal(todo?.mode, "read-only")
  assert.equal(todo?.change, undefined)
  assert.equal(todo?.canChange, false)
  for (const x of [
    { id: fallback, value: "ask" }, { id: fallback, value: null },
    { id: "setting.god.general.name", value: "Renamed" },
    { id: "order.schedule", value: { id: "memory", on: true } },
    { id: "order.habit", value: { id: f.habit.id, on: true } },
    { id: "order.server.quiet", target: "worker", value: { on: true, days: 14 } },
    { id: "order.inbox.priority", value: 2 },
  ]) {
    const info = describeControl(owner, x.id, x.target)
    assert.ok(info?.change, x.id)
    assert.ok(registry.find(e => e.id === x.id)!.adapter.validate(owner, x).ok, x.id)
    const schema = info.change.properties.value as { enum?: unknown[], required?: string[], type?: string }
    if (schema.enum) assert.ok(schema.enum.includes(x.value), x.id)
    else {
      assert.equal(schema.type, typeof x.value, x.id)
      for (const key of schema.required ?? []) {
        assert.ok(x.value && typeof x.value === "object" && Object.hasOwn(x.value, key), key)
      }
    }
  }
  const disabled = describeControl(owner, "move.resume")?.choices[0]
  assert.ok(disabled && "disabled" in disabled && disabled.disabled)
  const local = describeControl(owner, "setting.ichor.look.volume")
  assert.ok(local && "freshness" in local && local.freshness === "unknown" && !local.savedAvailable && local.unknown)
  assert.equal(f.read("project", f.project.id).fallback, "auto")
  f.save("project", { ...f.get("project", f.project.id)!, fallback: undefined })
  const cleared = describeControl(context(f.owner, { project: f.project.id, audience: "private" }), fallback)
  assert.ok(cleared && "current" in cleared && cleared.savedAvailable && cleared.current === null)
  assert.equal(cleared.effective, "rule")
  assert.ok(cleared.choices.some(x => x.value === null && x.label === "Only with a rule"))
  let fail = false
  const failing = context(f.owner, { project: f.project.id, audience: "private" }, undefined, () => {
    if (fail) throw Error("Turn unavailable")
  })
  fail = true
  function denied(c: typeof owner) {
    assert.deepEqual(catalogFor(c), [])
    assert.deepEqual(searchControls(c, fallback), [])
    assert.equal(describeControl(c, fallback), undefined)
    assert.deepEqual(writerHints(c, mute), [])
  }
  denied(failing)
  f.sessions.del(f.owner.session)
  denied(owner)
  console.log("Verified discovery, scoped examples, protected steps, disabled choices, missing evidence, null and revocation")
} finally {
  f.close()
}
