import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Project, Run } from "../../src/types.ts"

const temporary = mkdtempSync("/tmp/ichor-god-scope-")
process.env.ICHOR_HOME = temporary
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { all, get, save } = await import("../../src/store.ts")
  const { wish, apply } = await import("../../src/god.ts")
  const { setSchedule } = await import("../../src/schedules.ts")
  const project = save("project", { id: "scope", name: "Scope", url: "https://example.invalid/scope", branch: "main", models: {} } as Project)
  const owner = save("user", { id: "owner", role: "owner", name: "Owner", email: "owner@example.invalid", at: 1 })
  const run: Run = { thread: "scope", link: "", model: "", server: "", started: Date.now() }
  const send = (text: string) => wish(project, { text, by: owner.id })
  const first = send("Add a copy button.")
  const item = (title: string, note: string, extra: object = {}) => ({ title, goal: title, notes: [note], ...extra })
  apply(project, [first], {
    reply: "Copy button.", notes: Array.from({ length: 12 }, () => ({ id: first.id, became: "quest" })),
    quests: [item("Copy button", first.id), item("Copy button", first.id), item("Add analytics", first.id), item("Rewrite docs", first.id)],
  }, run)
  assert.deepEqual(all("quest").map(q => q.title), ["Copy button"])

  const multi = send("Build an Export button and an Import button.")
  apply(project, [multi], {
    reply: "Both controls.", notes: [{ id: multi.id, became: "quest" }],
    quests: [item("Export button", multi.id), item("Import button", multi.id)],
  }, run)
  assert.deepEqual(all("quest").slice(1).map(q => q.title), ["Export button", "Import button"])

  const campaign = send("Build Reports with independent parts.\n" +
    Array.from({ length: 7 }, (_, i) => `Report stage ${i + 1}`).join("\n"))
  apply(project, [campaign], {
    reply: "Reports.", notes: [{ id: campaign.id, became: "quest" }],
    quests: Array.from({ length: 9 }, (_, i) => item(`Report stage ${i + 1}`, campaign.id, { campaign: "Reports" })),
  }, run)
  const parts = all("quest").slice(3)
  assert.deepEqual(parts.map(q => q.title), Array.from({ length: 7 }, (_, i) => `Report stage ${i + 1}`))
  assert.ok(parts[0]?.campaign)
  assert.equal(new Set(parts.map(q => q.campaign?.id)).size, 1)

  for (const text of ["Add a save button.", "One quest: Add save and undo."]) {
    const note = send(text)
    const count = all("quest").length
    apply(project, [note], {
      reply: "Save.", notes: [{ id: note.id, became: "quest" }],
      quests: ["Save", "Telemetry", "Cleanup"].map(title => item(title, note.id, { campaign: "Settings" })),
    }, run)
    assert.equal(all("quest").length, count + 1, "A campaign label alone cannot expand a single wish")
  }

  const before = setSchedule({ id: "learn", on: false })
  const unrelated = send("What does the learning schedule do?")
  apply(project, [unrelated], {
    reply: "It reviews prior work.", notes: [{ id: unrelated.id, became: "answer" }],
    routines: [{ when: "every day at 9", text: "Refactor" }], schedule: [{ name: "learn", on: true }],
  }, run)
  assert.deepEqual(get("schedule", "learn"), before)
  assert.equal(all("habit").length, 0)

  for (const text of ["Enable the memory schedule.", "Stop schedules.", "Fix the schedules page.", "Change schedule UI.", "Don't schedule this every day at 9."]) {
    const control = send(text)
    apply(project, [control], {
      reply: "Handled.", notes: [{ id: control.id, became: "answer" }],
      routines: [{ when: "every day at 9", text: "Unrequested cleanup" }],
      schedule: [{ name: "learn", on: true }],
    }, run)
    assert.deepEqual(get("schedule", "learn"), before, text)
    assert.equal(all("habit").length, 0, text)
  }

  const portuguese = send("Todo dia útil às 8, mostre as tarefas abertas.")
  apply(project, [portuguese], {
    reply: "Rotina criada.", notes: [{ id: portuguese.id, became: "answer" }],
    routines: [{ when: "todo dia útil às 8", text: "mostre as tarefas abertas" }],
  }, run)
  assert.equal(all("habit").length, 1)

  const enable = send("Ative o aprendizado.")
  apply(project, [enable], {
    reply: "Ativado.", notes: [{ id: enable.id, became: "answer" }],
    schedule: [{ name: "learn", on: true }],
  }, run)
  assert.equal(get("schedule", "learn")?.on, true)
  console.log("Repeated classifications did not start extra quests. Explicit separate wishes and source-backed campaigns worked. Unrelated chat could not enable schedules or create routines. Direct Portuguese requests still worked.")
} finally {
  rmSync(temporary, { recursive: true, force: true })
}
