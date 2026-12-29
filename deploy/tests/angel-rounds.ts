/** A later Angel gets what an earlier one verified, answers for each earlier blocker, and cannot hang for ever. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Kept } from "../../src/engine/kept.ts"
import { BALANCED, FLASH_ANGEL } from "../../src/model-sets.ts"

const home = mkdtempSync("/tmp/ichor-angel-rounds-")
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

let failed = 0
async function check(what: string, run: () => unknown) {
  try { await run(); console.log(`ok ${what}`) } catch (e) {
    failed++
    console.log(`FAIL ${what}: ${(e instanceof Error ? e.message : String(e)).split("\n")[0]}`)
  }
}

try {
  const { get, save } = await import("../../src/store.ts")
  await import("../../src/quests.ts")
  const { flashAnswered, flashObservation } = await import("../../src/engine/flash-verdict.ts")
  const { judging } = await import("../../src/engine/judging.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { pauseTiming } = await import("../../src/engine/threads.ts")
  const prompts = await import("../../src/prompts.ts")
  const first = "a".repeat(40), second = "b".repeat(40), now = Date.now()
  const p = save("project", { id: "shop", name: "Shop", url: "https://example.invalid/shop", branch: "main", push: "ask",
    rule: "any", servers: [], models: { ...BALANCED, judge: FLASH_ANGEL } })
  save("server", { id: "beta-gods", on: true, only: "gods", ssh: "beta-gods",
    load: { at: now, online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100 } })
  const command = "bun deploy/tests/save.ts"
  const red = `$ ${command}\nNow: exit 1 in 1.0s\nSave failed`
  const base: Kept = {
    id: "quest", n: 7, project: p.id, at: 1, title: "Save", goal: "Save keeps the draft.", words: ["Show a Save button."],
    state: "judging", round: 1, commit: first, provedCommit: first, starts: 1,
    tested: { commit: first, tree: "c".repeat(40), with: [7] },
    proofs: [{ id: "P1", what: { run: command }, state: "ok", now: { code: 0, ms: 10, at: 1,
      key: "fresh", server: "delta", last: "Save worked", commit: first, requested: first, tree: "c".repeat(40) } }],
  }
  const run = (started = Date.now() - 1_000) =>
    ({ server: "beta-gods", thread: `review-${started}`, model: FLASH_ANGEL, link: "x", started, branch: "ichor/q7-judge-flash-1" })

  let reply = "", state = "completed"
  byAgent.run = async (_s, script) => {
    if (script.includes("thread show")) return { ok: true, err: "", out: JSON.stringify({
      thread: { link: "x", state, status: state, latestRunId: "r", runCount: 1 }, messages: reply ? [{ role: "assistant", text: reply }] : [],
    }) }
    return { ok: true, out: "", err: "" }
  }
  pauseTiming.lookMs = 0

  await check("a pass that ignores an earlier blocker is not a complete answer", () => {
    const open = [{ n: 3, text: "Reload loses the draft", weight: "must" as const, rounds: [1], open: true, wishes: [1] }]
    const answered = flashAnswered
    const pass = { passed: true, evidence: ["src/list.ts sorts by name"] }
    assert.equal(answered(pass, false, open), false)
    assert.ok(answered({ ...pass, gone: [3] }, false, open), "gone answers it")
    assert.ok(answered({ ...pass, asked: [{ of: 1, there: true, saw: "Reload shows the draft again" }] }, false, open), "its wish answers it")
    assert.equal(answered({ ...pass, asked: [{ of: 2, there: true, saw: "The button is there" }] }, false, open), false)
    assert.ok(answered({ passed: false, findings: [{ stops: "must", text: "Reload still loses the draft", was: 3 }] }, false, open))
    assert.ok(answered(pass, false, []))
  })

  await check("a statement that nothing was checked is no observation", () => {
    for (const gap of ["Could not verify the save on mobile.", "Not tested in Safari", "Unable to verify the page", "I did not test the reload",
      "The page was not tested.", "The reload was not verified.", "I haven't verified the page.", "I have not checked the phone layout.",
      "This was not tested on mobile.", "No evidence was collected.", "Pending verification.", "The screen hasn’t been checked.",
      "The page was not tested at 390px.", "No evidence was collected for P2.", "I didn't check the phone layout.",
      "The screen remains unverified.", "The upload still needs testing."])
      assert.equal(flashObservation(gap), false, gap)
    for (const fact of ["Could not check out: the button returns 500", "Could not verify the email, the page returns 500",
      "Cannot save on mobile", "Not tested rows are shown in grey", "Users could not verify a code because it expired",
      "The page was not tested on iOS, but the Android button returns 500.", "The button has not been disabled.", "The page was not tested: Chrome crashed on startup."])
      assert.ok(flashObservation(fact), fact)
  })

  await check("a copied failure header cannot make a human finding disappear", async () => {
    const { openBlockers } = await import("../../src/angel-blockers.ts")
    const finding = { n: 1, text: red, weight: "must" as const, rounds: [1], open: true }
    assert.deepEqual(openBlockers({ ...base, findings: [finding] }), [finding])
  })

  await check("a failed check that passes now is no blocker to investigate again", async () => {
    const { openBlockers, recordFailedChecks } = await import("../../src/angel-blockers.ts")
    const { applyFindings } = await import("../../src/engine/findings.ts")
    const q = { ...base, round: 2, findings: [
      { n: 1, text: red, weight: "must" as const, rounds: [1], open: true },
      { n: 2, text: "Reload loses the draft", weight: "must" as const, rounds: [1], open: true },
    ] }
    const pr = base.proofs![0]!, run = pr.now!
    recordFailedChecks(q.findings, [{ ...pr, state: "bad", now: { ...run, code: 1, commit: second, requested: second } }], [red], 1)
    assert.deepEqual(openBlockers(q).map(f => f.n), [2])
    const reopened = applyFindings(q.findings, [{ text: red, weight: "must", was: 1 }], 2, new Set(), false)
    assert.equal(openBlockers({ ...q, findings: reopened.findings }).length, 2)
    for (const change of [
      { commit: second }, { provedCommit: second }, { tested: undefined },
      { tested: { ...q.tested!, with: [5] } }, { proofs: [pr, pr] },
      { proofs: [pr, { ...pr, id: "P2", state: "bad" as const }] },
      ...[{ code: 1 }, { commit: second }, { requested: second }, { tree: second }, { error: "lost" },
        { key: "" }, { late: true }, { comparisonMain: second }].map(next => ({ proofs: [{ ...pr, now: { ...run, ...next } }] })),
      ...[{ id: "P2" }, { repo: "other" }, { what: { run: command, repo: "other" } }, { what: { run: command, exit: 1 } },
        { what: { run: command, before: true } }, { what: { run: command, minutes: 1 } }].map(next => ({ proofs: [{ ...pr, ...next }] })),
    ]) assert.equal(openBlockers({ ...q, ...change }).length, 2, JSON.stringify(change))
    for (const text of [prompts.judge(p, q, { model: FLASH_ANGEL, tasks: [], files: "" }), prompts.look(p, q, { model: FLASH_ANGEL, files: "" })]) {
      assert.ok(text.includes("#2: Reload loses the draft"))
      assert.ok(!text.includes("#1:"), "The recorded pass already answers #1")
      assert.ok(/"gone"[^\n]*previous blocker|previous blocker[^\n]*"gone"/i.test(text), "The prompt never says how to close a blocker")
    }
    const stillRed = { ...q, proofs: [{ ...base.proofs![0]!, state: "bad" as const }] }
    assert.ok(prompts.judge(p, stillRed, { model: FLASH_ANGEL, tasks: [], files: "" }).includes("#1:"))
  })

  await check("a Flash Angel that hangs again counts towards the three attempts", async () => {
    state = "running"
    reply = ""
    save("quest", { ...base, slow: { judge: true, told: true }, flashFailures: { commit: first, count: 1, images: 0 }, judge: run(Date.now() - 40 * 60_000) } as Kept)
    await judging(p, get("quest", base.id) as Kept)
    const after = get("quest", base.id) as Kept
    assert.equal(after.judge, undefined, "The hung Angel was never replaced")
    assert.equal(after.flashFailures?.count, 2)
    assert.equal(after.state, "judging")
    save("quest", { ...after, slow: { judge: true, told: true }, judge: run(Date.now() - 41 * 60_000) } as Kept)
    await judging(p, get("quest", base.id) as Kept)
    const end = get("quest", base.id) as Kept
    assert.equal(end.state, "stuck")
    assert.ok(!end.passed && end.judge?.ended)
  })

  await check("a review leaves its commit and observations for the next Angel, bound to the wish", async () => {
    const { narrowReview, reviewed, reviewScope } = await import("../../src/engine/review-scope.ts")
    const wishes = prompts.wishesOf(base)
    const saw = [
      { of: 1, what: "", there: false, saw: "Reload loses the draft", proofs: [] },
      { of: 2, what: "", there: true, saw: "The Save button is 48 px high", proofs: ["P1", "P9"] },
    ]
    const kept = reviewed(base, wishes, saw)!
    assert.equal(kept.commit, first)
    const unverified: Kept = { ...base, round: 2, commit: second, provedCommit: second, reviewed: kept, tested: { ...base.tested!, commit: second } }
    assert.ok(!reviewScope(unverified, wishes)!.includes("[P1]"), "The same ID on the wrong revision was treated as current proof")
    const fresh = { ...base.proofs![0]!, now: { ...base.proofs![0]!.now!, commit: second, requested: second } }
    const next: Kept = { ...unverified, proofs: [fresh] }
    const reused = { ...next, proofs: [{ ...fresh, what: { run: "bun deploy/tests/other.ts" } }] }
    assert.ok(!reviewScope(reused, wishes)!.includes("[P1]"), "P1 changed meaning")
    assert.ok(!reviewScope({ ...next, proofs: [fresh, fresh] }, wishes)!.includes("[P1]"))
    const partial = { ...next, reviewed: { ...kept, seen: kept.seen.map(s => ({ ...s, proofs: ["P1", "P2"], checks: [...(s.checks ?? []), "missing"] })) } }
    assert.ok(!reviewScope(partial, wishes)!.includes("The Save button is 48 px high"), "A missing previously verified check was waived")
    const swapped = { ...next, reviewed: { ...kept, seen: kept.seen.map(s => ({ ...s, checks: ["changed"] })) } }
    assert.ok(!reviewScope(swapped, wishes)!.includes("The Save button is 48 px high"))
    const text = reviewScope(next, wishes)!
    assert.ok(text.includes(`git diff ${first}..${second}`), text)
    assert.ok(text.includes("Wish 2: The Save button is 48 px high [P1]") && !text.includes("P9"), text)
    assert.ok(text.includes("Check in full: wish 1."), text)
    assert.ok(!text.includes("Reload loses the draft"), "A miss is a blocker and never reusable evidence")
    const changed = { ...next, words: ["Show a round Save button."] }
    assert.ok(reviewScope(changed, prompts.wishesOf(changed))!.includes("Check in full: wishes 1, 2."), "A changed wish needs a new look")
    assert.equal(reviewScope(base, wishes), undefined)
    assert.equal(reviewScope({ ...next, reviewed: { ...kept, commit: "HEAD; rm" } }, wishes), undefined)
    const blocked: Kept = { ...next, findings: [{ n: 1, text: "Reload loses the draft", weight: "must", rounds: [1], open: true, wishes: [1] }] }
    assert.ok(narrowReview(blocked, wishes), "Only the repair is left")
    assert.ok(!narrowReview(next, wishes), "Wish 1 was neither seen nor named as a blocker")
    assert.ok(!narrowReview(blocked, prompts.wishesOf({ ...blocked, words: ["Show a round Save button."] })))
    assert.ok(!narrowReview(blocked, wishes, true) && !narrowReview({ ...blocked, commit: first }, wishes))
    assert.ok(prompts.judge(p, blocked, { model: FLASH_ANGEL, tasks: [], files: "", scope: text, quick: true }).includes("within 3 minutes"))
    for (const model of [FLASH_ANGEL, "codex/gpt-6.3-astra"]) {
      assert.ok(prompts.judge(p, next, { model, tasks: [], files: "", scope: text }).includes(text))
      assert.ok(prompts.look(p, next, { model, files: "", scope: text }).includes(text))
    }
  })
} finally { rmSync(home, { recursive: true, force: true }) }
if (failed) { console.log(`Failed: ${failed}`); process.exit(1) }
console.log("Later Angels reuse verified observations, answer for each blocker and stop after three attempts.")
process.exit(0)
