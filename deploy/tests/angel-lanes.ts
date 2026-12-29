/** How one review is shared, joined again, and kept away from everything that it did not look at. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Kept } from "../../src/engine/kept.ts"
import { BALANCED, FLASH_ANGEL } from "../../src/model-sets.ts"

const home = mkdtempSync("/tmp/ichor-angel-lanes-")
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { get, save } = await import("../../src/store.ts")
  await import("../../src/quests.ts")
  const { shares, covers, together, laneAnswer, shareText, leadText } = await import("../../src/engine/review-split.ts")
  const { divide, laneCounts, laneKey, laneResults, stepLanes, stopLanes, blockerWaits, lateBlocker } = await import("../../src/engine/review-lanes.ts")
  const { running } = await import("../../src/servers.ts")
  const { forOwner, forOwnerApi } = await import("../../src/owner-view.ts")
  const { publicQuest } = await import("../../src/member.ts")
  const { reviewed } = await import("../../src/engine/review-scope.ts")
  const { wishesOf } = await import("../../src/prompts.ts")
  const w = (n: number) => Array.from({ length: n }, (_, i) => ({ n: i + 1, text: `Wish ${i + 1}` }))

  assert.deepEqual(shares(w(1), new Set()), [{ wishes: [1] }], "One wish is not divided")
  assert.deepEqual(shares(w(5), new Set()), [{ wishes: [1, 4] }, { wishes: [2, 5] }, { wishes: [3] }])
  const twice = [{ n: 1, text: "Save keeps the draft." }, { n: 2, text: "Save keeps  the draft." }]
  assert.deepEqual(shares(twice, new Set()), [{ wishes: [1, 2] }], "The same sentence was given to two Angels")
  assert.deepEqual(shares([...twice, { n: 3, text: "Show a button." }], new Set()), [{ wishes: [1, 2] }, { wishes: [3] }])
  assert.deepEqual(shares(w(4), new Set([1, 2])), [{ wishes: [1, 2, 3] }, { wishes: [4] }], "What was seen before stays with the first")
  assert.deepEqual(shares(w(1), new Set(), ["web", "api"]), [{ wishes: [1] }, { wishes: [1], repo: "api" }])
  for (const n of [2, 3, 7, 30]) assert.deepEqual(shares(w(n), new Set()).flatMap(s => s.wishes).sort((a, b) => a - b), w(n).map(x => x.n), "A wish was left out")

  const ok = (of: number, saw = `Wish ${of} works at 390 px`) => ({ of, there: true, saw })
  const pass = (...asked: object[]) => laneAnswer({ passed: true, evidence: [], asked })!
  assert.ok(covers({ wishes: [2, 3] }, pass(ok(2), ok(3))))
  assert.ok(!covers({ wishes: [2, 3] }, pass(ok(2))), "A wish left out passed")
  assert.ok(!covers({ wishes: [2] }, pass(ok(2, "/tmp/a.png"))), "A path passed")
  assert.ok(!covers({ wishes: [2] }, pass(ok(2), ok(2))), "Two answers for one wish passed")
  assert.equal(laneAnswer({ passed: "yes" }), undefined)
  assert.equal(laneAnswer({ passed: true, asked: [{ of: 1, saw: "x".repeat(70_000) }] }), undefined)
  const all = together({ passed: true, evidence: ["lead"], asked: [ok(1)], findings: [] }, [pass(ok(2)), laneAnswer({ passed: false, asked: [{ of: 3, there: false, saw: "Reload loses it" }] })!])
  assert.equal(all.passed, false)
  assert.deepEqual((all.asked as { of: number }[]).map(r => r.of), [1, 2, 3])
  const both = together({ passed: true, asked: [ok(1)] } as { passed: boolean; asked: unknown }, [laneAnswer({ passed: false, asked: [{ of: 1, there: false, saw: "The API returns 500" }] })!])
  assert.equal((both.asked as { there: boolean }[])[0]!.there, false, "One Angel's pass hid another one's failure")

  const p = save("project", { id: "shop", name: "Shop", url: "https://example.invalid/shop", branch: "main", push: "ask", rule: "any", servers: [], models: { ...BALANCED, judge: FLASH_ANGEL } })
  const a = "a".repeat(40), b = "b".repeat(40)
  const run = (thread: string, ended?: number) => ({ server: "gone", thread, model: FLASH_ANGEL, link: "x", started: Date.now(), branch: "ichor/q7-judge-flash-101", ...(ended && { ended }) })
  const base: Kept = { id: "quest", n: 7, project: p.id, at: 1, title: "Save", goal: "Save keeps the draft.", words: ["Show a button."], state: "judging", round: 1, commit: a, provedCommit: a, judge: run("lead") }
  const lane = (more: object = {}) => ({ wishes: [2], run: run("side"), key: laneKey(p, base)!, commit: a, round: 1, state: "busy" as const, ...more })
  const set = (more: Partial<Kept>) => save("quest", { ...base, ...more } as Kept) as Kept

  assert.equal(divide(p, base).length, 2)
  for (const [why, more] of Object.entries({ small: { small: true }, "already passed": { passed: a }, "second try": { lanesOff: a } })) assert.equal(divide(p, { ...base, ...more }).length, 1, why)

  const q = set({ lanes: [lane()] })
  assert.deepEqual(running("gone").map(r => r.thread).sort(), ["lead", "side"], "A parallel Angel takes room and must be counted")
  assert.ok(laneResults(p, q).busy)
  for (const view of [forOwner("quest", q), forOwnerApi("quest", q), publicQuest(q)]) assert.ok(!JSON.stringify(view).includes("side"), "An engine record left the engine")

  const l = q.lanes![0]!
  const back = { state: "working" as const, round: 2, commit: undefined, judge: undefined, reviewed: reviewed(base, wishesOf(base), [])! }
  assert.ok(laneCounts(p, q, l) && laneCounts(p, { ...base, ...back }, l), "A running review and its own repair count")
  const stale: Record<string, Partial<Kept>> = {
    "a new commit": { commit: b }, "a new round": { round: 2 }, "an added wish": { reviewTask: 4 },
    "a stopped quest": { state: "stopped" }, "a stuck quest": { state: "stuck" }, "a later round of repair": { ...back, round: 3 },
    "words added during the repair": { ...back, reviewTask: 4 }, "a repair of another version": { ...back, reviewed: { ...back.reviewed, commit: b } },
  }
  for (const [why, more] of Object.entries(stale)) {
    const now = set({ ...more, lanes: [lane({ state: "done", run: run("side", 1), answer: { passed: false, evidence: [], asked: [], findings: [{ stops: "must", text: "Reload loses the draft" }] } })] })
    assert.ok(!laneCounts(p, now, now.lanes![0]!), why)
    await stepLanes(q.id)
    const after = get("quest", q.id) as Kept
    assert.ok(after.lanes!.every(x => x.taken && x.run.ended) && !after.findings?.length && after.state === now.state, `${why}: a stale answer changed the quest`)
  }
  assert.ok(!laneCounts({ ...p, archived: 1 }, q, l), "an archived workspace")

  // The last repair is ready in the same moment as another Angel's blocker.
  const found = { passed: false, evidence: [], asked: [], findings: [{ stops: "must", text: "Reload loses the draft" }] }
  save("task", { id: "quest-1", quest: "quest", n: 1, title: "Repair", brief: "Repair", role: "repair", after: [], state: "done", tries: 0, run: run("author", 1) } as never)
  const { working } = await import("../../src/engine/working.ts")
  const repairing = set({ ...back, began: 1, lanes: [lane({ state: "done", run: run("side", 1), answer: found })] })
  assert.ok(lateBlocker(p, repairing))
  await working(p, repairing)
  assert.equal(get("quest", q.id)?.state, "working", "The review began anew over a blocker without a repair")
  const answered = set({ ...back, began: 1, lanes: [lane({ state: "done", taken: true, run: run("side", 1), answer: found })] })
  await working(p, answered)
  assert.equal(get("quest", q.id)?.state, "judging")

  // Of two answers only the one that was read is used up.
  const two = set({ lanes: [lane({ state: "done", run: run("side", 1), answer: found }), lane({ wishes: [1] })] })
  assert.deepEqual([...laneResults(p, two).used], ["side"])

  const multi = save("project", { ...p, id: "multi", repos: [{ id: "web", name: "web", url: "https://example.invalid/web", branch: "main", primary: true }, { id: "api", name: "api", url: "https://example.invalid/api", branch: "main" }] } as never)
  for (const [i, repo] of ["web", "api"].entries()) save("task", { id: `wide-${i + 1}`, quest: "wide", n: i + 1, repo, title: repo, brief: repo, role: "builder", after: [], state: "done", tries: 0 } as never)
  const wide = { ...base, id: "wide", project: "multi", repos: { web: { commit: a }, api: { commit: b } } } as Kept
  assert.deepEqual(divide(multi, wide), [{ wishes: [1, 2] }, { wishes: [1, 2], repo: "api" }], "Each repository needs its own reader")
  assert.notEqual(laneKey(multi, wide), laneKey(multi, { ...wide, repos: { web: { commit: a }, api: { commit: a } } } as Kept), "A new commit in one repository keeps an old answer")
  assert.ok(shareText({ wishes: [1, 2], repo: "api" }).includes("the repository api") && leadText([1, 2], [{ wishes: [1, 2], repo: "api" }])!.includes("Read every other repository yourself"))

  const failed = set({ lanes: [lane({ state: "failed", run: run("side", 1) })] })
  assert.ok(laneResults(p, failed).lost && !laneResults(p, failed).answers.length, "No answer must never look like a pass")
  const blocked = set({ judge: undefined, lanes: [lane({ state: "done", run: run("side", 1), answer: { passed: false, evidence: [], asked: [], findings: [{ stops: "must", text: "Reload loses the draft" }] } })] })
  assert.ok(blockerWaits(p, blocked), "A blocker was lost with the Angel of the quest")
  stopLanes(set({ lanes: [lane()] }))
  assert.ok((get("quest", q.id) as Kept).lanes!.every(x => x.run.ended))
  console.log("Shares cover every wish, one failure blocks all, stale answers change nothing, and parallel Angels are counted and private.")
  process.exitCode = 0
} finally { rmSync(home, { recursive: true, force: true }) }
process.exit(process.exitCode ?? 1)
