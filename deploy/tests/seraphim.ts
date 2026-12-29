/** What Seraphim check, what makes a verdict whole, and what may never change a quest. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Kept } from "../../src/engine/kept.ts"
import type { Check, Review } from "../../src/seraphim.ts"
import { BALANCED, FLASH_ANGEL } from "../../src/model-sets.ts"

const home = mkdtempSync("/tmp/ichor-seraphim-")
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
let failed = 0
async function check(what: string, run: () => unknown) {
  try { await run(); console.log(`ok ${what}`) } catch (e) { failed++; console.log(`FAIL ${what}: ${(e instanceof Error ? e.message : String(e)).split("\n")[0]}`) }
}
try {
  const { get, save } = await import("../../src/store.ts")
  await import("../../src/quests.ts")
  const { areaOf, readNumstat, risks } = await import("../../src/review-risk.ts")
  const { answersCheck, checkEvidence, leadText, openInVerdict, verdictNeedsCorrection, plan, readCheck, seraphText, verdictText, CHECKS_MOST } = await import("../../src/engine/seraph-plan.ts")
  const { blockerWaits, lateBlocker, leadStep, liveReview, reviewCounts, reviewKey, seenIn, stepReview, stopReview } = await import("../../src/engine/seraphim.ts")
  const { angelPlace } = await import("../../src/engine/angel-place.ts")
  const { running, reserve } = await import("../../src/servers.ts")
  const { forOwner, forOwnerApi } = await import("../../src/owner-view.ts")
  const { publicQuest } = await import("../../src/member.ts")
  const { reviewed } = await import("../../src/engine/review-scope.ts")
  const { wishesOf } = await import("../../src/prompts.ts")
  const wishes = (n: number) => Array.from({ length: n }, (_, i) => ({ n: i + 1, text: `Wish number ${i + 1}` }))
  const none = new Set<number>()
  const f = (path: string, lines: number) => ({ path, lines })

  await check("one harmless wish stays with one Angel, one risky wish does not", () => {
    assert.deepEqual(plan({ wishes: wishes(1), known: none, changed: [f("README.md", 900), f("src/label.ts", 3)] }).checks, [])
    const p = plan({ wishes: wishes(1), known: none, changed: [f("src/auth/login.ts", 20), f("db/migrations/7.sql", 30), f("src/web/card.tsx", 60), f("src/engine/queue.ts", 40), f("deploy/tests/login.ts", 50)] })
    assert.deepEqual(p.checks.map(c => c.areas[0]), ["data", "faults", "access", "page", "tests"], "The heaviest risk comes first")
    assert.deepEqual(p.mine, [1])
    assert.ok(p.checks.every(c => c.state === "waiting" && c.files.length))
    const few = plan({ wishes: wishes(1), known: none, changed: [f("src/auth/login.ts", 2)] })
    assert.ok(!few.checks.length && few.notes[0]!.includes("src/auth/login.ts"), "What gets no check of its own is named to the Angel")
  })

  await check("no wish and no risk is lost when there are too many", () => {
    const changed = [f("src/auth/a.ts", 90), f("src/store.ts", 90), f("src/billing/a.ts", 90), f("src/engine/a.ts", 90), f("Dockerfile", 90), f("a.tsx", 90), f("tests/a.ts", 90), f("src/x.ts", 90)]
    for (const most of [1, 2, 4, CHECKS_MOST]) for (const n of [1, 3, 12]) {
      const p = plan({ wishes: wishes(n), known: none, changed, most })
      assert.ok(p.checks.length <= most)
      assert.deepEqual([...p.mine, ...p.checks.flatMap(c => c.wishes)].sort((a, b) => a - b), wishes(n).map(w => w.n), `${n} wishes, ${most} checks`)
      assert.equal(new Set(p.checks.flatMap(c => c.areas)).size, 8, `${n} wishes, ${most} checks: a risk was dropped`)
      assert.equal(new Set(p.checks.map(c => c.id)).size, p.checks.length)
    }
    assert.equal(plan({ wishes: wishes(5), known: none, changed, most: 0 }).mine.length, 5)
    const same = [{ n: 1, text: "Save the draft." }, { n: 2, text: "save  the draft." }]
    assert.deepEqual(plan({ wishes: same, known: none, changed: [] }).checks, [], "The same sentence was given out twice")
    const repos = plan({ wishes: wishes(2), known: none, changed: [], repos: ["web", "api", "worker"] })
    assert.deepEqual(repos.checks.filter(c => c.kind === "repo").map(c => c.repo).sort(), ["api", "worker"])
    assert.deepEqual(repos.mine, [1, 2])
  })

  await check("the measure reads git as it is and trusts no file name", () => {
    assert.deepEqual(readNumstat("3\t4\tsrc/a b.ts\0-\t-\tlogo.png\0"), [f("src/a b.ts", 7), f("logo.png", 20)])
    assert.deepEqual(readNumstat("rubbish\0\0x\ty\tz\0"), [])
    assert.equal(areaOf("deploy/tests/auth.ts"), "tests")
    assert.equal(areaOf("src/engine/session.ts"), "access", "The most dangerous area counts")
    assert.equal(areaOf("docs/auth.md"), undefined)
    assert.equal(areaOf("bun.lock"), "release")
    assert.ok(risks([f("src/store.ts", 100_000)]).worth[0]!.weight <= 2_000, "One huge file pushed all others aside")
  })

  await check("guides are distinct from app routes and deployment scripts carry release risk", () => {
    for (const path of ["app/docs/page.tsx", "pages/docs/[slug].tsx", "src/web/docs/Guide.tsx"]) assert.equal(areaOf(path), "page", path)
    assert.equal(areaOf("docs/a.html"), undefined)
    for (const path of ["deploy/ship.ts", "deploy/starts.ts", "deploy/ichor.ts", "scripts/starts.sh"]) {
      assert.equal(areaOf(path), "release", path)
      assert.equal(risks([f(path, 10)]).worth[0]?.area, "release")
    }
    for (const path of ["deploy/tests/ship.ts", "deploy/tests/starts.ts", "scripts/starts.test.ts", "deploy/trials/starts.ts"]) assert.equal(areaOf(path), "tests", path)
  })

  const c = (over: Partial<Check> = {}): Check => ({ id: "S1", kind: "risk", what: "saved data", wishes: [], areas: ["data"], files: ["src/store.ts"], weight: 50, state: "waiting", tries: 0, ...over })
  const answer = (over: object = {}) => readCheck({ passed: true, evidence: [], asked: [], findings: [], tried: [{ did: "bun save.ts twice", saw: "one row, as before" }], ...over })!
  await check("a pass needs a real attempt and every wish", () => {
    assert.ok(answersCheck(c(), answer()))
    for (const tried of [[], [{ did: "read it", saw: "" }], [{ did: "looked", saw: "Could not verify the page" }], [{ did: "looked", saw: "/tmp/a.png" }]]) assert.ok(!answersCheck(c(), answer({ tried })), JSON.stringify(tried))
    const w = c({ wishes: [2, 3], areas: [] }), row = (of: number, saw = "The button is 48 px high") => ({ of, there: true, saw })
    assert.ok(answersCheck(w, answer({ asked: [row(2), row(3)] })))
    assert.ok(!answersCheck(w, answer({ asked: [row(2)] })) && !answersCheck(w, answer({ asked: [row(2), row(2), row(3)] })) && !answersCheck(w, answer({ asked: [row(2), row(3, "passed")] })))
    assert.ok(!answersCheck(w, answer({ asked: [row(2), row(3, "The page was not tested.")] })))
    assert.equal(readCheck({ passed: "true" }), undefined)
    assert.equal(readCheck({ passed: true, evidence: [], asked: [{ saw: "x".repeat(70_000) }] }), undefined)
    assert.deepEqual(answer({ unsure: ["none", "", "Safari was not there"] }).unsure, ["Safari was not there"])
  })

  const commit = "a".repeat(40), other = "b".repeat(40)
  const review = (checks: Check[], over: Partial<Review> = {}): Review => ({ key: "k", commit, round: 1, mine: [1], first: 100, started: 1, files: 1, lines: 1, checks, ...over })
  await check("the verdict must name the version and answer for every wish and check", () => {
    const run = { server: "x", thread: "t", model: FLASH_ANGEL, link: "", started: 1 }
    const r = review([c({ state: "done", answer: answer(), run }), c({ id: "S2", state: "lost", what: "the page", why: "The Seraph is gone." }), c({ id: "S3", state: "done", answer: answer({ unsure: ["Is the old row kept?"] }), run })])
    const ws = wishes(2), asked = [{ of: 1, there: true, saw: "Save keeps the text" }, { of: 2, there: true, saw: "The button is there at 390 px" }]
    const checks = [{ id: "S1", holds: true, saw: "" }, { id: "S2", holds: true, saw: "390 px has no overflow" }, { id: "S3", holds: true, saw: "The old row is read back" }]
    const whole = { passed: true, commit, asked, checks }
    assert.equal(openInVerdict(whole, r, ws), undefined)
    const bad: Record<string, object> = {
      "a plausible prefix": { commit: commit.slice(0, 7) }, "a long prefix": { commit: commit.slice(0, -1) },
      "no observation": { asked: [asked[0], { of: 2, there: true, saw: "The page was not tested." }] },
      "explicitly missing": { asked: [asked[0], { of: 2, there: false, saw: "Missing on mobile" }] },
      "another commit": { commit: other }, "no commit": { commit: "" }, "a short guess": { commit: "aaa" }, "a wish left out": { asked: asked.slice(1) }, "a wish twice": { asked: [...asked, asked[0]] },
      "a wish unseen": { asked: [asked[0], { of: 2, there: true, saw: "not verified" }] }, "a check left out": { checks: checks.slice(1) }, "a check it does not trust": { checks: [{ ...checks[0], holds: false }, ...checks.slice(1)] },
      "a lost check waved through": { checks: [checks[0], { id: "S2", holds: true, saw: "" }, checks[2]] }, "an unsure check waved through": { checks: [checks[0], checks[1], { id: "S3", holds: true, saw: "ok" }] },
      "no checks at all": { checks: undefined }, "checks of another review": { checks: checks.map(x => ({ ...x, id: "X" + x.id })) },
    }
    for (const [why, over] of Object.entries(bad)) assert.ok(openInVerdict({ ...whole, ...over }, r, ws), `${why} passed`)
    for (const answer of [undefined, { ...r.checks[0]!.answer!, passed: false }]) {
      const incomplete = review([{ ...r.checks[0]!, answer }, ...r.checks.slice(1)])
      assert.ok(openInVerdict(whole, incomplete, ws), "A failed check needs a fresh observation from the Angel")
    }
    assert.equal(openInVerdict({ passed: false }, r, ws), undefined, "A blocker needs no complete list")
    assert.equal(verdictNeedsCorrection({ ...whole, ...bad["explicitly missing"] }, r, ws), undefined, "The observed fault must go to repair")
    assert.ok(verdictNeedsCorrection({ ...whole, ...bad["no observation"] }, r, ws), "A gap in evidence needs a correction")
    assert.equal(openInVerdict({ ...whole, asked: [asked[0], { of: 2, there: false, live: true, saw: "The report requires a first real order" }] }, r, ws), undefined)
    const text = verdictText(r, ws)
    assert.ok(text.includes(commit) && text.includes("bun save.ts twice -> one row, as before") && text.includes("NOT CHECKED (The Seraph is gone.)") && text.includes("UNSURE, settle it yourself: Is the old row kept?"), text)
    const said = checkEvidence(r, whole)
    assert.ok(said.length === 3 && said[0]!.includes("bun save.ts twice") && said[1]!.includes("390 px has no overflow (looked at by the Angel itself)"), said.join("\n"))
    assert.ok(seraphText(c(), commit).includes("stop halfway through a write") && leadText(r, [])!.includes("S2 the page"))
  })

  const p = save("project", { id: "shop", name: "Shop", url: "https://example.invalid/shop", branch: "main", push: "ask", rule: "any", servers: [], models: { ...BALANCED, judge: FLASH_ANGEL } })
  const run = (thread: string, ended?: number, started = Date.now()) => ({ server: "gone", thread, model: FLASH_ANGEL, link: "x", started, branch: "ichor/q7-judge-flash-110", ...(ended && { ended }) })
  const base: Kept = { id: "quest", n: 7, project: p.id, at: 1, title: "Save", goal: "Save keeps the draft.", words: ["Show a button."], state: "judging", round: 1, commit, provedCommit: commit, judge: run("lead") }
  const key = reviewKey(p, base)!
  const fault = answer({ passed: false, findings: [{ stops: "must", text: "src/store.ts: reload loses the draft" }] })
  const set = (checks: Check[], more: Partial<Kept> = {}, r: Partial<Review> = {}) => save("quest", { ...base, ...more, review: review(checks, { key, ...r }) } as Kept) as Kept
  const now = () => get("quest", "quest") as Kept

  await check("Seraphim take room, one thread counts once, and nothing of them leaves the engine", () => {
    const q = set([c({ state: "done", answer: answer(), run: run("side", 5, 1) }), c({ id: "S2", state: "busy", run: run("side", undefined, 9) }), c({ id: "S3", state: "busy", run: run("next"), past: [run("gone-one", 4)] })])
    assert.deepEqual(running("gone").map(r => r.thread).sort(), ["lead", "next", "side"])
    for (const view of [forOwner("quest", q), forOwnerApi("quest", q), publicQuest(q)]) assert.ok(!/side|gone-one|"review"/.test(JSON.stringify(view)))
  })

  await check("an answer for anything else changes nothing", async () => {
    const back = { state: "working" as const, round: 2, commit: undefined, judge: undefined, reviewed: reviewed(base, wishesOf(base), [])! }
    const done = () => [c({ state: "done", run: run("side", 1), answer: fault })]
    const good = set(done())
    assert.ok(reviewCounts(p, good, good.review!) && reviewCounts(p, { ...good, ...back }, good.review!), "The review and its own repair count")
    const stale: Record<string, Partial<Kept>> = {
      "a new commit": { commit: other }, "a new round": { round: 2 }, "an added wish": { reviewTask: 4 }, "a stopped quest": { state: "stopped" }, "a stuck quest": { state: "stuck" },
      "a delivered quest": { state: "delivered" }, "a later repair": { ...back, round: 3 }, "words added in the repair": { ...back, reviewTask: 4 }, "the repair of another version": { ...back, reviewed: { ...back.reviewed, commit: other } },
    }
    for (const [why, more] of Object.entries(stale)) {
      const q = set([...done(), c({ id: "S2", state: "busy", run: run("busy") })], more)
      assert.ok(!reviewCounts(p, q, q.review!) || why === "never", why)
      await stepReview(q.id)
      assert.ok(now().review!.over && now().review!.checks.every(x => x.run!.ended) && !now().findings?.length && now().state === q.state, `${why}: it changed the quest`)
      await stepReview(q.id)
    }
    assert.ok(!reviewCounts({ ...p, archived: 1 }, good, good.review!))
  })

  await check("the verdict waits for every check and a blocker is never waited over", () => {
    const part = { ...answer(), thread: "lead", started: base.judge!.started }
    const step = (checks: Check[], r: Partial<Review> = {}) => leadStep(p, set(checks, {}, { part, started: Date.now(), ...r }))
    assert.equal(step([c({ state: "busy", run: run("a") })]), "wait")
    assert.equal(step([c({ state: "done", answer: answer(), run: run("a", 1) }), c({ id: "S2", state: "lost" })]), "ask")
    assert.equal(step([c()]), "wait", "Nobody was asked to take it yet")
    assert.equal(step([c({ launch: 1 })]), "wait", "Its Seraph may already be at work")
    assert.equal(step([c({ launch: 1 })], { started: 1 }), "ask", "It waits for ever for a start that nobody can confirm")
    assert.equal(step([c({ state: "done", answer: fault, run: run("a", 1) })]), "wait")
    assert.equal(step([c({ state: "done", answer: answer(), run: run("a", 1) })], { part: undefined }), undefined)
    assert.equal(step([c({ state: "done", answer: answer(), run: run("a", 1) })], { part: { ...part, started: 5 } }), undefined, "An earlier turn is not this part")
    assert.ok(blockerWaits(p, set([c({ state: "done", answer: fault, run: run("a", 1) })], { judge: undefined })), "A blocker was lost with its Angel")
    assert.equal(liveReview(p, set([c()], { commit: other })), undefined)
  })

  await check("the last repair does not close a blocker that came with it", async () => {
    save("task", { id: "quest-1", quest: "quest", n: 1, title: "Repair", brief: "Repair", role: "repair", after: [], state: "done", tries: 0, run: run("author", 1) } as never)
    const { working } = await import("../../src/engine/working.ts")
    const back = { state: "working" as const, round: 2, commit: undefined, judge: undefined, began: 1, reviewed: reviewed(base, wishesOf(base), [])! }
    const q = set([c({ state: "done", answer: fault, run: run("a", 1) })], back)
    assert.ok(lateBlocker(p, q))
    await working(p, q)
    assert.equal(now().state, "working")
    await working(p, set([c({ state: "done", taken: true, answer: fault, run: run("a", 1) })], back))
    assert.equal(now().state, "judging")
  })

  await check("the same words about another file are another fault", async () => {
    const { repeats } = await import("../../src/engine/review-back.ts")
    assert.ok(!repeats("src/store.ts: every line says bad", "src/web/card.tsx: every line says bad"))
    assert.ok(repeats("src/store.ts: reload loses the draft", "Reload loses the draft (store.ts)"))
    assert.ok(repeats("Reload loses the draft", "The draft is lost: reload loses the draft"))
  })

  await check("only finished, certain checks spare the next Angel a look", () => {
    const row = { of: 2, there: true, saw: "The button is there at 390 px" }
    const q = set([
      c({ state: "done", answer: answer(), run: run("a", 1) }), c({ id: "S2", areas: ["page"], state: "done", answer: answer({ unsure: ["Safari"] }), run: run("b", 1) }),
      c({ id: "S3", areas: ["access"], state: "done", answer: fault, run: run("d", 1) }), c({ id: "S4", areas: ["money"], state: "lost" }), c({ id: "S5", areas: [], wishes: [2], state: "done", answer: answer({ asked: [row] }), run: run("e", 1) }),
    ])
    const s = seenIn(q, q.review!)!
    assert.deepEqual(s.areas, ["data"])
    assert.deepEqual(s.seen.map(x => x.saw), [row.saw])
  })

  await check("an uncertain or failed lead, or a late lead check, cannot spare the next review", async () => {
    const { narrowReview, reviewScope } = await import("../../src/engine/review-scope.ts")
    const asked = [{ of: 1, there: true, saw: "Desktop shows the button." }]
    for (const over of [{ unsure: ["The phone was not tested."] }, { passed: false }]) {
      const part = { ...answer({ asked, ...over }), thread: "lead", started: base.judge!.started }
      const q = set([c({ kind: "lead", state: "done", answer: answer({ asked }), run: run("a", 1) }),
        c({ id: "S2", state: "done", answer: answer({ passed: false }), run: run("b", 1) })], {}, { part })
      const seen = seenIn(q, q.review!)!
      assert.deepEqual(seen.seen, [])
      assert.deepEqual(seen.areas, [])
      const next = { ...q, reviewed: seen, commit: other }
      assert.ok(!narrowReview(next, wishes(1)))
      assert.ok(!reviewScope(next, wishesOf(q))!.includes("Desktop shows the button."))
    }
    for (const over of [{ unsure: ["The phone was not tested."] }, { passed: false }]) {
      const q = set([], {}, { part: { ...answer({ asked, ...over }), thread: "lead", started: base.judge!.started } })
      assert.deepEqual(seenIn(q, q.review!)?.seen, [])
    }
    const q = set([c({ kind: "wish", wishes: [1], areas: [], state: "done", answer: answer({ asked: [{ ...asked[0], proof: ["P404"] }] }), run: run("a", 1) })])
    assert.deepEqual(seenIn(q, q.review!)?.seen, [], "A missing proof ID became a standalone observation")
  })

  await check("a Seraph never takes the last place", async () => {
    const load = { at: Date.now(), online: true, cores: 8, load1: 0, totalGb: 16, diskGb: 100 }
    // 3.2 GB belong to the server and 0.6 GB to each agent.
    const s = (freeGb: number) => save("server", { id: "own", on: true, ssh: "own", load: { ...load, freeGb } })
    set([], { state: "stopped", judge: undefined })
    const can = async (spare: boolean) => !/one place left|full/.test(JSON.stringify(await angelPlace(p, "quest", FLASH_ANGEL, new Set(["beta-gods"]), spare)))
    s(4.0)
    assert.ok(await can(false), "The Angel itself may take it")
    assert.ok(!await can(true), "A Seraph took the last place")
    s(4.6)
    assert.ok(await can(true))
    const free = reserve("own", "quest")
    assert.ok(!await can(true), "A place that is being taken was counted as free")
    free()
  })

  await check("stopping twice ends each once", () => {
    const q = set([c({ state: "busy", run: run("a") })])
    stopReview(q); const first = JSON.stringify(now()); stopReview(q)
    assert.equal(JSON.stringify(now()), first)
  })
} finally { rmSync(home, { recursive: true, force: true }) }
if (failed) { console.log(`Failed: ${failed}`); process.exit(1) }
console.log("Seraphim cover every wish and risk, the verdict is whole or no verdict, and stale answers change nothing.")
process.exit(0)
