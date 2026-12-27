import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Quest, QuestHelp } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-repair-ledger-")
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const { save, get, db } = await import("../../src/store.ts")
  assert.equal(db, undefined)
  const { privateTable, takePrivateEvent, PRIVATE_COLLECTION } = await import("../../src/private-store.ts")
  const { reserveRepair, pendingRepair, finishRepair, repairHistory, repairExhausted, claimEscalation } =
    await import("../../src/repair-ledger.ts")
  const ns = "repair_ledger"
  const table = privateTable<Record<string, unknown>>(ns)
  const help: QuestHelp = { state: "looking", n: 1, total: 0, reasons: [] }
  const make = (id: string, n: number, extra: Partial<Quest> = {}) => save("quest", {
    id, n: 1, project: "local", at: 1, round: 1, title: "Retry", goal: "Recover", state: "stuck",
    help: { ...help, n }, questions: [{
      id: "question-" + n, thread: "thread-" + n, n, who: "leader", server: "one", at: n,
      parts: [], kind: "asked", state: "open", about: "other",
    }], ...extra,
  })
  const secret = "ghp_1234567890abcdefgh"
  const d = {
    key: "transport/" + "unsafe?".repeat(100), cause: "Connection reset " + secret,
    evidence: "ECONNRESET token=" + secret + " " + "x".repeat(1000), action: "Reconnect " + secret,
  }
  const other = { ...d, key: "merge", cause: "merge" }
  const q = make("quest", 1)
  const file = process.argv[3]
  if (process.argv[2] === "interrupt") {
    // Exit after recording intent, before any completion or cancellation.
    assert.equal(reserveRepair(q, d, secret), true)
    assert.equal(pendingRepair(q, d, secret), true)
    assert.equal(reserveRepair(q, d, "overlap"), false)
    assert.equal(reserveRepair(q, other, "other"), false)
    finishRepair(q, d, "wrong", "cancelled")
    assert.equal(pendingRepair(q, d, secret), true)
    await Bun.write(file!, JSON.stringify(table.entries()))
  } else {
    const snapshot = home + "/private.json"
    const child = Bun.spawnSync([process.execPath, import.meta.path, "interrupt", snapshot])
    assert.equal(child.exitCode, 0, child.stderr.toString())
    const raw = await Bun.file(snapshot).text()
    assert.ok(!raw.includes(secret) && !raw.includes("unsafe?") && raw.length < 1500)
    const restore = (entries: [string, Record<string, unknown>][]) => {
      table.clear()
      for (const [k, v] of entries) {
        assert.match(k, /^[A-Za-z0-9._-]{1,64}$/)
        takePrivateEvent({
          eventId: k, seq: 1, hlc: "1", opId: k, originNode: "fixture", database: "test",
          timestamp: new Date().toISOString(), collection: PRIVATE_COLLECTION, documentId: ns + "__k_" + k, eventType: "update",
          document: { ns, k, v, rev: Date.now() * 1000 + 1000000 },
        }, () => assert.fail("complete events do not require a read"))
      }
    }
    restore(JSON.parse(raw))
    assert.equal(pendingRepair(q, d, secret), false)
    assert.match(repairHistory(q, d).join(" "), /ECONNRESET.*Reconnect.*uncertain/)
    finishRepair(q, d, secret, "cancelled")
    assert.equal(reserveRepair(q, d, secret), false)
    const second = make(q.id, 2)
    assert.equal(reserveRepair(q, d, "stale"), false)
    assert.equal(reserveRepair(second, d, "wake"), true)
    const third = make(q.id, 3)
    assert.equal(pendingRepair(second, d, "wake"), false)
    assert.equal(reserveRepair(third, d, "question"), false)
    finishRepair(second, d, "wake", "uncertain")
    assert.equal(reserveRepair(third, d, "wake"), false)
    assert.equal(repairExhausted(third, d), false)
    assert.equal(reserveRepair(third, { ...d, action: "Resume" }, "question"), true)
    assert.equal(claimEscalation(third, d), "")
    finishRepair(third, d, "question", "sent")
    assert.equal(repairExhausted(third, d), true)
    assert.equal(reserveRepair(third, d, "fourth"), false)
    assert.equal(repairHistory(third, d).length, 3)
    const id = claimEscalation(third, d)
    assert.ok(id)
    restore(JSON.parse(JSON.stringify(table.entries())))
    const fourth = make(q.id, 4, { events: [{ what: "resumed", at: 50 }] })
    assert.equal(claimEscalation(fourth, d), id)
    assert.equal(claimEscalation(fourth, d), id)
    assert.equal(reserveRepair(fourth, other, "different"), true)
    finishRepair(fourth, other, "different", "cancelled")
    assert.equal(reserveRepair(fourth, other, "different"), false)
    assert.deepEqual(repairHistory(fourth, other), [])
    assert.equal(reserveRepair(fourth, d, "still full"), false)
    const progressed = make(q.id, 5, { events: [{ what: "passed", at: 60 }] })
    assert.equal(reserveRepair(progressed, d, "new incident"), true)
    finishRepair(progressed, d, "new incident", "sent")

    // Snapshot of the old reconnect format, independent of the current policy.
    const retry: QuestHelp = {
      state: "waiting", n: 1, total: 1, reasons: [{ key: "error", tries: 1 }],
      tried: [{ n: 1, at: 10, key: "error", do: "wait", text: "Connection interrupted. Retrying in 15 seconds." }],
    }
    const legacy = make("legacy", 2, { help: {
      ...retry, n: 2, total: 3, reasons: [{ key: "error", tries: 2 }, { key: "merge", tries: 1 }],
      tried: [...retry.tried!, { n: 2, at: 12, key: "error", do: "repair", lost: true }],
    } })
    assert.equal(repairHistory(legacy, d).length, 2)
    assert.match(repairHistory(legacy, d).join(" "), /Connection interrupted/)
    assert.equal(reserveRepair(legacy, d, "last"), true)
    finishRepair(legacy, d, "last", "sent")
    const cleared = make(legacy.id, 3, { help: undefined })
    assert.equal(reserveRepair(cleared, d, "fourth"), false)
    assert.equal(repairHistory(cleared, d).length, 3)

    const outstanding = make("backlog", 2, { why: "ECONNRESET", help: { ...retry, n: 2, state: "asked" } })
    assert.equal(reserveRepair(outstanding, d, "scan"), true)
    const answered = save("quest", {
      ...outstanding, questions: [{ ...outstanding.questions![0]!, state: "answered", by: "owner", answer: "Wait" }],
    })
    assert.equal(pendingRepair(outstanding, d, "scan"), false)
    assert.equal(pendingRepair(answered, d, "scan"), false)
    finishRepair(outstanding, d, "scan", "cancelled")
    assert.equal(reserveRepair(outstanding, d, "stale scan"), false)
    assert.equal(get("quest", outstanding.id)?.questions?.[0]?.answer, "Wait")
    assert.equal(repairHistory(answered, d).length, 1)

    const logged = make("mirrored", 1)
    assert.equal(reserveRepair(logged, d, "reconnect"), true)
    finishRepair(logged, d, "reconnect", "sent")
    assert.equal(repairHistory(make(logged.id, 2, { help: retry }), d).length, 1)
    console.log("Three attempts across restart and callers, one escalation, legacy reconnect counted once.")
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}
