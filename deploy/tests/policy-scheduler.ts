import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { spyOn } from "bun:test"
import type { PolicyTerms, PolicyView } from "../../src/policy-protocol.ts"
import { capabilityFixture } from "../capability-fixture.ts"

const main = await Bun.file(new URL("../../src/main.ts", import.meta.url)).text()
assert.match(main, /await startAdminRecovery\(\)[\s\S]*automaticJobs = manualOnly \? \[\] : \[habits, schedules, policyLoop\]/,
  "The automatic service clock must start policies after journal recovery")

type Snapshot = { project: import("../../src/types.ts").Project; revision: number; at: number; id: string; tables: [string, [string, Record<string, unknown>][]][] }
const restart: Snapshot | undefined = process.argv.includes("--restore") ? await Bun.stdin.json() : undefined
let now = restart?.at ?? Date.now()
const clock = spyOn(Date, "now").mockImplementation(() => now)
const f = await capabilityFixture()
const { store, owner, project: original } = f
const { privateTable } = await import("../../src/private-store.ts")
const { policyStore } = await import("../../src/policies/store.ts")
const { policyTick, stopPolicies } = await import("../../src/policies/scheduler.ts")
const { recordPartyQuota } = await import("../../src/policies/quota.ts")
const { startAdminRecovery } = await import("../../src/admin/journal.ts")
const { openAdminSocket, closeAdminSocket } = await import("../../src/admin/origin.ts")
const { bindAdminPage } = await import("../../src/admin/binding.ts")
const { managePolicy } = await import("../../src/policies/manage.ts")
const { undoAdmin, confirmAdmin } = await import("../../src/admin/execute.ts")
const { limited } = await import("../../src/models.ts")
const catalog = await import("../../src/catalog.ts")
const project = original.id, source = "codex/gpt-6.3-astra", target = "codex/gpt-6.3-neon"
const server = store.save("server", { id: "gamma", on: true, ssh: null,
  load: { at: now, online: true, cores: 8, freeGb: 24, totalGb: 32, load1: 0, diskGb: 100 } })
const listing = spyOn(catalog, "modelList").mockImplementation(() => ({
  at: now, servers: [{ id: server.id, at: now, goodAt: now, ok: true, more: 0 }],
  models: [source, target, original.models.god].map(key => ({
    key, name: key, maker: "Fixture", levels: [], star: false,
    servers: [{ id: server.id, listed: true, can: true, levels: [] }],
  })),
}))
const before = store.save("project", restart?.project ?? { ...original, models: { ...original.models, party: source },
  allowed: { party: [source, target] } })
const quest = store.save("quest", { ...f.quest, state: "working", own: { party: source } })
const assignment = store.save("task", { id: "busy", quest: quest.id, n: 1, title: "Pier", brief: "Keep working",
  after: [], state: "running", tries: 1, model: source,
  run: { server: server.id, thread: "active", started: now, model: source, link: "" } })
const saved = () => store.get("project", project)!
const c = f.context(owner, { project, audience: "private" })
const view = (id: string) => policyStore.inspect(c, id)[0]!
const reservations = (id: string) => view(id).history.filter(h => h.action === "reserve").length
const ref = ({ id, revision }: PolicyView) => ({ id, revision, project, requestId: crypto.randomUUID() })
const terms: PolicyTerms = {
  project, conditions: [{ kind: "partyQuotaExhausted", sustainedMs: 15_000 }, { kind: "replacementAvailable" }],
  actions: [{ id: "setting.god.models.party", value: target }], maxActions: 2, budget: { changes: 2, usdCents: 0 },
  cooldownMs: 30_000, recoveryMs: 30_000, durationMs: 900_000,
}
async function authorize() {
  const socket = {}
  openAdminSocket(socket, owner)
  const page = bindAdminPage(socket, owner, project, () => true)
  const draft = await managePolicy(page, { project, requestId: crypto.randomUUID(), action: "draft", terms })
  assert.ok(draft.ok)
  const current = draft.views.find(v => v.status === "draft")!
  const review = await managePolicy(page, { ...ref(current), action: "review" })
  assert.ok(review.ok)
  const reviewed = view(current.id)
  const active = await managePolicy(page, { ...ref(reviewed), action: "authorize", reviewId: reviewed.review!.id })
  assert.ok(active.ok)
  closeAdminSocket(socket)
  return view(current.id)
}
async function tick(ms = 15_000, exhausted = true) {
  now += ms
  store.save("server", { ...server, load: { ...server.load!, at: now } })
  recordPartyQuota(project, source, exhausted, now, exhausted ? now + 180_000 : undefined)
  const a = policyTick(), b = policyTick()
  assert.equal(a, b)
  await Promise.all([a, b])
}

if (restart) {
  // The memory fixture seeds the restored project with a new revision.
  // Supply its persisted revision only while that exact snapshot is loaded.
  const revision = store.documentRevision
  const restored = spyOn(store, "documentRevision").mockImplementation((kind, key) =>
    kind === "project" && key === project && saved() === before ? restart.revision : revision(kind, key))
  for (const [ns, entries] of restart.tables) for (const [key, value] of entries) privateTable(ns).set(key, value)
  await startAdminRecovery()
  const { id } = restart
  assert.equal(view(id).remaining.changes, 1)
  await tick(45_000)
  await tick()
  assert.equal(saved().models.party, source)
  assert.equal(reservations(id), 1, "Restart and Undo must not renew an episode")
  await tick(15_000, false)
  await tick(15_000, false)
  await tick()
  await tick()
  assert.equal(reservations(id), 1, "A brief recovery must not rearm")
  await tick(15_000, false)
  await tick(15_000, false)
  await tick(15_000, false)
  await tick()
  await tick()
  assert.equal(saved().models.party, target)
  assert.equal(reservations(id), 2)
  assert.equal(view(id).remaining.changes, 0)
  restored.mockRestore()
  console.log("Fresh process: Undo held until sustained recovery, then one new episode")
} else {
  await startAdminRecovery()
  await tick(0)
  assert.match(f.inspect(c, "control.policy.inspect")!.evidence.join(" "), /No standing policy is active/)
  assert.equal(f.inspect(f.context(f.manager, { project, audience: "private" }), "control.policy.inspect"), undefined)
  assert.equal(saved().models.party, source)
  const paused = await authorize()
  await policyStore.pause(c, { ...ref(paused), action: "pause" })
  await tick()
  assert.equal(reservations(paused.id), 0)
  const revoked = await authorize()
  await policyStore.revoke(c, { ...ref(revoked), action: "revoke" })
  await tick()
  assert.equal(reservations(revoked.id), 0)
  const { id } = await authorize()
  await tick()
  now += 15_000
  limited.set(source, now + 600_000)
  recordPartyQuota(project, source + ":high", true, now)
  recordPartyQuota("dock", source, true, now)
  await policyTick()
  assert.equal(reservations(id), 0, "Ticks and cached limits cannot advance a provider timestamp")
  limited.delete(source)
  await tick(61_000)
  assert.equal(reservations(id), 0, "A gap starts the interval again")
  store.state.ok = false
  await tick()
  store.state.ok = true
  assert.equal(reservations(id), 0)
  await tick(61_000)
  await tick()
  assert.equal(reservations(id), 1)
  assert.deepEqual(saved(), { ...before, archived: before.archived, models: { ...before.models, party: target } })
  assert.deepEqual(store.get("task", assignment.id), assignment)
  assert.deepEqual(store.get("quest", quest.id), quest)
  const receipt = view(id).history.at(-1)!
  assert.equal(receipt.result, "verified")
  assert.ok(receipt.operationId)
  const socket = {}
  openAdminSocket(socket, owner)
  const page = bindAdminPage(socket, owner, project, () => true)
  const undo = await undoAdmin(page, receipt.operationId)
  assert.equal(undo.status, "confirmation")
  assert.equal((await confirmAdmin(page, undo.previewId!)).status, "verified")
  closeAdminSocket(socket)
  assert.equal(saved().models.party, source)
  await tick()
  await tick()
  assert.equal(reservations(id), 1)
  const tables = ["policy_events", "policy_episodes", "admin_intent", "admin_claim", "admin_evidence",
    "admin_receipt", "admin_attempt", "admin_reversed", "admin_target"].map(ns => [ns, privateTable(ns).entries()])
  const child = spawnSync(process.execPath, [import.meta.path, "--restore"], {
    input: JSON.stringify({ at: now, id, tables, project: saved(), revision: store.documentRevision("project", project) }),
    encoding: "utf8", timeout: 30_000,
  })
  assert.equal(child.status, 0, child.stderr)
  console.log(child.stdout.trim())
  console.log("Closed page: scoped reports, concurrent ticks, one verified switch, active work preserved")
}
await stopPolicies()
listing.mockRestore()
clock.mockRestore()
