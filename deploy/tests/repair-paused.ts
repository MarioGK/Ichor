/** A saved automatic investigation cannot resume work after a change in operating mode. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const mode = process.argv[2]
if (!mode) {
  for (const flag of ["manual-only", "automation-paused", "archived"]) {
    execFileSync(process.execPath, [import.meta.path, flag], { stdio: "inherit" })
  }
  process.exit(0)
}
assert(["manual-only", "automation-paused", "archived"].includes(mode))
const home = mkdtempSync(join(tmpdir(), "ichor-repair-paused-"))
Object.assign(process.env, { ICHOR_TEST: "1", HOME: home, ICHOR_HOME: home, TS_KEY: "" })
try {
  if (mode !== "archived") writeFileSync(join(home, mode), "")
  const { save, get, all } = await import("../../src/store.ts")
  const { applyWakeAnswer, stuckTick, wakeNoteId } = await import("../../src/stuck.ts")
  const { BALANCED } = await import("../../src/model-sets.ts")
  const p = save("project", { id: "p", name: "Recovery", url: home, branch: "main", rule: "any", servers: [], push: "ask",
    models: BALANCED, ...(mode === "archived" && { archived: 1 }) })
  const q = save("quest", { id: "q", project: p.id, n: 1, at: 1, title: "Fetch", goal: "Fetch", state: "stuck",
    why: "read ECONNRESET", round: 1, help: { state: "looking", n: 1, reasons: [], total: 0 },
    events: [{ what: "stuck", at: 1, cause: "error", why: "read ECONNRESET" }] })
  stuckTick(q)
  assert.equal(all("message").length, 0)
  const note = save("message", { id: wakeNoteId(q.id, 1), project: p.id, from: "you", at: 1, text: "Investigate",
    note: "open", wake: { quest: q.id, n: 1 } })
  applyWakeAnswer(p, note, { fix: { do: "repair", text: "Retry the failed connection" } })
  assert.equal(get("quest", q.id), q)
  assert.equal(get("message", note.id), note)
  assert.equal(all("task").length, 0)
  console.log(mode, "kept automatic recovery idle and preserved the original wake.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
