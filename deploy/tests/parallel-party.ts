/** Real plan admission, reservation and pre-submit checks. Only the remote T3 start is simulated. */
import assert from "node:assert/strict"
import { mock } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { Project, Server, Task } from "../../src/types.ts"
import { workerModels as m } from "../../src/worker-rules.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-parallel-party-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = process.env.ICHOR_EMPTY = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const now = Date.now()
  const provider = (spec: string) => {
    const key = spec.split(":")[0]!
    const [driver, ...rest] = key.split("/")
    return { id: driver, driver, canRun: true, more: 0, models: [
      { id: rest.join("/"), key, name: key, maker: driver, levels: ["medium"], favorite: false },
    ] }
  }
  const servers = [
    { id: "one", at: now, ok: true, more: 0, providers: [provider(m.astra), provider(m.flash)] },
    { id: "three", at: now, ok: true, more: 0, providers: [provider(m.helium)] },
  ]
  writeFileSync(join(home, "models.json"), JSON.stringify({ v: 1, servers }))
  const { save, show, get } = await import("../../src/store.ts")
  const { agentsFitOn } = await import("../../src/servers.ts")
  for (const { id } of servers) {
    const s = save("server", { id, on: true, ssh: null })
    show("server", { ...s, load: { online: true, at: now, cores: 8, freeGb: id === "one" ? 4.6 : 5.8,
      totalGb: 20, diskGb: 100, load1: 0 } })
    assert.equal(agentsFitOn(get("server", id)!), id === "one" ? 1 : 3)
  }
  save("user", { id: "owner", role: "owner", email: "", name: "Owner", at: now })
  const p = save("project", { id: "work", name: "Example", branch: "main", url: "https://example.invalid/work",
    rule: "any", servers: [], push: "ask", fallback: "auto", teach: [], allowed: { party: [m.flash, m.helium] },
    models: { god: m.opus, party: m.astra, leader: m.opus, helper: m.helium, judge: m.flash } })
  const working: Kept = { id: "labels", n: 1, project: p.id, by: "owner", title: "Labels",
    goal: "Update the labels", at: now, began: now, state: "working", round: 1 }
  const q = save("quest", working)
  const t3 = await import("../../src/t3.ts")
  const started = new Set<string>()
  mock.module("../../src/t3.ts", () => ({ ...t3, start: async (s: Server, _p: Project, x: Parameters<typeof t3.start>[2]) => {
    assert(x.guard?.(), "the reserved slot is still usable")
    await x.beforeSubmit!()
    assert(x.guard?.(), "the submission intent must not change the choice")
    assert(!started.has(x.title), "a task cannot start twice")
    started.add(x.title)
    return { server: s.id, thread: x.title, model: x.model, started: Date.now(), branch: x.branch, link: "test" }
  } }))
  const { readTasks } = await import("../../src/engine/plan.ts")
  const { agent, dispatchTask } = await import("../../src/engine/threads.ts")
  const { ownerPlanFitsWorkers } = await import("../../src/engine/plan-parallel.ts")
  const { chosenFields } = await import("../../src/task-dispatch.ts")
  const parts = readTasks(Array.from({ length: 8 }, (_, i) => ({
    n: i + 1, title: "Edit label " + i, brief: "Update the short duration label", files: ["src/label-" + i + ".ts"],
    proof: [{ run: "bun test tests/label-" + i + ".ts", before: true }], after: [],
  })), p)
  const original = structuredClone(parts)
  assert(parts.every(t => t.prove?.length === 1 && t.prove[0]?.before))
  const fits = ownerPlanFitsWorkers(p, q, parts)
  const measure = process.argv.includes("--measure")
  async function run() {
    started.clear()
    let tasks: Task[] = parts.map(part => save("task", { ...part, id: "task-" + part.n, quest: q.id, state: "waiting", tries: 0 }))
    const models: string[] = [], waves: number[] = []
    const begin = performance.now()
    while (tasks.length) {
      const results = await Promise.all(tasks.map(async t => {
        const route = dispatchTask(p, t, q)
        assert("model" in route, JSON.stringify(route))
        return agent(p, "party", q.id, { task: t, title: t.title, model: route.model, fields: chosenFields(route), n: t.n,
          branch: t.id, base: "origin/main", message: () => t.brief,
          extra: async () => { if (measure) await Bun.sleep(20); return "" } })
      }))
      const previous = tasks.length
      tasks = tasks.filter((_, i) => {
        const result = results[i]!
        if ("wait" in result) return true
        models.push(result.model)
        return false
      })
      assert(tasks.length < previous, JSON.stringify(results))
      waves.push(previous - tasks.length)
    }
    assert.equal(started.size, parts.length)
    return { waves, ms: Math.round(performance.now() - begin), flash: models.filter(x => x === m.flash).length,
      helium: models.filter(x => x === m.helium).length, astra: models.filter(x => x === m.astra).length }
  }
  const results = []
  for (let i = 0; i < (measure ? 5 : 1); i++) results.push(await run())
  console.log(JSON.stringify({ simulatedPreparationMs: measure ? 20 : 0, fits, results }))
  assert(fits, "eight disjoint tasks fit two waves on one Flash slot and three Helium slots")
  for (const result of results) {
    assert.deepEqual(result.waves, [4, 4])
    assert.deepEqual([result.flash, result.helium, result.astra], [2, 6, 0])
  }
  assert.deepEqual(parts, original)
  assert.equal(get("project", p.id)?.models.party, m.astra)
  assert(!ownerPlanFitsWorkers(p, { ...q, by: "guest" }, parts))
  assert(!ownerPlanFitsWorkers(p, { ...q, title: "Split into separate quests" }, parts))
  assert(!ownerPlanFitsWorkers(p, { ...q, own: { party: m.astra } }, parts))
  assert(!ownerPlanFitsWorkers({ ...p, partyOrder: "configured" }, q, parts))
  assert(!ownerPlanFitsWorkers({ ...p, rule: "only", servers: ["one"] }, q, parts))
  assert(!ownerPlanFitsWorkers(p, q, parts.map(t => t.n === 1 ? { ...t, files: ["./src/label-1.ts"] } : t)))
  assert(!ownerPlanFitsWorkers(p, q, parts.map(t => ({ ...t, after: t.n > 6 ? [t.n - 1] : [] }))))
  console.log("Same-file, dependency, owner, split, account and worker restrictions kept. One launch per independent edit.")

  const edit = parts[1]!
  const route = (project = p, task: Partial<Task> = {}, quest = q) => {
    const result = dispatchTask(project, { ...edit, ...task }, quest)
    assert("model" in result, JSON.stringify(result))
    return result
  }
  const light = { ...p, models: { ...p.models, party: m.helium }, allowed: { party: [m.flash, m.astra] } }
  for (const task of [
    { role: "repair" }, { files: ["src/auth.ts"] }, { brief: "Resolve a race condition" },
    { done_means: "Inspect the screenshot" }, { files: ["src/*.ts"] },
  ] satisfies Partial<Task>[]) assert.equal(route(light, task).model, m.astra)
  assert.equal(route(light, {}, { ...q, media: ["missing"] }).model, m.astra)
  assert.equal(route(p, {}, { ...q, own: { party: m.astra } }).model, m.astra)
  assert.equal(route({ ...p, fallback: "ask" }).model, m.astra)
  assert.equal(route({ ...p, partyOrder: "configured" }).model, m.astra)
  const restricted = route({ ...p, allowed: { party: [m.astra] } })
  assert.equal(restricted.model, m.astra)
  assert.equal(restricted.exactParty, undefined)
  assert.equal(route({ ...p, allowed: { party: [m.helium.replace("medium", "high")] } }).model, m.astra)
  const { overloaded } = await import("../../src/model-capacity.ts")
  const { spent, clearLimits } = await import("../../src/models.ts")
  const { forgetAdaptive, quotaSource } = await import("../../src/adaptive.ts")
  assert.equal(route().model, m.helium)
  quotaSource.read = () => ({ at: now, accounts: [{ key: "private-account", provider: "antigravity",
    now: { left: 1, hours: 1, reset: now + 3_600_000 } }] })
  const low = route()
  assert.equal(low.model, m.flash)
  assert.match(low.modelWhy!, /quota/)
  assert.doesNotMatch(JSON.stringify(low), /private-account|%|hours|reset/)
  const fresh = quotaSource.read()
  quotaSource.read = () => ({ ...fresh, at: now - 3_600_000 })
  assert.equal(route().model, m.helium)
  overloaded(m.helium)
  assert.equal(route().model, m.flash)
  spent(m.flash, "429")
  assert.equal(route().model, m.astra)
  clearLimits()
  assert.equal(route().model, m.helium)
  console.log("Demanding work went to Astra. Fresh quota, overload and recovery changed queued work without exposing account details.")

  // Unknown providers can normally be tried. A choice made from a verified
  // listing cannot silently move to such a worker or downgrade its effort.
  const unknown = save("server", { id: "unknown", on: true, ssh: null })
  show("server", { ...unknown, load: { online: true, at: now, cores: 16, totalGb: 64, freeGb: 60, diskGb: 300, load1: 0 } })
  started.clear()
  const task = save("task", { ...edit, id: "task-" + edit.n, quest: q.id, state: "waiting", tries: 0 })
  const choice = dispatchTask(p, task, q)
  assert("model" in choice && choice.model === m.helium && choice.exactParty)
  assert(!("exactParty" in chosenFields(choice)), "worker constraints must not become a stored task preference")
  const result = await agent(p, "party", q.id, { task, title: task.title, base: "origin/main", branch: task.id,
    fields: chosenFields(choice), model: choice.model, n: task.n, message: () => task.brief })
  assert("server" in result && result.server === "three", JSON.stringify(result))
  assert.equal(started.size, 1)
  console.log("An unlisted worker with 60 GiB free did not take the assignment.")

  assert.equal(route(p, { n: 1 }).model, m.flash)
  const history = save("quest", { ...q, id: "old", n: 2, state: "stuck", events: [
    { what: "begun", n: 1, at: now - 4000, model: m.flash },
    { what: "again", n: 1, at: now - 3000, cause: "fault", model: m.flash },
    { what: "begun", n: 1, at: now - 2000, model: m.flash },
    { what: "again", n: 1, at: now - 1000, cause: "fault", model: m.flash },
  ] })
  save("task", { ...parts[0]!, id: "old-1", quest: history.id, tries: 2, state: "stuck" })
  forgetAdaptive()
  const retry = route(p, { n: 1 })
  assert.equal(retry.model, m.helium)
  assert.match(retry.modelWhy!, /finished more/)
  assert.equal(route(p, { n: 1 }, { ...q, own: { party: m.flash } }).model, m.flash)
  console.log("Two recorded faults moved an automatic task to Helium. An explicit Flash choice stayed on Flash.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
