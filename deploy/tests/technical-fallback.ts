/** A missed or closed God investigation rechecks routine recovery before asking the owner. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import { FLASH_ANGEL } from "../../src/model-sets.ts"
import type { Proof, Quest, Run } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-technical-fallback-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

const originalInfo = console.info
console.info = () => {}
try {
  const { all, get, save } = await import("../../src/store.ts")
  const { fallbackAsk, fixChatId, stuckHelp, slowHelp, wakeNoteId } = await import("../../src/stuck.ts")
  const { technicalRecovery } = await import("../../src/stuck/technical.ts")
  stuckHelp.on = slowHelp.on = true

  const p = save("project", {
    id: "fallback-app", name: "Fallback", url: home, branch: "main", push: "ask", servers: [], rule: "any",
    models: { party: "worker", helper: "helper", judge: FLASH_ANGEL, leader: "leader", god: "god" },
  })
  const at = Date.now() - 3000
  const run = (n: number): Run => ({ thread: "thread-" + n, server: "beta", started: at - 100, ended: at, model: FLASH_ANGEL, link: "" })
  const current = (q: Kept) => get("quest", q.id)! as Kept

  function flash(n: number, tries: number) {
    const commit = String(n).padStart(64, "b")
    const failure = "The Angel gave no verdict with proof: The agent failed."
    const q = save("quest", {
      id: "fallback-flash-" + n, n, title: "Changes", goal: "Fix", project: p.id, state: "stuck", at,
      why: failure, round: 2, commit, provedCommit: commit, judge: run(n),
      help: { state: "looking", n: 3, total: tries, reasons: [{ key: "answer", tries }] },
    } as Kept) as Kept
    save("message", {
      id: wakeNoteId(q.id, 3), at, project: p.id, from: "you", text: "wake", note: "done", missed: 0,
      wake: { quest: q.id, n: 3 },
    })
    return q
  }

  // A closed wake after a missing Flash verdict resumes the mandatory review instead of asking the owner.
  const recovered = flash(7, 1)
  fallbackAsk(recovered.id, 3)
  const nextFlash = current(recovered)
  assert.equal(nextFlash.state, "judging")
  assert.equal(nextFlash.provedCommit, recovered.commit)
  assert.equal(nextFlash.help?.total, 2)
  assert.equal(nextFlash.help?.question, undefined)
  assert.equal(get("message", fixChatId(recovered.id, 3)), undefined)

  // The same repeated failure at its retry cap still reaches the owner exactly once.
  const capped = flash(8, 2)
  fallbackAsk(capped.id, 3)
  const asked = current(capped)
  assert.equal(asked.help?.state, "asked")
  assert.equal(get("message", fixChatId(capped.id, 3))?.asks, true)
  assert.equal(all("message").filter(m => m.quest === capped.id && m.asks).length, 1)

  // A capacity-blocked missed wake with a verified check failure queues its repair without an owner prompt.
  const commit = "f".repeat(64), tree = "a".repeat(64)
  const command = "bun deploy/tests/quest-reactions-page.ts --require-browser --capture=after"
  const failureText = "$ " + command + "\nNow: exit 1 in 124.8s [commit ffffffff, fresh]\nWhy: Exited with 1, expected 0."
  const nowRun = { at, commit, requested: commit, tree, key: "run", server: "worker", code: 1, ms: 124800, last: "FAIL mobile check" }
  const proof: Proof = { id: "P24", state: "bad", what: { run: command }, now: nowRun }
  const check = save("quest", {
    id: "fallback-check-165", n: 165, title: "Reactions", goal: "Show delivery", project: p.id, state: "stuck", at,
    why: "It did not pass in 7 rounds.", round: 7, testRounds: 6, commit, passed: commit, provedCommit: commit,
    tested: { commit, tree, with: [165] }, proofs: [proof],
    findings: [{ n: 46, text: failureText, open: true, weight: "must", rounds: [7] }],
    left: { findings: [46], tested: true, files: ["ui.ts"] },
    help: { state: "looking", n: 15, total: 0, reasons: [], blocked: { n: 15, since: at, ticks: 30, why: "No server has room for the God right now." } },
    events: [{ at, what: "stuck", cause: "rounds", why: "It did not pass in 7 rounds." }],
  } as Kept) as Kept
  save("task", {
    id: check.id + "-1", n: 1, quest: check.id, state: "done", role: "builder", title: "Reactions",
    brief: "Show delivery", after: [], tries: 1, commit,
  } as KeptTask)
  save("message", {
    id: wakeNoteId(check.id, 15), at, project: p.id, from: "you", text: "wake", note: "open", missed: 3,
    wake: { quest: check.id, n: 15 },
  })
  fallbackAsk(check.id, 15)
  const repaired = current(check)
  assert.equal(repaired.state, "working")
  assert.equal(repaired.help?.state, "looking")
  assert.equal(repaired.help?.question, undefined)
  assert.equal(get("message", fixChatId(check.id, 15)), undefined)
  assert.equal(all("task").filter(task => task.quest === check.id && task.role === "repair").length, 1)
  assert.equal(get("message", wakeNoteId(check.id, 15))?.note, "done")

  // Protected decisions never become automatic recovery, even when their wording resembles a retry.
  const protectedQuest: Quest = {
    ...check, id: "fallback-protected", n: 166, title: "Billing",
    help: { state: "asked", n: 1, total: 0, reasons: [], question: "Approve the purchase and release it? Yes or no." },
    questions: [], events: [], left: undefined, findings: [], proofs: [],
  }
  assert.equal(technicalRecovery(protectedQuest as Kept, protectedQuest.help!.question), false)

  console.log("Missed wakes rechecked routine recovery, queued verified repairs past capacity blocks and kept protected decisions with the owner.")
} finally {
  console.info = originalInfo
  rmSync(home, { recursive: true, force: true })
}
