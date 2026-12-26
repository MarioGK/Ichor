/** Compare worker placement under the same load with one and three allowed servers. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project, Quest } from "../../src/types.ts"

const dir = mkdtempSync(join(tmpdir(), "ichor-worker-placement-"))
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = dir

try {
  const { save } = await import("../../src/store.ts")
  const { place, reserve } = await import("../../src/servers.ts")
  const ids = ["first", "second", "third"]
  const p = save("project", {
    id: "placement", name: "Placement", url: "https://example.invalid/placement.git",
    branch: "main", rule: "only", servers: ids, push: "ask",
    models: { god: "", leader: "", party: "", judge: "", helper: "" },
  } satisfies Project)
  for (let n = 1; n <= 200; n++) {
    const q = save("quest", { id: "q" + n, n, at: n, project: p.id, title: "Example", goal: "Example",
      state: n === 1 ? "working" : "delivered", round: 1 } satisfies Quest)
    for (let i = 1; i <= 5; i++) save("task", { id: q.id + "-" + i, quest: q.id, n: i, title: "Example",
      brief: "Example", after: [], tries: 1, state: "done" })
  }
  for (const count of [1, 3]) {
    const project = { ...p, servers: ids.slice(0, count) }
    // Controlled measurements leave exactly two new agent slots per server.
    for (const id of ids) save("server", { id, ssh: null, on: true,
      load: { at: Date.now(), online: true, cores: 8, load1: 1, freeGb: 3, totalGb: 8, diskGb: 100 } })

    let assignments: string[] = []
    const batch = () => {
      const release: (() => void)[] = []
      assignments = []
      try {
        for (let i = 0; i < 6; i++) {
          const s = place(project, "q1")
          if ("full" in s) break
          assignments.push(s.id)
          release.push(reserve(s.id, "[Q1] Example"))
        }
      } finally {
        for (const done of release) done()
      }
    }
    for (let i = 0; i < 25; i++) batch()
    const times: number[] = []
    for (let repeat = 0; repeat < 3; repeat++) {
      const start = performance.now()
      for (let i = 0; i < 200; i++) batch()
      times.push(+(performance.now() - start).toFixed(2))
    }
    console.log(JSON.stringify({ servers: count, assignments, batches: 200, ms: times }))
    assert.equal(new Set(assignments).size, count, "Ready tasks should use every allowed worker.")
    assert.equal(assignments.length, count * 2, "Honor available memory, including reservations.")
  }
  const { defaults } = await import("../../src/rent-sizes.ts")
  const adaptive = (on: boolean) => save("settings", { id: "main", rent: { ...defaults, on: true, adaptive: on } })
  const project = { ...p, servers: ["owned", "paid"] }
  const load = { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 7, totalGb: 8, diskGb: 100 }
  save("server", { id: "owned", ssh: null, on: true, load: { ...load, cores: 32, freeGb: 60, totalGb: 64 } })
  const rental = (load1 = 0, freeGb = 7, drain = false) => save("server", { id: "paid", ssh: null, on: true, load: { ...load, load1, freeGb },
    rented: { instance: "trial", state: "awake", project: p.id, made: Date.now(), drain } })
  const next = () => {
    const s = place(project, "q1")
    assert.ok("id" in s)
    return s.id
  }
  adaptive(true)
  assert.equal(next(), "owned")
  rental()
  const holds: (() => void)[] = [], burst = []
  try {
    for (let i = 0; i < 8; i++) {
      const id = next()
      burst.push(id)
      holds.push(reserve(id, "[Q1] build"))
    }
  } finally { for (const release of holds) release() }
  console.log("Adaptive burst:", burst.join(" "))
  assert.deepEqual(burst, [...Array(6).fill("paid"), "owned", "owned"])
  rental(3.5); assert.equal(next(), "owned")
  rental(0, 1.8); assert.equal(next(), "owned")
  rental(0, 7, true); assert.equal(next(), "owned")
  rental(); adaptive(false); assert.equal(next(), "owned")

} finally {
  rmSync(dir, { recursive: true, force: true })
}
