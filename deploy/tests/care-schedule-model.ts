/** Real scheduler and store, isolated TerraScale and T3. Kill the sender between acceptance and Run persistence. */
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { BALANCED, FLASH_ANGEL as flash } from "../../src/model-sets.ts"
import type { Project, Routine, Run } from "../../src/types.ts"
import { fakeTs } from "../fake-ts.ts"

const child = process.argv[2] === "--accept"
const home = child ? process.argv[3]! : mkdtempSync("/tmp/ichor-care-model-")
process.env.HOME = process.env.ICHOR_HOME = home
process.env.T3CODE_HOME = home + "/t3"
delete process.env.TS_KEY_FILE
const ts = child ? undefined : fakeTs()
if (ts) {
  Object.assign(process.env, ts.env)
  process.on("exit", () => rmSync(home, { recursive: true, force: true }))
  writeFileSync(home + "/models.json", JSON.stringify({ v: 1, servers: ["worker", "disabled"].map(id => ({
    id, at: Date.now(), ok: true, more: 0, providers: [{
      id: "opencode", driver: "opencode", canRun: id === "worker", more: 0,
      models: [{ id: flash.slice("opencode/".length), key: flash, name: "Flash", maker: "DeepSeek", levels: [], favorite: false }],
    }],
  })) }))
  const seed = Bun.spawn([process.execPath, import.meta.path, "--accept", home], {
    env: { ...process.env }, stderr: "inherit", stdout: "inherit",
  })
  assert.equal(await seed.exited, 42)
}

const { all, get, save, openStore, settled, remove } = await import("../../src/store.ts")
await openStore()
const { care, careTransport } = await import("../../src/care.ts")
const { orders } = await import("../../src/orders/schedule.ts")
const { runNow, look, scheduleHooks, setSchedule } = await import("../../src/schedules.ts")
const { wanting } = await import("../../src/servers.ts")
const now = Date.now()
const worker = save("server", { id: "worker", ssh: "worker", on: true,
  load: { at: now, online: true, cores: 8, freeGb: 32, totalGb: 64, load1: 0, diskGb: 100 } })
const models = { ...BALANCED, helper: "codex/gpt-6.3-astra:medium" }
const project: Project = { id: "p", name: "Care", branch: "main", url: "https://example.invalid/p", push: "ask",
  rule: "only", servers: ["worker"], fallback: "auto", models, allowed: { helper: [models.helper] },
  memory: [{ id: "000001", at: now, text: "Old planning note" }, { id: "000002", at: now, text: "Owner text", said: true }] }
const accepted = home + "/accepted.json"
const starts: string[] = []
let reads = 0, finds = 0, settlements = 0
const routine = (id: string) => get("routine", id)!
async function until(ok: () => boolean) {
  for (let i = 0; i < 500 && !ok(); i++) await Bun.sleep(10)
  assert.ok(ok(), JSON.stringify(all("routine")))
}
careTransport.delay = () => Bun.sleep(0)
careTransport.settle = async () => { settlements++; return { ok: true } }
careTransport.look = async () => {
  reads++
  return { state: "done", link: "", text: JSON.stringify({ drop: [{ id: "000001", why: "Outdated" }], changes: [] }) }
}
careTransport.start = async (server, p, x) => {
  assert.equal(server.id, worker.id)
  assert.ok(!server.rented && x.guard?.())
  await x.beforeSubmit!()
  const r = all("routine").find(r => r.routineLaunch?.branch === x.branch)!
  assert.equal(r.project, p.id)
  assert.equal(r.routineLaunch?.model, x.model)
  assert.equal(!!x.exactRoutine, !!r.routineModel)
  starts.push(x.model)
  const run = { model: x.model, server: server.id, thread: r.id, link: "", branch: x.branch, started: now }
  if (child) {
    assert.equal(x.model, flash)
    writeFileSync(accepted, JSON.stringify(run))
    process.exit(42)
  }
  return run
}
if (child) {
  save("project", project)
  orders.schedule({ id: "memory", model: flash })
  orders.schedule({ id: "memory", tz: "UTC" })
  assert.equal(get("schedule", "memory")?.model, flash)
  await settled()
  runNow("memory", project.id)
  await Bun.sleep(10_000)
  throw new Error("No accepted launch")
}
const remote: Run = JSON.parse(readFileSync(accepted, "utf8"))
assert.equal(routine(remote.thread).routineModel, flash)
assert.equal(routine(remote.thread).run, undefined)
assert.equal(get("schedule", "memory")?.model, flash)
orders.schedule({ id: "memory", model: null })
assert.equal(get("schedule", "memory")?.model, undefined)
const changed = { ...models, god: models.helper }
save("project", { ...get("project", project.id)!, models: changed })
let visible = false
careTransport.find = async (server, p, launch) => {
  finds++
  assert.equal(server.id, remote.server)
  assert.equal(p.id, project.id)
  assert.equal(launch.branch, remote.branch)
  assert.equal(launch.model, flash)
  return visible ? remote : undefined
}
care()
care()
await Promise.all([look(), look()])
await until(() => !!routine(remote.thread).retryAt)
assert.equal(finds, 1)
assert.throws(() => runNow("memory", project.id), /already/)
visible = true
care()
care()
await until(() => settlements === 1)
assert.equal(finds, 2)
assert.equal(reads, 1)
assert.equal(routine(remote.thread).state, "done")
assert.equal(routine(remote.thread).run?.model, flash)
assert.equal(routine(remote.thread).undo?.length, 1)
assert.deepEqual(get("project", project.id)?.memory?.map(m => m.text), ["Owner text"])
assert.deepEqual(get("project", project.id)?.models, changed)
assert.deepEqual(starts, [])
console.log("Manual memory survived acceptance before Run persistence, unknown delivery and overlapping restart checks with one application.")

const slot = Date.parse("2026-12-26T06:00:00Z")
const when = { days: [0, 1, 2, 3, 4, 5, 6], at: "06:00" }
save("server", { ...worker, id: "disabled" })
save("server", { ...worker, id: "rented", rented: { instance: "paid", made: now, state: "awake", project: project.id } })
assert.throws(() => orders.schedule({ id: "threads", model: flash }))
assert.throws(() => orders.schedule({ id: "learn", model: "opencode/unsupported" }))
let cleared = 0
scheduleHooks.clearThreads = async () => { cleared++; return { changes: [] } }
runNow("threads")
await until(() => cleared === 1 && !all("routine").some(r => r.state === "running"))
assert.deepEqual(starts, [])

for (const [id, kind] of [["learn", "improve"], ["memory", "tidy"]] as const) {
  for (const r of all("routine")) remove("routine", r.id)
  save("project", project)
  save("quest", { id: "source", n: 1, title: "Learn", goal: "Learn", project: project.id,
    state: "delivered", round: 1, at: slot - 1, ended: slot })
  setSchedule({ id, model: flash, on: true, when, tz: "UTC" }, slot - 1)
  starts.length = 0
  // The pin is independent of helper fallback choices. Revoke actual worker access.
  for (const servers of [["disabled", "rented"], []]) {
    save("project", { ...project, servers })
    await look(slot)
    assert.ok(get("schedule", id)?.places?.p?.waits?.why.includes(flash))
    assert.deepEqual(starts, [])
  }
  save("project", project)
  save("server", { ...worker, load: { ...worker.load!, freeGb: 0 } })
  await look(slot)
  assert.deepEqual(starts, [])
  assert.deepEqual(wanting().projects, [])
  save("server", worker)
  const success = careTransport.look
  careTransport.look = async () => ({ state: "failed", link: "", text: "", why: "Agent failed" })
  await Promise.all([look(slot), look(slot)])
  assert.deepEqual(starts, [flash])
  assert.equal(all("routine")[0]?.state, "failed")
  setSchedule({ id, model: null })
  careTransport.look = success
  await Promise.all([look(slot + 1), look(slot + 1)])
  assert.deepEqual(starts, [flash, flash])
  assert.deepEqual(all("routine").map(r => r.routineModel), [flash, flash])
  assert.deepEqual(get("project", project.id)?.models, models)
  setSchedule({ id, on: false })
  for (const r of all("routine")) remove("routine", r.id)
  save("project", project)
  const beforeManual = settlements
  const manual = runNow(id, project.id) as Routine
  await until(() => routine(manual.id).state === "done" && settlements === beforeManual + 1)
  assert.equal(routine(manual.id).run?.model, models.helper)
  save("project", project)
  for (const r of all("routine")) remove("routine", r.id)
  save("routine", { id: "cut", kind, state: "interrupted", at: slot, manual: true, slot, restartAttempt: 0,
    project: project.id, pausedForDeploy: true, retryAt: slot })
  setSchedule({ id, model: flash })
  await Promise.all([look(slot), look(slot)])
  assert.deepEqual(starts, [flash, flash, models.helper, models.helper])
  assert.equal(all("routine").at(-1)?.restartAttempt, 0)
  assert.deepEqual(get("project", project.id)?.models, models)
  console.log(id, "kept Flash through retry, waited without paid fallback and preserved an unpinned manual deploy recovery.")
}

// A saved Run needs neither a new submission nor a branch lookup.
const before = { reads, finds, settlements, starts: starts.length }
const saved = save("routine", { id: "attached", kind: "improve", project: project.id, state: "running",
  at: now, manual: true, routineModel: flash, run: { ...remote, thread: "attached" } })
care()
care()
await until(() => settlements === before.settlements + 1)
assert.equal(routine(saved.id).state, "done")
assert.equal(reads, before.reads + 1)
assert.equal(finds, before.finds)
assert.equal(starts.length, before.starts)

// A stale observation cannot overwrite the terminal record or edit memory.
save("project", project)
const stale = save("routine", { ...saved, id: "stale", kind: "tidy", run: { ...remote, thread: "stale" } })
careTransport.look = async () => {
  save("routine", { ...stale, state: "failed", why: "Cancelled", ended: now })
  return { state: "done", link: "", text: JSON.stringify({ drop: [{ id: "000001", why: "Old" }] }) }
}
care()
await until(() => routine(stale.id).state === "failed")
assert.equal(routine(stale.id).why, "Cancelled")
assert.deepEqual(get("project", project.id)?.memory, project.memory)
assert.equal(settlements, before.settlements + 1)
console.log("Saved runs resumed once and stale observations left memory untouched.")
await settled()
await ts?.close()
process.exit(0)
