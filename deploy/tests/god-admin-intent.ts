import assert from "node:assert/strict"
import { mock } from "bun:test"
import type { AdminResult } from "../../src/admin-protocol.ts"
import type { Message, Run } from "../../src/types.ts"
import { capabilityFixture } from "../capability-fixture.ts"

const { store, owner, member, canary, context } = await capabilityFixture()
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
  const { admin: event, adminDevice } = JSON.parse(raw)
  if (adminDevice) {
    assert.equal(adminDevice.kind, "read")
    return 0 // No browser in this fixture. A proposal may never apply on its own.
  }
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
const scope = context(owner, { project, audience: "private" }, page)
assert.deepEqual(adminPlan(priority, high, undefined, undefined, scope)?.calls, [high])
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
const find = "Find the quota fallback setting"
const search = { name: "ichor_search", arguments: { query: "quota fallback" } }
assert.ok(adminRequest(find))
assert.deepEqual(adminPlan(find, search)?.calls, [search])
assert.equal(adminPlan(find, ask), undefined)
assert.equal(adminRequest("Find the fallback bug in the settings page"), false)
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
async function route(text: string, response: object, source?: Message) {
  const m = source ?? await send(text)
  accept(m)
  answer = response
  await godStep(current())
  const outcome = get("message", m.id)?.became
  assert.equal(outcome?.kind, "answer")
  assert.ok(outcome?.replyId)
  assert.doesNotMatch(get("message", outcome.replyId)!.text, /verified|priority|fallback|ask me/i)
  assert.equal(store.all("quest").length, count)
}
// Observe only tool names. A missing device or unavailable model may block a
// preview after validation, but cannot turn it into a write or a guessed value.
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js")
const transportSend = InMemoryTransport.prototype.send
const tools: string[] = []
InMemoryTransport.prototype.send = async function (...args) {
  const [frame] = args
  if ("method" in frame && frame.method === "tools/call") tools.push(String((frame.params as { name?: string })?.name))
  return transportSend.apply(this, args)
}
const model = "codex/gpt-6.3-astra"
const from = { id: "setting.ichor.notifications.from", value: "23:10" }
const until = { id: "setting.ichor.notifications.to", value: "06:30" }
for (const [text, changes] of [
  ["Set the Party model to " + model, [{ id: "setting.god.models.party", value: model }]],
  ["Set the Angel model to " + model, [{ id: "setting.god.models.judge", value: model }]],
  ["Set the main branch to develop", develop.arguments.changes],
  ["Change the default branch to develop", develop.arguments.changes],
  ["Set the repository to https://example.org/repo.git", [{ id: "setting.god.general.url", value: "https://example.org/repo.git" }]],
  ["Set the live version address to https://example.org/health", [{ id: "setting.god.live.site", value: "https://example.org/health" }]],
  ["Set the quiet hours start time to 23:10", [from]],
  ["Set the quiet hours end time to 06:30", [until]],
  ["Set quiet hours from 23:10 to 06:30 on this phone", [from, until]],
  ["Change quiet hours between 23:10 and 06:30 on this device", [from, until]],
  ["Turn off care at night", [{ id: "setting.god.routines.night", value: false }]],
  ["Disable night care", [{ id: "setting.god.routines.night", value: false }]],
  ["Please enlarge the font on my phone", larger.arguments.changes],
  ["Use the develop branch for this workspace", develop.arguments.changes],
  ["Defina o volume para 25%", quieter.arguments.changes],
] as const) {
  const m = await send(text)
  const hints = adminPrompt([m], false)
  const lines = hints.split("\n").filter(line => /^(?:setting|order|control|move)\./.test(line))
  assert.ok(lines.length <= 4, text)
  for (const { id } of changes) assert.ok(lines.some(line => line.startsWith(id + "|")), text)
  for (const forbidden of [text, owner.session, canary, model, "hidden-worker", "example.org", "inverse", "23:10", "06:30"])
    assert.ok(!hints.includes(forbidden), text)
  assert.doesNotMatch(adminPrompt([m], true), /Relevant controls|ichor_execute/)
  const preview = { name: "ichor_preview", arguments: { changes } }
  const before = tools.length
  await route(text, { admin: preview }, m)
  assert.deepEqual(tools.slice(before), ["ichor_preview"], text)
}
const sharedInput = { project: "harbor", id: newId(), text: priority }
await runWithOwnerSocket(owner, "say", sharedInput, () => orders.say(sharedInput, owner, page))
const sharedHint = adminPrompt([get("message", sharedInput.id)!], false)
assert.doesNotMatch(sharedHint, /Relevant controls|order\.inbox|ichor_execute/)
assert.ok(!sharedHint.includes(canary) && !sharedHint.includes(owner.session))

const protectedNote = await send("Explain setting.god.rent.key")
const protectedPrompt = adminPrompt([protectedNote], false)
assert.match(protectedPrompt, /setting\.god\.rent\.key\|[^\n]+explain only/)
assert.ok(!protectedPrompt.includes(canary))
save("message", { ...protectedNote, note: "done" })
const staleNote = await send(priority)
const staleRun = accept(staleNote)
save("message", { ...staleNote, text: "Set my Inbox priority to Normal" })
const beforeUnsafe = tools.length
answer = { admin: high }
await godStep(current())
assert.equal(rank(), 0)
assert.equal(get("message", staleNote.id)?.text, "Set my Inbox priority to Normal")
await handleAdminTurn(staleRun, high)
assert.equal(rank(), 0)
for (const text of [priority + " and build a dashboard", "Build a dashboard and " + priority,
  "“" + priority + "”", priority + "?", "He wrote “" + priority + "”"]) {
  await route(text, { admin: high })
  assert.equal(rank(), 0)
}
const { readPlanReply } = await import("../../src/god/brainstorm-turn.ts")
const draft = { id: newId(), by: owner.id, version: 0, updated: Date.now(), projects: [project], turns: [] }
const idea = { phase: "ideas", text: priority, question: "Which scope?", choices: [
  { label: "Here", detail: "This workspace" }, { label: "All", detail: "Every workspace" }] }
assert.ok(readPlanReply(draft, JSON.stringify(idea)))
assert.equal(readPlanReply(draft, JSON.stringify({ ...idea, admin: high })), undefined)
assert.equal(tools.length, beforeUnsafe)
InMemoryTransport.prototype.send = transportSend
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
for (const text of ["Remind me to change the Party model tomorrow", "Schedule a weekly check of quiet hours",
  "Add a to-do to check the repository", "Fix the settings dialog", "Enable sounds by default for new users"]) {
  assert.equal(adminPrompt([{ ...note, text }], false), "", text)
  assert.equal(adminRequest(text), false, text)
}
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
