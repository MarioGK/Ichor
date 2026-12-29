import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fakeTs } from "../fake-ts.ts"

const home = mkdtempSync(join(tmpdir(), "quest-report-startup-"))
const questLoaded = Promise.withResolvers<void>()
let duplicateCreates = 0
let privateLoaded = false
let privateReadyBeforeQuestQuery = false
let messagesDelayedAfterQuest = false
const ts = fakeTs({
  trackMutations: true,
  async intercept(path, respond) {
    if (/\/private_kv\/(query|documents)$/.test(path)) {
      await Bun.sleep(25)
      const res = await respond()
      privateLoaded = true
      return res
    }
    if (/\/quests\/(query|documents)$/.test(path)) privateReadyBeforeQuestQuery = privateLoaded
    if (/\/messages\/(query|documents)$/.test(path)) {
      await questLoaded.promise
      messagesDelayedAfterQuest = true
    }
    return respond()
  },
  async beforeCreate(collection, id) {
    if ((collection === "private_kv" || collection === "messages") && ts.rawCollection(collection).has(id)) duplicateCreates++
  },
})
try {
  Object.assign(process.env, ts.env, { ICHOR_HOME: home, ICHOR_EMPTY: "1" })
  ts.seed("project", { id: "requester", name: "Requester" })
  ts.seed("quest", { id: "waiting", project: "example", n: 1, title: "Review", by: "requester", state: "asking", events: [], at: 1 })
  ts.seedPrivate("owner_reports", "waiting", { reason: "plan", episode: "saved" })
  ts.seed("message", { id: "told-waiting-owner-saved-requester", project: "requester", text: "Original report", at: 2 })
  const { openStore, listen, settled, state, save, get } = await import("../../src/store.ts")
  const { privateTable, privateWritesPending } = await import("../../src/private-store.ts")
  await import("../../src/quests.ts")
  const { reportQuest } = await import("../../src/engine/quest-reports.ts")
  const off = listen(change => {
    if (change.kind === "quest" && "doc" in change) questLoaded.resolve()
  })
  await openStore()
  off()
  assert.equal(privateReadyBeforeQuestQuery, true, "private_kv must finish loading before quests query starts")
  assert.equal(messagesDelayedAfterQuest, true, "messages must finish after quest load to exercise initialSnapshotReady")
  const quest = get("quest", "waiting")!
  reportQuest(quest)
  const reports = privateTable("owner_reports")
  await settled(500)
  assert.equal(duplicateCreates, 0, "the saved owner report must not be created again")
  assert.equal(reports.get(quest.id)?.episode, "saved")
  assert.equal(ts.mutations().length, 0, "replaying the same wait must leave both stores untouched")
  assert.equal(privateWritesPending(), false)
  assert.ok(state.ok)
  const changed = save("quest", { ...quest, state: "push?" })
  const next = reports.get(quest.id)
  assert.equal(next?.reason, "ready")
  assert.notEqual(next?.episode, "saved")
  reportQuest(changed)
  await settled()
  assert.deepEqual(ts.privateRows("owner_reports"), [next])
  assert.equal(ts.mutations("messages").length, 1)
  assert.equal(ts.docs("message").length, 2)
  assert.ok(state.ok)
  console.log("Saved owner report reused, next wait saved once, queues healthy.")
} finally {
  await ts.close()
  rmSync(home, { recursive: true, force: true })
}
process.exit(0)
