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

function detail(id: string) {
  const section = body.split('<a id="' + id + '"></a>')[1]?.split('<a id="')[0]
  assert(section, id)
  return section
}

// Keep the device preference distinct from the internal invitation after regeneration.
const sound = detail("setting.ichor.look.sound")
assert(sound.includes("](https://ichor.mariogk.com/#settings/look/sound)"))
assert(sound.includes("**Sources** `setting.ichor.look.sound`, `control.effects.sound`"))
assert(detail("setting.ichor.look.volume").includes("**Sources** `setting.ichor.look.volume`"))
assert(detail("excluded-control.effects.offered").includes("**`control.effects.offered`** (internal)"))

// The general link checker detects missing files, but a link to the wrong existing file also matters.
const navigation = readFileSync(guide("navigation"), "utf8")
const { controls } = await import("../capability-controls.ts")
for (const key of ["effects.sound", "effects.offered"]) {
  const [path] = controls[key]!
  assert(navigation.includes("](../../src/" + path + ")"), key + " missing reviewed source " + path)
}
assert(navigation.includes("](../../deploy/tests/sound-offer-gesture.ts)"))
const coverage = body.split("## Verify coverage")[1] ?? ""
for (const proof of ["capability-audit", "admin-writers"])
  assert(coverage.includes("](../../deploy/tests/" + proof + ".ts)"), proof)

const retry = detail("order.quest.retryPreview")
assert(retry.includes("**Sources** `order.quest.retryPreview`"))
assert(retry.includes("**Risk** read · **Reversibility** none · **Policy eligible** no"))
assert(retry.includes("recovery.md#preview-try-again"))
assert(retry.includes("Confirmation in Ichor belongs to the viewer"))

// Pin the order variant and the separate deadline order independently of registry iteration.
const reference = readFileSync(guide("reference"), "utf8")
for (const id of ["order.brainstorm.reviewed", "order.quest.deadline"]) {
  assert(reference.includes("](capabilities.md#" + id + ")"), id)
  assert(detail(id).includes("**Risk** protected · **Reversibility** none · **Policy eligible** no"), id)
}
const review = detail("order.brainstorm.reviewed")
assert(review.includes("**Sources** `order.brainstorm:reviewed`"))
assert(review.includes("**Where** `#w/{project}/chat` · personal · member"))
assert(review.includes("**Access** Only the draft author"))
assert(review.includes("The review stays out of shared chat."))
assert(review.includes("**Effect** Record the author’s viewed revision privately for the next comparison."))
assert(review.includes("Retry saving review in Plan first. Only Start launches quests."))
const deadline = detail("order.quest.deadline")
assert(deadline.includes("**Sources** `order.quest.deadline`"))
assert(deadline.includes("**Where** `#w/{project}/quest/{quest}` · quest · global owner"))
assert(deadline.includes("**Access** Only the global owner can see or change"))
assert(deadline.includes("recovery.md#recover-a-deadline-edit"))
assert(deadline.includes("**Effect** Only the global owner can save a future minute and time zone or clear the deadline at its current revision."))
assert(deadline.includes("This does not reschedule work."))
for (const action of ["edit", "cancel", "latest"])
  assert(body.includes("`control.quest.deadline." + action + "`** (protected-ui)"), action)

for (const entry of registry) {
  const section = detail(entry.id)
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
