/** Keep the real engine, placement and coalescing store. Only T3 is a fixture.
 * The parent owns TerraScale and the worker's files across abrupt child exits. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fakeTs } from "../fake-ts.ts"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Project, Run, Server } from "../../src/types.ts"

const phase = process.argv[2]
const home = phase ? process.argv[3]! : mkdtempSync(join(tmpdir(), "ichor-worker-dispatch-"))
const writers = join(home, "writers"), changes = join(home, "parked.txt")
const model = "codex/gpt-6.3-astra:medium"
const p: Project = { id: "dispatch", name: "Dispatch", url: "https://example.invalid/project.git", branch: "main",
  rule: "only", servers: ["one", "two", "down"], push: "ask",
  models: { god: model, leader: model, party: model, judge: model, helper: model } }
const q: Kept = { id: "q", n: 19, project: p.id, title: "Write", goal: "Write", state: "working", at: Date.now(), began: Date.now(), round: 1 }
const task = (n: number): KeptTask => ({ id: "part" + n, n, title: "Part " + n, role: "builder", brief: "Write",
  quest: q.id, tries: 0, after: [], state: "waiting" })
const server = (id: string): Server => ({ id, ssh: "fake.invalid", on: true,
  load: { at: Date.now(), online: id !== "down", cores: 8, load1: 0, freeGb: 3, totalGb: 8, diskGb: 100 } })

if (!phase) {
  const ts = fakeTs()
  try {
    const child = async (name: string, code = 0) => {
      const proc = Bun.spawn([process.execPath, import.meta.path, name, home], {
        stdout: "inherit", stderr: "inherit", env: { ...process.env, ...ts.env, HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1" },
      })
      assert.equal(await proc.exited, code, name)
    }
    const git = (...args: string[]) => execFileSync("git", args, { cwd: home, encoding: "utf8" })
    git("init", "-q", "-b", "original-work")
    writeFileSync(changes, "owner edit\n")
    git("add", "parked.txt")
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "Parked change")
    await child("dispatch")
    for (const boundary of ["barrier", "submitted", "returned", "unknown"]) {
      writeFileSync(writers, "")
      writeFileSync(changes, "owner edit\n")
      ts.seed("project", p)
      ts.seed("quest", { ...q, state: boundary === "returned" ? "planning" : "working" })
      ts.seed("task", { ...task(1), parked: { thread: "previous", branch: "original" } })
      for (const id of p.servers) ts.seed("server", server(id))
      await child(boundary, 42)
      const intent = () => boundary === "returned" ? ts.get<Kept>("quest", q.id)?.workerStart
        : ts.get<KeptTask>("task", "part1")?.workerStart
      const saved = intent()
      assert.ok(saved, "the record must be durable before the first submission")
      assert.equal(saved.base, "origin/parked")
      ts.seed("project", { ...p, servers: ["down"], models: { ...p.models, party: "", leader: "" } })
      ts.seed("server", { ...server(saved.server), on: false })
      await child("absent")
      assert.deepEqual(intent(), saved)
      if (boundary === "barrier") {
        assert.equal(readFileSync(writers, "utf8"), "")
        await child("absent")
        assert.deepEqual(intent(), saved)
        console.log("Crash at the barrier and two restarts without a matching thread left the attempt pending")
        continue
      }
      await child("visible")
      assert.equal(intent(), undefined)
      assert.equal(readFileSync(writers, "utf8"), saved.server + "\n")
      assert.equal(git("show", saved.branch + ":parked.txt"), "owner edit\n")
      assert.equal(readFileSync(changes, "utf8"), "owner edit\nworker edit\n")
      console.log(boundary, saved.server, saved.branch, "one writer, both edits, one adoption")
    }
  } finally {
    await ts.close()
    rmSync(home, { recursive: true, force: true })
  }
  process.exit(0)
}

delete process.env.TS_KEY_FILE
await import("../../src/quests.ts")
const { spyOn } = await import("bun:test")
const { openStore, get, save, confirmWrite } = await import("../../src/store.ts")
const { agent } = await import("../../src/engine/threads.ts")
const { taskStep } = await import("../../src/engine/part.ts")
const { planning } = await import("../../src/engine/planning.ts")
const { reserve, crowd, byAgent } = await import("../../src/servers.ts")
const t3 = await import("../../src/t3.ts")
await openStore()
const current = () => get("quest", q.id) as Kept
const part = () => get("task", "part1") as KeptTask
const run = (s: Server, x: { branch: string; model: string }): Run =>
  ({ server: s.id, thread: "same-thread", model: x.model, branch: x.branch, started: Date.now(), link: "" })
const params = { title: "[Q19] Original", base: "origin/parked", branch: "original-work", had: 2,
  message: (_: string, extra?: string) => extra ?? "Write", extra: async (s: Server) => s.id }
const start = (n: number, prepare?: () => Promise<string>) => agent(p, "party", q.id, { ...params, prepare, task: get("task", "part" + n)!, n, model })
const calls: string[] = []
byAgent.run = async () => { throw Error("Unexpected Git or T3 command during dispatch") }
const launch = spyOn(t3, "start")
if (phase === "dispatch") {
  save("project", p)
  save("quest", q)
  for (const id of p.servers) save("server", server(id))
  for (let n = 1; n <= 6; n++) save("task", task(n))
  const slow = Promise.withResolvers<void>()
  let pickups = 0
  launch.mockImplementation(async (s, _, x) => {
    const release = reserve(s.id, x.title)
    try {
      await Promise.resolve() // T3 enters its wave after the engine hands off the reservation.
      calls.push(s.id)
      assert.equal(x.message, s.id)
      assert.equal(x.base, "origin/prepared")
      assert.ok(x.guard?.())
      if (calls.length === 1) await slow.promise
      await x.beforeSubmit!()
      assert.equal([part(), get("task", "part2") as KeptTask].find(t => t.workerStart?.server === s.id)?.workerStart?.base, x.base)
      throw new t3.WorkerStartRefused("No thread was created.")
    } finally { release() }
  })
  const prepare = async () => { pickups++; return "origin/prepared" }
  const first = start(1, prepare), second = start(2, prepare)
  await Promise.resolve() // The builder queue claims this batch in a microtask.
  assert.deepEqual(["one", "two", "down"].map(id => crowd(id).agents), [1, 1, 0])
  assert.ok("wait" in await start(1))
  assert.ok("wait" in await second)
  slow.resolve()
  assert.ok("wait" in await first)
  assert.equal(pickups, 2)
  assert.deepEqual(calls.sort(), ["one", "one", "two", "two"])
  assert.equal(part().tries, 0)
  assert.equal(part().workerStart, undefined)
  calls.length = 0
  launch.mockImplementation(async (s, _, x) => {
    calls.push(s.id)
    await x.beforeSubmit!()
    if (calls.length === 1) throw new t3.WorkerStartRefused("cannot get the repository")
    return run(s, x)
  })
  await taskStep(q.id, "part1")
  assert.equal(new Set(calls).size, 2)
  assert.ok(get("server", calls[0]!)?.ill?.[p.id])
  assert.equal(part().run?.server, calls[1])
  assert.equal(part().tries, 1)
  assert.equal(part().workerStart, undefined)
  for (const id of p.servers) assert.equal(crowd(id).agents, Number(id === calls[1]))
  for (const change of ["permission", "pause", "model"]) {
    launch.mockImplementation(async (_, __, x) => {
      assert.ok(x.guard?.())
      if (change === "pause") save("quest", { ...current(), state: "paused" })
      else save("project", change === "permission" ? { ...p, servers: [] } : { ...p, models: { ...p.models, party: "" } })
      assert.equal(x.guard?.(), false)
      await x.beforeSubmit!()
      throw Error("Stale start")
    })
    const before = launch.mock.calls.length
    assert.ok("wait" in await start(3))
    assert.equal(launch.mock.calls.length, before + 1)
    assert.equal((get("task", "part3") as KeptTask).workerStart, undefined)
    save("quest", q)
    save("project", p)
  }
  launch.mockImplementation(async (_, __, x) => {
    await x.beforeSubmit!()
    save("quest", { ...current(), state: "paused" })
    assert.equal(x.guard?.(), false)
    throw new t3.SendCancelled()
  })
  assert.ok("wait" in await start(3))
  assert.equal((get("task", "part3") as KeptTask).workerStart, undefined)
  save("quest", q)
  launch.mockImplementation(async () => { throw new t3.WorkerStartUnknown() })
  const before = launch.mock.calls.length
  assert.ok("wait" in await start(4))
  const uncertain = (get("task", "part4") as KeptTask).workerStart
  assert.ok(uncertain)
  const lookup = spyOn(t3, "findWorkerStart").mockResolvedValue(null)
  assert.ok("wait" in await start(4))
  assert.equal(launch.mock.calls.length, before + 1)
  assert.equal(lookup.mock.calls[0]?.[0].id, uncertain.server)
  console.log("Concurrent claims, delayed refusal, offline worker, exhausted pool, immediate retry and stale guards")
  process.exit(0)
}

if (phase === "absent" || phase === "visible") {
  launch.mockImplementation(async () => { throw Error("Duplicate writer") })
  const leader = current().state === "planning"
  const intent = leader ? current().workerStart! : part().workerStart!
  const lookup = spyOn(t3, "findWorkerStart").mockImplementation(async (s, project, x) => {
    calls.push(s.id)
    assert.equal(project.id, p.id)
    assert.equal(x.title, params.title)
    assert.equal(x.branch, params.branch)
    assert.equal(x.model, model)
    return phase === "visible" ? run(s, x) : calls.length === 1 ? null : undefined
  })
  const tick = () => leader ? planning(get("project", p.id)!, current()) : taskStep(q.id, "part1")
  await tick()
  if (phase === "absent") await tick()
  assert.equal(lookup.mock.calls.length, phase === "visible" ? 1 : 2)
  assert.ok(calls.every(id => id === intent.server))
  assert.equal(launch.mock.calls.length, 0)
  if (phase === "visible") {
    const adopted = leader ? current().leader : part().run
    assert.equal(adopted?.thread, "same-thread")
    assert.equal(adopted?.heard, 2)
    assert.equal(leader ? current().starts : part().tries, 1)
  } else {
    assert.equal(leader ? current().starts ?? 0 : part().tries, 0)
    if (!leader) assert.equal(part().parked?.thread, "previous")
  }
  if (leader) await confirmWrite("quest", q.id)
  else await confirmWrite("task", "part1")
  process.exit(0)
}

launch.mockImplementation(async (s, _, x) => {
  await x.beforeSubmit!()
  if (phase === "barrier") process.exit(42)
  appendFileSync(writers, s.id + "\n")
  appendFileSync(changes, "worker edit\n")
  if (phase === "submitted") process.exit(42)
  if (phase === "unknown") throw new t3.WorkerStartUnknown()
  return run(s, x)
})
const result = phase === "returned" ? await agent(p, "leader", q.id, params) : await start(1)
assert.equal("wait" in result, phase === "unknown")
process.exit(42)
