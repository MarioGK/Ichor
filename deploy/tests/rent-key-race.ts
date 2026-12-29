/** A late response from Agent 37 must not overwrite an owner decision or revive a deleted workspace. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "ichor-rent-races-"))
let calls = 0
let duringBilling: (() => void) | undefined
const service = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch(r) {
    assert.equal(new URL(r.url).pathname, "/v1/billing")
    calls++
    duringBilling?.()
    return Response.json({ balance_usd: 25, past_due: false, memory_limit_gb: 64 })
  },
})
try {
  Object.assign(process.env, {
    HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1", TS_KEY: "", ICHOR_OWNER: "owner@example.invalid",
    AGENT37_URL: `http://127.0.0.1:${service.port}/v1`, AGENT37_KEY: "",
  })
  delete process.env.TS_KEY_FILE
  const { save } = await import("../../src/store.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { live, sha } = await import("../../src/auth.ts")
  const { trash } = await import("../../src/project-trash.ts")
  const { orders } = await import("../../src/orders/rent.ts")
  const { keyNow, setKey } = await import("../../src/rent-keys.ts")
  const sessions = privateTable<{ hash: string; user: string; email: string; via: string; until: number }>("sessions")
  const session = { hash: sha("owner"), user: "owner", email: "owner@example.invalid", via: "ts", until: Date.now() + 60_000 }
  sessions.set(session.hash, session)
  const owner = live(session.hash)!
  const models = { god: "", leader: "", party: "", helper: "", judge: "" }
  const p = save("project", { id: "local", name: "Local", url: "https://example.invalid/git", branch: "main", rule: "any",
    servers: [], push: "ask", models, archived: 1 })
  const marker = { name: p.name, at: 2, by: owner.id, archived: 1 }
  const key = "isolated-credential", project = p.id
  const submit = async () => orders["rent.key"]({ project, key }, owner)
  duringBilling = () => trash().set(project, marker)
  await assert.rejects(submit, /no such workspace/i)
  assert.equal(keyNow(project).own, false)
  await assert.rejects(submit, /no such workspace/i)
  assert.throws(() => orders["rent.key.gone"]({ project }), /no such workspace/i)
  assert.throws(() => orders["rent.of"]({ project, day_usd: 1 }), /no such workspace/i)
  assert.equal(calls, 1, "A deleted workspace must not request a key check")
  trash().del(project)
  duringBilling = () => {
    trash().set(project, marker)
    trash().del(project)
  }
  await assert.rejects(submit, /workspace changed/i, "An archive restore must not resume an earlier key request")
  assert.equal(keyNow(project).own, false)
  save("project", { ...p, archived: undefined })
  await assert.rejects(async () => orders["rent.key"]({ project, key }, { ...owner, trying: true }), /sign in again/i)
  assert.equal(calls, 2, "Trial sessions cannot request a key check")
  duringBilling = () => save("project", { ...p, archived: 3 })
  await assert.rejects(submit, /workspace changed/i)
  assert.equal(keyNow(project).own, false)
  save("project", { ...p, archived: undefined })
  duringBilling = () => sessions.del(owner.session)
  await assert.rejects(submit, /sign in again/i)
  assert.equal(keyNow(project).own, false)
  sessions.set(session.hash, session)
  duringBilling = () => {
    setKey(project, "newer-credential")
    orders["rent.key.gone"]({ project })
  }
  await assert.rejects(submit, /key changed/i, "A delayed result must not reverse a return to the shared key")
  assert.equal(keyNow(project).own, false)
  duringBilling = () => setKey(project, "newer-credential")
  await assert.rejects(submit, /key changed/i)
  assert.ok(keyNow(project).key === "newer-credential", "The latest key must survive a stale reply")
  let reaffirmed: Promise<unknown> | undefined
  duringBilling = () => { reaffirmed = orders["rent.key"]({ project, key: "newer-credential" }, owner) }
  await assert.rejects(submit, /key changed/i, "Reaffirming the saved key supersedes pending requests")
  assert.ok(reaffirmed)
  await reaffirmed
  assert.ok(keyNow(project).key === "newer-credential")
  const other = save("project", { ...p, id: "other", name: "Other", archived: undefined })
  duringBilling = () => { orders["rent.key.gone"]({ project: other.id }) }
  await submit()
  assert.ok(keyNow(project).key === key)
  assert.equal(calls, 8)
  console.log("Late billing refused after deletion, restore, archive, sign-out, replacement, removal and reaffirmation. Hidden workspace orders stopped before billing. An unrelated workspace did not block a fresh request.")
} finally {
  service.stop(true)
  rmSync(home, { recursive: true, force: true })
}
