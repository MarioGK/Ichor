import assert from "node:assert/strict"
import { privateAdmin } from "../../src/web/private-admin.ts"
import type { AdminSnapshot, AdminSubscribe } from "../../src/web/game/admin-model.ts"

const scope = { actorId: "owner", workspaceId: "harbor" }
const subscriptions: object[] = [], reads: AdminSnapshot[] = []
let release = 0, sends = 0, attempts = 0
const live = {
  subscribeAdmin: ((_listener, who) => {
    subscriptions.push(who!)
    return () => { release++ }
  }) satisfies AdminSubscribe,
  sendAdmin: async () => { sends++; return { ok: true as const } },
}
const resumes = new Set<() => void>()
const hello = (read: () => void) => {
  resumes.add(read)
  return () => { resumes.delete(read) }
}
const retry = () => { for (const resume of resumes) resume() }
const receiving = (r: AdminSnapshot) => { reads.push(r) }
const step = () => Bun.sleep(1)
let online = false
const controls = privateAdmin(async () => {
  attempts++
  if (!online) throw new TypeError("private module is unreachable")
  return live
}, hello)
const stop = controls.subscribeAdmin(receiving, scope)
await step()
assert.equal(reads[0]?.authorized, false)
assert.equal(reads[0]?.connected, false)
assert.deepEqual(reads[0]?.history, [])
const result = await controls.sendAdmin({ kind: "confirm", id: "a", previewId: "a", revision: "a" })
assert(!result.ok && result.offline)
assert.equal(sends, 0)
await Bun.sleep(450)
assert.equal(attempts, 3)
assert.equal(resumes.size, 1)
online = true
retry(); retry()
await step()
assert.equal(resumes.size, 0)
assert.deepEqual(subscriptions, [scope])
assert.equal(sends, 0, "A failed mutation must never replay on reconnect")
stop(); stop()
assert.equal(release, 1)

const pending = Promise.withResolvers<typeof live>()
const delayed = privateAdmin(() => pending.promise, hello)
const cancel = delayed.subscribeAdmin(receiving, scope)
cancel()
pending.resolve(live)
await step()
assert.equal(subscriptions.length, 1, "A previous workspace must never bind after navigation")
online = false
const gone = controls.subscribeAdmin(receiving, scope)
await step()
assert.equal(resumes.size, 1)
gone()
assert.equal(resumes.size, 0)
online = true
retry()
await Bun.sleep(420)
assert.equal(subscriptions.length, 1)
assert.equal(sends, 0)
console.log("A failed private controls download cleared sensitive state, resumed one subscription and replayed zero changes. Navigation cancelled late loads and retries.")
