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
]) {
  assert(guide.includes(`](../../${file})`) && read("../../" + file).trim(), file)
}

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
console.log("Standing policies link to owner approval, Settings, implementation, proof and all eight registered controls.")
