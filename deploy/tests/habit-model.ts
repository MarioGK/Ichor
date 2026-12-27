import assert from "node:assert/strict"
import { mock } from "bun:test"
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { fakeTs } from "../fake-ts.ts"
import type { Message, Project, Run, Server } from "../../src/types.ts"

const flash = "opencode/cliproxy/opencode-go/deepseek-v4.1-flash"
const chat = "claudeAgent/claude-opus-5-6:medium"
const nightly = "Tidy only stale God planning and to-do notes. Preserve active tasks, history, owner-authored text and approvals. Never archive, delete or change historical quest plans."
const phase = process.env.ICHOR_HABIT_MODEL_PHASE
if (!phase) {
  const dir = mkdtempSync("/tmp/ichor-habit-model-")
  const db = fakeTs()
  try {
    // Each child loads the provider catalog from its isolated home at import time.
    writeFileSync(dir + "/models.json", JSON.stringify({ v: 1, servers: [{
      id: "beta-gods", at: Date.now(), ok: true, more: 0, providers: [{
        id: "opencode", driver: "opencode", canRun: true, more: 0,
        models: [{ id: flash.slice("opencode/".length), key: flash, name: "Flash", maker: "DeepSeek", levels: [], favorite: false }],
      }],
    }] }))
    for (const part of ["create", "accept", "recover", "reload"]) {
      const proc = Bun.spawn([process.execPath, import.meta.path], {
        env: { ...process.env, ...db.env, ICHOR_HABIT_MODEL_PHASE: part, TS_KEY_FILE: "", ICHOR_HOME: dir, ICHOR_TEST: "1", ICHOR_EMPTY: "1" },
        stdout: "inherit", stderr: "inherit",
      })
      assert.equal(await proc.exited, part === "accept" ? 77 : 0, part)
    }
  } finally {
    await db.close()
    rmSync(dir, { recursive: true, force: true })
  }
} else {
  const { all, get, save, openStore, settled } = await import("../../src/store.ts")
  await openStore()
  const { privateTable } = await import("../../src/private-store.ts")
  const server = save("server", { id: "beta-gods", only: "gods", on: true, ssh: null,
    load: { online: true, at: Date.now(), cores: 8, freeGb: 24, totalGb: 32, diskGb: 100, load1: 0 } })
  privateTable("gods_home_ready").set(server.id + " p", { at: Date.now() })
  const current = () => get("project", "p")!
  const ledger = process.env.ICHOR_HOME + "/accepted"
  const accepted = (): Run[] => readFileSync(ledger, "utf8").trim().split("\n").map(line => JSON.parse(line))
  const t3 = await import("../../src/t3.ts")
  let uncertain = true, refuse = false
  let probes = 0, reused = 0
  mock.module("../../src/t3.ts", () => ({
    ...t3,
    start: async (s: Server, p: Project, x: Parameters<typeof t3.start>[2]) => {
      assert.equal(p.id, "p")
      if (x.model === flash) {
        assert.equal(x.exactRoutine, true)
        assert.ok(x.message.includes(nightly))
        await x.beforeSubmit!()
        assert.ok(x.guard!())
        if (refuse) throw new t3.WorkerStartRefused("Nothing submitted")
      } else assert.equal(x.model, chat)
      const run: Run = { server: s.id, branch: x.branch, model: x.model, thread: x.branch, link: "", started: Date.now() }
      appendFileSync(ledger, JSON.stringify(run) + "\n")
      if (phase === "accept") process.exit(77) // T3 accepted, no local Run acknowledgement.
      return run
    },
    findRoutineLaunch: async (s: Server, p: Project, launch: NonNullable<Message["routineLaunch"]>) => {
      probes++
      assert.equal(s.id, launch.server)
      assert.equal(p.id, "p")
      assert.equal(launch.model, flash)
      return uncertain ? (probes === 1 ? undefined : null) : accepted().find(r => r.branch === launch.branch) ?? null
    },
    look: async (run: Run) => {
      const id = current().reading?.[0]
      if (!id) return { state: "done", link: "", text: "Previous answer" }
      assert.equal(current().god?.thread, run.thread)
      return { state: "done", link: "", text: JSON.stringify({
        reply: "Reviewed " + id, notes: [{ id: id.slice(-6), became: "answer" }],
        ...(run.model === flash && { routines: [{ when: "every day at 9", text: "Add another routine" }] }),
      }) }
    },
    settle: async () => {},
    refresh: async () => true,
    send: async (run: Run) => {
      assert.equal(run.thread, accepted()[3]!.thread)
      reused++
    },
  }))
  const { orders } = await import("../../src/orders/habit.ts")
  const { allow } = await import("../../src/allow.ts")
  const { habitsDue, habitMessageId } = await import("../../src/habits.ts")
  const { godStep, wish } = await import("../../src/god.ts")
  const { isOwnerNote } = await import("../../src/decide.ts")
  const { saveForbiddenWhy, canChangeSchedules } = await import("../../src/god/shared.ts")
  const { runNow } = await import("../../src/schedules.ts")
  const { overloaded, clearCapacity } = await import("../../src/model-capacity.ts")
  const edit = (x: Record<string, unknown>) => orders.habit(x, { id: "owner", owner: true, session: "test" })
  const { forOwner, forOwnerApi } = await import("../../src/owner-view.ts")
  const { member } = await import("../../src/member.ts")
  function checkUsed(id: string, model: string | undefined) {
    const note = get("message", id)!
    assert.equal(note.routineUsedModel, model)
    for (const shown of [forOwner("message", note), forOwnerApi("message", note)]) {
      assert.equal(shown.routineUsedModel, model)
      assert.equal(shown.routineLaunch, undefined)
    }
    const shared = member({ me: { id: "guest" }, gods: new Set(["p"]), people: new Set(["owner"]) }, "message", note)
    assert.ok(shared)
    for (const key of ["routineModel", "routineUsedModel", "routineLaunch"]) assert.ok(!(key in shared))
  }
  const habit = () => all("habit")[0]!
  const step = () => godStep(current())
  const overlap = () => Promise.all([step(), step(), step()])
  const models = { god: chat, leader: chat, party: chat, judge: flash, helper: chat }
  if (phase === "create") {
    save("project", { id: "p", name: "Ichor", branch: "main", url: "https://example.invalid/p.git",
      rule: "any", servers: [], push: "ask", models: { ...models, god: "claudeAgent/claude-haiku-5-5" }, allowed: { god: [flash] } })
    assert.throws(() => allow({ id: "guest" }, "habit", { project: "p", model: flash }))
    edit({ project: "p", text: nightly, tz: "UTC", when: { days: [0, 1, 2, 3, 4, 5, 6], at: "02:00" }, model: flash })
    assert.equal(habit().model, flash)
    const { id, next } = habit()
    edit({ id, text: nightly })
    assert.equal(habit().next, next)
    assert.equal(habit().model, flash)
    assert.throws(() => edit({ id, model: 3 }))
    edit({ id, model: null })
    assert.equal(habit().model, undefined)
    edit({ id, model: flash })
    console.log("Owner order saved, preserved, cleared and restored", habit().model)
  } else if (phase === "accept") {
    const { id, next, model } = habit()
    assert.equal(model, flash)
    const [note] = habitsDue(next!)
    assert.equal(note!.id, habitMessageId(id, next!))
    assert.equal(note!.routineModel, flash)
    checkUsed(note!.id, undefined)
    assert.equal(note!.by, "owner")
    assert.deepEqual(habitsDue(next!), [])
    assert.throws(() => runNow("habit:" + id), /still open/)
    edit({ id, model: null })
    save("project", { ...current(), models })
    await settled()
    await overlap()
    assert.fail("Expected acceptance before local acknowledgement")
  } else if (phase === "recover") {
    const { id, last } = habit()
    const timed = get("message", habitMessageId(id, last!))!
    assert.equal(habit().model, undefined)
    assert.equal(timed.routineLaunch?.branch, accepted()[0]!.branch)
    assert.equal(current().reading, undefined)
    assert.equal(isOwnerNote(timed), false)
    assert.equal(canChangeSchedules([timed]), false)
    assert.equal(saveForbiddenWhy([timed], true), "routine notes cannot save")
    const active = save("todo", { id: "active", project: "p", text: "Owner's active task", by: "you", state: "open", order: 1, at: 1, changed: 1 })
    await overlap()
    assert.equal(probes, 1)
    assert.ok(current().godWait?.notes.includes(timed.id))
    checkUsed(timed.id, undefined)
    assert.equal(accepted().length, 1)
    await overlap() // The thread listing may still be empty after submission.
    assert.equal(accepted().length, 1)
    assert.equal(current().reading, undefined)
    const ordinary = wish(current(), { text: "Explain this workspace's name", by: "owner" })
    await overlap()
    assert.deepEqual(current().reading, [ordinary.id])
    assert.equal(get("message", ordinary.id)!.routineUsedModel, undefined)
    assert.equal(current().god?.model, chat)
    await step()
    uncertain = false
    await overlap()
    assert.deepEqual(current().reading, [timed.id])
    assert.equal(current().god?.model, flash)
    assert.equal(current().god?.thread, accepted()[0]!.thread)
    checkUsed(timed.id, flash)
    await overlap()
    assert.equal(get("message", timed.id)?.note, "done")
    assert.equal(all("message").filter(m => m.text === "Reviewed " + timed.id).length, 1)
    assert.deepEqual(get("todo", active.id), active)
    assert.equal(all("habit").length, 1)
    assert.deepEqual(accepted().map(r => r.model), [flash, chat])
    console.log("Recovered one timed launch and one separate conversation", accepted().map(r => r.thread))

    edit({ id, model: flash, on: false })
    checkUsed(timed.id, flash)
    const manual = runNow("habit:" + id) as Message
    assert.equal(manual.routineModel, flash)
    assert.equal(manual.manualHabit, true)
    orders["habit.gone"]({ id })
    overloaded(flash)
    await overlap()
    assert.ok(current().godWait?.notes.includes(manual.id))
    checkUsed(manual.id, undefined)
    assert.equal(accepted().length, 2)
    clearCapacity()
    refuse = true
    await overlap()
    assert.equal(accepted().length, 2)
    assert.equal(get("message", manual.id)?.missed, 1)
    checkUsed(manual.id, undefined)
    refuse = false
    await overlap()
    assert.deepEqual(current().reading, [manual.id])
    checkUsed(manual.id, flash)
    assert.equal(current().god?.model, flash)
    await overlap()
    assert.equal(get("message", manual.id)?.note, "done")
    assert.equal(all("habit").length, 0)
    edit({ project: "p", text: "Explain recent progress", tz: "UTC", when: { days: [0], at: "02:00" }, on: false })
    const ordinaryHabit = runNow("habit:" + habit().id) as Message
    assert.equal(ordinaryHabit.routineModel, undefined)
    await step()
    assert.deepEqual(current().reading, [ordinaryHabit.id])
    checkUsed(ordinaryHabit.id, chat)
    await step()
    const again = runNow("habit:" + habit().id) as Message
    await step()
    assert.equal(reused, 1)
    assert.deepEqual(current().reading, [again.id])
    checkUsed(again.id, chat)
    edit({ id: habit().id, model: flash })
    checkUsed(ordinaryHabit.id, chat)
    checkUsed(again.id, chat)
    await step()
    assert.deepEqual(current().models, models)
  } else {
    assert.equal(phase, "reload")
    await overlap()
    assert.deepEqual(accepted().map(r => r.model), [flash, chat, flash, chat])
    assert.equal(new Set(accepted().map(r => r.thread)).size, 4)
    assert.equal(habit().model, flash)
    const invocations = all("message").filter(m => m.habit && m.from === "you")
    assert.equal(invocations.length, 4)
    assert.equal(invocations.filter(m => m.habit === habit().id).length, 2)
    for (const note of invocations) checkUsed(note.id, note.habit === habit().id ? chat : flash)
    assert.deepEqual(current().models, models)
    assert.equal(all("message").filter(m => m.note === "open").length, 0)
    console.log("Accepted models after restart, refusal and manual retry", accepted().map(r => r.model))
  }
  await settled()
  process.exit(0)
}
