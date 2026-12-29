/** A review reuses only verified evidence that applies to its version, keeps earlier verified areas and observations when a later review ends early, and ignores observations a Seraph was not assigned. */
import assert from "node:assert/strict"
import { mock } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { Check, Review } from "../../src/seraphim.ts"
import { BALANCED, FLASH_ANGEL } from "../../src/model-sets.ts"
import type { Proof } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-angel-reuse-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

let failed = 0
async function check(what: string, run: () => unknown) {
  try { await run(); console.log(`ok ${what}`) }
  catch (e) { failed++; console.log(`FAIL ${what}: ${(e instanceof Error ? e.message : String(e)).split("\n")[0]}`) }
}
try {
  await import("../../src/quests.ts")
  const { get, save } = await import("../../src/store.ts")
  const git = await import("../../src/git.ts")
  const { reviewed, reviewScope, narrowReview } = await import("../../src/engine/review-scope.ts")
  const { openReview, seenIn, reviewKey } = await import("../../src/engine/seraphim.ts")
  const { readCheck } = await import("../../src/engine/seraph-plan.ts")
  const { addLate } = await import("../../src/engine/review-back.ts")
  const { tasksOf } = await import("../../src/engine/kept.ts")
  const { wishesOf } = await import("../../src/prompts.ts")

  const first = "a".repeat(40), second = "b".repeat(40), tree = "c".repeat(40)
  const p = save("project", {
    id: "demo", name: "Demo", url: "https://example.invalid/demo", branch: "main", push: "ask", rule: "any",
    servers: [], models: { ...BALANCED, judge: FLASH_ANGEL },
  })
  const command = "bun deploy/tests/save.ts"
  const proof = (commit: string, over: Partial<Proof["now"]> = {}): Proof => ({
    id: "P1", what: { run: command }, state: "ok",
    now: { code: 0, ms: 10, at: 1, key: "fresh", server: "delta", last: "Save worked", commit, requested: commit, tree, ...over },
  })
  const base = (over: Partial<Kept> = {}): Kept => ({
    id: "quest", n: 7, project: p.id, at: 1, title: "Save", goal: "Save keeps the draft.", words: ["Show a Save button."],
    state: "judging", round: 1, commit: first, provedCommit: first,
    tested: { commit: first, tree, with: [7] },
    proofs: [proof(first)],
    ...over,
  })
  const wishes = (q: Kept) => wishesOf(q)
  const oldSeen = (seen: { of: number; saw: string; proofs?: string[] }[]) =>
    reviewed({ ...base(), commit: first }, wishes(base()), seen.map(x => ({ of: x.of, what: "", there: true, saw: x.saw, proofs: x.proofs ?? [] })))!

  let mode: "same" | "ancestor" | "other" | "fail" = "same"
  const full = "30\t0\tsrc/store.ts\0" + "30\t0\tsrc/auth/login.ts\0"
  mock.module("../../src/git.ts", () => ({
    ...git,
    git: async (_p: unknown, _script: string, env: Record<string, string>) => {
      if ("REF" in env) return { ok: true, ready: true, out: "@file src/a/index.ts\n@file src/b/other.ts\n", err: "" }
      if (mode === "fail") return { ok: false, ready: true, out: "", err: "offline" }
      assert.equal(env.COMMIT, first)
      if (mode === "same") return { ok: true, ready: true, out: `@full\0${full}@same\0@end`, err: "" }
      if (mode === "ancestor") return { ok: true, ready: true, out: `@full\0${full}@since\0${full}@end`, err: "" }
      return { ok: true, ready: true, out: `@full\0${full}@end`, err: "" }
    },
  }))

  await check("same-commit review reuses verified wishes and finished areas instead of replanning them", async () => {
    const wishesAll = [{ of: 1, saw: "Desktop shows the Save button.", proofs: ["P1"] }, { of: 2, saw: "The button saves the draft.", proofs: ["P1"] }]
    const q = save("quest", base({
      reviewed: { ...oldSeen(wishesAll), areas: ["data", "access"] },
    })) as Kept
    mode = "same"
    await openReview(p, q)
    const after = get("quest", q.id) as Kept
    const r = after.review!
    assert.equal(r.reuse, true, "same commit is applicable")
    assert.equal(r.checks.length, 0, `replanned checks for already observed wishes and finished areas: ${r.checks.map(c => c.what).join("; ")}`)
    assert.ok(after.reviewed, "verified observations remain stored for later rounds")
  })

  await check("a rewritten branch does not reuse older observations and clears the stale record", async () => {
    const old = { ...oldSeen([{ of: 1, saw: "Desktop shows the Save button.", proofs: ["P1"] }]), areas: ["data"] }
    const q = save("quest", base({ reviewed: old })) as Kept
    mode = "other"
    await openReview(p, q)
    const after = get("quest", q.id) as Kept
    assert.equal(after.review?.reuse, false, "a non-ancestor is not applicable")
    assert.equal(after.reviewed, undefined, "stale observation record is cleared")
    assert.ok(after.review!.checks.some(c => c.kind === "risk" && c.areas.includes("data")), "data is checked again")
    assert.ok(after.review!.checks.length > 0)
    assert.equal(reviewScope(after, wishes(after)), undefined)
    assert.equal(narrowReview(after, wishes(after)), false)
  })

  await check("a temporary measurement failure keeps saved observations for a later attempt", async () => {
    const old = { ...oldSeen([{ of: 1, saw: "Desktop shows the Save button.", proofs: ["P1"] }]), areas: ["data"] }
    const q = save("quest", base({ reviewed: old })) as Kept
    mode = "fail"
    await openReview(p, q)
    const after = get("quest", q.id) as Kept
    assert.equal(after.review?.reuse, false)
    assert.deepEqual(after.reviewed, old, "the older record is kept when Git could not be measured")
  })

  const c = (over: Partial<Check> = {}): Check => ({
    id: "S1", kind: "risk", what: "saved data", wishes: [], areas: ["data"], files: ["src/store.ts"],
    weight: 50, state: "done", tries: 0, ...over,
  })
  const answer = (over: object = {}) => readCheck({
    passed: true, evidence: [], asked: [], findings: [], tried: [{ did: "save twice", saw: "one row, as before" }], ...over,
  })!

  await check("an early blocker keeps earlier verified observations and areas on the repaired commit", () => {
    const prior = { ...oldSeen([{ of: 1, saw: "Desktop shows the Save button.", proofs: ["P1"] }]), areas: ["data"] }
    const q = base({ round: 2, commit: second, provedCommit: second, tested: { commit: second, tree, with: [7] }, proofs: [proof(second)], reviewed: prior })
    const run = { server: "x", thread: "t", model: FLASH_ANGEL, link: "", started: 1, ended: 2 }
    const checkWish: Check = c({
      id: "S1", kind: "wish", what: "wishes 2", wishes: [2], areas: [], files: ["src/a.ts"],
      answer: answer({ asked: [{ of: 2, there: true, saw: "The Save button is 48 px high." }] }), run,
    })
    const checkPage: Check = c({ id: "S2", what: "page", areas: ["page"], files: ["src/web/card.tsx"], answer: answer(), run })
    const r: Review = { key: "k2", commit: second, round: 2, mine: [1], reuse: true, first: 100, started: 1, files: 2, lines: 20, checks: [checkWish, checkPage] }
    const seen = seenIn(q, r)!
    assert.equal(seen.commit, second)
    assert.ok(seen.seen.some(s => s.wish.includes("") && s.saw === "Desktop shows the Save button."), "prior verified proof observation was lost")
    assert.equal(seen.seen.filter(s => s.saw === "Desktop shows the Save button.").length, 1)
    assert.ok(seen.seen.some(s => s.saw === "The Save button is 48 px high."))
    assert.deepEqual(seen.areas, ["data", "page"], "prior finished area was lost")
  })

  await check("proof-less observations and unverified proofs do not travel to a newer commit", () => {
    const noProof = { ...oldSeen([{ of: 1, saw: "Desktop shows the Save button." }]), areas: ["data"] }
    const q = base({ round: 2, commit: second, provedCommit: second, tested: { commit: second, tree, with: [7] }, proofs: [proof(second)], reviewed: noProof })
    const r: Review = { key: "k2", commit: second, round: 2, mine: [1], reuse: true, first: 100, started: 1, files: 0, lines: 0, checks: [] }
    const seen = seenIn(q, r)!
    assert.deepEqual(seen.seen, [], "a proof-less observation from an older commit was carried")
    assert.deepEqual(seen.areas, ["data"], "finished area still applies while Git confirmed ancestry")

    const changedProof = base({ round: 2, commit: second, provedCommit: second, tested: { commit: second, tree, with: [7] }, proofs: [proof(second, { code: 1 })], reviewed: oldSeen([{ of: 1, saw: "Desktop shows the Save button.", proofs: ["P1"] }]) })
    const seenBad = seenIn(changedProof, r)!
    assert.deepEqual(seenBad.seen, [], "a proof that no longer passes was reused")

    const nonApplicable = seenIn({ ...q, reviewed: { ...oldSeen([{ of: 1, saw: "Desktop shows the Save button.", proofs: ["P1"] }]), areas: ["data"] } }, { ...r, reuse: false })!
    assert.deepEqual(nonApplicable.seen, [], "non-applicable review carried observations")
    assert.deepEqual(nonApplicable.areas, [], "non-applicable review carried areas")

    const sameCommit = seenIn(base({ reviewed: { ...oldSeen([{ of: 1, saw: "Desktop shows the Save button." }]), areas: ["data"] } }), { ...r, commit: first, key: reviewKey(p, base())! })!
    assert.equal(sameCommit.seen[0]?.saw, "Desktop shows the Save button.", "same-commit observation was dropped")
  })

  await check("late findings use the current changed files to resolve their repair scope", async () => {
    const q = save("quest", base({ id: "late", state: "working", round: 2, findings: undefined })) as Kept
    const ok = await addLate(p, q, [
      { text: "index.ts: missing export", weight: "must", was: 0 },
      { text: "other.ts: wrong import", weight: "must", was: 0 },
    ], 2, () => ({}), () => get("quest", q.id) as Kept | undefined)
    assert.equal(ok, true)
    const repairs = tasksOf(get("quest", q.id) as Kept).filter(t => t.role === "repair")
    assert.deepEqual(repairs.map(t => t.files), [["src/a/index.ts"], ["src/b/other.ts"]], "late findings kept unresolved basenames instead of the changed file scope")
  })

  await check("Seraphim and lead answers only supply observations for the wishes they were assigned", () => {
    const run = { server: "x", thread: "t", model: FLASH_ANGEL, link: "", started: 1, ended: 2 }
    const checkWish: Check = c({
      id: "S1", kind: "wish", what: "wishes 2", wishes: [2], areas: [], files: ["src/a.ts"],
      answer: answer({ asked: [
        { of: 1, there: true, saw: "An out-of-scope wish observation." },
        { of: 2, there: true, saw: "The Save button is 48 px high." },
      ] }), run,
    })
    const r: Review = {
      key: "k3", commit: first, round: 1, mine: [1], reuse: false, first: 100, started: 1, files: 1, lines: 10,
      checks: [checkWish], part: { ...answer({ asked: [
        { of: 1, there: true, saw: "Desktop shows the Save button." },
        { of: 2, there: true, saw: "A lead observation outside its own wish." },
      ] }), thread: "lead", started: 1 },
    }
    const q = base({ proofs: [], tested: { commit: first, tree, with: [7] } })
    const seen = seenIn(q, r)!
    assert.deepEqual(seen.seen.map(s => s.saw).sort(), ["Desktop shows the Save button.", "The Save button is 48 px high."])
  })
} finally { rmSync(home, { recursive: true, force: true }) }
if (failed) { console.log(`Failed: ${failed}`); process.exit(1) }
console.log("Angel reviews reuse only applicable verified evidence, keep finished areas across early blockers, and scope Seraph answers.")
