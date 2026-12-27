/**
 * A restart in the middle of clearing threads: what was cleared is counted once, what is in doubt is asked for,
 * and Take back restores exactly that. The real store, and one process for each life of Ichor; the threads of
 * the server are a file, so that they live through the restart.
 */
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fakeTs } from "../fake-ts.ts"
import type { Listed } from "../../src/t3.ts"

const phase = process.argv[2]
const home = phase ? process.argv[3]! : mkdtempSync(join(tmpdir(), "ichor-thread-restart-"))

if (!phase) {
  const ts = fakeTs()
  try {
    for (const [name, code] of [["--before", 0], ["--clear", 42], ["--after", 0]] as const) {
      const run = Bun.spawn([process.execPath, import.meta.path, name, home], {
        stdout: "inherit", stderr: "inherit", env: { ...process.env, ...ts.env },
      })
      assert.equal(await run.exited, code, `The phase ${name} failed`)
    }
  } finally {
    await ts.close()
    rmSync(home, { recursive: true, force: true })
  }
  console.log("Cleared threads were counted once through a restart, and Take back restored exactly them.")
  process.exit(0)
}

process.env.HOME = home
process.env.ICHOR_HOME = home
process.env.T3CODE_HOME = join(home, ".t3")
delete process.env.TS_KEY_FILE

const { get, save, openStore, settled } = await import("../../src/store.ts")
const { byAgent } = await import("../../src/servers.ts")
const { clearThreads, takeBackThreads } = await import("../../src/threads.ts")

await openStore()
const now = Date.now()
const old = new Date(now - 10 * 86_400_000).toISOString()
const listed = (threadId: string, title: string): Listed => ({
  threadId, title, status: "completed", projectId: "p", link: "", createdAt: old, updatedAt: old,
})
const list = [listed("a", "[CARE] Tidy"), listed("b", "Private notes"), listed("c", "Private draft")]
const remote = join(home, "remote.json")
const settledThere = (): string[] => JSON.parse(readFileSync(remote, "utf8"))
const setThere = (ids: string[]) => writeFileSync(remote, JSON.stringify(ids))
const success = (out = "") => ({ ok: true, out, err: "" })
const busy = { ok: false, out: "", err: "busy" }
const mine = { server: "alpha", thread: "a", title: "[CARE] Tidy" }
const own = (thread: string) => ({ server: "alpha", thread, title: "", own: true })
const routine = (id: string) => get("routine", id)!
const keep = () => get("schedule", "threads")?.keep ?? []

const calls: string[] = []
let answers = true
let blocked: string | undefined
byAgent.run = async (_, script, env) => {
  if (!answers) return busy
  const id = env.ID!
  const shown = (t: Listed) => ({ ...t, settled: settledThere().includes(t.threadId) })
  if (script.includes("thread list")) return success(JSON.stringify(list.map(shown)))
  if (script.includes("thread show")) {
    const t = list.find(x => x.threadId === id) ?? listed(id, "Another")
    return success(JSON.stringify({ thread: { ...shown(t), branch: id === "a" ? "ichor/care-old" : "main" } }))
  }
  if (env.MODE === "other") return success("@done")
  if (env.SQL) return success('@projects [{"id":"p","dir":""}]')
  if (script.includes("thread unsettle")) {
    calls.push(`unsettle ${id}`)
    if (id === blocked) return busy
    setThere(settledThere().filter(x => x !== id))
    return success()
  }
  if (script.includes("thread settle")) {
    calls.push(`settle ${id}`)
    setThere([...settledThere(), id])
    if (phase === "--clear" && id === "b") {
      // The server has done it; Ichor stops before it hears so.
      try {
        assert.deepEqual(routine("cut").threads, [mine], "the confirmed thread is stored before the next one")
        assert.deepEqual(routine("cut").pendingThread, own("b"), "a thread is written down before it is settled")
      } catch (error) {
        console.error(error)
        process.exit(1)
      }
      // No graceful flush. The intent must already be durable when the server acts.
      process.exit(42)
    }
    return success()
  }
  throw new Error("Unexpected operation")
}

const cutOff = { project: "", kind: "threads" as const, state: "interrupted" as const, at: now, why: "Ichor was restarted." }

if (phase === "--before") {
  const model = "a/b:low"
  save("server", { id: "alpha", on: true, ssh: "alpha.invalid", quietThreads: { on: true, days: 7 } })
  save("project", {
    id: "p", name: "Test", url: "https://example.invalid/p", branch: "main", rule: "any", servers: [], push: "alone",
    models: { god: model, leader: model, party: model, judge: model, helper: model },
  })
  save("schedule", { id: "threads", on: true, tz: "UTC", when: { days: [1], every: 360 }, from: now })

  // What the API already offers comes first: taking back what a cut-off run had cleared.
  setThere(["z"])
  save("routine", { ...cutOff, id: "before", threads: [own("z")] })
  const before = await takeBackThreads(routine("before"))
  assert.deepEqual(calls, ["unsettle z"])
  assert.equal(before.state, "interrupted")
  assert.deepEqual(before.threads, [])
  setThere([])
} else if (phase === "--clear") {
  save("routine", { id: "cut", project: "", kind: "threads", state: "running", at: now })
  await clearThreads(routine("cut"), { now })
  throw new Error("The run completed without interruption")
} else {
  assert.deepEqual(routine("cut").threads, [mine])
  assert.deepEqual(routine("cut").pendingThread, own("b"))
  const retryAt = now + 60_000
  save("routine", { ...routine("cut"), ...cutOff, slot: now, restartAttempt: 0, retryAt })

  // A server that does not answer leaves the doubt as it is.
  answers = false
  const silent = await takeBackThreads(routine("cut"))
  assert.equal(silent.state, "interrupted")
  assert.deepEqual(silent.threads, [mine])
  assert.deepEqual(silent.pendingThread, own("b"))
  assert.deepEqual(calls, [])
  answers = true

  // The retry counts "b" on the run that cleared it, and clears only what is left.
  save("routine", { id: "retry", project: "", kind: "threads", state: "running", at: now })
  const result = await clearThreads(routine("retry"), { now })
  assert.deepEqual(calls, ["settle c"])
  assert.deepEqual(result.threads, [own("c")])
  assert.deepEqual(routine("retry").threads, [own("c")])
  assert.equal(routine("retry").pendingThread, undefined)
  assert.deepEqual(routine("cut").threads, [mine, own("b")])
  assert.equal(routine("cut").pendingThread, undefined)
  save("routine", { ...routine("retry"), ...result, state: "done" })

  calls.length = 0
  const back = await takeBackThreads(routine("cut"))
  assert.deepEqual(calls, ["unsettle a", "unsettle b"])
  assert.deepEqual(settledThere(), ["c"])
  assert.equal(back.state, "interrupted")
  assert.equal(back.slot, now)
  assert.equal(back.restartAttempt, 0)
  assert.equal(back.retryAt, retryAt)
  assert.match(back.why!, /^Ichor was restarted\. Brought back 2 threads\. Removed folders do not come back\.$/)
  assert.ok(keep().includes("a") && keep().includes("b"))
  await assert.rejects(takeBackThreads(back), /no settled threads/)
  assert.equal(calls.length, 2)

  calls.length = 0
  save("routine", { id: "next", project: "", kind: "threads", state: "running", at: now })
  const next = await clearThreads(routine("next"), { now })
  assert.deepEqual(calls, [], "what was taken back stays")
  assert.equal(next.threads, undefined)
  save("routine", { ...routine("next"), ...next, state: "done" })

  // The last attempt was cut off: nothing runs after it, so Take back asks by itself.
  const { interrupt, slotStatus } = await import("../../src/schedule-recovery.ts")
  const slot = now + 1
  setThere(["g", "d"])
  interrupt(save("routine", {
    id: "last", project: "", kind: "threads", state: "running", at: slot, slot, restartAttempt: 3,
    threads: [own("g")], pendingThread: own("d"),
  }), slot)
  blocked = "d"
  const last = await takeBackThreads(routine("last"))
  assert.deepEqual(calls, ["unsettle g", "unsettle d"])
  assert.equal(last.state, "failed")
  assert.deepEqual(last.threads, [own("d")])
  assert.equal(last.pendingThread, undefined)
  assert.deepEqual(settledThere(), ["d"])
  assert.equal(slotStatus("", "threads", slot), "gave-up")

  blocked = undefined
  const restored = await takeBackThreads(routine("last"))
  assert.deepEqual(calls, ["unsettle g", "unsettle d", "unsettle d"])
  assert.deepEqual(settledThere(), [])
  assert.deepEqual(restored.threads, [])
  assert.equal(restored.state, "failed")
  assert.match(restored.why!, /^Ichor restarted during this run\. Brought back 1 thread\./)
  assert.equal(slotStatus("", "threads", slot), "gave-up")
  save("routine", { id: "later", project: "", kind: "threads", state: "done", at: slot + 1 })
  assert.equal(slotStatus("", "threads", slot), "done")

  // Cut off before the server had done it: nothing to restore.
  calls.length = 0
  save("routine", { ...cutOff, id: "never", pendingThread: own("e") })
  await assert.rejects(takeBackThreads(routine("never")), /no settled threads/)
  assert.equal(routine("never").pendingThread, undefined)
  answers = false
  save("routine", { ...cutOff, id: "doubt", pendingThread: own("f") })
  await assert.rejects(takeBackThreads(routine("doubt")), /does not answer/)
  assert.deepEqual(routine("doubt").pendingThread, own("f"))
  assert.deepEqual(calls, [])

  // When a read finishes after the deploy pause, the old pass must not start mutating work.
  answers = true
  let paused = false
  const originalRun = byAgent.run
  byAgent.run = async (...args) => {
    const res = await originalRun!(...args)
    if (args[1].includes("thread list")) paused = true
    return res
  }
  await assert.rejects(clearThreads(routine("next"), { now, paused: () => paused }), /Paused for an Ichor update/)
  assert.deepEqual(calls, [])
}
await settled()
process.exit(0)
