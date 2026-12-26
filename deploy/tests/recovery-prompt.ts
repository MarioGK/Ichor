/** A diagnosis needs its own evidence. It must not replay the whole conversation, or mark unsent information as seen. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Message, Project, Quest } from "../../src/types.ts"

const dir = mkdtempSync("/tmp/ichor-recovery-prompt-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = dir
try {
  const { save } = await import("../../src/store.ts")
  const { buildTurn } = await import("../../src/god/prompt.ts")
  const { FIX } = await import("../../src/prompts.ts")
  const p = save("project", { id: "benchmark", name: "Benchmark", rule: "any", url: "https://example.invalid/git",
    branch: "main", push: "ask", models: { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" },
    servers: [] } satisfies Project)
  save("user", { id: "owner", name: "Owner", email: "a@example.invalid", role: "owner", at: 1 })
  for (let n = 1; n <= 40; n++) {
    save("quest", { id: "q" + n, project: p.id, n, at: n, title: "Check layout on page " + n, goal: "Keep controls visible",
      state: n === 1 ? "stuck" : "paused", round: 1,
      help: n === 1 ? { state: "looking", n: 1, total: 0, reasons: [] } : undefined } as Quest)
    save("message", { id: "old" + n, project: p.id, from: "you", by: "owner", note: "done", at: n,
      text: "Earlier conversation " + n + ". " + "Please keep the controls visible when the keyboard opens and the screen rotates. ".repeat(12) })
  }
  const wake: Message = { id: "wake-q1-1", project: p.id, from: "you", text: "", at: 50, note: "open", wake: { quest: "q1", n: 1 } }
  save("message", wake)
  const folder = { on: false, skills: [] }
  const start = performance.now()
  let result = buildTurn(p, [wake], "", folder, undefined)
  for (let n = 1; n < 100; n++) result = buildTurn(p, [wake], "", folder, undefined)
  console.log(JSON.stringify({ turns: 100, ms: +(performance.now() - start).toFixed(2), chars: result.message.length }))
  if (process.env.ICHOR_PRINT_FIXTURE) console.log(JSON.stringify(result.message))
  assert.ok(result.message.includes(FIX) && result.message.includes("read 00-start.md first"))
  assert.ok(!result.message.includes("Earlier conversation") && !result.message.includes("page 40"), "Replayed unrelated chat and quests")
  assert.ok(result.message.length < 1200)
  const ordinary: Message = { id: "new", project: p.id, from: "you", by: "owner", text: "Continue with my change.", at: 60, note: "open" }
  const normal = buildTurn(p, [ordinary], "", folder, result.told)
  assert.ok(normal.full && normal.message.includes("Earlier conversation 40") && normal.message.includes("page 40"))
  assert.ok(normal.message.includes("Continue with my change."))
  const second = buildTurn(p, [wake], "", folder, normal.told)
  assert.deepEqual(second.told, normal.told)
  assert.ok(!second.message.includes("Earlier conversation"))
  console.log("Recovery uses the diagnostic files and preserves the next owner turn.")
} finally {
  rmSync(dir, { recursive: true, force: true })
}
