/** Seed stored replies directly so parser validation cannot mask a broken Start guard. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { PlanDraft, PlanReply } from "../../src/plan-draft.ts"
import { project } from "../made-up.ts"

const dir = mkdtempSync("/tmp/ichor-plan-question-start-")
process.env.ICHOR_HOME = dir
process.env.ICHOR_DEV = process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { all, save } = await import("../../src/store.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { planLaunched, reviewed } = await import("../../src/engine/plan-launch.ts")
  const { planning } = await import("../../src/planning.ts")
  const { planChanges } = await import("../../src/web/game/plan-changes.ts")
  const drafts = privateTable<PlanDraft & { ownerContext: boolean }>("planning")
  const owner = { id: "author", owner: true, session: "test" }
  const peer = { ...owner, id: "other" }
  const workspace = save("project", project)
  const review: PlanReply = {
    phase: "review", text: "Ready", proof: "Compare the exported report with the table.",
    briefs: [{ project: workspace.id, title: "Export report", goal: "Export the table.", proof: "Check every row.", after: [] }],
  }
  const choices = [{ label: "CSV", detail: "Plain text" }, { label: "XLSX", detail: "Formatted cells" }]
  const questions = [
    { question: "Which format?", choices },
    { question: "Which filename?", suggestion: { text: "report" } },
  ]
  const first = { text: "Plan the export", reply: review }
  const id = "a".repeat(24)
  const base = { id, by: owner.id, ownerContext: true, projects: [workspace.id], updated: 1, version: 4, reviewedTurn: 0 }
  const read = (id: string) => planning({ action: "get", id }, owner)
  const mark = ({ id, version }: PlanDraft, who = owner) => planning({ action: "reviewed", id, version }, who)
  const start = ({ id, version, scopeKey }: PlanDraft, who = owner) => planning({ action: "start", id, version, scopeKey }, who)
  function untouched() {
    assert.equal(drafts.get(id)?.reviewedTurn, 0)
    assert.equal(drafts.get(id)?.starting, undefined)
    assert.equal(planLaunched(id), undefined)
    assert.equal(all("quest").length, 0)
  }

  const invalid: Record<string, unknown>[] = [
    { questions }, { questions: [] }, { questions: {} }, { questions: [false] },
    { questions, question: "Which format?", choices }, { question: "Still open?" }, { question: "" },
    { choices }, { choices: [] }, { choices: {} }, { multi: false }, { multi: true },
    { suggestion: { text: "report" } }, { suggestion: false }, { tradeoff: "Formatting costs space." }, { tradeoff: "" },
  ]
  for (const fields of invalid) {
    const last = { text: "Revise", reply: { ...review, ...fields } }
    drafts.set(id, { ...base, turns: [first, last] })
    const draft = await read(id)
    assert.throws(() => reviewed(draft), /Finish reviewing/, JSON.stringify(fields))
    assert.equal(planChanges(draft), undefined)
    assert.equal(planChanges({ ...draft, turns: [last, first] }), undefined)
    await assert.rejects(mark(draft), /Finish reviewing/)
    await assert.rejects(start(draft), /Finish reviewing/)
    untouched()
  }
  console.log(invalid.length, "unresolved reviews blocked at comparison, acknowledgement and Start without reservations or quests")

  const history = { phase: "ideas" as const, text: "Choose export details", questions }
  drafts.set(id, { ...base, turns: [first, { text: "Explore options", reply: history }, { text: "CSV, report", reply: review }] })
  const ready = await read(id)
  assert(ready.scopeKey)
  await assert.rejects(mark(ready, peer), /unavailable/)
  await assert.rejects(start(ready, peer), /unavailable/)
  const stale = { ...ready, version: ready.version - 1 }
  await assert.rejects(mark(stale), /changed/)
  await assert.rejects(start(stale), /changed/)
  await assert.rejects(start({ ...ready, scopeKey: "stale" }), /changed/)
  untouched()
  const marked = await mark(ready)
  assert.deepEqual(planChanges(marked), { base: 0, current: 2, changes: [] })
  assert.equal(marked.scopeKey, ready.scopeKey)
  assert.equal(marked.reviewedTurn, 2)

  const legacyId = "b".repeat(24)
  // Historical storage may have null optional metadata instead of omitting it.
  const legacyReply: PlanReply = JSON.parse(JSON.stringify({ ...review, sources: null }))
  drafts.set(legacyId, { ...base, id: legacyId, reviewedTurn: undefined, turns: [{ ...first, reply: legacyReply }] })
  const legacy = await mark(await read(legacyId))
  assert.equal(legacy.reviewedTurn, 0)
  assert.equal(reviewed(legacy).review, reviewed(marked).review)
  assert.equal(all("quest").length, 0)
  for (const draft of [marked, legacy]) {
    assert.equal(planLaunched(draft.id), undefined)
    const beforeStart = drafts.get(draft.id)!
    const [started, concurrent] = await Promise.all([start(draft), start(draft)])
    assert.equal(started.quests?.length, 1)
    assert.deepEqual(concurrent.quests, started.quests)
    assert.deepEqual(planLaunched(draft.id), started.quests)
    assert.deepEqual((await start(draft)).quests, started.quests)
    // Simulate interruption after release but before the final private draft write.
    drafts.set(draft.id, { ...beforeStart, starting: true })
    const recovered = await read(draft.id)
    assert.equal(recovered.starting, false)
    assert.deepEqual(recovered.quests, started.quests)
    assert.deepEqual((await start(draft)).quests, started.quests)
  }
  assert.equal(all("quest").length, 2)
  console.log("Stale and unauthorized attempts rejected. Grouped history and legacy reviews each launched once across concurrent Start and retry.")
} finally {
  rmSync(dir, { recursive: true, force: true })
}
