/** A saved small model at its limit: Auto still weighs what is left. Real dispatch and store, invented quota. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Account } from "../../src/quota-member.ts"
import type { Project, Quest, Task } from "../../src/types.ts"
import { workerModels as m } from "../../src/worker-rules.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-adaptive-limits-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

const now = Date.now(), saved = m.flash.split(":")[0] + ":high", direct = "opencode/opencode-go/deepseek-v4.1-flash:high"
const sonnet = "claudeAgent/claude-sonnet-5-6:medium"
let failed = 0
function check(what: string, f: () => void) {
  try { f(); console.log("ok   " + what) } catch (e) { failed++; console.log("FAIL " + what + ": " + (e instanceof Error ? e.message.split("\n").slice(0, 5).join(" ") : e)) }
}

try {
  const listing = (spec: string) => {
    const key = spec.split(":")[0]!, [driver, ...rest] = key.split("/")
    return { id: key, driver, canRun: true, more: 0, models: [{ id: rest.join("/"), key, name: key, maker: driver, levels: ["medium", "high"], favorite: false }] }
  }
  writeFileSync(join(home, "models.json"), JSON.stringify({ v: 1, servers: [
    { id: "one", at: now, ok: true, more: 0, providers: [saved, direct, m.neon, m.opus, m.helium, sonnet].map(listing) }] }))
  const { save, show } = await import("../../src/store.ts")
  const { quotaSource } = await import("../../src/adaptive.ts")
  const { dispatchTask } = await import("../../src/engine/threads.ts")
  const { clearLimits, spent } = await import("../../src/models.ts")
  const { overloaded } = await import("../../src/model-capacity.ts")
  show("server", { ...save("server", { id: "one", on: true, ssh: null }), load: { online: true, at: now, cores: 16, totalGb: 64, freeGb: 40, diskGb: 200, load1: 0 } })
  const p: Project = save("project", { id: "p", name: "Bryta", branch: "main", url: "https://example.invalid/p", rule: "any", servers: [], push: "ask",
    fallback: "auto", teach: [], allowed: { party: [m.neon, m.flash, m.opus] },
    models: { god: m.astra, party: saved, leader: m.astra, helper: m.helium, judge: m.flash } })
  const q = save("quest", { id: "q", n: 1, project: p.id, by: "owner", title: "Labels", goal: "Update the labels", at: now, state: "working", round: 1 } as Quest)
  const route = (project: Project, quest = q, task: Partial<Task> = {}) => {
    const r = dispatchTask(project, { n: 1, after: [], files: ["src/label.ts"], title: "Edit label", brief: "Update the short duration label", ...task }, quest)
    assert("model" in r, JSON.stringify(r))
    return r
  }
  const empty = (...providers: Account["provider"][]) => { quotaSource.read = () => ({ at: Date.now(), accounts: (["antigravity", "claude"] as const).map(provider => ({
    key: provider, provider, now: { left: providers.includes(provider) ? 0 : 90, hours: 5, reset: now + 3 * 3_600_000 } })) }) }
  const unread = () => { quotaSource.read = () => ({ accounts: [] }) }
  const start = () => { clearLimits(); unread() }
  const withHelium: Project = { ...p, allowed: { party: [...p.allowed!.party!, m.helium] } }

  start(); check("a free saved Flash account stays", () => assert.equal(route(withHelium).model, saved))
  for (const [what, block] of [["limit", () => spent(saved, "resets in 2h")], ["overload", () => overloaded(saved)]] as const) {
    start(); block()
    check(`${what}: small work goes to the free small model, not to a large one`, () => assert.equal(route(withHelium).model, m.helium))
    check(`${what}: without a small one it goes on in the saved order`, () => assert.equal(route(p).model, m.neon))
    empty("antigravity")
    check(`${what}: an exhausted stand-in is skipped`, () => assert.equal(route(p).model, m.opus))
    check(`${what}: the reason names the saved model`, () => assert.match(route(p).modelWhy!, what === "limit" ? /high reached its limit\. Using claudeAgent/ : /high is at capacity\. Using claudeAgent/))
    empty("antigravity", "claude")
    check(`${what}: when all are exhausted the saved order still decides`, () => assert.equal(route(p).model, m.neon))
  }

  start(); spent(sonnet, "resets in 2h"); empty("antigravity")
  check("the same for any other saved model", () => assert.equal(route({ ...p, models: { ...p.models, party: sonnet }, allowed: { party: [m.neon, m.opus] } }).model, m.opus))
  start(); spent(direct, "resets in 2h")
  check("a direct Flash account is never replaced with the proxy", () => assert.equal(route({ ...p, models: { ...p.models, party: direct } }).model, m.neon))

  start(); spent(saved, "resets in 2h"); empty("antigravity")
  check("Configured order keeps its order", () => assert.equal(route({ ...withHelium, partyOrder: "configured" }).model, m.neon))
  check("an owner's chosen stand-in keeps its place", () => assert.equal(route(withHelium, { ...q, instead: { party: m.neon } }).model, m.neon))
  check("Ask me still asks", () => assert("wait" in dispatchTask({ ...withHelium, fallback: "ask" }, { n: 1, after: [], files: ["src/label.ts"], title: "Edit label", brief: "Update the short duration label" }, q)))
  check("nothing outside the allowed list", () => assert.equal(route({ ...p, allowed: { party: [m.opus] } }).model, m.opus))
  start(); spent(saved, "resets in 2h")
  check("a pin stays authoritative over a free small model", () => assert.equal(route(withHelium, { ...q, own: { party: m.opus } }).model, m.opus))
} finally { rmSync(home, { recursive: true, force: true }) }
console.log(failed ? `FAIL: ${failed} wrong` : "A limit on the saved small model no longer turns the automatic choice off.")
process.exit(failed ? 1 : 0)
