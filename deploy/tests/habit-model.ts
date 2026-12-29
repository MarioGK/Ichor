import assert from "node:assert/strict"
import { mock } from "bun:test"
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { fakeTs } from "../fake-ts.ts"
import type { Message, Project, Run, Server } from "../../src/types.ts"

const flash = "opencode/cliproxy/opencode-go/deepseek-v4.1-flash"
const high = flash + ":high"
const chat = "codex/gpt-6.3-astra:medium"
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
        models: [{ id: flash.slice("opencode/".length), key: flash, name: "Flash", maker: "DeepSeek", levels: ["high"], optionId: "variant", favorite: false }],
      }, {
        id: "codex", driver: "codex", canRun: true, more: 0,
        models: [{ id: "gpt-6.3-astra", key: chat.split(":")[0], name: "Astra", maker: "OpenAI", levels: ["medium"], favorite: false }],
      }],
    }] }))
    for (const part of ["create", "accept", "recover", "accept-default", "reload", "late", "late-restart", "unlisted"]) {
      if (part === "unlisted") writeFileSync(dir + "/models.json", JSON.stringify({ v: 1, servers: [] }))
      const proc = Bun.spawn([process.execPath, import.meta.path], {
        env: { ...process.env, ...db.env, ICHOR_HABIT_MODEL_PHASE: part, TS_KEY_FILE: "", ICHOR_HOME: dir, ICHOR_TEST: "1", ICHOR_EMPTY: "1",
          ...(part.startsWith("late") && { HOME: dir }) },
        stdout: "inherit", stderr: "inherit",
      })
      assert.equal(await proc.exited, part.startsWith("accept") ? 77 : 0, part)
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
  let uncertain = true, refuse = false, forbidden = false, lost = false
  let probes = 0, gone = false
  /** Only the lost routine is out of reach. Everybody else on beta answers. */
  let lostThread = (_thread: string) => true
  const looked: string[] = []
  mock.module("../../src/t3.ts", () => ({
    ...t3,
    start: async (s: Server, p: Project, x: Parameters<typeof t3.start>[2]) => {
      assert.equal(p.id, "p")
      if (x.exactRoutine) {
        assert.ok([flash, high, chat].includes(x.model))
        if (phase === "accept") assert.ok(x.message.includes(nightly))
        if (forbidden && x.model === flash) throw new t3.WorkerStartRefused("Enable the routine provider for this workspace.")
        await x.beforeSubmit!()
        assert.ok(x.guard!())
        if (refuse) throw new t3.WorkerStartRefused("Nothing submitted")
      } else assert.equal(x.model, chat)
      const run: Run = { server: s.id, branch: x.branch, model: x.model, thread: x.branch, link: "", started: Date.now() }
      appendFileSync(ledger, JSON.stringify(run) + "\n")
      if (phase.startsWith("accept")) process.exit(77) // T3 accepted, no local Run acknowledgement.
      return run
    },
    findRoutineLaunch: async (s: Server, p: Project, launch: NonNullable<Message["routineLaunch"]>) => {
      probes++
      assert.equal(s.id, launch.server)
      assert.equal(p.id, "p")
      assert.equal(launch.model, flash)
      if (gone) return undefined
      return uncertain ? (probes === 1 ? undefined : null) : accepted().find(r => r.branch === launch.branch) ?? null
    },
    look: async (run: Run) => {
      const id = current().reading?.[0]
      if (id && !(lost && lostThread(run.thread))) looked.push(id)
      if (!id) return { state: "done", link: "", text: "Previous answer" }
      assert.equal(current().god?.thread, run.thread)
      if (lost && lostThread(run.thread)) throw new Error("No reply from beta")
      return { state: "done", link: "", text: JSON.stringify({
        reply: "Reviewed " + id, notes: [{ id: id.slice(-6), became: "answer" }],
        ...(run.model === flash && { routines: [{ when: "every day at 9", text: "Add another routine" }] }),
      }) }
    },
    settle: async () => {},
    refresh: async () => true,
    send: async (run: Run) => {
      if (phase !== "late" || run.branch?.startsWith("ichor/god-routine-")) assert.fail("A routine reused a previous thread")
      return { runCount: 2 }
    },
  }))
  // Time that passes while an agent is out of reach.
  const clock = Date.now
  function later(ms: number) {
    const now = Date.now() + ms, from = clock()
    Date.now = () => now + clock() - from
    save("server", { ...server, load: { ...server.load!, at: Date.now() } })
  }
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
      assert.equal(shown.project, note.project)
      assert.equal(shown.habit, note.habit)
      assert.equal(shown.note, note.note)
      assert.equal(shown.routineModel, note.routineModel)
      assert.equal(shown.routineRequestedModel, note.routineRequestedModel)
      assert.equal(shown.routineUsedModel, model)
      assert.ok(!("routineLaunch" in shown))
    }
    const shared = member({ me: { id: "guest" }, gods: new Set(["p"]), people: new Set(["owner"]) }, "message", note)
    assert.ok(shared)
    for (const key of ["routineModel", "routineRequestedModel", "routineUsedModel", "routineLaunch"]) assert.ok(!(key in shared))
  }
  function evidence(id: string, expected: string) {
    const note = get("message", id)!
    console.log(id, "requested", note.routineRequestedModel, "confirmed", note.routineUsedModel, "launches", accepted().length)
    checkUsed(id, expected)
    assert.equal(note.routineRequestedModel, expected)
  }
  const habit = () => all("habit")[0]!
  const step = () => godStep(current())
  const overlap = () => Promise.all([step(), step(), step()])
  const models = { god: chat, leader: chat, party: chat, judge: flash, helper: chat }
  const allowed = { god: [chat], helper: [chat] }
  if (phase === "create") {
    save("project", { id: "p", name: "Ichor", branch: "main", url: "https://example.invalid/p.git",
      rule: "any", servers: [], push: "ask", models, allowed })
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
    assert.equal(get("message", ordinary.id)?.routineRequestedModel, undefined)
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
    evidence(ordinaryHabit.id, flash)
    assert.equal(habit().on, false)
    assert.equal(habit().model, undefined)
    await step()
    const { spent, clearLimits } = await import("../../src/models.ts")
    const { preferredRoutineFlash } = await import("../../src/schedule-model.ts")
    assert.equal(preferredRoutineFlash(current(), "god", () => false, server), undefined)
    const paused = () => runNow("habit:" + habit().id) as Message
    async function fallback(reason: string) {
      const count = accepted().length
      const note = paused()
      await overlap()
      console.log(reason)
      evidence(note.id, chat)
      assert.equal(get("message", note.id)?.routineModel, undefined)
      assert.equal(accepted().length, count + 1)
      await step()
      clearLimits()
    }
    overloaded(flash)
    await fallback("busy")
    spent(flash)
    await fallback("limited")
    assert.deepEqual(current().allowed, allowed)
    const limitedGod = "codex/limited"
    save("project", { ...current(), models: { ...models, god: limitedGod }, fallback: "auto", allowed })
    spent(limitedGod)
    overloaded(flash)
    await fallback("workspace automatic stand-in")
    save("project", { ...current(), models, fallback: "ask", allowed })
    const denied = paused()
    forbidden = true
    await overlap()
    assert.equal(get("message", denied.id)?.routineRequestedModel, undefined)
    await overlap()
    evidence(denied.id, chat)
    forbidden = false
    await step()
    const waiting = paused()
    const count = accepted().length
    for (const load of [{ ...server.load!, online: false }, { ...server.load!, freeGb: 0 }]) {
      save("server", { ...server, load })
      await overlap()
      assert.ok(current().godWait?.notes.includes(waiting.id))
      assert.equal(accepted().length, count)
      console.log("placement", current().godWait?.key, "launches", accepted().length)
    }
    save("server", server)
    spent(flash)
    spent(chat)
    await overlap()
    assert.ok(current().godWait?.notes.includes(waiting.id))
    assert.equal(accepted().length, count)
    assert.equal(get("message", waiting.id)?.routineRequestedModel, undefined)
    console.log("both limited", current().godWait?.key, "launches", accepted().length)
    clearLimits()
    await overlap()
    evidence(waiting.id, flash)
    await step()
    edit({ id: habit().id, model: chat })
    const pinnedAstra = paused()
    assert.equal(pinnedAstra.routineModel, chat)
    await overlap()
    evidence(pinnedAstra.id, chat)
    await step()
    edit({ id: habit().id, model: high })
    edit({ id: habit().id, text: "Review recent progress" })
    const exact = paused()
    assert.equal(exact.routineModel, high)
    edit({ id: habit().id, model: null })
    overloaded(flash)
    await overlap()
    assert.ok(current().godWait?.notes.includes(exact.id))
    checkUsed(exact.id, undefined)
    console.log("pinned", exact.routineModel, current().godWait?.key, "launches", accepted().length)
    clearCapacity()
    await overlap()
    evidence(exact.id, high)
    await step()
    const cleared = paused()
    await overlap()
    evidence(cleared.id, flash)
    await step()
    evidence(exact.id, high)
    edit({ id: habit().id, on: true })
    const { model: unset, ...legacy } = habit()
    assert.equal(unset, undefined)
    save("habit", legacy)
    assert.deepEqual(current().models, models)
  } else if (phase === "accept-default") {
    assert.deepEqual(current().allowed, allowed)
    assert.deepEqual(current().models, models)
    assert.ok(!("model" in habit()))
    const [note] = habitsDue(habit().next!)
    assert.ok(note && !note.routineModel)
    assert.deepEqual(habitsDue(habit().last!), [])
    await settled()
    await overlap()
    assert.fail("Expected a crash after accepting the unpinned wish")
  } else if (phase === "reload") {
    const timed = get("message", habitMessageId(habit().id, habit().last!))!
    const count = accepted().length
    const original = accepted().at(-1)!
    assert.equal(original.model, flash)
    assert.equal(timed.routineLaunch?.branch, original.branch)
    assert.equal(timed.routineRequestedModel, flash)
    assert.equal(timed.note, "open")
    assert.equal(timed.routineLaunch?.submitted, true)
    checkUsed(timed.id, undefined)
    assert.equal(timed.routineModel, undefined)
    edit({ id: habit().id, model: high })
    save("project", { ...current(), allowed: { god: [chat] }, models: { ...models, god: "codex/changed" } })
    overloaded(flash)
    await overlap()
    await overlap()
    assert.equal(probes, 2)
    assert.equal(accepted().length, count)
    assert.ok(current().godWait?.notes.includes(timed.id))
    console.log("uncertain", current().godWait?.key, "launches", count)
    uncertain = false
    await overlap()
    assert.equal(current().god?.thread, original.thread)
    evidence(timed.id, flash)
    lost = true
    await overlap()
    assert.deepEqual(current().reading, [timed.id])
    assert.equal(get("message", timed.id)?.routineLaunch?.branch, original.branch)
    assert.equal(accepted().length, count)
    lost = false
    await overlap()
    assert.equal(get("message", timed.id)?.note, "done")
    assert.equal(get("message", timed.id)?.routineLaunch, undefined)
    evidence(timed.id, flash)
    assert.equal(accepted().length, count)
    assert.equal(new Set(accepted().map(r => r.thread)).size, count)
    assert.equal(all("message").filter(m => m.note === "open").length, 0)
    assert.equal(accepted().filter(r => r.branch === original.branch).length, 1)
    console.log("accepted once across restart", original.thread, accepted().map(r => r.model))
  } else if (phase === "late") {
    clearCapacity()
    save("project", { ...current(), models, allowed })
    edit({ id: habit().id, on: false, model: null })
    const routine = runNow("habit:" + habit().id) as Message
    await step()
    const run = current().god!, count = accepted().length
    assert.deepEqual(current().reading, [routine.id])
    lost = gone = true
    lostThread = thread => thread === run.thread
    await step()
    assert.deepEqual(current().reading, [routine.id], "with nothing else to do the God stays with the routine")
    const owner = wish(current(), { text: "What is new?", by: "owner" })
    const quest = save("quest", { id: "stuck", project: "p", n: 1, title: "Door", goal: "Open it", round: 1, at: Date.now(),
      state: "stuck", why: "Not done", help: { state: "looking", n: 1, reasons: [], total: 0 } })
    const { stuckTick, wakeNoteId } = await import("../../src/stuck.ts")
    stuckTick(quest)
    const wake = wakeNoteId(quest.id, 1)
    assert.equal(get("message", wake)?.note, "open")
    later(2 * 60 * 60_000)
    // One turn to give the place away, and a start and an answer for each of the two.
    for (let i = 0; i < 6; i++) await step()
    assert.equal(get("message", owner.id)?.note, "done", "the owner waited for a lost routine")
    assert(looked.includes(wake), "the recovery waited for a lost routine")
    const kept = get("message", routine.id)!
    assert.equal(kept.note, "open")
    assert.equal(kept.routineLaunch?.branch, run.branch)
    assert.equal(kept.routineLaunch?.started, run.started)
    assert.equal(accepted().filter(r => r.branch?.startsWith("ichor/god-routine-")).length,
      accepted().slice(0, count).filter(r => r.branch?.startsWith("ichor/god-routine-")).length, "the routine was sent again")
    writeFileSync(process.env.ICHOR_HOME + "/late", JSON.stringify({ id: routine.id, thread: run.thread, started: run.started }))
    console.log("lost routine kept", run.thread, "answered meanwhile", looked)
  } else if (phase === "late-restart") {
    const { id, thread, started } = JSON.parse(readFileSync(process.env.ICHOR_HOME + "/late", "utf8"))
    // A recovery that is still open must not hide what happens to the routine.
    for (const m of all("message")) if (m.wake && m.note === "open") save("message", { ...m, note: "done" })
    const count = accepted().length
    lost = gone = true
    for (let i = 0; i < 4; i++) await step()
    assert.equal(get("message", id)?.note, "open")
    gone = uncertain = false
    await step()
    assert.equal(current().god?.thread, thread, "another thread answered for the routine")
    assert.equal(current().god?.started, started)
    lost = false
    for (let i = 0; i < 3; i++) await overlap()
    const done = get("message", id)!
    assert.equal(done.note, "done")
    assert.equal(done.routineLaunch, undefined)
    assert.equal(accepted().length, count, "the routine was sent again")
    assert.equal(accepted().filter(r => r.thread === thread).length, 1)
    assert.equal(all("message").filter(m => m.from === "god" && m.text === "Reviewed " + id).length, 1, "the late answer was not applied once")
    console.log("late answer applied once after a restart", thread)
  } else {
    assert.equal(phase, "unlisted")
    save("project", { ...current(), models, allowed })
    edit({ id: habit().id, on: false, model: null })
    const note = runNow("habit:" + habit().id) as Message
    await overlap()
    evidence(note.id, chat)
    await step()
    assert.equal(get("message", note.id)?.note, "done")
  }
  await settled()
  process.exit(0)
}
