import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Kept } from "../../src/engine/kept.ts"
import type { ProofRun, Quest, QuestHelp } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-root-repair-")
process.env.ICHOR_HOME = home
process.env.ICHOR_REPO = home + "/ichor.git"
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { all, get, save, listen } = await import("../../src/store.ts")
  const { BALANCED } = await import("../../src/model-sets.ts")
  const { stuckTick } = await import("../../src/stuck.ts")
  const project = (id: string) => save("project", {
    id, name: id, url: home + "/" + id + ".git", branch: "main", rule: "any", servers: [], push: "ask", models: BALANCED,
  })
  const p = project("app"), engine = project("ichor")
  const help: QuestHelp = { state: "looking", n: 1, reasons: [], total: 0 }
  const current = (q: Quest) => get("quest", q.id)! as Kept
  const symptom = (size = 120004) => `The message has ${size} characters, and an agent takes at most 120000.`
  const issue = (n: number, why = symptom(), extra: Partial<Kept> = {}) => save("quest", {
    id: "source-" + n, n, at: 1, project: p.id, round: 1, title: "Private title", goal: "Private wish", state: "stuck",
    why, events: [{ what: "stuck", at: 2, cause: "error", why }], help, ...extra,
  } as Kept)
  const target = (q: Quest) => get("quest", current(q).help!.afterId!) as Kept
  const repairs = () => all("quest").filter(q => !q.id.startsWith("source-"))
  const reload = (q: Quest) => save("quest", JSON.parse(JSON.stringify(current(q))))
  const asks = (q: Quest) => all("message").filter(m => m.quest === q.id && m.asks)
  const sha = "a".repeat(40), base = "b".repeat(40)
  const run = (code: number, last = "FAIL wake recovery", commit = sha): ProofRun =>
    ({ code, key: "test", commit, tree: "tree", ms: 20, at: Date.now(), server: "s", last })
  const tested = (r: Kept, command = "bun deploy/tests/root-repair.ts") => save("quest", {
    ...r, state: "delivered", passed: sha, provedCommit: sha, commit: sha, pushed: Date.now(), ended: Date.now(),
    proofs: [{ id: "regression", what: { run: command, before: true }, state: "ok", now: run(0, "PASS"), before: run(1, "FAIL wake recovery", base) }],
    events: [...r.events ?? [], { what: "passed", at: Date.now() }, { what: "delivered", at: Date.now() }],
  } as Kept)

  if (process.argv[2] === "restart") {
    // Rehydrate only the saved quest documents into a fresh engine.
    const snapshot: Kept[] = await Bun.file(process.argv[3]!).json()
    for (const row of snapshot) save("quest", row)
    const original = get("quest", "source-1")!
    stuckTick(original)
    assert.equal(repairs().length, 1)
    assert.equal(current(original).state, "stuck")
    tested(target(original))
    stuckTick(original)
    assert.equal(current(original).state, "planning")
    assert.equal(current(original).help?.total, 1)
    rmSync(home, { recursive: true, force: true })
    process.exit(0)
  }

  const old = issue(1, symptom(), { help: { ...help, state: "asked", question: "Try once more? Yes or no." } })
  save("message", { id: "fix-source-1-1", project: p.id, quest: old.id, asks: true, text: old.help!.question!, from: "god", at: 2 })
  const peer = issue(2, symptom(150000))
  // Interleave at the first quest write, before either caller has finished linking.
  let raced = false
  const stop = listen(change => {
    if (!raced && change.kind === "quest" && "doc" in change && change.doc.project === engine.id) {
      raced = true
      stuckTick(peer)
    }
  })
  stuckTick(old)
  stop()
  assert.equal(repairs().length, 1, "pending engine failure must create one repair")
  assert.ok(raced)
  assert.equal(target(old).id, target(peer).id)
  assert.equal(target(old).project, engine.id)
  assert.equal(asks(old).length, 0)
  assert.doesNotMatch(target(old).goal, /Private wish|Private title/)
  stuckTick(reload(old))
  stuckTick(reload(peer))
  assert.equal(repairs().length, 1)
  assert.equal(current(old).state, "stuck")
  const snapshot = home + "/quests.json"
  await Bun.write(snapshot, JSON.stringify([current(old), target(old)]))
  const child = Bun.spawnSync([process.execPath, import.meta.path, "restart", snapshot])
  assert.equal(child.exitCode, 0, child.stderr.toString())
  console.log("A fresh process restored the original wait, reused its repair and resumed once.")

  const held = issue(4, "Task 1 failed after 6 errors: " + symptom())
  const task = save("task", { id: "saved", n: 1, quest: held.id, title: "Step", brief: "Finish step", state: "stuck",
    tries: 1, tried: [symptom()], why: symptom(), notes: ["Saved instructions"], after: [] })
  const waiting = save("task", { ...task, id: "waiting", n: 2, state: "waiting", after: [1] })
  stuckTick(held)
  assert.equal(target(held).id, target(old).id)
  const separate = issue(3, "The server a37-1 does not list its agents.")
  stuckTick(separate)
  assert.equal(repairs().length, 2)
  assert.notEqual(target(separate).id, target(old).id)
  const failed = save("quest", { ...target(separate), state: "stuck", why: symptom(), help, events: old.events })
  stuckTick(failed)
  assert.equal(repairs().length, 2)
  save("quest", { ...current(failed), state: "stopped" })
  stuckTick(separate)
  stuckTick(reload(separate))
  assert.equal(asks(separate).length, 1)
  assert.equal(current(separate).help?.state, "asked")
  console.log("One repair for overlapping reports and reloads. Separate capability, no recursive repair, one stop notice.")

  const r = target(old)
  save("quest", { ...current(peer), after: [888] })
  tested(r)
  stuckTick(reload(old))
  stuckTick(peer)
  stuckTick(held)
  assert.equal(current(held).state, "working")
  assert.equal(get("task", task.id)?.state, "waiting")
  assert.deepEqual(get("task", task.id)?.tried, task.tried)
  assert.deepEqual(get("task", task.id)?.notes, task.notes)
  assert.equal(get("task", waiting.id), waiting)
  assert.equal(current(old).state, "planning")
  assert.equal(current(peer).state, "stuck")
  save("quest", { ...current(peer), after: undefined })
  stuckTick(peer)
  stuckTick(peer)
  assert.equal(current(peer).events?.filter(e => e.what === "resumed").length, 1)
  assert.equal(current(peer).help?.total, 1)
  assert.deepEqual(get("project", p.id)?.models, BALANCED)
  console.log("Verified delivery resumes both quests exactly once, respecting dependencies and model settings.")

  for (const [i, extra] of ([
    { help: { ...help, state: "asked", question: "Approve deployment?" } },
    { words: ["Do not retry"] }, { pushed: 3 }, { help: { ...help, mustAsk: true } },
    { events: [] }, { after: [999] }, { help: { ...help, state: "waiting", until: Date.now() + 60_000 } },
  ] as Partial<Kept>[]).entries()) stuckTick(issue(10 + i, symptom(), extra))
  stuckTick(issue(22, "The server a37-1 started nothing: model unavailable"))
  assert.equal(repairs().length, 2)

  const { formatProofText } = await import("../../src/proof-evidence.ts")
  const { applyFindings, proofWas } = await import("../../src/engine/findings.ts")
  const { repair } = await import("../../src/engine/repair.ts")
  const command = "bun deploy/tests/wake.ts"
  const check = (n: number, last: string, commit = sha) => {
    const why = "It did not pass in 7 rounds. Tried: saved. Still wrong: " + last
    const text = "$ " + command + "\nNow: exited with 1\n" + last
    return issue(n, why, {
      round: 7, testRounds: 6, commit: sha, left: { findings: [1] },
      proofs: [{ id: "check", state: "bad", what: { run: command }, now: run(1, last, commit) }],
      findings: [{ n: 1, text, rounds: [6, 7], weight: "must", open: true }],
      events: [{ what: "back", cause: "fault", at: 2, why: text, n: 6 }, { what: "back", cause: "fault", at: 3, why: text, n: 7 },
        { what: "stuck", at: 3, cause: "rounds", why }],
    })
  }
  const a = check(31, "FAIL wake recovery"), b = check(32, "FAIL wake recovery"), c = check(33, "FAIL wake lease")
  for (const q of [a, b, c, check(34, "FAIL wake recovery", base), check(35, "FAIL model unavailable")]) stuckTick(q)
  assert.equal(repairs().length, 4)
  // Real formatted output includes the changing duration and short commit.
  // The finding numbers differ even though the command and failed test match.
  const checkRun = (commit: string, ms: number) => ({ id: "check", state: "bad" as const, what: { run: command },
    now: { ...run(1, "FAIL wake recovery", commit), ms } })
  const earlier = await formatProofText(checkRun(base, 10))
  const next = await formatProofText(checkRun(sha, 39))
  const initial = applyFindings([], [{ text: earlier, weight: "must" }], 6, new Set(), true)
  const findings = applyFindings(initial.findings, [{ text: next, weight: "must", was: proofWas(next, initial.findings) }], 7, new Set(), true)
  const entered = issue(36, "", { state: "judging", round: 7, testRounds: 6, proofs: [checkRun(sha, 39)], commit: sha, events: [] })
  repair(entered, [next], undefined, false, { tested: true, findings: findings.findings, findingNums: findings.musts.map(x => x.n) })
  stuckTick(entered)
  assert.equal(target(entered)?.id, target(a).id, "real repeated runs with different durations must match")
  assert.equal(target(a).project, p.id)
  assert.equal(target(a).id, target(b).id)
  assert.notEqual(target(a).id, target(c).id)
  save("quest", { ...target(c), state: "delivered", commit: sha, pushed: 10, ended: 11 })
  stuckTick(c)
  assert.equal(current(c).help?.state, "asked")
  assert.equal(asks(c).length, 1)
  tested(target(a), command)
  stuckTick(a)
  assert.equal(current(a).state, "working")
  assert.deepEqual(current(a).proofs, a.proofs)
  assert.deepEqual(current(a).findings, a.findings)
  console.log("Repeated checks share a repair only with matching evidence. Stale proof, model errors and unverified delivery cannot resume.")

  // Same failure after delivery must never recycle the old result.
  for (let n = 2; n <= 4; n++) {
    const q = current(old)
    const why = symptom()
    const again = save("quest", { ...q, state: "stuck", why, help: { ...q.help!, state: "looking", n },
      events: [...q.events ?? [], { what: "stuck", cause: "error", why, at: Date.now() }] })
    stuckTick(again)
    if (n === 4) break
    assert.notEqual(target(old).id, r.id)
    tested(target(old))
    stuckTick(reload(old))
    assert.equal(current(old).state, "planning")
  }
  stuckTick(reload(old))
  assert.equal(current(old).help?.state, "asked")
  assert.equal(asks(old).length, 1)
  assert.equal(current(old).help?.total, 3)
  console.log("Three verified attempts exhaust the persistent incident budget. One escalation after restart.")
} finally {
  rmSync(home, { force: true, recursive: true })
}
