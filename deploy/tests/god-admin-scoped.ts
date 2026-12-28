import assert from "node:assert/strict"
import type { Change, Context } from "../../src/capabilities/types.ts"
import type { AdminResult } from "../../src/admin-protocol.ts"
import type { Quest, Run } from "../../src/types.ts"
import { adminFixture } from "../admin-fixture.ts"

const f = await adminFixture()
const { adminPlan, adminRequest } = await import("../../src/god/admin-intent.ts")
const call = (x: Change, name = "ichor_execute") => ({ name, arguments: { changes: [x] } })
const habit = { id: "order.habit", value: { id: f.habit.id, on: true } }
const enable = "Enable the existing habit Review"
// Exercise the previous public boundary before importing any new helper.
assert.deepEqual(adminPlan(enable, call(habit), undefined, undefined, f.context())?.calls, [call(habit)], enable)

const { resolveScoped } = await import("../../src/god/admin-scoped.ts")
const { registry } = await import("../../src/capabilities/registry.ts")
const { writers } = await import("../../src/admin/writers.ts")
const { describeControl } = await import("../../src/admin/mcp-catalog.ts")
const { context } = await import("../../src/capabilities/access.ts")
const { writerHints } = await import("../../src/god/admin-catalog.ts")
const { handleAdminTurn } = await import("../../src/god/admin-turn.ts")
const { captureAdminNote, acceptAdminTurn } = await import("../../src/admin/intake.ts")
const { openAdminSocket, closeAdminSocket } = await import("../../src/admin/origin.ts")
const { openAdmin } = await import("../../src/admin/transport.ts")
const { newId } = f.store
const target = f.quest.id
const model = "codex/gpt-6.3-astra"
const todo = { id: "order.todo", value: { id: f.todo.id, changed: f.todo.changed, when: { after: target } } }
const reminder = "Set the reminder for to-do Review after quest #1"
const editableTodo = registry.find(e => e.id === "order.todo")?.risk === "consequential"
type Example = [Change, string, string, Partial<Quest>?]
const cases: Example[] = [
  [habit, enable, "Resume saved routine named Review"],
  [{ id: "order.schedule", value: { id: "learn", on: false } }, "Pause the built-in schedule Learning", "Disable saved schedule Learn"],
  [{ id: "order.server.quiet", target: "worker", value: { on: true, days: 8 } },
    "Enable settling quiet threads on worker after 8 days", "Turn on quiet threads for server worker after 8 days"],
  [{ id: "setting.ichor.servers.use", target: "worker", value: false }, "Disable server Worker", "Turn off the machine worker"],
  [{ id: "setting.god.servers.servers", value: ["worker"] }, "Set workspace servers to worker", "Replace the workspace servers with worker"],
  [{ id: "order.model.star", value: { model, on: true } }, "Star " + model, "Favorite the model " + model],
  [{ id: "setting.god.models.voiceDelivery", value: { model, mode: "audio" } },
    "Set voice delivery for " + model + " to audio", "Change the voice input for " + model + " to audio"],
  [{ id: "order.inbox.priority", value: 1 }, "Set my Inbox priority to High", "Change inbox priority for this workspace to high"],
  [{ id: "control.effects.anyway", value: true }, "Enable show effects anyway", "Turn on effects anyway on this phone"],
  [{ id: "control.voice.speed", value: 1.5 }, "Set voice playback speed to 1.5x", "Switch voice message playback speed to 1.5× on this device"],
  [{ id: "move.pause", target, value: true }, "Pause quest #1", "Pause quest named Pier"],
  [{ id: "move.resume", target, value: true }, "Resume quest 1", "Resume #1", { state: "paused", before: "asking" }],
  [{ id: "move.again", target, value: true }, "Retry quest #1", "Try quest Pier again", { state: "stopped" }],
  [{ id: "move.first", target, value: true }, "Prioritize quest 1", "Put #1 first", { state: "posted" }],
  [{ id: "move.anyway", target, value: true }, "Start quest 1 anyway", "Start quest Pier anyway", { state: "posted" }],
  [{ id: "move.model", target, value: "codex/gpt-5" }, "Set fallback model for quest 1 to codex/gpt-5",
    "Use codex/gpt-5 as replacement model for #1", { state: "working", wants: { tier: "party", model: "waiting", models: [] } }],
  [{ id: "move.later", target, value: true }, "Make a follow-up quest for quest 1", "Create a follow-up from #1",
    { state: "delivered", findings: [{ n: 1, open: true, rounds: [1], weight: "later", text: "Check labels" }] }],
]
if (editableTodo) cases.push([todo, reminder, "Change trigger on my open todo Review to after #1"])
else {
  assert.equal(registry.find(e => e.id === "order.todo")?.risk, "read")
  assert.equal(resolveScoped(reminder, f.context()).kind, "clarify")
  assert.equal(adminPlan(reminder, call(todo), undefined, undefined, f.context()), undefined)
}
for (const [role, key] of [["Angel", "judge"], ["Party", "party"], ["God", "god"], ["Helper", "helper"], ["Leader", "leader"]] as const) {
  const id = key === "party" ? "order.project.allowed.party" : "control.models.allowed." + key
  cases.push([{ id, value: [model] }, "Set " + role + " alternatives to " + model, "Change " + role + " backup models to " + model])
  if (key !== "god") cases.push([{ id: "order.quest.model." + key, target, value: model },
    "Set the " + role + " model for quest #1 to " + model, "Use " + model + " as " + role + " model on quest Pier"])
}

const scopedSettings = ["setting.god.models.voiceDelivery", "setting.god.servers.servers", "setting.ichor.servers.use"]
assert.deepEqual(cases.map(([x]) => x.id).sort(),
  [...writers.keys()].filter(id => !id.startsWith("setting.") || scopedSettings.includes(id)).sort())
try {
  for (const [x, text, paraphrase, stage] of cases) {
    f.save("quest", { ...f.quest, ...stage })
    const c = f.context()
    const scope = x.target === target ? context(f.owner, { project: f.project.id, quest: target, audience: "private" }) : c
    const row = describeControl(scope, x.id, x.target)
    assert.ok(row?.mode === "one-off" && row.change && row.canChange, x.id)
    for (const words of [text, paraphrase]) {
      assert.ok(adminRequest(words), words)
      assert.deepEqual(resolveScoped(words, c), { kind: "exact", changes: [x] }, words)
      for (const name of ["ichor_preview", "ichor_execute"]) {
        const plan = (change: Change) => adminPlan(words, call(change, name), undefined, undefined, c)
        assert.deepEqual(plan(x)?.calls, [call(x, name)], words)
        assert.equal(plan({ ...x, target: x.target === "worker" ? "hidden-worker" : "q1" }), undefined, words)
        assert.equal(plan({ ...x, value: "substitution" }), undefined, words)
        assert.equal(plan({ ...x, id: "setting.god.general.name" }), undefined, words)
      }
    }
  }
  f.save("quest", f.quest)
  const c = f.context()
  // This isolated fixture deliberately omits one registered writer. No
  // adapter validation alone may authorize its otherwise correct proposal.
  const writer = writers.get(habit.id)!
  assert.ok(writers instanceof Map)
  try {
    writers.delete(habit.id)
    assert.equal(describeControl(c, habit.id)?.mode, "read-only")
    assert.equal(resolveScoped(enable, c).kind, "clarify")
    assert.equal(adminPlan(enable, call(habit), undefined, undefined, c), undefined)
  } finally { writers.set(habit.id, writer) }
  const unavailable = (s: string, scope: Context = c) => assert.notEqual(resolveScoped(s, scope).kind, "exact", s)
  for (const s of ["Pause the memory schedule", "Turn off the memory schedule", "Remind me to check sounds", "Edit my to-do Review"])
    assert.equal(resolveScoped(s, c).kind, "none", s)
  for (const s of ["Enable existing habit weekly", "Disable server hidden-worker", "Enable quiet threads on worker",
    "Set existing schedule threads model to " + model, "Change existing routine Review time to 08:00", "Set Party alternatives to",
    "Pause quest 2", "Pause quest local", "Resume quest 1", "Pause this quest", "Enable existing habit Review and fix the sidebar",
    "Set reminder for todo Review at 08:30", "Turn on effects anyway on another phone", "Plan first: " + enable,
    enable + "?", "“" + enable + "”", "If possible, " + enable]) unavailable(s)
  assert.deepEqual(resolveScoped("Change existing habit Review time zone to UTC", c),
    { kind: "exact", changes: [{ id: "order.habit", value: { id: "weekly", tz: "UTC" } }] })
  assert.deepEqual(resolveScoped("Set existing schedule memory timing to weekdays at 07:30", c),
    { kind: "exact", changes: [{ id: "order.schedule", value: { id: "memory", when: { days: [1, 2, 3, 4, 5], at: "07:30" } } }] })
  const q = context(f.owner, { project: f.project.id, quest: target, audience: "private" })
  assert.deepEqual(resolveScoped("Pause this quest", q), { kind: "exact", changes: [{ id: "move.pause", target, value: true }] })
  f.save("quest", { ...f.quest, id: "other", n: 2 })
  unavailable("Pause quest 2", q)
  unavailable("Pause quest Pier")
  unavailable(enable, context(f.member, { project: f.sharedProject.id, audience: "private" }))
  unavailable(enable, context(f.owner, { project: "foreign", audience: "private" }))
  unavailable(enable, context(f.owner, { project: f.project.id, audience: "shared" }))
  unavailable(enable, { ...c })
  unavailable("Set voice playback speed to 2x", { ...c, device: "substitute" })
  f.save("habit", { ...f.habit, id: "duplicate" })
  unavailable(enable)
  if (editableTodo) {
    for (const patch of [{ changed: f.now + 1 }, { id: "hidden" }, { when: { after: "q1" } }])
      assert.equal(adminPlan(reminder, call({ ...todo, value: { ...todo.value, ...patch } }), undefined, undefined, c), undefined)
    f.save("todo", { ...f.todo, changed: f.now + 2 })
    assert.equal(adminPlan(reminder, call(todo), undefined, undefined, c), undefined)
    f.save("todo", { ...f.todo, id: "duplicate" })
    unavailable(reminder)
  }
  assert.doesNotMatch(writerHints(c, reminder).join(" "), new RegExp(f.canary + "|" + f.now + "|Review after|weekly"))
  f.save("habit", { ...f.habit, id: "duplicate", text: "Different routine" })
  const results: AdminResult[] = []
  const page = { send(raw: string) {
    const frame = JSON.parse(raw).admin
    if (frame?.kind === "result") results.push(frame.result)
    return 1
  } }
  openAdminSocket(page, f.owner)
  const ui = openAdmin(page, f.owner, () => true)
  async function turn(text: string, decision: unknown) {
    results.length = 0
    const project = f.project.id
    const note = f.save("message", { id: newId(), project, by: f.owner.id, from: "you", note: "open", text, at: Date.now() })
    captureAdminNote(page, f.owner, note, text)
    const run: Run = { thread: newId(), started: Date.now(), server: "worker", link: "", model: f.project.models.god }
    const reading = [note.id]
    f.save("project", { ...f.get("project", project)!, god: run, reading })
    acceptAdminTurn(project, false, [note], reading)
    assert.ok((await handleAdminTurn(run, decision)).handled)
    assert.equal(results.length, 1, text)
    return results[0]!
  }
  try {
    for (const [words, link, reason] of [
      ["Enable notifications", "#settings/notifications/on", /protected/i],
      ["Show What is new", "#settings/about/version", /read-only/i],
      ["Promote Ada to project Owner", "#w/private/setup/people/people", /global owner/i],
    ] as const) {
      assert.ok(adminRequest(words), words)
      const result = await turn(words, { clarify: "Unknown" })
      assert.equal(result.items[0]?.link, link)
      assert.match(result.items[0]!.reason, reason)
      assert.ok(!result.previewId && !result.operationId)
    }
    const habitReview = await turn(enable, call({ id: "order.habit", value: { on: true } }))
    assert.equal(habitReview.status, "confirmation")
    assert.deepEqual(habitReview.items[0]?.proposed, habit.value)
    assert.equal(f.read("habit", f.habit.id).on, false)
    const pause = { id: "move.pause", value: true }
    const wrong = await turn("Pause quest #1", call({ ...pause, target: "q1" }))
    assert.ok(!wrong.previewId && !wrong.operationId)
    const review = await turn("Pause quest #1", call(pause))
    assert.equal(review.status, "confirmation")
    assert.equal(review.items[0]?.target, target)
    assert.equal(f.read("quest", target).state, "asking")
  } finally { ui.close(); closeAdminSocket(page) }
  const expired = context(f.owner, { project: f.project.id, audience: "private" })
  assert.equal(resolveScoped("Pause quest 1", expired).kind, "exact")
  f.sessions.del(f.owner.session)
  unavailable("Pause quest 1", expired)
  console.log(cases.length, "scoped writers with two phrasings each, substitutions, stale authority and private destinations checked")
} finally { f.close() }
