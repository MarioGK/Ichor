import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

if (!existsSync("deploy/capability-audit.ts")) throw Error("No capability audit to report outstanding classifications")
const api = await import("../capability-audit.ts")
const { reviewed } = await import("../capability-controls.ts")
const { ORDERS } = await import("../../src/rights.ts")
const orders = new Set(Object.keys(ORDERS))
const baseline = new Map(Object.entries(reviewed))
const changed = new Map(baseline)
const removed = "orders/local-files.ts"
changed.set(removed, baseline.get(removed)!.filter(a => a !== "operation:save"))
const write = "web/new-write.ts"
const button = "web/new-control.tsx"
const writes = api.sites(write, 'localStorage.setItem("newPreference", value)')
const buttons = api.sites(button, "function NewAction(){return <button onClick={erase}>Erase</button>}")
assert(writes.length && buttons.length)
changed.set(write, [...writes, ...writes])
changed.set(button, buttons)

// Run the existing public comparison first, even on a checkout without reviewDiff.
assert.throws(() => api.checkSites(changed, orders), error => {
  assert(error instanceof Error)
  for (const finding of [write, button, "operation:save", "stale control.home.local.save"])
    assert(error.message.includes(finding), "Incomplete classification report, missing " + finding + " in " + error.message)
  assert(error.message.includes("+2 unclassified site src/" + write + " " + writes[0]))
  assert(error.message.includes("-1 stale site src/" + removed + " operation:save"))
  console.log(error.message)
  return true
})
assert(api.checkSites(baseline, orders).size)
assert.deepEqual(api.reviewDiff(baseline, baseline), [])
assert.deepEqual(api.reviewDiff(changed, baseline), api.reviewDiff(new Map([...changed].reverse()), baseline))
assert.deepEqual(api.reviewDiff(new Map([["a.ts", ["same"]]]), new Map([["a.ts", ["same", "same", "same"]]])),
  ["-2 stale site src/a.ts same"])
assert.throws(() => api.checkSites(new Map(baseline).set(write, [""]), orders), /invalid action/)
assert.throws(() => api.checkSites(new Map(baseline).set(write, ["module/order:unknown.test"]), orders), /unknown order.unknown.test/)
assert.throws(() => api.checkSites(new Map(baseline).set(write, ["module/dynamic:choice"]), orders), /unresolved dynamic dispatch/)

// Discovery loads order handlers, but must work before the registry can be built.
const home = mkdtempSync(join(tmpdir(), "ichor-review-diff-"))
process.once("exit", () => rmSync(home, { recursive: true, force: true }))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_OWNER: "root@example.invalid", TS_KEY: "", TS_KEY_FILE: "", SPEECH: "", SPEECH_FILE: "" })
const store = await import("../../src/store.ts")
assert(store.home === home && !store.db, "Discovery requires a fresh in-memory store")
await assert.rejects(api.discover(file => {
  const source = readFileSync("src/" + file, "utf8")
  switch (file) {
    case "orders/brainstorm.ts": return source + '\nvOne(["unreviewed", "unreviewed", dynamicValue])\nif (x.action === "direct") run()'
    case "project-change.ts": return source.replace('["auto", "configured"]', '["auto", "unreviewed"]')
    case "orders/watch.ts": return source.replace("on: vFlag", "on: vFlag, unexpected: vFlag")
    case "orders/logo.ts": return source + '\none(x.extraField, variants)'
    case "web/agent.tsx": return source + '\nlocalStorage.setItem("unreviewedWrite", value)'
    default: return source
  }
}), error => {
  assert(error instanceof Error)
  for (const finding of [
    "-1 stale site src/project-change.ts operation:partyOrder:configured",
    "+1 unclassified site src/project-change.ts operation:partyOrder:unreviewed",
    "stale orders/watch.ts order field unexpected",
    "+2 unclassified site src/orders/brainstorm.ts operation:unreviewed",
    "+1 unclassified site src/orders/brainstorm.ts operation:direct",
    "duplicate orders/brainstorm.ts unreviewed", "unresolved operation orders/brainstorm.ts dynamicValue",
    "unresolved operations in orders/logo.ts", "extraField", "unreviewedWrite",
  ]) assert(error.message.includes(finding), "Missing " + finding + " in " + error.message)
  console.log(error.message)
  return true
})
console.log("Matching inventory accepted, all site and validator differences reported together")
