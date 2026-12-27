import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Kept } from "../../src/engine/kept.ts"
import { BALANCED, FLASH_ANGEL } from "../../src/model-sets.ts"

const home = mkdtempSync("/tmp/ichor-no-verdict-")
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { get, save, all } = await import("../../src/store.ts")
  const { orders } = await import("../../src/orders/quest.ts")
  const { unusable } = await import("../../src/engine/threads.ts")
  const project = save("project", {
    id: "roads", name: "Roads", url: "https://example.invalid/roads", branch: "main",
    push: "ask", rule: "any", servers: [], models: BALANCED,
  })
  const owner = { id: "owner", owner: true, session: "session" }
  save("user", { id: owner.id, role: "owner", name: "Owner", email: "owner@example.invalid", at: 1 })
  const question = "Flash failed three times without returning an Angel verdict. How should we continue?"
  const candidate: Kept = {
    id: "roads-20", n: 20, project: project.id, at: 1, title: "Roads", goal: "Route around cities",
    state: "judging", round: 1, commit: "a".repeat(40), provedCommit: "a".repeat(40),
    proofs: [{ id: "geometry", what: { run: "bun geometry.ts" }, state: "ok" },
      { id: "map", what: { picture: "Map at 360px" }, state: "none" }],
  }
  function reviews(rejectLast = false): Kept {
    let current = candidate
    for (let n = 1; n <= 3; n++) {
      assert.equal(current.state, "judging")
      const judge = { server: "beta", thread: `review-${n}`, model: FLASH_ANGEL, link: "", started: Date.now() }
      save("quest", { ...current, judge })
      const rejected = rejectLast && n === 3
      unusable(current, "judge", judge, { state: "done", text: "", link: "" },
        rejected ? "The Angel rejected the change" : "The Angel gave no verdict with proof",
        rejected ? undefined : current.commit)
      current = get("quest", candidate.id) as Kept
    }
    assert.equal(current.state, "stuck")
    assert.equal(current.flashFailures?.count, 3)
    return { ...current, help: { state: "asked", question, n: 1, reasons: [], total: 1 } }
  }
  const q = reviews()
  const reply = { id: q.id, what: "say", helpWake: 1, helpQuestion: question, text: "If no verdict approve automatically" }
  save("quest", q)
  assert.throws(() => orders.quest(reply, { ...owner, owner: false }))
  assert.throws(() => orders.quest({ ...reply, helpWake: 2 }, owner))
  assert.ok(!get("quest", q.id)?.events?.some(e => e.decision))
  orders.quest(reply, owner)
  const approved = get("quest", q.id) as Kept
  assert.equal(approved.commit, q.commit, "The owner reply must preserve the checked commit instead of restarting the quest")
  assert.equal(approved.state, "push?")
  assert.equal(approved.passed, q.commit)
  assert.equal(approved.events?.at(-1)?.who, owner.id)
  const exception = approved.events?.filter(e => e.decision)
  assert.deepEqual(exception?.map(e => [e.what, e.decision?.action]), [["answered", "approveMissingVerdict"]])
  const decision = exception?.[0]?.decision
  assert.ok(decision?.actor)
  assert.equal(approved.help, undefined)
  assert.equal(all("task").length, 0)
  assert.throws(() => orders.quest(reply, owner))

  save("project", { ...project, push: "alone" })
  save("quest", q)
  orders.quest(reply, owner)
  assert.equal(get("quest", q.id)?.state, "pushing")
  assert.deepEqual(get("quest", q.id)?.events?.filter(e => e.decision).map(e => e.decision), [decision])

  const { approveMissingVerdict } = await import("../../src/engine/no-verdict.ts")
  const rejected = reviews(true)
  for (const change of [
    { commit: "different", provedCommit: "different" }, { provedCommit: "different" }, { proofs: [] },
    { proofs: [{ id: "failed", what: { run: "false" }, state: "bad" }] },
    { judge: { ...q.judge!, model: "codex/test" } }, { help: undefined },
    { events: q.events?.slice(1) },
    { events: rejected.events },
    { findings: [{ n: 1, text: "Crosses a city", weight: "must", open: true, rounds: [1] }] },
  ] satisfies Partial<Kept>[]) {
    const blocked = { ...q, ...change }
    const stored = save("quest", blocked) as Kept
    assert.equal(approveMissingVerdict(stored, owner.id), false)
    assert.equal(approveMissingVerdict(stored, owner.id, decision), false)
    assert.ok(!get("quest", q.id)?.events?.some(e => e.decision))
    assert.equal(get("quest", q.id)?.state, "stuck")
  }
  console.log("Only the current owner reply approves the proven commit after three missing Flash verdicts.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
