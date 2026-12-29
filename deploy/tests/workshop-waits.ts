/** Workshop scheduling can progress while all rentals are halted. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Quest } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-shop-waits-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  await import("../../src/quests.ts")
  const { save, get, all } = await import("../../src/store.ts")
  const { defaults } = await import("../../src/rent-money.ts")
  const { classifyWait, waitsTick, waitTiming } = await import("../../src/waits.ts")
  const { say, waitLine, WAIT_SHOP } = await import("../../src/status.ts")
  const at = Date.now() - 100
  const p = save("project", { id: "ship", name: "Ship", url: "https://example.invalid/ship", branch: "main", rule: "any",
    servers: [], push: "alone", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const settings = save("settings", { id: "main", rent: { ...defaults, on: true },
    rent_state: { at, day_usd: 0, month_usd: 0, halted: true, why: "private rental diagnostic" } })
  const release = "A release check goes live first."
  function queued(n: number, why: string, told?: string): Quest {
    return save("quest", { id: "q" + n, project: p.id, n, title: "A check", goal: "Check", state: n === 3 ? "pushing" : "judging",
      at, round: 1, why, waitSeq: 7, wait: { n: 7, at, key: "rent:halted", cause: "room", group: "rent", rentWhy: settings.rent_state!.why, told },
      events: [{ what: "waits", at, cause: "room", why }] })
  }
  const jobs = [queued(1, release), queued(2, release), queued(3, WAIT_SHOP, "already-told")]
  save("message", { id: "already-told", project: p.id, at, from: "god", text: "Previous reminder" })
  waitsTick(at + 50)
  for (const homeJob of jobs) {
    const q = get("quest", homeJob.id)!
    assert.equal(say(q, []).now, homeJob.why)
    assert.ok(waitLine(q, []).startsWith(homeJob.why!))
    assert.equal(q.wait?.key, q.n === 3 ? "workshop:queue" : "workshop:release")
    assert.equal(q.wait?.rentWhy, undefined)
    assert.equal(q.wait?.owner, undefined)
    assert.deepEqual([q.wait?.at, q.wait?.n, q.wait?.told], [at, 7, homeJob.wait?.told])
    assert.equal(classifyWait(q, { wait: q.why!, cause: "room" }, settings).key, q.wait?.key)
  }
  assert.equal(all("message").length, 1)
  waitsTick(at + waitTiming.delayMs + 1)
  waitsTick(at + waitTiming.delayMs + 2)
  const messages = all("message").filter(m => m.id !== "already-told")
  assert.equal(messages.length, 1)
  assert.match(messages[0]!.text, /Quests 1 and 2 .*A release check goes live first\./)
  assert.doesNotMatch(messages[0]!.text, /rental|rented|diagnostic/i)
  assert.equal(classifyWait({}, { wait: "All servers are full.", cause: "room" }, settings).key, "rent:halted")
  assert.equal(classifyWait({}, { wait: WAIT_SHOP, cause: "owner" }, settings).owner, true)
  assert.match(classifyWait({ behind: [99] }, { wait: WAIT_SHOP, cause: "room" }, settings).key, /^behind:/)
  save("server", { id: "sleeping", on: false, ssh: null,
    rented: { instance: "sleeping", state: "asleep", made: 1, project: p.id, shop: true } })
  const asleep = queued(4, WAIT_SHOP)
  save("quest", { ...asleep, judge: { thread: "worker", server: "sleeping", model: "m", link: "", started: at } })
  waitsTick(at + 60)
  assert.equal(get("quest", asleep.id)?.wait?.key, "rent:halted")
  assert.match(waitLine(get("quest", asleep.id)!), /Rented servers are stopped/)
  console.log("Stored release and workshop waits retained age and notification IDs. One grouped reminder.", messages[0]!.text)
  console.log("Actual sleeping worker, capacity, owner decision and predecessor waits kept their own reasons.")
} finally { rmSync(home, { recursive: true, force: true }) }
