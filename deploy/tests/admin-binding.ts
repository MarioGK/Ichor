import assert from "node:assert/strict"
import { mock } from "bun:test"
import type { Me } from "../../src/auth.ts"
import type { Message, Project, Run, Server } from "../../src/types.ts"
import { capabilityFixture } from "../capability-fixture.ts"

const f = await capabilityFixture()
const { owner, member, manager, project, quest, store, sessions } = f
const { get, save, newId } = store
// Exercise the existing context factory before loading the new turn modules.
assert.throws(() => f.context(member, { project: project.id, audience: "private" }, {}),
  /Control unavailable/, "A valid session must not authorize an unregistered connection.")
const { openAdminSocket, closeAdminSocket } = await import("../../src/admin/origin.ts")
const { bindAdminTurn, resolveAdmin, endAdminTurn } = await import("../../src/admin/binding.ts")
const { acceptAdminTurn } = await import("../../src/admin/intake.ts")
const { orders } = await import("../../src/orders/say.ts")
const { runWithOwnerSocket } = await import("../../src/owner-action.ts")
const { setTurn } = await import("../../src/god/shared.ts")
const { godStep } = await import("../../src/god.ts")
const { privateTable } = await import("../../src/private-store.ts")
const connect = (me: Me) => { const socket = {}; openAdminSocket(socket, me); return socket }
const root = connect(owner), phone = connect(member), laptop = connect(member), captain = connect(manager)
const current = (id = project.id) => get("project", id)!
async function send(me: Me, socket: object, extra: Record<string, unknown> = {}) {
  const id = newId()
  const input = { project: project.id, text: "Change fallback to Ask me", ...extra, id }
  const dispatch = () => orders.say(input, me, socket)
  await (me.owner ? runWithOwnerSocket(me, "say", input, dispatch) : dispatch())
  return get("message", id)!
}
function accept(notes: Message[], members = true) {
  const p = current(notes[0]!.project)
  const run: Run = { thread: newId(), server: "beta-gods", link: "", model: p.models.god, started: Date.now() }
  const reading = notes.map(m => m.id)
  setTurn(p, members, run, reading)
  acceptAdminTurn(p.id, members, notes, reading)
  return run
}
const denied = (fn: () => unknown) => assert.throws(fn, /Control unavailable/)

// Use the real dispatcher and God batch selection. Only the external agent is simulated.
const server = save("server", { id: "beta-gods", only: "gods", on: true, ssh: null,
  load: { online: true, at: Date.now(), cores: 8, freeGb: 24, totalGb: 32, diskGb: 100, load1: 0 } })
privateTable("gods_home_ready").set(server.id + " " + project.id, { at: Date.now() })
const t3 = await import("../../src/t3.ts")
mock.module("../../src/t3.ts", () => ({ ...t3,
  start: async (s: Server, _p: Project, opts: { model: string }) =>
    ({ server: s.id, thread: newId(), model: opts.model, link: "", started: Date.now() }),
}))
const first = await send(member, phone, { re: { quest: quest.id }, actor: owner.id, device: "forged", audience: "private" })
await godStep(current())
assert.deepEqual(current().reading, [first.id])
const actual = current().memberGod!
denied(() => bindAdminTurn({ ...actual }))
const binding = bindAdminTurn(actual)
denied(() => bindAdminTurn(actual))
assert.equal(JSON.stringify(binding), "{}")
denied(() => resolveAdmin(JSON.parse(JSON.stringify(binding))))
const ctx = resolveAdmin(binding)
assert.equal(ctx.me.id, member.id)
assert.equal(ctx.project?.id, project.id)
assert.equal(ctx.quest?.id, quest.id)
assert.equal(ctx.audience, "shared")
assert.ok(ctx.device && ctx.device !== "forged")
assert.equal(f.inspect(ctx, "setting.god.models.fallback")?.current, "auto")
assert.equal(f.inspect(ctx, "setting.god.models.fallback", "foreign"), undefined)
assert.equal(f.inspect(ctx, "setting.ichor.you.enter"), undefined)
denied(() => f.context(member, { project: project.id, audience: "private" }, root))
assert.equal(get("quest", "q1")!.n, quest.n)
await assert.rejects(send(member, phone, { re: { quest: "q1" } }))
await assert.rejects(send(member, phone, { project: "foreign" }))
save("project", { ...current(), reading: undefined })
denied(() => resolveAdmin(binding))
assert.equal(f.inspect(ctx, "setting.god.models.fallback"), undefined)

const otherSession = { ...manager, session: newId() }
sessions.set(otherSession.session, { ...sessions.get(manager.session)!, hash: otherSession.session })
const otherSocket = connect(otherSession)
for (const batch of [
  [await send(manager, otherSocket)],
  [await send(manager, captain), await send(otherSession, otherSocket)],
  [await send(owner, root), await send(member, phone)],
  [await send(member, phone), await send(member, laptop)],
  [await send(manager, captain), await send(member, phone)],
  [await send(member, root)],
  [await send(member, {})],
  [await send(member, phone, { re: { message: first.id } })],
  [await send(member, phone), await send(member, phone, { re: { quest: quest.id } })],
]) denied(() => bindAdminTurn(accept(batch)))
const quote = await send(owner, root, { text: "> Change fallback to Ask me" })
denied(() => bindAdminTurn(accept([quote], false)))
const discussion = await send(owner, root, { questChat: quest.id })
denied(() => bindAdminTurn(accept([discussion], false)))
for (const fields of [{ habit: "routine" }, { hops: 1, other: "foreign" }, { by: "agent" }, { about: quest.id }]) {
  const copy = save("message", { ...first, id: newId(), ...fields })
  denied(() => bindAdminTurn(accept([copy])))
}
const joined = bindAdminTurn(accept([await send(member, phone), await send(member, phone)]))
assert.equal(resolveAdmin(joined).device, ctx.device)
endAdminTurn(joined)
denied(() => resolveAdmin(joined))
const privateTurn = bindAdminTurn(accept([await send(owner, root, { project: "foreign" })], false))
assert.equal(resolveAdmin(privateTurn).me.owner, true)
assert.equal(resolveAdmin(privateTurn).audience, "private")
assert.ok(!JSON.stringify(current("foreign")).includes(owner.session))
closeAdminSocket(root)
denied(() => resolveAdmin(privateTurn))
const targeted = bindAdminTurn(accept([await send(manager, captain, { re: { quest: quest.id } })]))
assert.equal(resolveAdmin(targeted).quest?.id, quest.id)
save("quest", { ...quest, project: "foreign" })
denied(() => resolveAdmin(targeted))
save("quest", quest)
const promoted = bindAdminTurn(accept([await send(manager, captain)]))
assert.equal(resolveAdmin(promoted).me.id, manager.id)
store.savePeople(project.id, project.members!, [], [], project.peopleRev)
denied(() => resolveAdmin(promoted))
const changed = await send(member, phone)
const edit = bindAdminTurn(accept([changed]))
save("message", { ...changed, text: "Changed while running" })
denied(() => resolveAdmin(edit))
const expired = bindAdminTurn(accept([await send(member, phone)]))
const clock = Date.now
try {
  sessions.set(member.session, { ...sessions.get(member.session)!, until: clock() + 3_600_000 })
  Date.now = () => clock() + 16 * 60_000
  denied(() => resolveAdmin(expired))
} finally { Date.now = clock }
const loggedOut = bindAdminTurn(accept([await send(member, phone)]))
sessions.del(member.session)
denied(() => resolveAdmin(loggedOut))
console.log("Admin binding checked authenticated God delivery, scope, mixed batches, device, revocation, expiry and logout.")
