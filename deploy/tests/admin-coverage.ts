// Fast joined-change guard. Keep syntax discovery and observed writes in their own suites.
import assert from "node:assert/strict"
import { adminFixture } from "../admin-fixture.ts"
import { catalog, exact, hints, schema, type Expected } from "../admin-coverage.ts"
import type { Context } from "../../src/capabilities/types.ts"

const f = await adminFixture()
try {
  const { registry, exclusions, sourceKey } = await import("../../src/capabilities/registry.ts")
  const { obligations, excludedSources } = await import("../admin-inventory.ts")
  const { tabs } = await import("../../src/web/settings/tabs.ts")
  const { serverSettings } = await import("../../src/server-settings.ts")
  const { settingSource } = await import("../../src/capabilities/settings.generated.ts")
  const { writers } = await import("../../src/admin/writers.ts")
  const { catalogFor, describeControl, hasChangeSchema } = await import("../../src/admin/mcp-catalog.ts")
  const { writerHints } = await import("../../src/god/admin-catalog.ts")
  const { context } = await import("../../src/capabilities/access.ts")
  const { workspaceCases } = await import("../admin-workspace-cases.ts")
  const { actionCases, workCases } = await import("../admin-work-cases.ts")
  const { fleetCases, personalCases } = await import("../admin-fleet-cases.ts")
  const { deviceCases } = await import("../admin-device-cases.ts")
  const cases = [...workspaceCases, ...actionCases, ...workCases, ...fleetCases, ...personalCases, ...deviceCases]

  const reviewed = obligations.trim().split("\n")
  const excluded = excludedSources.trim().split("\n")
  const ids = reviewed.map(line => line.split(" ")[0]!)
  const assignments = registry.map(e => [e.id, e.risk, e.adapter.intent.kind, e.reversibility,
    ...e.sources.map(sourceKey).sort()].join(" "))
  exact("registry", ids, registry.map(e => e.id))
  exact("assignment", reviewed, assignments)
  exact("exclusion", excluded, exclusions.map(x => sourceKey(x.source) + " " + x.kind))
  const sources = [...reviewed.flatMap(line => line.split(" ").slice(4)), ...excluded.map(line => line.split(" ")[0]!)]
  exact("source", sources, [...registry.flatMap(e => e.sources.map(sourceKey)), ...exclusions.map(x => sourceKey(x.source))])
  const inBrowser = tabs.flatMap(tab => Object.entries(tab.items).map(([name, item]) => {
    const id = ["setting", tab.place, tab.id, name].join(".")
    assert.equal(item.id, name, id)
    return id
  }))
  // Rental and account metadata remain addressable by the server after their
  // tabs retired. Every source must be present exactly once across both lists.
  const serverOnly = serverSettings.map(row => {
    const id = ["setting", row.place, row.tab, row.item].join(".")
    assert.ok(row.item && !tabs.some(t => t.place === row.place && t.id === row.tab), id)
    assert.equal(settingSource(row.place, row.tab, row.item), row, id)
    return id
  })
  const settings = [...inBrowser, ...serverOnly]
  const declared = sources.filter(s => s.startsWith("setting."))
  exact("Settings", declared, settings)

  const required = reviewed.filter(line => /^(\S+) (low|consequential) /.test(line)).map(line => line.split(" ")[0]!)
  const writerIds = [...writers.keys()]
  const schemas = ids.filter(hasChangeSchema)
  const caseIds = cases.map(x => x.id)
  exact("writer", required, writerIds)
  exact("schema", required, schemas)
  exact("case", required, caseIds)
  for (const test of cases) assert.equal(typeof test.run, "function", test.id)
  for (const [id, writer] of writers) {
    assert.equal(writer.ids.filter(key => key === id).length, 1, id)
    for (const key of writer.ids) assert.equal(writers.get(key), writer, key)
    const e = registry.find(entry => entry.id === id)!
    for (const method of ["read", "apply", "verify"] as const) assert.equal(typeof writer[method], "function", id + " " + method)
    if (e.reversibility === "undo") assert.equal(typeof writer.inverse, "function", id + " inverse")
  }

  const called = "setting.ichor.notifications.called", fallback = "setting.god.models.fallback"
  const sound = "setting.ichor.look.sound", mute = "Please mute the sounds on this phone"
  const seen = new Set<string>()
  const owner = f.context()
  const member = context(f.member, { project: f.sharedProject.id, audience: "private" })
  const quest = context(f.owner, { project: f.project.id, quest: f.quest.id, audience: "private" })
  const shared = context(f.owner, { project: f.sharedProject.id, audience: "shared" })
  function privacy(data: unknown) {
    const output = JSON.stringify(data)
    for (const secret of [f.canary, f.owner.session, f.member.session, f.project.url, f.note.text,
      f.read("user", f.owner.id).email, f.read("user", f.member.id).email])
      assert.ok(!output.includes(secret), "Private fixture data in discovery")
  }

  function check(label: string, c: Context) {
    const expected: Expected[] = registry.filter(e => f.authorized(c, e, undefined, "read")).map(entry => {
      const server = entry.scope === "server"
      const writable = required.includes(entry.id) && c.audience === "private" && !c.project?.archived &&
        !(c.me.owner && entry.id === called) && f.authorized(c, entry, server ? "worker" : undefined, "change")
      return { entry, writable, target: server ? "*" : entry.scope === "quest" ? c.quest!.id : undefined }
    })
    const rows = catalogFor(c)
    catalog(label, expected, rows)
    privacy(rows)
    const eligible = new Map(expected.filter(x => x.writable).map(x => [x.entry.id, x.entry]))
    function probe(text: string, ...first: string[]) {
      const lines = writerHints(c, text)
      privacy(lines)
      assert.ok(!lines.join("\n").includes(text), label + " echoed request")
      hints(label, eligible, lines, first)
      return lines
    }
    for (const [id, e] of eligible) {
      probe("Inspect " + id, id)
      seen.add(id)
      if (e.scope === "server") {
        assert.equal(f.authorized(c, e, undefined, "change"), false, id)
        assert.equal(describeControl(c, id)?.canChange, false, id)
        const selected = describeControl(c, id, "worker")
        assert.ok(selected?.canChange, id)
        schema(id, selected.change, "worker")
        assert.equal(describeControl(c, id, "hidden-worker"), undefined, id)
      }
    }
    for (const id of [called, "move.pause", "setting.ichor.rent.on", "order.todo", fallback])
      if (!eligible.has(id)) probe("Inspect " + id)
    if (!eligible.size) assert.deepEqual(probe(mute), [], label)
    return { rows, expected, eligible, probe }
  }

  const base = check("owner", owner)
  assert.ok(!base.eligible.has(called), called)
  const memberView = check("member", member)
  assert.ok(memberView.eligible.has(called), called)
  check("quest", quest)
  const publicView = check("shared", shared)
  exact("hint coverage", required, [...seen])
  const lines = base.probe(mute, sound)
  assert.equal(lines.length, 4)
  assert.match(lines[0]!, /Off=false/)
  const from = "setting.ichor.notifications.from", to = "setting.ichor.notifications.to"
  for (const [text, id] of [
    ["Set the Party model to codex/gpt-6.3-astra", "setting.god.models.party"],
    ["Set the Angel model to codex/gpt-6.3-astra", "setting.god.models.judge"],
    ["Set the main branch to develop", "setting.god.general.branch"],
    ["Set the repository to https://example.org/repo.git", "setting.god.general.url"],
    ["Set additional repositories to Docs at https://example.org/docs.git on branch Main", "setting.god.general.repos"],
    ["Set the live version address to https://example.org/health", "setting.god.live.site"],
    ["Set the quiet hours start time to 23:10", from], ["Set the quiet hours end time to 06:30", to],
    ["Turn off care at night", "setting.god.routines.night"], ["Set fallback to Only with a rule", fallback],
  ] as const) base.probe(text, id)
  base.probe("Set quiet hours from 23:10 to 06:30 on this phone", from, to)
  for (const [id, value] of [[sound, false], ["setting.god.routines.night", false], [fallback, null]] as const) {
    const field = base.rows.find(row => row.id === id)!.change!.properties.value as { enum: unknown[] }
    assert.ok(field.enum.includes(value), id)
  }

  // Corrupt a single real schema input. The rest of the catalog must survive unchanged.
  const entry = base.eligible.get(fallback)!
  const choices = entry.choices
  try {
    entry.choices = []
    assert.equal(hasChangeSchema(fallback), false, fallback)
    const damaged = catalogFor(owner)
    catalog("isolated", base.expected.map(x => x.entry === entry ? { ...x, writable: false } : x), damaged)
    assert.deepEqual(damaged.filter(r => r.id !== fallback), base.rows.filter(r => r.id !== fallback))
    const remaining = new Map(base.eligible)
    remaining.delete(fallback)
    hints("isolated", remaining, writerHints(owner, "Inspect " + fallback), [])
    assert.deepEqual(base.probe(mute, sound), lines)
  } finally { entry.choices = choices }
  assert.deepEqual(catalogFor(owner), base.rows)

  // Feed altered captures through the same assertions, never a substitute catalog.
  function rejects(id: string, run: () => void) {
    assert.throws(run, error => error instanceof Error && error.message.includes(id), "Guard missed " + id)
  }
  for (const id of ["setting.ichor.rent.on", "setting.god.rent.key", "setting.ichor.about.keys"]) {
    assert.ok(serverOnly.includes(id), id)
    rejects(id, () => exact("Settings", declared, settings.filter(key => key !== id)))
    rejects(id, () => exact("Settings", declared, [...settings, id]))
  }
  rejects("setting.ichor.rent.extra", () => exact("Settings", declared, [...settings, "setting.ichor.rent.extra"]))
  for (const [label, wanted, actual] of [
    ["Settings", declared, settings], ["writer", required, writerIds], ["schema", required, schemas], ["case", required, caseIds],
  ] as const) {
    rejects(sound, () => exact(label, wanted, actual.filter(id => id !== sound)))
    rejects(sound, () => exact(label, wanted, [...actual, sound]))
    rejects("order.todo", () => exact(label, wanted, [...actual, "order.todo"]))
  }
  rejects(sound, () => exact("assignment", reviewed, assignments.map(line => line.startsWith(sound + " ") ?
    line.replace(" " + sound, "") : line)))
  const swapped = assignments.map(line => line.startsWith(sound + " ") ? line.replace("control.effects.sound", "control.effects.anyway") :
    line.startsWith("control.effects.anyway ") ? line.replace(" control.effects.anyway", " control.effects.sound") : line)
  rejects(sound, () => exact("assignment", reviewed, swapped))
  const row = base.rows.find(r => r.id === sound)!
  rejects(sound, () => catalog("owner", base.expected, base.rows.filter(r => r !== row)))
  rejects(sound, () => catalog("owner", base.expected, [...base.rows, row]))
  rejects(sound, () => catalog("owner", base.expected, base.rows.map(r => r === row ? { ...r, change: undefined } : r)))
  rejects(sound, () => catalog("owner", base.expected, base.rows.map(r => r === row ?
    { ...r, change: { ...r.change!, properties: { ...r.change!.properties, value: {} } } } : r)))
  rejects(sound, () => hints("owner", base.eligible, lines.slice(1), [sound]))
  rejects(sound, () => hints("owner", base.eligible, [lines[0]!, lines[0]!], [sound]))
  const memberHint = memberView.probe("Inspect " + called, called)[0]!
  rejects(called, () => hints("owner", base.eligible, [lines[0]!, memberHint], [sound]))
  const hidden = base.rows.find(r => !publicView.rows.some(x => x.id === r.id))!
  rejects(hidden.id, () => catalog("shared", publicView.expected, [...publicView.rows, hidden]))

  f.save("project", { ...f.read("project", f.project.id), fallback: undefined, care: false })
  const fresh = context(f.owner, { project: f.project.id, audience: "private" })
  for (const [id, value] of [[fallback, null], ["setting.god.routines.night", false]] as const) {
    const info = describeControl(fresh, id)
    assert.ok(info && "current" in info && info.savedAvailable && info.current === value, id)
  }
  f.save("project", { ...f.read("project", f.project.id), archived: f.now })
  check("archived", context(f.owner, { project: f.project.id, audience: "private" }))
  f.sessions.del(f.member.session)
  assert.deepEqual(catalogFor(member), [])
  assert.deepEqual(writerHints(member, mute), [])
  console.log("Settings", settings.length, "browser", inBrowser.length, "server only", serverOnly.length,
    "registry", ids.length, "exclusions", excluded.length,
    "writers/schemas/cases/hints", seen.size, "owner visible", base.rows.length, "omission and isolation probes passed")
} finally { f.close() }
