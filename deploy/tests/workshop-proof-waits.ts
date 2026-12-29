/** A busy build, paused storage or high pressure can clear on an owned worker. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Quest } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "workshop-reasons-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  await import("../../src/quests.ts")
  const { save, get, all } = await import("../../src/store.ts")
  const { defaults } = await import("../../src/rent-money.ts")
  const { classifyWait, waitsTick, waitTiming } = await import("../../src/waits.ts")
  const { say, waitLine } = await import("../../src/status.ts")
  const { plainRoom } = await import("../../src/status/shared.ts")
  const { PRESSURE_WAIT } = await import("../../src/proof-pressure.ts")
  const { evidenceWait } = await import("../../src/engine/proof-progress.ts")
  const { busyProof } = await import("../../src/proof-build.ts")
  const at = Date.now() - 10
  const p = save("project", { id: "p", name: "Tests", url: home, branch: "main", rule: "any", servers: [],
    push: "alone", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const settings = save("settings", { id: "main", rent: { ...defaults, on: true },
    rent_state: { at, day_usd: 0, month_usd: 0, halted: true, why: "private billing note" } })
  const reasons = [
    ["pressure", PRESSURE_WAIT], ["pressure", PRESSURE_WAIT], ["output", evidenceWait.wait],
    ...["startup", "candidate", "preempted", "job"].map(key => [key, busyProof("husk", "@busy-reason " + key).wait] as const),
    ["job", "Server husk still ends its last job."],
  ] as const
  const items = reasons.map(([reason, why], i) => {
    const n = i + 1, told = n <= 2 ? undefined : `old-${n}`
    if (told) save("message", { id: told, project: p.id, at, from: "god", text: "Previous reminder" })
    const q = save("quest", { id: "q" + n, n, project: p.id, title: "Test", goal: "Test", at, round: 1,
      state: n % 2 ? "pushing" : "judging", why, waitSeq: 4, events: [{ what: "waits", at, cause: "room", why }],
      wait: { n: 4, at, cause: "room", key: n % 2 ? "rent:halted" : "server:full", rentWhy: "private billing note", told } })
    return { q, reason, why, told }
  })
  waitsTick(at + 1)
  const current = (q: Quest) => get("quest", q.id)!
  console.log("Reasons", items.map(({ q }) => current(q).wait?.key).join(" "))
  console.log("Quest 1", waitLine(current(items[0]!.q)))
  for (const { q, reason, why, told } of items) {
    const now = current(q)
    assert.equal(now.wait?.key, "workshop:" + reason)
    assert.equal(say(now, []).now, why)
    assert(waitLine(now).startsWith(why))
    assert.equal(now.wait?.rentWhy, undefined)
    assert.deepEqual([now.wait?.at, now.wait?.n, now.wait?.told], [at, 4, told])
    assert.equal(classifyWait({}, { wait: why, cause: "room" }).key, now.wait?.key)
  }
  waitsTick(at + waitTiming.delayMs + 1)
  waitsTick(at + waitTiming.delayMs + 2)
  const notes = all("message").filter(m => !m.id.startsWith("old-"))
  assert.equal(notes.length, 1)
  assert.match(notes[0]!.text, /Quests 1 and 2 .*pressure/)
  assert.doesNotMatch(notes[0]!.text, /rental|billing|halted/i)
  console.log("One reminder", notes[0]!.text)
  for (const why of [PRESSURE_WAIT + " extra", "Server 10.0.0.1:9988 is finishing another job.", "Server X\nprivate is finishing another job."])
    assert(!plainRoom(why))
  assert.equal(classifyWait({}, { wait: PRESSURE_WAIT, cause: "owner" }, settings).owner, true)
  assert.equal(classifyWait({ behind: [3] }, { wait: PRESSURE_WAIT, cause: "room" }, settings).cause, "quest")
  assert.equal(classifyWait({}, { wait: "All servers are full.", cause: "room" }, settings).key, "rent:halted")
  console.log("Owner, dependency and actual rental waits retained their precedence.")
} finally { rmSync(home, { recursive: true, force: true }) }
