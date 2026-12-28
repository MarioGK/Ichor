import assert from "node:assert/strict"
import { runId, withRepairFixture } from "../failed-repair-fixture.ts"
import type { KeptTask } from "../../src/engine/kept.ts"
import type { RepairTurn } from "../../src/engine/repair-turns.ts"

await withRepairFixture(async ({ owner, read, quest, first, messages, save, get, step }) => {
  const { verifiedRepairTurns } = await import("../../src/engine/repair-turns.ts")
  const { digest } = await import("../../src/failed-repair-backup.ts")
  const { member } = await import("../../src/member.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { keepWords } = await import("../../src/engine/record.ts")
  const reload = <T>(value: T): T => JSON.parse(JSON.stringify(value))
  const q = reload(quest()), t = reload(read()), builder = reload(owner) as KeptTask
  save("task", builder)
  save("task", t)
  save("quest", q)
  const run = t.run!
  const turns = verifiedRepairTurns(quest(), read(), read().run!, get("task", owner.id)!)
  assert.ok(turns)
  assert.deepEqual(turns.map(x => x.kind), ["launch", "words", "repair", "words"])
  assert.deepEqual(turns.map(x => x.task), [owner.id, owner.id, t.id, t.id])
  assert.equal(turns[2]!.started, first.started)
  assert.equal(turns[3]!.started, run.started)
  assert.ok(Object.isFrozen(turns) && turns.every(x => Object.isFrozen(x)))
  for (const [i, turn] of turns.entries()) {
    const request = messages[2 * i]!
    assert.equal(turn.ordinal, i + 1)
    if (i < turns.length - 1) assert.equal(turn.runId, runId(i + 1))
    assert.equal(turn.request, digest(request.text))
    if (i) assert.equal(turn.prior, digest(messages[2 * i - 1]!.text))
    assert.ok(turn.sent <= Date.parse(request.createdAt) && Date.parse(request.createdAt) <= turn.acknowledged)
    assert.ok(turn.acknowledged <= turn.started)
    assert.ok(!JSON.stringify(turn).includes(request.text))
  }
  const shown = member({ me: { id: "member" }, gods: new Set([q.project]), people: new Set() }, "task", t)
  assert.ok(shown && !JSON.stringify(shown).includes("repairTurns"))
  console.log("Serialized builder and repair callbacks", turns.map(x => [x.ordinal, x.kind, x.attempt]))

  const reject = (edit: (items: RepairTurn[]) => void) => {
    const changed = reload(t)
    edit(changed.run!.repairTurns!)
    assert.equal(verifiedRepairTurns(q, changed, changed.run!, builder), undefined)
  }
  reject(items => { items.splice(1, 1) })
  reject(items => { items.splice(1, 0, items[1]!) })
  reject(items => { items.reverse() })
  reject(items => { items[2]!.prior = digest("foreign answer") })
  reject(items => { items[2]!.request = digest("foreign request") })
  reject(items => { items[2]!.kind = "launch" })
  reject(items => { items[1]!.runId = runId(3) })
  reject(items => { items[3]!.sent = 0 })
  assert.equal(verifiedRepairTurns({ ...q, words: ["foreign", "message"] }, t, run, builder), undefined)
  assert.equal(verifiedRepairTurns({ ...q, starts: 2 }, t, run, builder), undefined)
  assert.equal(verifiedRepairTurns(q, { ...t, tries: 2 }, run, builder), undefined)
  assert.equal(verifiedRepairTurns(q, t, run, { ...builder, tries: 2 }), undefined)
  assert.equal(verifiedRepairTurns(q, t, { ...run, seenCount: 4 }, builder), undefined)
  assert.equal(verifiedRepairTurns(q, t, { ...run, seen: "changed" }, builder), undefined)
  assert.equal(verifiedRepairTurns(q, t, { ...run, repairTurns: undefined }, builder), undefined)
  assert.equal(verifiedRepairTurns(q, t, run, { ...builder, run: { ...builder.run!, repairTurns: undefined } }), undefined)

  // The real send path still advances its stamp even when it cannot authenticate
  // the preceding message or the transport reports a lost acknowledgement.
  const worker = byAgent.run!
  for (const fault of ["foreign", "changed response", "lost acknowledgement"]) {
    save("task", reload(t))
    save("quest", reload(q))
    keepWords(q.id, "Recheck the migration.")
    let sends = 0
    byAgent.run = async (...args) => {
      const result = await worker(...args)
      if (!result) throw new Error("Missing fake worker")
      if (args[1].includes("thread send")) {
        sends++
        if (fault === "lost acknowledgement") return { ...result, lost: true }
      }
      if (args[1].includes("thread show") && args[2].N === "2" && fault !== "lost acknowledgement") {
        const row = JSON.parse(result.out)
        row.messages[fault === "foreign" ? 0 : 1].text = "intervening message"
        return { ...result, out: JSON.stringify(row) }
      }
      return result
    }
    await step()
    assert.equal(sends, 1)
    assert.equal(read().run!.seenCount, 4)
    assert.equal(read().run!.repairTurns, undefined)
    assert.equal(verifiedRepairTurns(quest(), read(), read().run!, builder), undefined)
    console.log(fault, "left no authorized chain")
  }
}, true)
