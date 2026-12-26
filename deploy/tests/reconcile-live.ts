import assert from "node:assert/strict"
import { mock } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "ichor-release-"))
process.on("exit", () => rmSync(home, { recursive: true, force: true }))
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
const shared = "f8ee2915c615a4d510e4538e3a44bc2c80594240bb29b2c74a705528baa98ea8"
const release = "a".repeat(64)
let reads = 0, included = false
const git = { ...await import("../../src/git.ts") }
mock.module("../../src/git.ts", () => ({
  ...git,
  git: async (_p: unknown, _script: string, env: Record<string, string>) => {
    if (env.RUN) {
      assert.equal(env.RUN, release)
      return { ready: true, ok: true, out: ++reads === 1 ? "@unknown" : "@live" }
    }
    assert.equal(env.RELEASE, release)
    assert.deepEqual(env.PREVIOUS?.split("\n"), [shared])
    return { ready: true, ok: true, out: included ? `@included ${shared}\n` : "" }
  },
}))
await import("../../src/quests.ts")
const { save, get } = await import("../../src/store.ts")
const { going, goingState } = await import("../../src/engine/live.ts")
const { trying } = await import("../../src/tryout.ts")
const { probe } = await import("../../src/going.ts")
const p = save("project", { id: "app", name: "App", url: "", live: "https://app.example.com/health", branch: "main",
  rule: "any", servers: [], push: "alone", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
probe.running = async () => ({ commit: release })
trying.own = () => true
trying.page = async () => ({ at: Date.now(), how: "browser", checks: [
  { what: "page", ok: true, saw: "Opened" }, { what: "signin", ok: true, saw: "Signed in" },
] })
const q = save("quest", { id: "retry", n: 1, project: p.id, title: "Retry", goal: "Verify", at: 1,
  state: "going", round: 1, pushed: Date.now(), commit: "b".repeat(64) })
await going(p, q)
assert.equal(get("quest", q.id)?.state, "going")
const poll = goingState.get(q.id)!
poll.at -= 11_000
await going(p, get("quest", q.id)!)
assert.equal(get("quest", q.id)?.state, "delivered", "an unknown Git revision must be checked again")
assert.equal(reads, 2)

const first = save("quest", { ...q, id: "23", n: 23, state: "stuck", commit: shared, pushed: 2,
  broke: { at: 3, saw: ["Page unavailable"] }, events: [{ at: 3, what: "stuck", cause: "live" }] })
save("quest", { ...first, id: "31", n: 31 })
save("quest", { ...first, id: "other", project: "elsewhere" })
save("quest", { ...first, id: "unapproved", n: 32 })
save("quest", { ...first, id: "active", state: "working" })
save("quest", { ...first, id: "rollback", backWanted: true })
save("quest", { ...first, id: "different", commit: "d".repeat(64) })
const next = save("quest", { ...q, id: "next", n: 2, commit: release })
await going(p, next)
assert.equal(get("quest", "23")?.state, "stuck", "healthy release without ancestry proof")
assert.equal(get("quest", "31")?.state, "stuck")
included = true
await going(p, save("quest", { ...next, id: "confirmed", n: 3 }))
for (const id of ["23", "31"]) {
  const done = get("quest", id)!
  assert.equal(done.state, "delivered")
  assert.equal(done.commit, shared)
  assert.equal(done.pushed, 2)
  assert.equal(done.broke, undefined)
  assert.deepEqual(done.events?.map(e => e.what), ["stuck", "resumed", "delivered"])
}
for (const id of ["other", "unapproved", "rollback", "different"]) assert.equal(get("quest", id)?.state, "stuck")
assert.equal(get("quest", "active")?.state, "working")
console.log("Retried unknown ancestry and reconciled only the approved shared release.")
