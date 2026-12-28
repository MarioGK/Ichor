import assert from "node:assert/strict"
import type { Me } from "../../src/auth.ts"
import type { PolicyCommand, PolicyReply, PolicyTerms } from "../../src/policy-protocol.ts"
import type { AdminBinding } from "../../src/admin/binding.ts"
import { capabilityFixture } from "../capability-fixture.ts"

assert(await Bun.file(new URL("../../src/policies/manage.ts", import.meta.url)).exists(),
  "No private policy management channel exists.")
const f = await capabilityFixture()
const { owner, store } = f
const { registry, sourceKey } = await import("../../src/capabilities/registry.ts")
const { managePolicy } = await import("../../src/policies/manage.ts")
const { openAdmin } = await import("../../src/admin/transport.ts")
const { openAdminSocket, closeAdminSocket } = await import("../../src/admin/origin.ts")
const { bindAdminTurn, bindAdminPage } = await import("../../src/admin/binding.ts")
const { captureAdminNote, acceptAdminTurn } = await import("../../src/admin/intake.ts")
const { docsFor } = await import("../../src/shared.ts")
const project = "foreign"
const replacement = "codex/gpt-5.4"
store.save("project", { ...store.get("project", project)!, allowed: { party: [replacement] }, care: false })
const terms: PolicyTerms = { project, maxActions: 2, cooldownMs: 60000, durationMs: 3600000,
  budget: { changes: 2, usdCents: 0 }, actions: [{ id: "setting.god.models.party", value: replacement }],
  conditions: [{ kind: "partyQuotaExhausted", sustainedMs: 60000 }, { kind: "replacementAvailable" }] }
const command = (data: object) => ({ requestId: crypto.randomUUID(), project, ...data } as PolicyCommand)
function denied(r: PolicyReply) {
  assert.equal(r.ok, false)
  assert.deepEqual(r.views, [])
}
function connect(me: Me) {
  const frames: string[] = []
  const page = { send(text: string) { frames.push(text); return text.length } }
  openAdminSocket(page, me)
  const channel = openAdmin(page, me, () => true)
  async function send(data: object, workspace = project): Promise<PolicyReply> {
    const cmd = command({ project: workspace, ...data })
    const input = { kind: "policy", project: workspace, requestId: cmd.requestId, command: cmd }
    const count = frames.length
    await channel.receive(input, Buffer.byteLength(JSON.stringify(input)))
    assert.equal(frames.length, count + 1)
    const event = JSON.parse(frames.at(-1)!).admin
    assert.equal(event.kind, "policy")
    assert.equal(event.actorId, me.id)
    assert.equal(event.project, workspace)
    assert.equal(event.requestId, cmd.requestId)
    return event.reply
  }
  return { page, channel, frames, send, close() { channel.close(); closeAdminSocket(page) } }
}
const first = connect(owner), second = connect(owner), manager = connect(f.manager)
function turn(text: string, workspace = project, routine = false) {
  const note = store.save("message", { id: store.newId(), project: workspace, by: owner.id, from: "you",
    text, note: "open", at: Date.now(), ...(routine && { habit: "scheduled" }) })
  captureAdminNote(first.page, owner, note, text)
  const run = { thread: store.newId(), server: "worker", link: "", model: f.project.models.god, started: Date.now() }
  const reading = [note.id]
  store.save("project", { ...store.get("project", workspace)!, god: run, reading })
  acceptAdminTurn(workspace, false, [note], reading)
  return bindAdminTurn(run)
}
try {
  const c = f.context(owner, { project, audience: "private" })
  const shared = f.context(owner, { project: "harbor", audience: "shared" })
  const scoped = f.context(f.manager, { project: "harbor", audience: "private" })
  for (const action of ["inspect", "draft", "edit", "review", "authorize", "pause", "revoke", "undo"]) {
    const id = "control.policy." + action
    const entry = registry.find(e => e.id === id)!
    assert(entry && !entry.policyEligible && entry.scope === "workspace")
    assert.equal(entry.risk, action === "inspect" ? "read" : "protected")
    assert(entry.sources.map(sourceKey).includes(id))
    if (action === "inspect") assert(entry.sources.map(sourceKey).includes("setting.god.routines.policies"))
    const result = f.inspect(c, id)!
    assert.equal(result.canChange, false)
    assert.deepEqual(result.effective, [])
    assert.equal(result.link, "#w/foreign/setup/routines/policies")
    assert.equal(f.inspect(shared, id), undefined)
    assert.equal(f.inspect(scoped, id), undefined)
    assert.equal(f.inspect(c, id, "dock"), undefined)
    assert(!entry.adapter.validate(c, { id, value: null }).ok)
  }
  const inspect = { action: "inspect" }
  assert.deepEqual(await first.send(inspect), { ok: true, views: [] })
  denied(await manager.send(inspect, "harbor"))
  denied(await managePolicy({} as AdminBinding, command(inspect)))
  denied(await managePolicy(turn("Check controls", "harbor"), command({ ...inspect, project: "harbor" })))
  assert.throws(() => turn("> authorize"))
  assert.throws(() => turn("Draft a policy", project, true))
  const god = turn("Propose a Party fallback")
  const draft = { action: "draft", terms }
  for (const invalid of [
    { ...draft, grant: true }, { ...draft, source: "human" }, { ...draft, planFirst: true },
    { ...draft, terms: { ...terms, project: "dock" } }, { ...draft, terms: { ...terms, budget: null } },
    { ...draft, terms: { ...terms, actions: [{ id: "control.policy.authorize", value: true }] } },
    { ...draft, terms: { ...terms, actions: [{ id: "setting.god.models.party", value: "codex/other" }] } },
    { ...inspect, id: null }, { ...inspect, project: "dock" }, { ...inspect, id: f.canary },
    { ...inspect, id: "x".repeat(65537) }, { action: "constructor" },
  ]) denied(await managePolicy(god, command(invalid)))
  const cmd = command(draft)
  const envelope = { kind: "policy", project, requestId: cmd.requestId, command: cmd }
  const count = first.frames.length
  for (const fields of [{ actorId: owner.id }, { project: "dock" }, { requestId: "other" }])
    await first.channel.receive({ ...envelope, ...fields }, 512)
  await first.channel.receive(envelope, 65537)
  assert.equal(first.frames.length, count)
  assert.deepEqual((await first.send(inspect)).views, [])
  const proposed = await managePolicy(god, cmd)
  assert(proposed.ok)
  const view = proposed.views[0]!
  assert.equal(view.status, "draft")
  for (const value of [view.review, view.authorizedAt, view.expiresAt, view.evidence, view.nextAllowedAt])
    assert.equal(value, null)
  assert.deepEqual((await managePolicy(god, command(inspect))).views, proposed.views)
  assert.equal(second.frames.length, 0)
  const ref = { id: view.id, revision: view.revision }
  const review = { action: "review", ...ref }
  const reviewed = (await first.send(review)).views[0]!
  assert.deepEqual(reviewed.review?.terms, terms)
  const authorize = { action: "authorize", ...ref, reviewId: reviewed.review!.id }
  for (const action of ["review", "authorize", "pause", "edit", "revoke", "undo"])
    denied(await managePolicy(god, command({ ...authorize, action })))
  denied(await second.send(authorize))
  denied(await first.send({ ...authorize, reviewId: "wrong" }))
  denied(await first.send({ ...authorize, revision: 0 }))
  denied(await first.send({ ...authorize, confirmed: true }))
  denied(await first.send({ ...inspect, id: view.id }, "dock"))
  assert.equal((await first.send(authorize)).views[0]?.status, "active")
  assert.equal((f.inspect(c, "control.policy.inspect")!.effective as unknown[]).length, 1)
  denied(await first.send({ action: "undo", ...ref, operationId: "unrelated" }))
  const edited = (await first.send({ action: "edit", ...ref, terms: { ...terms, maxActions: 1 } })).views[0]!
  assert.equal(edited.status, "draft")
  assert.equal(edited.review, null)
  denied(await first.send(authorize))
  denied(await first.send({ action: "pause", ...ref }))
  const paused = (await first.send({ action: "pause", ...ref, revision: edited.revision })).views[0]!
  assert.equal(paused.status, "paused")
  assert.equal((await first.send({ action: "revoke", ...ref, revision: paused.revision })).views[0]?.status, "revoked")
  assert.equal(store.get("project", project)?.care, false)
  assert.equal(store.get("project", project)?.models.party, f.project.models.party)
  for (const secret of [view.id, authorize.reviewId, owner.session])
    assert(!JSON.stringify([docsFor(owner), docsFor(f.member), manager.frames]).includes(secret))
  const binding = bindAdminPage(first.page, owner, project, () => true)
  f.sessions.del(owner.session)
  denied(await managePolicy(binding, command(inspect)))
  denied(await managePolicy(god, command(inspect)))
  const n = first.frames.length
  await first.channel.receive(envelope, 512)
  assert.equal(first.frames.length, n)
  assert.equal(f.inspect(c, "control.policy.inspect"), undefined)
} finally {
  first.close()
  second.close()
  manager.close()
  f.close()
}
console.log("Eight private policy controls, inactive God draft, exact owner review, malformed requests and revocation checked.")
