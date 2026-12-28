import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"

const guides = resolve(import.meta.dir, "../../docs/product")
function section(file: string, title: string) {
  const page = readFileSync(resolve(guides, file), "utf8")
  const body = page.split(`\n## ${title}\n`)[1]?.split("\n## ")[0]
  assert.ok(body, `Missing ${title} in ${file}`)
  return body
}

function links(body: string, targets: string[]) {
  for (const target of targets) {
    assert.ok(body.includes(`](${target})`), `Missing guide link to ${target}`)
    assert.ok(existsSync(resolve(guides, target.split("#")[0]!)), `Broken link to ${target}`)
  }
}

const quest = section("quests.md", "Read the delivery estimate")
const delivery = section("delivery.md", "Compare estimates and completion time")
links(quest, [
  "../../src/status/eta.ts", "../../src/eta/forecast.ts", "../../src/eta/estimate.ts",
  "../../deploy/tests/eta-places.ts", "../../deploy/tests/eta-steady.ts",
  "delivery.md#compare-estimates-and-completion-time",
])
links(delivery, [
  "quests.md#read-the-delivery-estimate", "operations.md#audit-first-estimates-against-delivery-logs",
  "../../src/engine/worker-start.ts", "../../deploy/tests/worker-dispatch.ts",
  "../../deploy/tests/builder-rounds.ts", "../../deploy/tests/delivery-recovery.ts",
])
for (const body of [quest, delivery]) {
  links(body, ["../../src/status/eta-delay.ts", "../../deploy/tests/eta-delay.ts", "../../deploy/tests/eta-delay-page.ts"])
  assert.match(body, /Takes longer.*Angel requested a fix.*review sent the work back/i)
  assert.match(body, /failed check.*joining changes.*failed live verification/i)
  assert.match(body, /missing, stale or ambiguous.*revised (estimate|forecast).*without a reason/i)
  assert.match(body, /private first estimate stays unchanged/i)
}

for (const script of ["eta-paired", "eta-completion-benchmark"]) {
  const path = `deploy/${script}.ts`
  links(delivery, [`../../${path}`])
  assert.ok(delivery.includes(`[\`bun ${path}\`](../../${path})`), `Link the runnable command for ${script}`)
}

assert.match(quest, /first estimate.*revised estimate.*never resets.*Q53/i)
assert.match(quest, /after your Go.*after you decide.*pending/i)
assert.match(quest, /capacity.*blocker.*Too early to say/i)
assert.match(delivery, /Verified outcomes.*live verification.*repository update.*report publication/)
assert.match(delivery, /Q52.*0 observed.*53 reconstructed.*11 missing.*no verified completions/)
assert.match(delivery, /Q17.*capacity.*Q19.*retry.*Q47.*deployment.*unresolved/)
assert.match(delivery, /same eligible quests.*chronological held-out.*coverage.*error.*overestimation.*worst misses/)
assert.match(delivery, /Reconstructed proxies cannot tell us what the owner saw/)
assert.match(delivery, /identical workloads.*simulations.*Q55.*real deliveries/)
console.log("Quest and delivery guides distinguish observed outcomes, replay and simulated completion times")
