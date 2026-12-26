/** Focused unit checks for durable God wait episodes and FailedNoteRetry rendering/eligibility. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { renderToStaticMarkup } from "react-dom/server"
import React from "react"

const dir = mkdtempSync(join(tmpdir(), "ichor-god-waits-"))
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = dir
process.env.ICHOR_EMPTY = "1"
process.env.ICHOR_TEST = "1"

const prevNow = Date.now
let now = Date.UTC(2026, 11, 26, 12, 0, 0)
Date.now = () => now

try {
  const { openStore, save, get, all } = await import("../../src/store.ts")
  const { recordGodWait, clearGodWait } = await import("../../src/god-waits.ts")
  const { waitTiming } = await import("../../src/waits.ts")
  const { canRetryFailedNote, FailedNoteRetry } = await import("../../src/web/game/note-retry.tsx")

  await openStore()
  const p = save("project", {
    id: "p-gw", name: "Keep", url: "https://example.invalid/keep.git", branch: "main",
    rule: "any", servers: [], push: "ask",
    models: { god: "", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" },
  })
  const n1 = save("message", { id: "n1", project: p.id, from: "you", by: "owner", note: "open", text: "First note", at: now })
  const n2 = save("message", { id: "n2", project: p.id, from: "you", by: "owner", note: "open", text: "Second note", at: now + 1 })

  // Late arrival keeps the same start time and notice ID.
  recordGodWait(p.id, [n1], "model:missing", "Choose a model.", true)
  const gw1 = get("project", p.id)!.godWait!
  assert.equal(gw1.since, now)
  assert.equal(gw1.notes.length, 1)
  now += 60_000
  recordGodWait(p.id, [n2], "model:missing", "Choose a model.", true)
  const gw2 = get("project", p.id)!.godWait!
  assert.equal(gw2.since, gw1.since)
  assert.equal(gw2.notice, gw1.notice)
  assert.deepEqual(gw2.notes, ["n1", "n2"])

  // Closing the first note reassigns the actionable notice to the remaining note.
  save("message", { ...n1, note: "done" })
  recordGodWait(p.id, [n2], "model:missing", "Choose a model.", true)
  assert.equal(get("message", gw2.notice!)?.about, "n2")

  // Owner -> temporary transition retires the prior ask and waits delayMs before posting.
  const prevDelay = waitTiming.delayMs
  waitTiming.delayMs = 5_000
  recordGodWait(p.id, [n2], "server:room", "Servers are full.", false)
  assert.equal(get("message", gw2.notice!)?.asks, undefined)
  assert.equal(all("message").filter(m => m.id.startsWith("waits-")).length, 1)
  now += 6_000
  recordGodWait(p.id, [n2], "server:room", "Servers are full.", false)
  assert.equal(all("message").filter(m => m.id.startsWith("waits-")).length, 2)
  waitTiming.delayMs = prevDelay

  // Recovery clears godWait cleanly.
  clearGodWait(p.id)
  assert.equal(get("project", p.id)!.godWait, undefined)

  // FailedNoteRetry eligibility + rendering checks.
  const activeProject = { ...p, archived: undefined }
  const failed = { id: "f1", project: p.id, from: "you" as const, by: "owner", note: "open" as const, state: "failed" as const, text: "Retry me", at: now }
  assert.equal(canRetryFailedNote(failed, { projects: [activeProject], guest: false, mine: true }), true)
  assert.equal(canRetryFailedNote(failed, { projects: [activeProject], guest: true, mine: true }), false)
  assert.equal(canRetryFailedNote(failed, { projects: [activeProject], guest: false, mine: false }), false)
  assert.equal(canRetryFailedNote(failed, { projects: [activeProject], guest: false, reading: true }), false)
  assert.equal(canRetryFailedNote(failed, { projects: [{ ...activeProject, archived: now }], guest: false }), false)
  assert.equal(canRetryFailedNote({ ...failed, habit: "h1" }, { projects: [activeProject], guest: false }), false)
  assert.equal(canRetryFailedNote({ ...failed, wake: { quest: "q1", n: 1 } }, { projects: [activeProject], guest: false }), false)
  assert.equal(canRetryFailedNote({ ...failed, todo: { id: "t1", why: "time" } }, { projects: [activeProject], guest: false }), false)
  assert.equal(canRetryFailedNote({ ...failed, back: true }, { projects: [activeProject], guest: false }), false)
  assert.equal(canRetryFailedNote({ ...failed, hops: 1 }, { projects: [activeProject], guest: false }), false)
  assert.equal(canRetryFailedNote({ ...failed, by: p.id }, { projects: [activeProject], guest: false }), false)

  const html = renderToStaticMarkup(React.createElement(FailedNoteRetry, { m: failed, projects: [activeProject], guest: false, mine: true }))
  assert.match(html, /Try again/)
  assert.match(html, /gchat-retry-btn/)
  const hidden = renderToStaticMarkup(React.createElement(FailedNoteRetry, { m: failed, projects: [activeProject], guest: true }))
  assert.equal(hidden, "")

  console.log("All god-waits and FailedNoteRetry checks passed.")
} finally {
  Date.now = prevNow
  rmSync(dir, { recursive: true, force: true })
}
