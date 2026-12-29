/** A failed release check needs a repair, fresh proof and an Angel, even after an earlier pass. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Proof, QuestHelp } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "verified-check-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { save, get, all } = await import("../../src/store.ts")
  const { applyWakeAnswer, fixChatId, stuckTick, stuckHelp, wakeNoteId } = await import("../../src/stuck.ts")
  const { tasksOf } = await import("../../src/engine/kept.ts")
  const { BALANCED } = await import("../../src/model-sets.ts")
  stuckHelp.on = true
  const p = save("project", { id: "app", name: "App", url: home, branch: "main", rule: "any", push: "ask", servers: [], models: BALANCED })
  const at = Date.now() - 1000, commit = "f".repeat(64), tree = "b".repeat(64)
  const run = "bun deploy/tests/quest-reactions-page.ts --require-browser --capture=after"
  const failure = "$ " + run + "\nNow: exit 1 in 124.8s [commit ffffffff, fresh]\nWhy: Exited with 1, expected 0."
  const finding = { n: 46, text: failure, open: true, weight: "must" as const, rounds: [1] }
  const now = { at, commit, requested: commit, tree, key: "run", server: "worker", code: 1, ms: 124800, last: "FAIL mobile check" }
  const proof: Proof = { id: "P24", state: "bad", what: { run }, now }
  const looking: QuestHelp = { state: "looking", n: 15, total: 0, reasons: [] }
  const question = (n: number) => `Should I investigate the mobile rapid-post failure under supervision or keep Quest ${n} paused?`
  const mirror = (n: number) => `The desktop Working reaction was recorded. The release check now fails at 360px and 390px when a newly posted quest immediately enters planning.\nShould I investigate this mobile failure under supervision or keep Quest ${n} paused?`
  const make = (n: number, patch: Partial<Kept> = {}, text = question(n)) => {
    const q = save("quest", { id: "q" + n, n, at, project: p.id, title: "Reactions", goal: "Show delivery", round: 1, state: "stuck",
      why: "It did not pass in 1 rounds.", commit, passed: commit, provedCommit: commit, testRounds: 6,
      tested: { commit, tree, with: [n] }, proofs: [proof], findings: [finding], left: { findings: [46], tested: true, files: ["ui.ts"] },
      help: { ...looking, state: "asked", question: question(n) }, ...patch } as Kept) as Kept
    save("task", { id: q.id + "-1", n: 1, quest: q.id, state: "done", role: "builder", title: "Reactions", brief: "Show delivery", after: [], tries: 1, commit })
    if (q.help?.state === "asked") save("message", { id: fixChatId(q.id, 15), project: p.id, quest: q.id, from: "god", text, asks: true, at })
    return q
  }
  const wake = (q: Kept) => save("message", { id: wakeNoteId(q.id, 15), project: p.id, from: "you", text: "wake",
    note: "open", at, wake: { quest: q.id, n: 15 } })
  const current = (q: Kept) => get("quest", q.id)! as Kept
  const check = (q: Kept) => {
    const next = current(q)
    const tasks = tasksOf(next) as KeptTask[]
    console.log(q.n, next.state, "repairs", tasks.filter(t => t.role === "repair").length, "tries", next.help?.total,
      "passed", !!next.passed, "question", !!next.help?.question)
    assert.equal(next.state, "working")
    assert.equal(tasks.length, 2)
    const repair = tasks.find(t => t.role === "repair")!
    assert(repair.tested && repair.state === "waiting" && repair.brief.includes(failure))
    assert(!repair.brief.includes("supervision") && !repair.brief.includes("paused"))
    assert.deepEqual(repair.files, ["ui.ts"])
    assert.equal(tasks.find(t => t.n === 1)?.commit, commit)
    assert.equal(next.commit, commit)
    assert.deepEqual(next.proofs, q.proofs)
    assert.deepEqual(next.words, q.words)
    assert(!next.passed && !next.provedCommit && !next.tested && !next.reviewCheckpoint && !next.judge && !next.pushed && !next.left)
    assert.equal(next.help?.total, 1)
    assert.deepEqual(next.help?.reasons, [{ key: "rounds:46", tries: 1 }])
    assert(!next.help?.question && !get("message", fixChatId(q.id, 15))?.asks)
    assert(!all("message").some(m => m.projectAnswerTo === fixChatId(q.id, 15)))
  }
  const saved = make(165, {}, mirror(165))
  stuckTick(saved)
  stuckTick(saved)
  check(saved)
  const fresh = make(166, { help: looking })
  stuckTick(fresh)
  check(fresh)
  assert(!get("message", wakeNoteId(fresh.id, 15)))
  const late = make(167, { help: looking })
  const note = wake(late)
  const ask = { fix: { do: "ask", text: question(167) }, reply: mirror(167) }
  assert(applyWakeAnswer(p, note, ask).ok)
  assert(applyWakeAnswer(p, note, ask).ok)
  check(late)
  assert.equal(get("message", note.id)?.note, "done")
  assert(!get("message", fixChatId(late.id, 15)))
  const old = make(168, { passed: undefined, left: { findings: [46], files: ["ui.ts"] } })
  stuckTick(old)
  check(old)
  console.log("Existing, new, late and legacy failed checks each queued one independently verified repair")
  const queued = make(169, { help: looking })
  const queuedNote = wake(queued)
  stuckTick(queued)
  check(queued)
  assert.equal(get("message", queuedNote.id)?.note, "done")
  const tried = make(170, { help: { ...looking, state: "asked", question: question(170), reasons: [{ key: "rounds:46", tries: 2 }], total: 2 } })
  const answered = make(171)
  save("message", { id: "reply", from: "you", at, project: p.id, text: "Wait", projectAnswerTo: fixChatId(answered.id, 15) })
  const mixed = make(172, { help: looking })
  assert(applyWakeAnswer(p, wake(mixed), { fix: { do: "ask", text: question(172) }, reply: mirror(172) + "\nPlease approve a release." }).ok)
  const custom = make(173, { help: looking })
  assert(applyWakeAnswer(p, wake(custom), { fix: { do: "ask", text: question(173), model: "new-model" } }).ok)
  const unchanged = [tried, answered, current(mixed), current(custom),
    make(174, { state: "paused", before: "stuck" }), make(175, { words: ["Wait for my answer before continuing."] }),
    make(176, { help: { ...looking, state: "asked", question: question(176), total: 6 } }),
    make(177, { help: { ...looking, state: "asked", question: question(177), mustAsk: true } }),
    make(178, { passed: "a".repeat(64) }), make(179, { pushed: at }), make(180, { landing: { base: commit, tip: commit, head: commit } }),
    make(181, { findings: [{ ...finding, open: false }] }), make(182, { findings: [{ ...finding, rounds: [2] }] }),
    make(183, { left: { tested: false, findings: [46] } }), make(184, { findings: [{ ...finding, text: "Change the feature" }] }),
    make(185, { proofs: [{ ...proof, state: "ok" }] }), make(186, { proofs: [{ ...proof, now: { ...now, code: 0 } }] }),
    make(187, { proofs: [{ ...proof, now: { ...now, commit: tree } }] }), make(188, { proofs: [{ ...proof, now: { ...now, late: true } }] }),
    make(189, { proofs: [{ ...proof, now: { ...now, last: "Cannot find module X" } }] }),
    make(190, { proofs: [{ ...proof, what: { run: "bun test" } }] }), make(191, { proofs: [{ ...proof, now: undefined }] }),
    make(192, { proofs: [proof, { ...proof, state: "runs", id: "P25" }] }),
    make(193, {}, "Please change mobile behavior. " + question(193)), make(194, {}, question(195)),
    make(195, {}, question(195) + " Delete existing data?"), make(196, {}, "Should I approve the release?"),
    make(197, { help: looking, words: ["Do not retry."] }), make(198, { reviewOnly: true }),
  ]
  for (const q of unchanged) {
    stuckTick(q)
    assert.equal(current(q).state, q.state, q.id)
    assert.equal(current(q).help?.total, q.help?.total, q.id)
    assert.equal(tasksOf(q).length, 1, q.id)
    if (q.help?.state === "asked") assert(get("message", fixChatId(q.id, 15))?.asks, q.id)
  }
  console.log(unchanged.length, "holds retained across stale proof, exhausted budgets, owner replies, mixed decisions and pauses")
} finally { rmSync(home, { recursive: true, force: true }) }
