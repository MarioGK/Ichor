import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { registry, sourceKey } from "../../src/capabilities/registry.ts"
import { settingSource } from "../../src/capabilities/settings.generated.ts"
import type { PolicyCommand } from "../../src/policy-protocol.ts"

const read = (path: string) => readFileSync(resolve(import.meta.dir, "../../docs/product", path), "utf8")
const guide = read("automation.md").split("\n## Standing policies\n")[1]?.split("\n## ")[0]
assert(guide, "Missing Standing policies section")
const controls = read("capabilities.md")
const reference = read("reference.md")
assert(guide.includes("Settings → Routines and care → Standing policies"))
assert(guide.includes("](recovery.md#option-c)") && read("recovery.md").includes('<a id="option-c">'))
assert(guide.includes("](capabilities.md#policies)") && controls.includes('<a id="policies">'))
assert(reference.includes("](capabilities.md#control.policy.inspect)"))
for (const page of [reference, controls]) assert(page.includes("](automation.md#standing-policies)"))
for (const file of [
  "src/web/settings/tabs/routines.tsx", "src/web/game/policies.tsx", "src/policy-protocol.ts",
  "src/capabilities/policies.ts", "src/policies/manage.ts", "src/policies/store.ts",
  "deploy/tests/policy-page.ts", "deploy/tests/policy-management.ts", "deploy/tests/policy-store.ts",
  "src/main.ts", "src/engine/part.ts", "src/policies/scheduler.ts", "src/policies/quota.ts",
  "src/policies/episodes.ts", "src/policies/evidence.ts", "src/policies/execute.ts", "src/policies/write-guard.ts",
  "deploy/tests/policy-scheduler.ts", "deploy/tests/policy-choices.ts", "deploy/tests/policy-write-guards.ts",
  "deploy/tests/admin-policy-journey.ts",
]) {
  assert(guide.includes(`](../../${file})`) && read("../../" + file).trim(), file)
}

// A new unattended writer needs its own reviewed terms and handbook entry.
const effects = ["setting.god.models.fallback", "setting.god.models.party"]
assert.deepEqual(registry.filter(e => e.policyEligible).map(e => e.id).sort(), effects)
for (const id of effects) {
  for (const page of [guide, reference]) assert(page.includes(`](capabilities.md#${id})`), id)
  const section = controls.split(`<a id="${id}"></a>`)[1]?.split('<a id="')[0]
  assert(section?.includes("**Policy eligible** yes") && section.includes("](automation.md#standing-policies)"), id)
}
assert.match(guide, /Party replacement.*first available reviewed route.*account and effort/)
assert.match(guide, /Ask me fallback.*`ask`.*selects no replacement/)
for (const phrase of [
  "Nothing is enabled by default", "Without authority", "Only one active policy per workspace",
  "Spending must stay at zero", "one action and one change", "60 seconds apart",
  "one reservation", "recovery window", "manual override", "The Angel stays unchanged",
  "review and authorize again", "A newer manual choice blocks reversal",
]) assert(guide.includes(phrase), phrase)
assert.doesNotMatch(guide, /Background triggering is planned/)
assert.match(read("access.md"), /Human confirmation applies once to that exact preview and revision/)
assert.match(read("access.md"), /Sign-in, keys, spending, rentals and owner data deletion stay outside policy authority/)
assert.match(read("delivery.md"), /cannot approve delivery, change release gates or replace the Angel/)
assert.match(read("conversation.md"), /originating device.*read it back on the same connection/)
assert.match(read("conversation.md"), /verified inline receipt/)
assert.match(read("operations.md"), /manual-only.*automation-paused.*disable it/)
assert.match(read("recovery.md"), /unresolved reservation still consumes budget/)

// Pin the production path as well as the fixture that exercises it.
assert.match(read("../../src/main.ts"), /await startAdminRecovery\(\)[\s\S]*automaticJobs = manualOnly \? \[\] : \[[^\]]*policyLoop\][\s\S]*\.\.\.automaticJobs/)
assert.match(read("../../src/engine/part.ts"), /recordPartyQuota\(p.id, r.model, true, signal.at/)
assert.match(read("../../src/policies/scheduler.ts"), /await observeEpisode\([\s\S]*await executePolicy\([\s\S]*await policyTick\(\)/)
assert.match(read("../../src/admin/journal.ts"), /await recoverPolicies\(\)/)

const item = settingSource("god", "routines", "policies")
assert.equal(item.name, "Standing policies")
assert.equal(item.who, "owner")
const actions = {
  inspect: "read", draft: "protected", edit: "protected", review: "protected",
  authorize: "protected", pause: "protected", revoke: "protected", undo: "protected",
} satisfies Record<PolicyCommand["action"], string>
for (const [action, risk] of Object.entries(actions)) {
  const id = "control.policy." + action
  const entry = registry.find(e => e.id === id)
  assert(entry, id)
  assert.equal(entry.link, "#w/{project}/setup/routines/policies")
  assert.equal(entry.audience, "owner")
  assert.equal(entry.risk, risk)
  assert.equal(entry.policyEligible, false)
  const section = controls.split(`<a id="${id}"></a>`)[1]?.split('<a id="')[0]
  assert(section && section.includes(entry.link), id)
  const sources = entry.sources.map(sourceKey)
  for (const key of action === "inspect" ? [id, "setting.god.routines.policies"] : [id])
    assert(sources.includes(key) && section.includes("`" + key + "`"), key)
}
console.log("Checked both unattended effects, authority limits, service wiring, recovery and all eight policy controls.")
