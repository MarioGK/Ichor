/** Stop in the middle of clearing threads, then recover from the same TerraScale store in another process. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Listed } from "../../src/t3.ts"
import type { Routine } from "../../src/types.ts"

import { fakeTs } from "../fake-ts.ts"

const child = process.argv[2] === "--clear"
const home = child ? process.argv[3]! : mkdtempSync(join(tmpdir(), "ichor-thread-recovery-"))
process.env.HOME = home
process.env.ICHOR_HOME = home
process.env.T3CODE_HOME = join(home, ".t3")
delete process.env.TS_KEY_FILE

const remote = child ? undefined : fakeTs()
if (remote) {
  Object.assign(process.env, remote.env)
  process.on("exit", () => rmSync(home, { recursive: true, force: true }))
  const result = Bun.spawn([process.execPath, import.meta.path, "--clear", home], {
    env: { ...process.env, ...remote.env },
    stdout: "inherit", stderr: "inherit",
  })
  assert.equal(await result.exited, 42, "The run must stop after settling the owner's thread")
}

assert.equal(process.env.TS_KEY, "fake-ts-key")
assert.ok(process.env.TS_URL?.startsWith("http://127.0.0.1:"))
const { get, save, openStore, settled } = await import("../../src/store.ts")
await openStore()
const { byAgent } = await import("../../src/servers.ts")
const { clearThreads, takeBackThreads } = await import("../../src/threads.ts")
const now = Date.now()
const old = new Date(now - 10 * 86_400_000).toISOString()
const listed = (threadId: string, title: string, status: string): Listed => ({
  threadId, title, status, projectId: "p", link: "", createdAt: old, updatedAt: old,
})
const careThread = listed("care", "[CARE] Tidy", "interrupted")
const owner = listed("owner", "Private notes", "cancelled")
const list = [careThread, listed("refused", "[CARE] Other", "completed"), owner, listed("next", "Private draft", "idle")]
const current = () => get("routine", "clear")!
const expected = [
  { server: "alpha", thread: "care", title: careThread.title },
  { server: "alpha", thread: "owner", title: "", own: true },
]
const success = (out = "") => ({ ok: true, out, err: "" })
const failure = { ok: false, out: "", err: "busy" }

if (child) {
  save("server", { id: "alpha", on: true, ssh: "alpha.invalid", quietThreads: { on: true, days: 7 } })
  const model = "a/b:low"
  save("project", {
    id: "p", name: "Test", url: "https://example.invalid/p", branch: "main", rule: "any", servers: [], push: "alone",
    models: { god: model, leader: model, party: model, judge: model, helper: model },
  })
  save("schedule", { id: "threads", on: true, tz: "UTC", when: { days: [1], every: 360 }, from: now, keep: ["prior"] })
  const routine = save("routine", { id: "clear", project: "", kind: "threads", state: "running", at: now })
  const attempts: string[] = []
  let first: Routine | undefined
  byAgent.run = async (_, script, env) => {
    if (attempts.length === 1 && !first) first = current()
    if (attempts.at(-1) === "owner") {
      // Stop at the very next operation, before clearThreads can return.
      try {
        assert.deepEqual(attempts, ["care", "refused", "owner"])
        assert.deepEqual(first?.threads, expected.slice(0, 1))
        assert.equal(first?.seen, "latest")
        assert.deepEqual(current().threads, expected)
      } catch (error) {
        console.error(error)
        process.exit(1)
      }
      await settled()
      process.exit(42)
    }
    if (script.includes("thread list")) return success(JSON.stringify(list))
    if (script.includes("thread show")) {
      const t = list.find(item => item.threadId === env.ID)!
      return success(JSON.stringify({ thread: { ...t, branch: "ichor/care-old" } }))
    }
    if (env.MODE === "other") return success("@done")
    if (env.SQL) return success('@projects [{"id":"p","dir":""}]')
    if (script.includes("thread settle")) {
      attempts.push(env.ID!)
      if (env.ID === "care") save("routine", { ...current(), seen: "latest" })
      return env.ID === "refused" ? failure : success()
    }
    throw new Error("Unexpected operation")
  }
  await clearThreads(routine, { now })
  throw new Error("The run completed without interruption")
}

const { care } = await import("../../src/care.ts")
const restored: string[] = []
let allowOwner = false, allowCare = false
byAgent.run = async (_, script, env) => {
  if (!script.includes("thread unsettle")) throw new Error("Unexpected operation")
  restored.push(env.ID!)
  return (env.ID === "owner" ? allowOwner : allowCare) ? success() : failure
}

assert.equal(current().state, "running")
assert.equal(current().seen, "latest")
assert.deepEqual(current().threads, expected)
await assert.rejects(takeBackThreads(current()), /nothing to take back/)
care()
assert.equal(current().state, "interrupted")
assert.equal(current().why, "Ichor restarted during this run.")
assert.equal(current().restartAttempt, 0)
assert.equal(typeof current().retryAt, "number")
assert.deepEqual(current().threads, expected)
for (const state of ["failed", "done", "interrupted"] as const) {
  const empty = save("routine", { id: "empty", project: "", kind: "threads", state, at: now, threads: [] })
  await assert.rejects(takeBackThreads(empty), /no settled threads/)
}
assert.deepEqual(restored, [])
const firstTry = await takeBackThreads(current())
assert.equal(firstTry.state, "interrupted")
assert.deepEqual(firstTry.threads, expected)
assert.deepEqual(restored, ["care", "owner"])
assert.deepEqual(get("schedule", "threads")?.keep, ["prior"])
assert.match(firstTry.why!, /^Ichor restarted during this run\. Could not bring back: /)
assert.match(firstTry.why!, /your thread owner/)
assert.match(firstTry.why!, /Removed folders do not come back\.$/)
assert.doesNotMatch(JSON.stringify(firstTry), /Private/)
allowOwner = true
restored.length = 0
const partial = await takeBackThreads(firstTry)
assert.equal(partial.state, "interrupted")
assert.deepEqual(partial.threads, expected.slice(0, 1))
assert.match(partial.why!, /^Ichor restarted during this run\. Brought back 1 of 2 threads\. Could not bring back: /)
assert.match(partial.why!, /care.*busy/)
assert.match(partial.why!, /Removed folders do not come back\.$/)
assert.deepEqual(restored, ["care", "owner"])
assert.deepEqual(get("schedule", "threads")?.keep, ["prior", "owner"])
restored.length = 0
const retryOnly = await takeBackThreads(partial)
assert.equal(retryOnly.state, "interrupted")
assert.deepEqual(retryOnly.threads, expected.slice(0, 1))
assert.deepEqual(restored, ["care"])
assert.match(retryOnly.why!, /^Ichor restarted during this run\. Could not bring back: .*care.*busy/)
assert.match(retryOnly.why!, /Removed folders do not come back\.$/)

for (const state of ["done", "failed"] as const) {
  const r = save("routine", { id: state, project: "", kind: "threads", state, at: now, threads: expected })
  restored.length = 0
  allowCare = false
  const partial = await takeBackThreads(r)
  assert.equal(partial.state, state, "Partial Take back must remain retryable")
  assert.deepEqual(partial.threads, expected.slice(0, 1))
  assert.deepEqual(restored, ["care", "owner"])
  restored.length = 0
  allowCare = true
  const complete = await takeBackThreads(partial)
  assert.deepEqual(restored, ["care"])
  assert.equal(complete.state, "undone")
  await assert.rejects(takeBackThreads(complete), /nothing to take back/)
}

// The restored owner thread still looks quiet on the next pass.
const attempts: string[] = []
byAgent.run = async (_, script, env) => {
  if (env.FAST_INVENTORY) return failure
  if (script.includes("thread list")) return success(JSON.stringify([owner]))
  if (script.includes("thread show")) return success(JSON.stringify({ thread: owner }))
  if (env.MODE === "other") return success("@done")
  if (env.SQL) return success('@projects [{"id":"p","dir":""}]')
  attempts.push(script)
  return failure
}
const next = save("routine", { id: "again", project: "", kind: "threads", state: "running", at: now })
const result = await clearThreads(next, { now })
assert.deepEqual(attempts, [])
assert.equal(result.threads, undefined)
assert.deepEqual(get("schedule", "threads")?.own?.alpha, { at: now, days: 7, quiet: 0 })
byAgent.run = async (_, script, env) => {
  if (script.includes("thread list")) return success("[]")
  if (env.MODE === "other") return success("@done")
  return { ok: false, out: "", err: "sqlite3: database is locked at /private/statev2.sqlite" }
}
await clearThreads(next, { now })
assert.equal(get("schedule", "threads")?.own?.alpha?.why, "Could not read the list of projects.")
console.log("Recovered both saved threads after interruption, retried failed restores and kept the restored thread.")
await remote?.close()
process.exit(0)
