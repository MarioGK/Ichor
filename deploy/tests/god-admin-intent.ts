import assert from "node:assert/strict"
import { mock } from "bun:test"
import type { AdminResult } from "../../src/admin-protocol.ts"
import type { Message, Run } from "../../src/types.ts"
import { capabilityFixture } from "../capability-fixture.ts"

const { store, owner, member, canary } = await capabilityFixture()
const { get, save, newId } = store
const { openAdminSocket } = await import("../../src/admin/origin.ts")
const { openAdmin } = await import("../../src/admin/transport.ts")
const { acceptAdminTurn } = await import("../../src/admin/intake.ts")
const { setTurn } = await import("../../src/god/shared.ts")
const { orders } = await import("../../src/orders/say.ts")
const { runWithOwnerSocket } = await import("../../src/owner-action.ts")
const { buildTurn, godStep } = await import("../../src/god.ts")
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
// Exercise the same signed-in prompt path on both revisions before loading
// the new decision helpers. The previous God could not offer this tool.
const priority = "Set my Inbox priority to High"
const note = await send(priority)
const turn = buildTurn(current(), [note], "", { on: false, skills: [] }, undefined)
assert.ok(turn.message.includes("ichor_execute") && turn.message.includes("order.inbox.priority"),
  "Ordinary God chat must offer the Inbox priority control through ichor_execute.")

const { adminRequest, adminPlan, requestedChanges, fallback } = await import("../../src/god/admin-intent.ts")
const { adminPrompt } = await import("../../src/god/admin-prompt.ts")
const { handleAdminTurn } = await import("../../src/god/admin-turn.ts")
const execute = (id: string, value: unknown) => ({ name: "ichor_execute", arguments: { changes: [{ id, value }] } })
const ask = execute(fallback, "ask")
const high = execute("order.inbox.priority", 1)
const read = { name: "ichor_inspect", arguments: { id: fallback } }
const undo = { name: "ichor_execute", arguments: { undoOperationId: "last" } }
const stop = "Stop switching models when I run out of quota"
assert.deepEqual(adminPlan(stop, ask)?.calls, [ask])
assert.deepEqual(adminPlan(priority, high)?.calls, [high])
assert.deepEqual(requestedChanges("Turn off sounds on this device"), [{ id: "setting.ichor.look.sound", value: false }])
assert.deepEqual(requestedChanges("Set reading size to large on this phone"), [{ id: "setting.ichor.look.read", value: "large" }])
assert.deepEqual(requestedChanges("Rename this workspace to Pier"), [{ id: "setting.god.general.name", value: "Pier" }])
assert.deepEqual(requestedChanges('Set order.project.allowed.party to ["model-a"]'), [{ id: "order.project.allowed.party", value: ["model-a"] }])
const larger = execute("setting.ichor.look.read", "large")
const develop = execute("setting.god.general.branch", "develop")
const quieter = execute("setting.ichor.look.volume", 25)
for (const [text, interpretation] of [
  ["Make the text larger on this phone", larger], ["Please enlarge the font on my phone", larger],
  ["Use the develop branch for this workspace", develop], ["Switch this project to branch develop", develop],
  ["Defina o volume para 25%", quieter], ["Por favor ajuste o volume para 25%.", quieter],
] as const) {
  const preview = { ...interpretation, name: "ichor_preview" }
  assert.ok(adminRequest(text), text)
  for (const decision of [interpretation, preview]) {
    const plan = adminPlan(text, decision)
    assert.ok(plan?.review, text)
    assert.deepEqual(plan.calls, [preview])
  }
}
for (const [text, interpretation] of [
  ["Make the text larger on another phone", larger], ["Make the text smaller on this phone", larger],
  ["Make the text larger on this phone?", larger], ["Make the text larger and change volume", larger],
  ["Make the text larger on this phone", { ...larger, actor: owner.id }],
  ["Use the develop branch for workspace Harbor", develop], ["Use the release branch for this workspace", develop],
  ["Use the develop branch for this workspace", { ...develop, arguments: { changes: [{ ...develop.arguments.changes[0], target: project }] } }],
  ["Defina o volume para 50%", quieter], ["Defina o volume para 25% ou 50%", quieter],
  ["Se puder, defina o volume para 25%", quieter], ["“Defina o volume para 25%”", quieter],
  ["Make the text larger on this phone", execute("order.people.role", "owner")],
] as const) assert.equal(adminPlan(text, interpretation), undefined, text)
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
  "Build a fallback settings page", "Make the text larger on the landing page", "Fix the model switching bug"]) assert.equal(adminRequest(text), false, text)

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
const prompt = adminPrompt([note], false)
assert.ok(prompt.includes("order.inbox.priority") && prompt.length < 3000)
assert.equal(adminPrompt([{ ...note, text: "Build a settings page" }], false), "")
const sizeNote = await send("Make the text larger on this phone")
const narrow = adminPrompt([sizeNote], false)
assert.doesNotMatch(adminPrompt([{ ...sizeNote }], false), /setting\.ichor\.look\.read\|/)
save("message", { ...sizeNote, note: "done" })
assert.match(narrow, /setting\.ichor\.look\.read\|/)
assert.doesNotMatch(narrow, /setting\.god\.general\.branch\|/)
assert.ok(narrow.split("\n").filter(line => line.startsWith("setting.")).length <= 4)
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
