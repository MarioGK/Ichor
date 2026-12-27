import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project, Quest } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-plan-specialists-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const now = Date.now()
  const main = "codex/gpt-6.3-astra"
  const specialist = "claudeAgent/claude-opus-5-6"
  const server = (id: string, ...keys: string[]) => ({
    id, at: now, ok: true, more: 0, providers: keys.map(key => {
      const [driver, model] = key.split("/")
      return { id: driver, driver, canRun: true, more: 0,
        models: [{ id: model, key, name: model, levels: [], favorite: false }] }
    }),
  })
  const servers = [server("shared", main, specialist), server("general", main)]
  writeFileSync(join(home, "models.json"), JSON.stringify({ v: 1, servers }))
  const { save, show } = await import("../../src/store.ts")
  const { ownerPlanFitsWorkers } = await import("../../src/engine/plan-parallel.ts")
  const { markOf } = await import("../../src/teach.ts")
  const { spent } = await import("../../src/models.ts")
  for (const { id } of servers) {
    const s = save("server", { id, on: true, ssh: null })
    show("server", { ...s, load: { online: true, at: now, cores: 8, totalGb: 20,
      freeGb: id === "shared" ? 4.6 : 5.2, diskGb: 100, load1: 0 } })
  }
  save("user", { id: "owner", role: "owner", name: "Owner", email: "", at: now })
  const card = { id: "expert", name: "Expert", model: specialist, for: "Specific edits", examples: [] }
  const p: Project = { id: "p", name: "Example", branch: "main", url: "", rule: "any", servers: [],
    push: "ask", teach: [card], allowed: { party: [main, specialist] },
    models: { party: main, helper: main, leader: main, god: main, judge: main } }
  const q: Quest = { id: "q", by: "owner", n: 1, project: p.id, title: "Edit", goal: "Edit files",
    state: "working", round: 1, at: now }
  const fits = (experts: number, parents: number[] = []) => ownerPlanFitsWorkers(p, q,
    Array.from({ length: 6 }, (_, i) => ({ n: i + 1, role: "builder" as const, files: [i + ".ts"],
      rule: i >= 6 - experts ? markOf(card) : undefined, after: i === 0 ? parents : [] })))
  assert(fits(2), "four general edits and two specialist edits fit")
  assert(!fits(3), "only one specialist slot per wave")
  assert(fits(2, [5]))
  assert(!fits(2, [5, 6]), "both specialists would need the first wave")
  const { scarcity } = await import("../../src/engine/scarcity.ts")
  const { readyTasks } = await import("../../src/engine/ready-tasks.ts")
  const { claimWorker } = await import("../../src/servers.ts")
  const { supportsTask } = await import("../../src/task-dispatch.ts")
  const attempts = Array.from({ length: 6 }, (_, i) => ({
    task: { id: String(i), n: i + 1, after: [] as number[], state: "waiting" as "waiting" | "done" },
    model: i < 4 ? main : specialist,
  }))
  const tasks = attempts.map(a => a.task)
  for (let wave = 1; wave <= 2; wave++) {
    const release: (() => void)[] = []
    for (const task of readyTasks(tasks, scarcity(p, attempts))) {
      const model = attempts[task.n - 1]!.model
      const seat = claimWorker(p, q.id, model, s => supportsTask(s, model), task.id, new Set())
      if ("full" in seat) continue
      release.push(seat.release)
      task.state = "done"
    }
    release.forEach(f => f())
    console.log("Wave", wave, "placed", release.length)
    assert.equal(release.length, 3)
  }
  assert(tasks.every(t => t.state === "done"))
  spent(specialist, "429")
  assert(!fits(2), "limited model must wait")
  console.log("Mixed specialists fit two waves, respecting shared slots, dependencies and quota")
} finally {
  rmSync(home, { recursive: true, force: true })
}
