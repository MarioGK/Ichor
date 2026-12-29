import assert from "node:assert/strict"
import { writerCases, quietPair } from "../god-admin-cases.ts"
import { exact } from "../admin-coverage.ts"
import { obligations } from "../admin-inventory.ts"
import { capabilityFixture } from "../capability-fixture.ts"

const rows = [...writerCases, quietPair]
const index = process.argv[2]
if (index !== undefined) {
  const row = rows[Number(index)]
  assert.ok(row)
  const { runCase } = await import("../god-admin-session.ts")
  await runCase(row)
} else {
  process.env.ICHOR_EMPTY = "1"
  const f = await capabilityFixture()
  try {
    const { writers } = await import("../../src/admin/writers.ts")
    const reviewed = obligations.trim().split("\n").filter(line => /^\S+ (low|consequential) /.test(line))
      .map(line => line.split(" ")[0]!)
    const ids = writerCases.map(row => row.id)
    exact("reviewed writers", reviewed, ids)
    exact("registered writers", [...writers.keys()], ids)
    for (const row of writerCases) assert.deepEqual(row.changes.map(x => x.id), [row.id])
    assert.deepEqual(quietPair.changes.map(x => [x.id, x.value]), [
      ["setting.ichor.notifications.from", "23:10"], ["setting.ichor.notifications.to", "06:30"],
    ])
  } finally { f.close() }

  let restored = 0, privatePage = 0
  const failures: string[] = []
  for (const [i, row] of rows.entries()) {
    const child = Bun.spawnSync([process.execPath, import.meta.path, String(i)], { stderr: "inherit" })
    const output = child.stdout.toString().trim().split("\n")
    const line = output.find(s => s.startsWith(row.id + " ") && s.includes("effect+reread+private-history"))
    if (child.exitCode !== 0 || !line) {
      failures.push(row.id)
      console.error(row.id, "exit", child.exitCode)
      continue
    }
    console.log(line)
    if (line.includes("private-history restored ")) restored++
    if (line.includes("shared-denied+private-page")) privatePage++
  }
  assert.deepEqual(failures, [], "Missing verified journeys")
  assert.equal(privatePage, 1)
  console.log("writers", writerCases.length, "God/MCP writers", writerCases.length - privatePage,
    "member-only private page", privatePage, "paired chat", 1, "effects/private rereads/receipts", rows.length,
    "Undo restored", restored, "missing", 0, "unexpected quests", 0,
    "rejected foreign workspace/target/device, stale, expired, permission change, replay, concurrent confirm, no-op, partial and interrupted pair")
}
