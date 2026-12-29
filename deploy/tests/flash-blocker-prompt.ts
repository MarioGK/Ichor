/** Flash Angel prompts and retries name the exact unanswered blocker IDs without weakening checks. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Kept } from "../../src/engine/kept.ts"
import { BALANCED, FLASH_ANGEL } from "../../src/model-sets.ts"
import type { Finding } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-flash-blocker-")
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
  const prompts = await import("../../src/prompts.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { pauseTiming } = await import("../../src/engine/threads.ts")
  const { attendLook } = await import("../../src/engine/turn.ts")
  const { judging } = await import("../../src/engine/judging.ts")
  const { flashAnswered, unansweredBlockers } = await import("../../src/engine/flash-verdict.ts")
  const angelReview = await import("../../src/angel-review.ts")
  const flashVerdict = await import("../../src/engine/flash-verdict.ts")

  const commit = "a".repeat(40), now = Date.now()
  const p = save("project", { id: "bryta", name: "Bryta", url: "https://example.invalid/bryta", branch: "main", push: "ask",
    rule: "any", servers: [], models: { ...BALANCED, judge: FLASH_ANGEL } })
  save("server", { id: "beta-gods", on: true, only: "gods", ssh: "beta-gods",
    load: { at: now, online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100 } })

  const open: Finding[] = [
    { n: 3, text: "src/pos/edit-price.ts: editing price returns 401", weight: "must", rounds: [1], open: true, wishes: [1] },
    { n: 5, text: "tests/Bryta.Journey/JourneyMode.cs: scan fails while cents-entry is on", weight: "must", rounds: [1], open: true },
  ]
  const base: Kept = {
    id: "q106", n: 106, project: p.id, at: 1, title: "POS conditional transfer",
    goal: "Edit price and scan items cleanly.", words: ["Keep cents-entry safe."],
    state: "judging", round: 2, commit, provedCommit: commit, starts: 1,
    findings: open,
    proofs: [{ id: "P1", what: { run: "bun deploy/tests/pos.ts" }, state: "ok",
      now: { code: 0, ms: 10, at: 1, key: "fresh", server: "delta", last: "ok", commit, requested: commit, tree: "c".repeat(40) } }],
  }

  await check("initial full and small Flash prompts include exact blocker checklist and keep gone empty in shape", () => {
    for (const text of [
      prompts.judge(p, base, { model: FLASH_ANGEL, tasks: [], files: "src/pos/edit-price.ts" }),
      prompts.look(p, { ...base, small: true }, { model: FLASH_ANGEL, files: "src/pos/edit-price.ts" }),
    ]) {
      assert.match(text, /Answer each \(#3, #5\): put integer ID in "gone" only if observed repaired/)
      assert.ok(text.includes('#3: src/pos/edit-price.ts: editing price returns 401'))
      assert.ok(text.includes('#5: tests/Bryta.Journey/JourneyMode.cs: scan fails while cents-entry is on'))
      const shape = JSON.parse(text.trim().split("\n").at(-1)!)
      assert.deepEqual(shape.gone, [], "JSON shape must never pre-fill blocker IDs in gone")
    }
  })

  await check("flashFinishPrompt lists open blocker IDs only when present", () => {
    assert.equal(typeof angelReview.flashFinishPrompt, "function", "flashFinishPrompt must exist")
    assert.equal(angelReview.flashFinishPrompt([]), angelReview.FLASH_REVIEW_NOW)
    const nudged = angelReview.flashFinishPrompt(open)
    assert.ok(nudged.startsWith(angelReview.FLASH_REVIEW_NOW))
    assert.match(nudged, /Answer each \(#3, #5\): put integer ID in "gone" only if observed repaired/)
  })

  await check("flashRetryPrompt names only unanswered blockers and keeps validation strict", () => {
    assert.equal(typeof flashVerdict.flashRetryPrompt, "function", "flashRetryPrompt must exist")
    const partialPass = { passed: true, evidence: ["src/pos/edit-price.ts returns 200"], gone: [3] }
    assert.equal(flashAnswered(partialPass, false, open), false)
    assert.deepEqual(unansweredBlockers(partialPass, open).map(f => f.n), [5])
    const retryPartial = flashVerdict.flashRetryPrompt(partialPass, open, false)
    assert.ok(retryPartial.startsWith(angelReview.FLASH_CORRECTION))
    assert.match(retryPartial, /Unanswered previous blockers \(#5\)/)
    assert.ok(retryPartial.includes("JourneyMode.cs"))
    assert.ok(!retryPartial.includes("Unanswered previous blockers (#3"))
    assert.ok(!retryPartial.includes("#3:"))

    const wishAnswered = { passed: true, evidence: ["src/pos/edit-price.ts returns 200"], asked: [{ of: 1, there: true, saw: "src/pos/edit-price.ts returns 200 on edit" }] }
    const retryWish = flashVerdict.flashRetryPrompt(wishAnswered, open, false)
    assert.match(retryWish, /Unanswered previous blockers \(#5\)/)
    assert.ok(!retryWish.includes("#3:"))

    const stringGone = { passed: true, evidence: ["src/pos/edit-price.ts returns 200"], gone: ["3", "5"] }
    assert.deepEqual(unansweredBlockers(stringGone, open).map(f => f.n), [3, 5])
    const retryStr = flashVerdict.flashRetryPrompt(stringGone, open, false)
    assert.match(retryStr, /Unanswered previous blockers \(#3, #5\)/)
    assert.match(retryStr, /integer ID in "gone"/)

    const noObs = { passed: true, evidence: ["/tmp/shot.png"], gone: [] }
    const retryBoth = flashVerdict.flashRetryPrompt(noObs, open, false)
    assert.match(retryBoth, /Unanswered previous blockers \(#3, #5\)/)
    assert.match(retryBoth, /concrete observation/)

    const longOpen: Finding[] = [{ n: 9, text: `src/big.ts: ${"x".repeat(400)}`, weight: "must", rounds: [1], open: true }]
    const retryLong = flashVerdict.flashRetryPrompt({ passed: true, evidence: ["src/big.ts returns 200"] }, longOpen, false)
    assert.match(retryLong, /#9: src\/big\.ts: x+…\./)
    assert.ok(retryLong.length < angelReview.FLASH_CORRECTION.length + 380, "retry preview must stay compact")

    const retryUnparsed = flashVerdict.flashRetryPrompt(undefined, open, false)
    assert.match(retryUnparsed, /No valid JSON verdict/)
    assert.match(retryUnparsed, /#3, #5/)
  })

  await check("attendLook sends a specific follow-up naming only unanswered blockers", async () => {
    const run = { server: "beta-gods", thread: "t-follow", model: FLASH_ANGEL, link: "x", started: Date.now() - 10_000, branch: "ichor/q106-judge-flash-1" }
    save("quest", { ...base, judge: run } as Kept)
    pauseTiming.lookMs = 0
    pauseTiming.ms = 0
    const sent: string[] = []
    byAgent.run = async (_s, script, _env, stdin) => {
      if (script.includes("thread show")) return { ok: true, err: "", out: JSON.stringify({
        thread: { link: "x", state: "completed", status: "completed", latestRunId: "r1", runCount: 1 },
        messages: [{ role: "assistant", text: JSON.stringify({ passed: true, evidence: ["src/pos/edit-price.ts returns 200"], gone: [3] }) }],
      }) }
      sent.push(stdin ?? script)
      return { ok: true, err: "", out: JSON.stringify({ ok: true, threadId: run.thread, runId: "r2", delivery: "started" }) }
    }
    const seen = await attendLook(run, { who: "judge", questId: base.id })
    assert.equal(seen.state, "busy")
    assert.equal(sent.length, 1, "expected one follow-up message")
    assert.match(sent[0]!, /Unanswered previous blockers \(#5\)/)
    assert.ok(!sent[0]!.includes("#3:"))
  })

  await check("non-final Seraph lead part does not demand earlier blockers in attendLook follow-up", async () => {
    const { reviewKey } = await import("../../src/engine/seraphim.ts")
    const leadRun = { server: "beta-gods", thread: "t-lead", model: FLASH_ANGEL, link: "x", started: Date.now() - 10_000, branch: "ichor/q106-judge-flash-1" }
    save("quest", {
      ...base,
      judge: leadRun,
      review: { key: reviewKey(p, base)!, commit, round: 2, mine: [2], first: 1, started: leadRun.started, files: 1, lines: 2, checks: [{ id: "S1", what: "wish 1", kind: "wish", wishes: [1], areas: [], files: ["src/label.ts"], weight: 1, state: "busy", tries: 0 }] },
    } as Kept)
    pauseTiming.lookMs = 0
    pauseTiming.ms = 0
    const sent: string[] = []
    byAgent.run = async (_s, script, _env, stdin) => {
      if (script.includes("thread show")) return { ok: true, err: "", out: JSON.stringify({
        thread: { link: "x", state: "completed", status: "completed", latestRunId: "r1", runCount: 1 },
        messages: [{ role: "assistant", text: JSON.stringify({ passed: true, evidence: [] }) }],
      }) }
      sent.push(stdin ?? script)
      return { ok: true, err: "", out: JSON.stringify({ ok: true, threadId: leadRun.thread, runId: "r2", delivery: "started" }) }
    }
    const seen = await attendLook(leadRun, { who: "judge", questId: base.id })
    assert.equal(seen.state, "busy")
    assert.equal(sent.length, 1, "expected one follow-up message")
    assert.match(sent[0]!, /concrete observation/)
    assert.ok(!sent[0]!.includes("Unanswered previous blockers"))
  })

  await check("judging rejects a silent pass and names exact unanswered blocker IDs in failure reason", async () => {
    const run = { server: "beta-gods", thread: "t-judge", model: FLASH_ANGEL, link: "x", started: Date.now() - 10_000, branch: "ichor/q106-judge-flash-1", asked: { state: "sent" as const, count: 1, since: Date.now() - 10_000 } }
    save("quest", { ...base, judge: run } as Kept)
    pauseTiming.lookMs = 0
    pauseTiming.ms = 0
    byAgent.run = async (_s, script) => {
      if (script.includes("thread show")) return { ok: true, err: "", out: JSON.stringify({
        thread: { link: "x", state: "completed", status: "completed", latestRunId: "r2", runCount: 2 },
        messages: [{ role: "assistant", text: JSON.stringify({ passed: true, evidence: ["src/pos/edit-price.ts returns 200"], gone: [3] }) }],
      }) }
      return { ok: true, err: "", out: "" }
    }
    await judging(p, get("quest", base.id) as Kept)
    const after = get("quest", base.id) as Kept
    assert.equal(after.passed, undefined, "silent pass must not pass the quest")
    assert.equal(after.judge, undefined, "first unusable Flash verdict must retry")
    assert.match(after.why ?? "", /earlier blockers #5 are repaired/)
  })
} finally { rmSync(home, { recursive: true, force: true }) }
if (failed) { console.log(`Failed: ${failed}`); process.exit(1) }
console.log("Flash blocker prompts and retries are compact, exact and strict.")
process.exit(0)
