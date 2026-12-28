import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"

const guide = (name: string) => resolve(import.meta.dir, "../../docs/product", name + ".md")
assert(existsSync(guide("capabilities")), "Missing indexed capability reference")
const { checkCapabilities, checkApproval } = await import("../capability-docs.ts")
const { registry, exclusions, sourceKey } = await import("../../src/capabilities/registry.ts")
const body = readFileSync(guide("capabilities"), "utf8")
const decision = readFileSync(guide("recovery"), "utf8")
checkCapabilities(body)
checkApproval(decision)

for (const entry of registry) {
  const section = body.split('<a id="' + entry.id + '"></a>')[1]?.split('<a id="')[0]
  assert(section, entry.id)
  for (const label of [entry.title, entry.description, entry.link, entry.scope, entry.risk, entry.reversibility,
    ...entry.choices.map(c => c.label), ...entry.consequences, ...entry.sources.map(sourceKey)])
    assert(section.includes(label), entry.id + " missing " + label)
  assert(section.includes("**Policy eligible** " + (entry.policyEligible ? "yes" : "no")))
}
const id = registry[0]!.id
assert.throws(() => checkCapabilities(body.replace('<a id="' + id + '"></a>', "")), /Broken capability anchor|Missing capability/)
assert.throws(() => checkCapabilities(body.replace("](#" + id + ")", "](#unknown)")), /Broken capability anchor/)
assert.throws(() => checkCapabilities(body + "stale"), /Stale/)
const first = exclusions[0]!
assert.throws(() => checkCapabilities(body.replace("`" + sourceKey(first.source) + "`** (" + first.kind + ") — " + first.reason, "")), /Missing exclusion/)
for (const phrase of ["December 27, 2026", "C i really like C", "explicitly authorized", "budgets", "enabled by default",
  "spending", "key operations", "sign-in changes", "deletion of owner data", "bypassing release gates", "read-only registry"])
  assert.throws(() => checkApproval(decision.replace(phrase, "")), /Missing option C scope/, phrase)
console.log(`Indexed ${registry.length} controls and ${exclusions.length} exclusions. Rejected omissions, stale text, broken anchors and incomplete approval.`)
