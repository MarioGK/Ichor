import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { Quest } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-wake-"))
try {
  process.env.ICHOR_HOME = home
  process.env.ICHOR_TEST = "1"
  delete process.env.TS_KEY
  delete process.env.TS_KEY_FILE
  await import("../../src/quests.ts")
  const { ended } = await import("../../src/hear.ts")
  const { writeQuest } = await import("../../src/engine/record.ts")
  const { save } = await import("../../src/store.ts")
  const q = save("quest", { id: "q", n: 1, title: "Example", goal: "Verify", state: "working", at: 1, round: 1, project: "p" } satisfies Quest)
  let cur = q
  const wakes = async (change: Parameters<typeof writeQuest>[1], ...events: Parameters<typeof writeQuest>[2][]) => {
    const beat = ended(1_500).then(() => true)
    cur = writeQuest(cur, change, ...events)
    assert.ok(await Promise.race([beat, Bun.sleep(500).then(() => false)]), "The next step waited for the polling timer")
  }
  await wakes({}, { what: "leader" })
  await wakes({}, { what: "begun", n: 1 })
  await wakes({}, { what: "done", n: 1 })
  await wakes({ state: "judging" })
  await wakes({ commit: "abc" })
  await wakes({ provedCommit: "abc" })
  await wakes({}, { what: "judge", n: 1 })
  await wakes({ state: "pushing" })
  await wakes({ state: "going" })
  const quiet = ended(1_500).then(() => true)
  for (let i = 0; i < 100; i++) cur = writeQuest(cur, { why: "Still waiting" })
  assert.equal(await Promise.race([quiet, Bun.sleep(100).then(() => false)]), false, "A status update triggered more work")
  console.log("Leader, builder and Angel starts, task completion, proof, push and live transitions woke the engine. Repeated status writes stayed quiet.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
