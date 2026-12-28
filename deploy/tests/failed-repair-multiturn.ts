import assert from "node:assert/strict"
import { branch, runId, terminal, thread, why, withRepairFixture } from "../failed-repair-fixture.ts"

await withRepairFixture(async ({ read, quest, step, retire, resume, inspect, first, last, messages, owner, saved, get, save }) => {
  // Only taskStep's parsed negative completion may capture this failure.
  await step()
  const failed = read()
  assert.equal(failed.state, "stuck")
  assert.equal(failed.why, why)
  assert.deepEqual(failed.tried, [why])
  assert.ok(failed.run?.ended)
  const events = quest().events!.filter(e => e.n === failed.n && ["begun", "again"].includes(e.what))
  assert.deepEqual(events.map(e => e.what), ["begun", "again"])
  assert.ok(first.started <= events[0]!.at && events[0]!.at < last.started)
  assert.equal(events[1]!.cause, "fault")
  assert.equal(events[1]!.why, why)
  console.log("Builder → repair → added words", { seenCount: [first.seenCount, last.seenCount],
    begun: events.filter(e => e.what === "begun").length, pushed: saved, fault: terminal,
    requested: messages[4]!.createdAt, acknowledged: new Date(last.started).toISOString() })

  await retire()
  const reset = resume()
  assert.equal(reset.tries, 0)
  assert.deepEqual(reset.parked, { thread, branch })
  assert.equal(get("server", last.server), undefined)
  assert.equal(reset.why, undefined)
  assert.equal(reset.tried, undefined)

  // The pre-receipt incident has the same branch and counters. Never backfill it.
  const restore = (value: unknown) => JSON.parse(JSON.stringify(value))
  save("task", restore({ ...reset, failedRepair: undefined }))
  const historical = await inspect()
  assert.equal(historical.state, "blocked")
  assert.equal(read().failedRepair, undefined)
  console.log("Historical unreceipted repair, parked at zero tries", historical)

  // Keep this as the first positive receipt assertion on the old implementation.
  assert.ok(failed.failedRepair, "Missing prospective receipt for authenticated third-turn done:false repair")
  assert.equal(failed.failedRepair.runId, runId(3))
  assert.equal(failed.failedRepair.saved, saved)
  save("task", restore(owner))
  save("quest", restore(quest()))
  save("task", restore(reset))
  const verified = await inspect()
  assert.ok(verified.state === "verified", JSON.stringify(verified))
  assert.equal(verified.runId, runId(3))
  assert.equal(verified.saved, saved)
  assert.equal(verified.branch, branch)
  assert.equal(verified.thread, thread)
  assert.equal(verified.started, last.started)
  assert.deepEqual(get("task", owner.id), owner)
  console.log("Prospective receipt verified after serialization", verified.runId, verified.saved)
})
