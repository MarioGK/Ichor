import assert from "node:assert/strict"
import { mock } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import type { Message, Project, Run, RunTurn, Todo } from "../../src/types.ts"

const dir = mkdtempSync("/tmp/ichor-god-priority-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = dir
process.env.ICHOR_EMPTY = "1"
process.env.ICHOR_TEST = "1"
const mode = process.argv[2]
if (mode === "manual") writeFileSync(dir + "/manual-only", "")

try {
  const { save, get, all, openStore } = await import("../../src/store.ts")
  await openStore()
  const { privateTable } = await import("../../src/private-store.ts")
  const server = save("server", { id: "beta-gods", only: "gods", on: true, ssh: null,
    load: { online: true, at: Date.now(), cores: 8, freeGb: 24, totalGb: 32, diskGb: 100, load1: 0 } })
  privateTable("gods_home_ready").set(server.id + " p", { at: Date.now() })
  const model = "claudeAgent/x"
  const models = { god: model, leader: model, party: model, judge: model, helper: model }
  save("project", { id: "p", name: "Priority", branch: "main", url: "https://example.invalid/p.git",
    rule: "any", servers: [], push: "ask", models })
  const current = () => get("project", "p")!
  const sent: { model: string; text: string }[] = []
  const looks: string[] = []
  const stopped: string[] = []
  let duringRefresh: (() => void) | undefined
  const t3 = await import("../../src/t3.ts")
  mock.module("../../src/t3.ts", () => ({
    ...t3,
    start: async (s: typeof server, _p: Project, opts: { model: string; message: string }) => {
      sent.push({ model: opts.model, text: opts.message })
      return { server: s.id, thread: "thread", model: opts.model, link: "", started: Date.now() }
    },
    look: async (run: Run) => {
      looks.push(run.thread)
      return { state: current().reading?.length ? "busy" : "done", text: "", link: "" }
    },
    refresh: async () => { duringRefresh?.(); return true },
    send: async (run: Run, text: string) => { sent.push({ model: run.model, text }) },
    stop: async (run: Run) => { stopped.push(run.thread) },
  }))
  const { godStep } = await import("../../src/god.ts")
  const { once, drainEngine } = await import("../../src/quests.ts")
  const step = () => godStep(current())
  let at = 0
  function pickup(id: string, order: number) {
    const todo = save("todo", { id, project: "p", text: id, by: "you", state: "open", pickup: true,
      order, at: ++at, changed: at, due: { at, why: "now", note: id } })
    save("message", { id, project: "p", note: "open", from: "you", at, text: "handle " + id, todo: { id, why: "now" } })
    return todo
  }
  function owner(id: string) {
    save("message", { id, project: "p", note: "open", from: "you", by: "owner", at: ++at, text: "handle " + id })
  }
  function expectTurn(count: number, id: string) {
    assert.equal(sent.length, count)
    assert.deepEqual(current().reading, [id])
    assert.equal(sent[count - 1]!.model, model)
    assert.ok(sent[count - 1]!.text.includes("[" + id + "]"))
    console.log({ count, reading: current().reading, model: sent[count - 1]!.model })
  }
  function finish() {
    const p = current()
    save("message", { ...get("message", p.reading![0]!)!, note: "done" })
    save("project", { ...p, reading: undefined, turns: undefined, god: { ...p.god!, ended: Date.now(), turn: undefined } })
  }
  async function child(which: string) {
    const proc = Bun.spawn([process.execPath, import.meta.path, which], {
      stdout: "inherit", stderr: "inherit", env: { ...process.env, SNAPSHOT: JSON.stringify({
        project: current(), todos: all("todo"), messages: all("message"),
      }) },
    })
    assert.equal(await proc.exited, 0)
  }

  if (mode === "manual") {
    pickup("manual", 0)
    await step()
    assert.equal(sent.length, 0)
    assert.equal(get("message", "manual")?.note, "open")
  } else if (mode === "restart") {
    const snapshot: { project: Project; todos: Todo[]; messages: Message[] } = JSON.parse(process.env.SNAPSHOT!)
    save("project", snapshot.project)
    for (const t of snapshot.todos) save("todo", t)
    for (const m of snapshot.messages) save("message", m)
    await step()
    assert.deepEqual(looks, ["thread"])
    assert.deepEqual(current().reading, ["idle01"])
    assert.equal(current().god?.started, snapshot.project.god?.started)
    assert.equal(sent.length, 0)
    console.log("Restart resumed", looks, current().reading, "new turns", sent.length)
  } else {
    pickup("idle01", 0)
    let calls = 0
    const errors: string[] = []
    for (let i = 0; i < 4; i++) once("god p", () => { calls++; return step() }, why => errors.push(why))
    await drainEngine()
    assert.deepEqual(errors, [])
    assert.equal(calls, 1)
    expectTurn(1, "idle01")
    pickup("later1", 2)
    const moved = pickup("later2", 3)
    owner("direct")
    save("todo", { ...moved, order: -1 })
    await step()
    expectTurn(1, "idle01")
    await child("restart")
    finish()
    await step()
    expectTurn(2, "direct")
    finish()
    await step()
    expectTurn(3, "later2")
    finish()

    const failed = pickup("failed", -5)
    save("message", { ...get("message", failed.id)!, missed: 3, state: "failed" })
    const other = pickup("cross1", -4)
    save("todo", { ...other, project: "elsewhere" })
    const stale = pickup("stale1", -3)
    save("todo", { ...stale, due: { at, why: "now", note: "replacement" } })
    const edit = pickup("change", -2)
    duringRefresh = () => save("todo", { ...edit, due: undefined, when: { at: Date.now() + 60_000 } })
    await step()
    assert.equal(sent.length, 3)
    duringRefresh = undefined
    await step()
    expectTurn(4, "later1")

    // Recover an interrupted multi-step turn ahead of a fresh owner message.
    const turn: RunTurn = { started: current().god!.started, notes: ["later1"], reads: 1, saveRetries: 0, refused: [], done: {} }
    save("project", { ...current(), reading: undefined, god: undefined, turns: { "todo:later1": turn } })
    owner("owner2")
    await step()
    expectTurn(5, "later1")
    assert.equal(current().god?.turn?.started, turn.started)
    finish()
    await step()
    expectTurn(6, "owner2")
    finish()
    pickup("cancel", 1)
    duringRefresh = () => save("message", { ...get("message", "cancel")!, note: "done" })
    await step()
    assert.equal(sent.length, 6)
    duringRefresh = undefined
    pickup("queued", 1)
    save("project", { ...current(), archived: Date.now() })
    await step()
    assert.equal(sent.length, 6)
    save("project", { ...current(), archived: undefined, models: { ...models, god: "" } })
    await step()
    assert.equal(sent.length, 6)
    assert.ok(current().godWait)
    save("project", { ...current(), models })
    await step()
    expectTurn(7, "queued")
    finish()
    // An already due scheduled reminder keeps its chronological slot.
    save("todo", { id: "timed1", project: "p", by: "you", text: "scheduled", order: 20,
      state: "open", at: ++at, changed: at, when: { at }, due: { at, why: "time", note: "timed1" } })
    save("message", { id: "timed1", project: "p", note: "open", from: "you", at, text: "scheduled",
      todo: { id: "timed1", why: "time" } })
    pickup("pickup", -10)
    owner("owner3")
    await step()
    expectTurn(8, "timed1")
    await child("manual")
  }
  assert.deepEqual(stopped, [])
} finally {
  rmSync(dir, { recursive: true, force: true })
}
