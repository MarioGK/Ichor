import assert from "node:assert/strict"
import { adminFixture } from "../admin-fixture.ts"
import { obligations } from "../admin-inventory.ts"
import { fromOpusCases, ownerCases, quietPair, writerCases, type JourneyCase } from "../god-admin-cases.ts"

// Load server modules only after isolating storage and disabling external requests.
const f = await adminFixture("move.pause")
try {
  const { registry, sourceKey } = await import("../../src/capabilities/registry.ts")
  const { writers } = await import("../../src/admin/writers.ts")
  const { describeControl } = await import("../../src/admin/mcp-catalog.ts")
  const { context } = await import("../../src/capabilities/access.ts")
  const reviewed = obligations.trim().split("\n")
  const actual = registry.map(e => [e.id, e.risk, e.adapter.intent.kind, e.reversibility,
    ...e.sources.map(sourceKey).sort()].join(" "))
  assert.deepEqual(actual.sort(), reviewed.sort(), "Review changes to risk, intent, reversal or sources")
  const eligible = reviewed.filter(line => /^\S+ (low|consequential) /.test(line)).map(line => line.split(" ")[0]!).sort()
  assert.deepEqual([...writers.keys()].sort(), eligible, "Registered writers differ from reviewed obligations")

  // Compare sorted arrays, retaining multiplicity even for a duplicate paired with an omission.
  function coverage(rows: readonly JourneyCase[]) {
    assert.deepEqual(rows.map(r => r.id).sort(), eligible, "Missing, extra or repeated journey")
    for (const r of rows) {
      const e = registry.find(entry => entry.id === r.id)!
      const writer = writers.get(r.id)!
      assert.ok(writer.ids.includes(r.id), r.id)
      assert.equal(r.undo, typeof writer.inverse === "function", r.id)
      assert.equal(r.setup, r.id)
      assert.equal(r.origin, e.adapter.intent.kind === "device" ? "device" : "server", r.id)
      const scope = r.origin === "device" ? "device"
        : /^(move\.|order\.quest\.model\.)/.test(r.id) ? "quest"
        : ["setting.ichor.servers.use", "order.server.quiet"].includes(r.id) ? "server"
        : ["order.model.star", "order.schedule", "setting.ichor.voice.words"].includes(r.id) ? "global"
        : r.id === "order.inbox.priority" ? "personal" : "workspace"
      assert.equal(e.scope, scope, r.id)
      assert.equal(r.changes.length, 1, r.id)
      const x = r.changes[0]!
      assert.equal(x.id, r.id)
      assert.equal(x.target, scope === "quest" ? f.quest.id : scope === "server" ? "worker" : undefined, r.id)
      if (r.id === "order.habit") assert.deepEqual(x.value, { id: f.habit.id, on: true })
      if (r.id === "order.schedule") assert.deepEqual(x.value, { id: "memory", on: true })
      assert.notEqual(x.value, undefined, r.id)
      assert.notEqual(r.expected, undefined, r.id)
      assert.match(r.text, /[a-z]+\s+/i)
      assert.doesNotMatch(r.text, /[{}[\]]|\b(?:setting|control|order|move)\.|ichor_execute|\bjudge\b/i)
    }
  }
  coverage(writerCases)
  const [first, ...rest] = writerCases
  assert.ok(first)
  for (const invalid of [rest, [...writerCases, first], [...rest, { ...first, id: "order.todo" }],
    [...rest, { ...first, undo: !first.undo }], [...rest, { ...first, changes: [{ ...first.changes[0]!, target: "foreign" }] }]])
    assert.throws(() => coverage(invalid), assert.AssertionError)

  assert.deepEqual(ownerCases.map(r => r.id), [
    "setting.god.general.branch", "setting.god.general.url", "setting.god.live.site",
    "setting.god.models.party", "setting.god.models.judge", "setting.god.routines.night",
    "setting.ichor.you.enter", "setting.god.models.fallback", "setting.ichor.look.read",
    "setting.ichor.look.volume", "setting.ichor.look.sound", "setting.god.general.name",
  ])
  for (const r of ownerCases) {
    assert.deepEqual(writerCases.find(w => w.id === r.id), r)
    assert.equal(r.source, /models\.(party|judge)$/.test(r.id) ? "reconstructed" : "owner")
  }
  assert.equal(ownerCases[5]!.text, "Turn off care at night")
  assert.equal(ownerCases[6]!.text, "Set my Enter key to insert a new line")
  assert.deepEqual(ownerCases.map(r => r.expected), ["develop", "https://example.org/repo.git",
    "https://example.org/health", "claudeAgent/claude-opus-5-6", "claudeAgent/claude-opus-5-6",
    false, "line", "ask", "largest", 0, false, "Dawn"])
  assert.deepEqual(fromOpusCases.map(r => r.setup), ["party-from-opus", "angel-from-opus"])
  for (const r of fromOpusCases) {
    assert.deepEqual(r.changes, [{ id: r.id, value: "codex/gpt-6.3-astra" }])
    assert.equal(r.expected, "codex/gpt-6.3-astra")
  }
  assert.equal(quietPair.text, "Set quiet hours from 23:10 to 06:30 on this phone")
  assert.equal(quietPair.origin, "device")
  assert.equal(quietPair.undo, true)
  assert.deepEqual(quietPair.changes, [
    { id: "setting.ichor.notifications.from", value: "23:10" },
    { id: "setting.ichor.notifications.to", value: "06:30" },
  ])
  assert.deepEqual(quietPair.expected, { from: "23:10", to: "06:30" })

  // Eligibility is independent of what is enabled in this particular seed.
  const resume = describeControl(f.context(), "move.resume")?.choices[0]
  assert.ok(resume && "disabled" in resume && resume.disabled)
  const volume = describeControl(f.context(), "setting.ichor.look.volume")
  assert.ok(volume && "savedAvailable" in volume && !volume.savedAvailable)
  f.save("project", { ...f.project, fallback: undefined })
  const cleared = describeControl(context(f.owner, { project: f.project.id, audience: "private" }), "setting.god.models.fallback")
  assert.ok(cleared && "current" in cleared && cleared.savedAvailable && cleared.current === null)
  assert.ok(cleared.choices.some(choice => choice.value === null && choice.label === "Only with a rule"))
  console.log(`Reviewed ${eligible.length} unique writer cases, 12 owner requests and one atomic quiet-hours pair`)
} finally {
  f.close()
}
