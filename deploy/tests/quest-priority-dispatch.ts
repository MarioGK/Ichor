import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { mock } from "bun:test"
import type { LineQuest } from "../../src/line.ts"
import type { Kept } from "../../src/engine/kept.ts"
import type { Project, Server } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-priority-")
process.env.ICHOR_HOME = home
process.env.ICHOR_EMPTY = process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
writeFileSync(home + "/manual-only", "")

try {
  const { decideLine, HOUR_MS } = await import("../../src/line.ts")
  const now = Date.now()
  const request = (n: number, changes: Partial<LineQuest> = {}): LineQuest => ({
    id: String(n), n, project: "west", state: "working", begun: false,
    at: now - 1000 + n, ready: now, tasks: 1, ...changes,
  })
  const winner = (line: LineQuest[], time = now) => {
    const admitted = decideLine(line, { now: time, agentsFit: () => 1 }).filter(d => d.action === "admit")
    assert.equal(admitted.length, 1)
    return admitted[0]!.id
  }
  const levels = [
    request(1, { priority: "low" }), request(2), request(3, { priority: "high", tasks: 4 }),
    request(4, { priority: "critical", tasks: 5 }),
  ]
  while (levels.length) assert.equal(winner(levels), levels.pop()!.id)
  assert.equal(winner([request(2), request(1, { tasks: 5 })]), "1")
  assert.equal(winner([request(2, { at: now }), request(1, { at: now })]), "1")
  const old = request(1, { priority: "low", at: now - HOUR_MS * 2, tasks: 5 })
  for (let minute = 0; minute <= 61; minute++) {
    const time = now + minute * 60_000
    const arrival = request(2 + minute, { at: time, ready: time, priority: "critical" })
    assert.equal(winner([arrival, old], time), minute > 60 ? old.id : arrival.id)
  }
  const protectedLater = request(2, { priority: "critical", at: now - HOUR_MS, ready: now })
  assert.equal(winner([protectedLater, old], now + HOUR_MS + 1), old.id)
  assert.equal(winner([{ ...old, low: true }, request(2, { priority: "low" })], now + HOUR_MS + 1), "2")
  const blocked = request(3, { priority: "critical", after: [2] })
  const base = request(2, { priority: "low" })
  assert.equal(winner([blocked, base, request(1)]), "1")
  assert.equal(winner([{ ...blocked, first: { at: now, with: [] } }, base, old], now + HOUR_MS + 1), "2")

  const local = { ...blocked, priority: "normal" as const, projectFirst: true }
  assert.equal(winner([local, base, request(1)]), "2", "the prerequisite gets the workspace's next slot")
  const other = request(4, { project: "east", priority: "high" })
  assert.equal(winner([local, base, request(1), other]), "4", "a workspace cannot take another's slot")
  assert.equal(winner([local, base, request(1, { first: { at: now, with: [] } })]), "1")
  const queue = decideLine([request(1), request(2, { project: "east" }), request(3, { projectFirst: true })],
    { now, agentsFit: () => 1 })
  assert.deepEqual(queue.map(d => d.id), ["3", "2", "1"])

  const store = await import("../../src/store.ts")
  assert(!store.db)
  const t3 = await import("../../src/t3.ts")
  const launched: string[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  mock.module("../../src/t3.ts", () => ({
    ...t3,
    start: async (s: Server, p: Project, x: { title: string; model: string }) => {
      launched.push(s.id + "/" + p.id + "/" + x.title.match(/^\[Q(\d+)\]/)?.[1])
      await gate
      return { server: s.id, thread: x.title, model: x.model, started: Date.now(), link: "" }
    },
  }))
  const { tick, drainEngine, busy } = await import("../../src/quests.ts")
  const { admitLine, lineSnapshot } = await import("../../src/engine/line.ts")
  const { reserve, agentsFit } = await import("../../src/servers.ts")
  const model = "claudeAgent/claude-opus-5-6:medium"
  for (const id of ["west", "east"]) store.show("server", {
    id, on: true, ssh: null,
    load: { at: now, online: true, cores: 8, load1: 0, freeGb: 5, totalGb: 32, diskGb: 50 },
  })
  for (const id of ["west", "shared", "east"]) {
    const p = store.show("project", {
      id, name: id, branch: "main", url: "https://example.invalid/" + id, push: "ask",
      rule: "only", servers: [id === "shared" ? "west" : id], teach: [],
      models: { god: model, party: model, leader: model, judge: model, helper: model },
    })
    assert.equal(agentsFit(p), 1)
  }
  function add(n: number, project: string, changes: Partial<Kept> = {}) {
    const id = String(n)
    const q: Kept = { id, n, title: "Edit " + id, goal: "Adjust wording", state: "working",
      project, round: 1, at: now - 1000 + n, clock: { from: now }, ...changes }
    store.show("quest", q)
    if (q.state === "working") store.show("task", {
      id, quest: id, n: 1, title: q.title, brief: q.goal, state: "waiting", tries: 0, after: [],
    })
  }
  const read = (id: string) => lineSnapshot().byId.get(id)!
  const free = reserve("west", "occupied")
  add(1, "west")
  add(2, "shared", { priority: "low" })
  admitLine()
  const waiting = read("2")
  assert.equal(waiting.began, undefined)
  assert.ok(waiting.ready)
  store.save("quest", { ...waiting, priority: "high" })
  free()
  // Two previously admitted quests compete at actual placement on the other worker.
  add(3, "east", { began: now })
  add(4, "east", { began: now, priority: "high" })
  add(5, "west", { state: "posted" })
  add(6, "west", { state: "posted", priority: "high" })
  add(7, "west", { state: "posted", priority: "low", at: now - HOUR_MS - 10 })
  add(9, "west", { state: "posted", priority: "critical", first: { at: now, with: [] }, after: [10] })
  add(10, "west", { state: "posted", priority: "low" })
  const claims: number[] = []
  const unlisten = store.listen(c => {
    if (c.kind === "quest" && "doc" in c && c.doc.state === "planning" && !claims.includes(c.doc.n)) claims.push(c.doc.n)
  })
  tick()
  // Both workers must reach the launch barrier before either thread returns.
  await Bun.sleep(0)
  const concurrent = launched.slice().sort()
  release()
  await drainEngine()
  unlisten()
  assert.equal(busy.size, 0)
  assert.deepEqual(claims, [10, 9, 7, 6, 5])
  assert.equal(read("1").began, undefined)
  assert.ok(read("2").began)
  assert.equal(read("2").ready, waiting.ready)
  assert.equal(read("2").at, waiting.at)
  assert.deepEqual(concurrent, ["east/east/4", "west/shared/2"])
  assert.deepEqual(launched.sort(), concurrent)
  assert.equal(store.get("task", "4")?.state, "running")
  assert.equal(store.get("task", "3")?.state, "waiting")
  const running = store.get("task", "2")!
  assert.equal(running.state, "running")
  add(8, "west", { priority: "critical" })
  admitLine()
  assert.equal(read("8").began, undefined)
  assert.equal(store.get("task", "2")?.run?.thread, running.run?.thread)
  console.log("Posted claim order", claims, "concurrent starts", launched, "still running", running.run?.thread)
} finally {
  rmSync(home, { recursive: true, force: true })
}
