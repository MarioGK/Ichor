import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import type { Entry, Exclusion, Intent, Observation, Source } from "../../src/capabilities/types.ts"

// The comparison checkout predates the registry. Check its presence before loading any adapters.
assert.ok(existsSync(new URL("../../src/capabilities/registry.ts", import.meta.url)),
  "Ichor has no shared capability registry for settings, orders, quest moves and controls")
const { buildRegistry, exclusions, registry, sourceKey } = await import("../../src/capabilities/registry.ts")

const setting: Source = { kind: "setting", place: "god", tab: "models", item: "fallback" }
const field: Source = { kind: "order", name: "project", field: "fallback" }
const control: Source = { kind: "control", id: "fixture" }
const exclusion: Exclusion = { source: control, kind: "internal", reason: "Fixture has no user-facing operation." }
const before: Observation = { evidence: [], freshness: "unknown", unknown: "No workspace loaded." }
const entry: Entry = {
  id: "setting.god.models.fallback", sources: [setting, field],
  title: "Fallback", description: "Choose what happens at a model limit.", aliases: ["quota"],
  consequences: ["A limit can pause work."], choices: [{ label: "Ask me", value: "ask" }],
  link: "#w/example/setup/models/fallback", scope: "workspace", audience: "member",
  risk: "low", reversibility: "undo", policyEligible: false,
  adapter: {
    intent: { kind: "workspace" },
    validate: () => ({ ok: false, reason: "No workspace loaded." }),
    inspect: () => before,
    simulate: (_, { id }) => ({ id, before, after: before, consequences: [], conflicts: ["No workspace loaded."], eligible: false }),
  },
}
assert.deepEqual(buildRegistry([entry], [exclusion], [setting, field, control]), [entry])
assert.throws(() => buildRegistry([], [exclusion], [setting]), /unclassified source/)
assert.throws(() => buildRegistry([entry], [], [control]), /unclassified source/)
assert.throws(() => buildRegistry([entry, entry]), /duplicate ID/)
assert.throws(() => buildRegistry([entry, { ...entry, id: entry.id + ".reset" }]), /duplicate classification/)
assert.throws(() => buildRegistry([entry], [{ ...exclusion, source: field }]), /duplicate classification/)
assert.throws(() => buildRegistry([], [exclusion, exclusion]), /duplicate classification/)
assert.throws(() => buildRegistry([], [{ ...exclusion, reason: " " }]), /invalid exclusion/)
assert.notEqual(sourceKey({ kind: "order", name: "rent.sleep" }), sourceKey({ kind: "order", name: "rent", field: "sleep" }))
for (const source of [
  { kind: "control", id: ".." }, { ...setting, item: "" }, { ...field, field: "*" },
  { kind: "order", name: "constructor" }, { kind: "move", what: "invented" }, { kind: "raw" },
]) assert.throws(() => sourceKey(source as Source))

function reject(patch: Record<string, unknown>) {
  assert.throws(() => buildRegistry([{ ...entry, ...patch } as Entry]), /Capability registry/)
}
for (const patch of [
  { sources: [] }, { id: "control.unrelated" }, { description: " " }, { consequences: [] },
  { audience: "anyone" }, { risk: "safe" }, { choices: [{}] }, { policyEligible: undefined },
  { policyEligible: "true" }, { policyEligible: true, risk: "protected" },
  { adapter: { ...entry.adapter, simulate: null } }, { adapter: { ...entry.adapter, execute() {} } },
]) reject(patch)

// @ts-expect-error An order and arbitrary payload cannot be an execution intent.
const raw: Intent = { kind: "order", name: "project", payload: { fallback: "ask" } }
for (const intent of [raw, { kind: "raw" }, { kind: "workspace", order: "project", payload: {} },
  { kind: "move", what: "pause" }, { kind: "workspace", execute() {} }]) {
  reject({ adapter: { ...entry.adapter, intent } })
}
reject({ policyEligible: true, adapter: { ...entry.adapter, intent: { kind: "protected-ui" } } })
assert.ok(registry.length)
assert.deepEqual(buildRegistry(registry, exclusions), registry)
for (const item of registry) assert.ok(!("execute" in item.adapter))
// These actions belong to the active question, preview or local clipboard.
// No generated action may automate one from a different conversation.
for (const id of ["answer.choose", "answer.inspect", "output.view", "output.expand", "output.copy"]) {
  const key = "control." + id
  assert.equal(exclusions.find(e => sourceKey(e.source) === key)?.kind, "protected-ui", key)
  assert.ok(!registry.some(e => e.sources.some(s => sourceKey(s) === key)), key)
}
console.log(`Checked ${registry.length} capabilities and ${exclusions.length} exclusions. Missing, duplicate and raw definitions rejected.`)
