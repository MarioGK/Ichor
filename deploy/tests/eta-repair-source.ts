import assert from "node:assert/strict"
import { mock } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { Happened, Run } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-repair-source-"))
try {
  process.env.ICHOR_HOME = home
  delete process.env.TS_KEY
  delete process.env.TS_KEY_FILE
  const { save, get } = await import("../../src/store.ts")
  const { repair } = await import("../../src/engine/repair.ts")
  const { giveBack } = await import("../../src/engine/live.ts")
  const { judging } = await import("../../src/engine/judging.ts")
  const p = save("project", { id: "fixture", name: "Fixture", url: "", branch: "main",
    rule: "any", servers: [], push: "alone", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const actor = { server: "fixture", model: "review" }
  const run: Run = { ...actor, thread: "review", link: "", started: 2, ended: 3 }
  const legacy: Happened = { at: 1, what: "back", n: 0, cause: "fault", ...actor, why: "Earlier failure" }
  function quest(n: number, extra: Partial<Kept> = {}): Kept {
    const q: Kept = { id: "q" + n, n, project: p.id, title: "Fixture", goal: "Fixture", at: 1,
      state: "judging", round: 1, events: [{ ...legacy }], judge: run, ...extra }
    save("quest", q)
    return q
  }
  const start = Date.now()
  function expectBack(q: Kept, expected: Partial<Happened>) {
    const events = get("quest", q.id)!.events!
    assert.deepEqual(events[0], legacy)
    const [back, ...rest] = events.slice(1).filter(e => e.what === "back")
    assert.ok(back && !rest.length)
    assert.ok(back.at >= start && back.at <= Date.now())
    assert.deepEqual(back, { at: back.at, what: "back", n: 1, cause: "fault", why: "Failure", ...expected })
    console.log(q.id, back)
  }

  const review = quest(1)
  repair(review, ["Failure"], run)
  expectBack(review, { ...actor, repairSource: "judge" })

  const check = quest(2)
  repair(check, ["Failure"], undefined, false, { tested: true })
  expectBack(check, { repairSource: "check" })
  const checkedWithRun = quest(3)
  repair(checkedWithRun, ["Failure"], run, false, { tested: true })
  expectBack(checkedWithRun, { ...actor, repairSource: "check" })

  const merge = quest(4)
  repair(merge, ["Failure"], run, true, { from: "quest" })
  expectBack(merge, { ...actor, cause: "merge", from: "quest", repairSource: "merge" })

  // A review saved on the quest says nothing about an unattributed return.
  const unknown = quest(5)
  repair(unknown, ["Failure"])
  expectBack(unknown, {})

  const lead = quest(6, { turn: { at: 2, files: [], with: [7] } })
  const why = "Quest 7 lost a change in the join"
  const turn = await import("../../src/engine/turn.ts")
  const threads = await import("../../src/engine/threads.ts")
  mock.module("../../src/engine/threads.ts", () => ({ ...threads, settle: async () => {} }))
  mock.module("../../src/engine/turn.ts", () => ({ ...turn, attend: async () => ({
    handled: false, q: lead, run, look: { state: "done", text: JSON.stringify({ passed: false, findings: [why] }) },
  }) }))
  await judging(p, lead)
  expectBack(lead, { ...actor, cause: "merge", repairSource: "merge", why })

  const live = quest(8, { state: "going", commit: "a".repeat(40) })
  const takeback = await import("../../src/takeback.ts")
  mock.module("../../src/takeback.ts", () => ({ ...takeback,
    takeBack: async () => ({ back: "b".repeat(40) }),
    bringBack: async () => ({ head: "c".repeat(40), files: [] }),
  }))
  await giveBack(p, [live], ["Failure"])
  expectBack(live, { repairSource: "live" })
} finally {
  mock.restore()
  rmSync(home, { recursive: true, force: true })
}
