/** Exercise the real stop path with an isolated provider and an already verified, clean parked copy. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-retained-sleep-")), originalFetch = globalThis.fetch
try {
  delete process.env.TS_KEY
  delete process.env.TS_KEY_FILE
  Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", AGENT37_KEY: "isolated-test-provider",
    AGENT37_URL: "https://provider.invalid", AGENT37_EXEC_URL: "https://provider.invalid" })
  const { save, get } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { stopAll } = await import("../../src/elastic.ts")
  const { parkedRef } = await import("../../src/park.ts")
  const { protectedDisk } = await import("../../src/worker-backup.ts")
  const p = save("project", { id: "p", name: "Example", url: "https://example.invalid/p", branch: "main", servers: [],
    rule: "any", push: "ask", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const commit = "a".repeat(64), thread = "mcp:prior45", branch = "ichor/q45-8-prior", server = "rental"
  const disk = { instance: "disk", made: 1 }
  const q = save("quest", { id: "q45", n: 45, project: p.id, state: "delivered", commit, at: 1, ended: 4 } as Kept)
  const task: KeptTask = { id: "task", quest: q.id, n: 8, state: "done", commit, after: [], tries: 0,
    title: "Part", brief: "Build", role: "builder", retainedRental: disk,
    run: { server, thread, link: "", started: 2, ended: 3, branch, model: "fixture" },
    parked: { thread, branch, from: server, verifyTerminal: true } }
  const ref = parkedRef({ thread })
  let backups = 0, requests: string[] = []
  byAgent.run = async (_, __, env) => {
    assert.equal(env.HELD, branch)
    assert.equal(env.VERIFY, branch + " " + thread)
    backups++
    return { ok: true, err: "", out: `@verified ${ref} ${commit}\n@clean ${ref} ${commit}\n@done` }
  }
  for (const [label, status, body, confirmed] of [
    ["accepted", 202, { id: "disk", status: "sleeping" }, false],
    ["unknown", 200, {}, false],
    ["other instance", 200, { id: "other", status: "sleeping" }, false],
    ["still awake", 200, { id: "disk", status: "running" }, false],
    ["memory not saved", 400, { error: "memory_not_saved" }, false],
    ["sleeping", 200, { id: "disk", status: "sleeping" }, true],
    ["stopped", 200, { id: "disk", status: "stopped" }, true],
  ] as const) {
    backups = 0
    requests = []
    save("server", { id: server, ssh: "rental.invalid", on: true, rented: { ...disk, state: "awake", project: p.id } })
    save("task", structuredClone(task))
    globalThis.fetch = (async (input, init) => {
      requests.push(init?.method + " " + String(input))
      return Response.json(body, { status })
    }) as typeof fetch
    await stopAll()
    assert.equal(backups, 1, label)
    assert.deepEqual(requests, ["POST https://provider.invalid/instances/disk/sleep"])
    const after = get("task", task.id) as KeptTask
    assert.equal(protectedDisk(server), !confirmed, label + " sleep response must preserve the disk until confirmed")
    if (!confirmed) assert.deepEqual(after, task, label)
    else {
      assert.equal(after.retainedRental, undefined)
      assert.equal(after.parked, undefined)
      assert.equal(after.sleepCopy?.commit, commit)
      assert.equal(after.sleepCopy?.asleep, get("server", server)?.rented?.idle_since)
    }
    console.log(label, confirmed ? "exact clean copy released" : "retained with no receipt")
  }
} finally {
  globalThis.fetch = originalFetch
  rmSync(home, { recursive: true, force: true })
}
