/** Repeated failures log bounded cause labels only, never titles, questions, task names, paths or raw errors. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import { FLASH_ANGEL } from "../../src/model-sets.ts"
import type { Proof, Run } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-repeat-cause-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

const logs: string[] = []
const originalInfo = console.info
console.info = (...args: unknown[]) => {
  logs.push(args.map(value => typeof value === "string" ? value : JSON.stringify(value)).join(" "))
}
const takeLogs = () => logs.splice(0, logs.length)
const logHas = (text: string, needle: Record<string, unknown>) => {
  const parsed = JSON.parse(text.slice(text.indexOf("{"))) as Record<string, unknown>
  for (const [key, value] of Object.entries(needle)) assert.deepEqual(parsed[key], value, `${key} in ${text}`)
}

try {
  const { get, save } = await import("../../src/store.ts")
  const { fallbackAsk, fixChatId, stuckHelp, slowHelp, wakeNoteId } = await import("../../src/stuck.ts")
  const { diagnoseDefect } = await import("../../src/stuck/root-diagnosis.ts")
  const { repeatCauseOf } = await import("../../src/stuck/repeat-cause.ts")
  stuckHelp.on = slowHelp.on = true

  // Bounded labels never echo titles, task names, paths, digests or raw failures.
  for (const [key, cause, expected] of [
    ["plans:error|Private task name", "plans", ["plans", "tasks"]],
    ["plans:leader", "plans", ["plans", "leader"]],
    ["rounds:46", "rounds", ["rounds", "open-findings"]],
    ["rounds", "rounds", ["rounds", "rounds"]],
    ["twice:judge", "answer", ["twice", "judge"]],
    ["slow:prepare", "answer", ["slow", "prepare"]],
    ["transport:judge:7:ECONNRESET", "answer", ["transport", "judge:ECONNRESET"]],
    ["transport:task:2:UNKNOWN", "error", ["transport", "task:other"]],
    ["check:deadbeef", "rounds", ["recurring-check", "same-check"]],
    ["root:check:deadbeef", "rounds", ["recurring-check", "same-check"]],
    ["root:dispatch:message-size", "error", ["dispatch", "message-size"]],
    ["root:dispatch:agent-list", "error", ["dispatch", "agent-list"]],
    ["root:dispatch:call:deadbeef", "error", ["dispatch", "engine-call"]],
  ] as const) {
    const label = repeatCauseOf(cause, key)
    assert.deepEqual([label.cause, label.detail], expected, key)
    assert.doesNotMatch(JSON.stringify(label), /private|deadbeef|task name/i)
  }

  const p = save("project", {
    id: "repeat-app", name: "Repeat", url: home, branch: "main", push: "ask", servers: [], rule: "any",
    models: { party: "worker", helper: "helper", judge: FLASH_ANGEL, leader: "leader", god: "god" },
  })
  const at = Date.now() - 3000
  const run = (n: number): Run => ({ thread: "SECRET_THREAD_" + n, server: "beta-secret", started: at - 100, ended: at, model: FLASH_ANGEL, link: "" })
  const current = (q: Kept) => get("quest", q.id)! as Kept

  function flash(n: number, tries: number) {
    const commit = String(n).padStart(64, "b")
    const failure = "The Angel gave no verdict with proof: The agent failed."
    const q = save("quest", {
      id: "repeat-flash-" + n, n, title: "SECRET_TITLE_FLASH_" + n, goal: "SECRET_GOAL_FLASH_" + n,
      project: p.id, state: "stuck", at, why: failure, round: 2, commit, provedCommit: commit,
      judge: run(n), help: { state: "looking", n: 3, total: tries, reasons: [{ key: "answer", tries }] },
    } as Kept) as Kept
    save("message", {
      id: wakeNoteId(q.id, 3), at, project: p.id, from: "you", text: "SECRET_WAKE_FLASH_" + n,
      note: "done", missed: 0, wake: { quest: q.id, n: 3 },
    })
    return q
  }

  takeLogs()
  const recovered = flash(7, 1)
  fallbackAsk(recovered.id, 3)
  assert.equal(current(recovered).state, "judging")
  assert.equal(get("message", fixChatId(recovered.id, 3)), undefined)
  const retryLogs = takeLogs()
  const retry = retryLogs.find(line => line.startsWith("Quest repeat cause "))
  assert.ok(retry, JSON.stringify(retryLogs))
  logHas(retry, { project: p.id, n: 7, source: "technical-recovery", cause: "answer", detail: "answer", attempts: 2, outcome: "retry" })
  assert.doesNotMatch(retryLogs.join("\n"), /SECRET_|beta-secret|thread-7|The Angel gave no verdict/)

  const capped = flash(8, 2)
  fallbackAsk(capped.id, 3)
  assert.equal(current(capped).help?.state, "asked")
  const capLogs = takeLogs()
  assert.ok(capLogs.some(line => line.includes('"source":"technical-recovery"') && line.includes('"outcome":"capped"')))
  const askLog = capLogs.find(line => line.startsWith("Quest repeat cause ") && line.includes('"source":"fallback-ask"'))
  assert.ok(askLog, JSON.stringify(capLogs))
  logHas(askLog, { project: p.id, n: 8, source: "fallback-ask", cause: "answer", attempts: 2, missed: 0, outcome: "ask" })
  assert.doesNotMatch(capLogs.join("\n"), /SECRET_|beta-secret|thread-8|The Angel gave no verdict/)

  // Verified failed check recovery logs only its bounded repeat cause.
  const commit = "f".repeat(64), tree = "a".repeat(64)
  const command = "bun deploy/tests/quest-reactions-page.ts --require-browser --capture=after"
  const failureText = "$ " + command + "\nNow: exit 1 in 124.8s [commit ffffffff, fresh]\nWhy: Exited with 1, expected 0."
  const nowRun = { at, commit, requested: commit, tree, key: "run", server: "worker", code: 1, ms: 124800, last: "FAIL mobile check" }
  const proof: Proof = { id: "P24", state: "bad", what: { run: command }, now: nowRun }
  const check = save("quest", {
    id: "repeat-check-165", n: 165, title: "SECRET_TITLE_CHECK_165", goal: "SECRET_GOAL_CHECK_165",
    project: p.id, state: "stuck", at, why: "It did not pass in 7 rounds. SECRET_WHY_CHECK_165", round: 7, testRounds: 6,
    commit, passed: commit, provedCommit: commit, tested: { commit, tree, with: [165] }, proofs: [proof],
    findings: [{ n: 46, text: failureText, open: true, weight: "must", rounds: [7] }],
    left: { findings: [46], tested: true, files: ["ui.ts"] },
    help: { state: "looking", n: 15, total: 0, reasons: [], blocked: { n: 15, since: at, ticks: 30, why: "No server has room for the God right now." } },
    events: [{ at, what: "stuck", cause: "rounds", why: "It did not pass in 7 rounds. SECRET_WHY_CHECK_165" }],
  } as Kept) as Kept
  save("task", {
    id: check.id + "-1", n: 1, quest: check.id, state: "done", role: "builder", title: "SECRET_TASK_CHECK_165",
    brief: "SECRET_BRIEF_CHECK_165", after: [], tries: 1, commit,
  } as KeptTask)
  save("message", {
    id: wakeNoteId(check.id, 15), at, project: p.id, from: "you", text: "SECRET_WAKE_CHECK_165",
    note: "open", missed: 3, wake: { quest: check.id, n: 15 },
  })
  takeLogs()
  fallbackAsk(check.id, 15)
  assert.equal(current(check).state, "working")
  const checkLogs = takeLogs()
  assert.ok(checkLogs.some(line => line.startsWith("Quest repeat cause ") && line.includes('"source":"technical-recovery"')))
  assert.doesNotMatch(checkLogs.join("\n"), /SECRET_|quest-reactions-page|ui\.ts|No server has room/)

  // Recurring failure diagnosis logs the bounded cause, not the quest title, goal or failure text.
  const rootCommit = "d".repeat(40)
  const rootWhy = "It did not pass in 7 rounds. Still wrong: SECRET_ROOT_WHY"
  const rootCommand = "bun deploy/tests/wake.ts"
  const rootFinding = "$ " + rootCommand + "\nNow: exit 1\nFAIL wake recovery"
  const rootQuest = save("quest", {
    id: "repeat-root-31", n: 31, project: p.id, title: "SECRET_ROOT_TITLE", goal: "SECRET_ROOT_GOAL", state: "stuck",
    at: 1, round: 7, testRounds: 6, commit: rootCommit, why: rootWhy, left: { findings: [1] },
    proofs: [{ id: "check", state: "bad", what: { run: rootCommand },
      now: { code: 1, key: "test", commit: rootCommit, tree: "tree", ms: 20, at: Date.now(), server: "s", last: "FAIL wake recovery" } }],
    findings: [{ n: 1, text: rootFinding, rounds: [6, 7], weight: "must", open: true }],
    events: [{ what: "back", cause: "fault", at: 2, why: rootFinding, n: 6 },
      { what: "back", cause: "fault", at: 3, why: rootFinding, n: 7 },
      { what: "stuck", at: 3, cause: "rounds", why: rootWhy }],
  } as Kept) as Kept
  takeLogs()
  assert.ok(diagnoseDefect(p, rootQuest), "the repeated failing check must diagnose a repair")
  const rootLogs = takeLogs()
  const rootLog = rootLogs.find(line => line.startsWith("Quest repeat cause "))
  assert.ok(rootLog, JSON.stringify(rootLogs))
  logHas(rootLog, { project: p.id, n: 31, source: "root-diagnosis", cause: "recurring-check", detail: "same-check", outcome: "repair" })
  assert.doesNotMatch(rootLogs.join("\n"), /SECRET_|wake\.ts|wake recovery/)

  console.log("Repeated recovery, fallback and diagnosis causes logged bounded labels without private content.")
} finally {
  console.info = originalInfo
  rmSync(home, { recursive: true, force: true })
}
