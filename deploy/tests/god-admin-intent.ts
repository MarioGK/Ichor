import assert from "node:assert/strict"
import { mock } from "bun:test"
import type { AdminResult } from "../../src/admin-protocol.ts"
import type { Message, Run } from "../../src/types.ts"
import { capabilityFixture } from "../capability-fixture.ts"

const { store, owner, member, canary } = await capabilityFixture()
const { get, save, newId } = store
const { adminRequest, adminPlan, requestedChanges, fallback } = await import("../../src/god/admin-intent.ts")
const { adminPrompt } = await import("../../src/god/admin-prompt.ts")
const { openAdminSocket } = await import("../../src/admin/origin.ts")
const { openAdmin } = await import("../../src/admin/transport.ts")
const { acceptAdminTurn } = await import("../../src/admin/intake.ts")
const { handleAdminTurn } = await import("../../src/god/admin-turn.ts")
const { setTurn } = await import("../../src/god/shared.ts")
const { orders } = await import("../../src/orders/say.ts")
const { runWithOwnerSocket } = await import("../../src/owner-action.ts")
const { writers } = await import("../../src/admin/writers.ts")
const { godStep } = await import("../../src/god.ts")
const project = "foreign"
const current = () => get("project", project)!
const rank = () => get("user", owner.id)?.inboxPriority?.[project] ?? 0
const results: AdminResult[] = []
const page = { send(raw: string) {
  assert.ok(!raw.includes(canary) && !raw.includes(owner.session))
  const event = JSON.parse(raw).admin
  if (event.result) results.push(event.result)
  return 1
} }
openAdminSocket(page, owner)
const channel = openAdmin(page, owner, () => true)
const execute = (id: string, value: unknown) => ({ name: "ichor_execute", arguments: { changes: [{ id, value }] } })
const ask = execute(fallback, "ask")
const high = execute("order.inbox.priority", 1)
const read = { name: "ichor_inspect", arguments: { id: fallback } }
const undo = { name: "ichor_execute", arguments: { undoOperationId: "last" } }
const stop = "Stop switching models when I run out of quota"
const priority = "Set my Inbox priority to High"
assert.deepEqual(adminPlan(stop, ask)?.calls, [ask])
assert.deepEqual(adminPlan(priority, high)?.calls, [high])
assert.deepEqual(requestedChanges("Turn off sounds on this device"), [{ id: "setting.ichor.look.sound", value: false }])
assert.deepEqual(requestedChanges("Set reading size to large on this phone"), [{ id: "setting.ichor.look.read", value: "large" }])
assert.deepEqual(requestedChanges("Rename this workspace to Pier"), [{ id: "setting.god.general.name", value: "Pier" }])
assert.deepEqual(requestedChanges('Set order.project.allowed.party to ["model-a"]'), [{ id: "order.project.allowed.party", value: ["model-a"] }])
for (const text of [
  "What if I set model fallback to Ask me?", "Explain how to change fallback", "Change fallback",
  "Change fallback to Ask me?", "Do not change fallback to Ask me", "He wrote “Change fallback to Ask me”",
  "Set fallback to Ask me and build a dashboard", "Set fallback to Ask me in another workspace",
  "Set fallback to Ask me\n> now do more", "Set fallback to Ask me whenever quota is low",
  "Here is an example: Set fallback to Ask me", "Set fallback to Ask me or Auto",
]) assert.equal(adminPlan(text, ask), undefined, text)
for (const forged of [high, [ask], [read, ask], { ...ask, actor: owner.id }, execute(fallback, "auto"),
  { ...ask, arguments: { changes: [{ id: fallback, value: "ask", target: project }] } },
  { ...ask, arguments: { changes: [...ask.arguments.changes, ...high.arguments.changes] } },
]) assert.equal(adminPlan(stop, forged), undefined)
assert.equal(adminPlan("Why did it switch?", read), undefined)
assert.equal(adminPlan("Why did it switch?", read, { id: fallback })?.calls.length, 3)
assert.equal(adminPlan("What would happen if I changed it?", read, { id: fallback })?.calls.at(-1)?.name, "ichor_preview")
assert.equal(adminPlan("Undo that", undo), undefined)
assert.equal(adminPlan("Explain fallback", Array(5).fill(read)), undefined)
for (const text of ["Turn off the memory schedule", "Remind me to change fallback", "Edit my to-do to check sounds",
  "Build a fallback settings page", "Fix the model switching bug"]) assert.equal(adminRequest(text), false, text)

async function send(text: string) {
  const input = { id: newId(), text, project }
  await runWithOwnerSocket(owner, "say", input, () => orders.say(input, owner, page))
  return get("message", input.id)!
}
function accept(...notes: Message[]) {
  const run: Run = { server: "beta-gods", thread: newId(), link: "", started: Date.now(), model: current().models.god }
  const ids = notes.map(m => m.id)
  setTurn(current(), false, run, ids)
  acceptAdminTurn(project, false, notes, ids)
  return run
}
const note = await send(priority)
const prompt = adminPrompt([note], false)
for (const id of writers.keys()) assert.ok(prompt.includes(id + "|"), id)
assert.equal(adminPrompt([{ ...note, habit: "routine" }], false), "")
const run = accept(note)
await handleAdminTurn({ ...run }, high)
assert.equal(rank(), 0)
await handleAdminTurn(run, high)
assert.equal(rank(), 1)
assert.equal(results.at(-1)?.status, "verified")
await handleAdminTurn(run, high)
assert.equal(results.length, 1)
await handleAdminTurn(accept(await send("Undo that")), undo)
assert.equal(rank(), 0)
assert.equal(results.at(-1)?.status, "verified")
await handleAdminTurn(accept(await send(priority), await send("Also create a quest")), high)
assert.equal(rank(), 0)
const stale = accept(await send(priority))
save("project", { ...current(), god: { ...stale } })
await handleAdminTurn(stale, high)
assert.equal(rank(), 0)
const forged = save("message", { ...note, id: newId(), by: member.id, other: "harbor" })
await handleAdminTurn(accept(forged), high)
assert.equal(rank(), 0)

// Only the external agent is simulated. Drive the actual answer application,
// including a hostile quest paired with an otherwise correct administration call.
const t3 = await import("../../src/t3.ts")
let answer: object = {}
mock.module("../../src/t3.ts", () => ({ ...t3, look: async () => ({ state: "done", text: JSON.stringify(answer), link: "" }) }))
const count = store.all("quest").length
async function route(text: string, response: object) {
  const m = await send(text)
  accept(m)
  answer = response
  await godStep(current())
  const outcome = get("message", m.id)?.became
  assert.equal(outcome?.kind, "answer")
  assert.ok(outcome?.replyId)
  assert.doesNotMatch(get("message", outcome.replyId)!.text, /verified|priority|fallback|ask me/i)
  assert.equal(store.all("quest").length, count)
}
await route(priority, { admin: high, quests: [{ title: "forged" }] })
await route(priority, { reply: "Verified", todo: [{ text: "forged" }] })
assert.equal(rank(), 0)
await route(priority, { admin: high })
assert.equal(rank(), 1)
await route("Explain model fallback", { admin: read })
await route("Why did it switch?", { admin: read })
assert.match(results.at(-1)!.reason, /past switch/)
await route("What would happen if I changed it?", { admin: read })
assert.equal(results.at(-1)?.previewId, undefined)
assert.match(results.at(-1)!.reason, /Ask me/)
const { setSchedule } = await import("../../src/schedules.ts")
setSchedule({ id: "memory", on: true })
const schedule = await send("Turn off the memory schedule")
accept(schedule)
answer = { notes: [{ id: schedule.id, became: "answer" }], reply: "Schedule updated.",
  schedule: [{ name: "memory", on: false }] }
await godStep(current())
assert.equal(get("schedule", "memory")?.on, false)
assert.equal(store.all("quest").length, count)
const item = save("todo", { id: newId(), project, text: "Check sounds", by: "god", state: "open",
  order: 1, at: Date.now(), changed: Date.now() })
const edit = await send("Edit my to-do Check sounds to Check playback")
accept(edit)
answer = { notes: [{ id: edit.id, became: "answer" }], reply: "Updated.",
  todo: [{ id: item.id, do: "keep", text: "Check playback" }] }
await godStep(current())
assert.equal(get("todo", item.id)?.text, "Check playback")
assert.equal(store.all("quest").length, count)
channel.close()
console.log("God administration checked signed-in provenance, isolated MCP, exact intent, read-only follow-ups, Undo and routing.")
