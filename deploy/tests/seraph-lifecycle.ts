/** Seraphim lifecycle, privacy, accounting and immediate retirement on refinement, stop and timeout. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { Check, Review } from "../../src/seraphim.ts"
import { BALANCED, FLASH_ANGEL } from "../../src/model-sets.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-seraph-lifecycle-"))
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
  const { get, save } = await import("../../src/store.ts")
  await import("../../src/quests.ts")
  const { agentsOfQuest } = await import("../../src/agents/records.ts")
  const { forOwner, forOwnerApi } = await import("../../src/owner-view.ts")
  const { member: memberView, seen } = await import("../../src/member.ts")
  const { startAgents, stopAgents } = await import("../../src/agents/sync.ts")
  const { running } = await import("../../src/servers.ts")
  const { hasLiveAgent } = await import("../../src/engine/kept.ts")
  const { idleForPrerequisite } = await import("../../src/engine/waiting-clock.ts")
  const { reopenReview } = await import("../../src/engine/review-refinement.ts")
  const { act, add } = await import("../../src/engine/orders.ts")
  const { keepHour } = await import("../../src/engine/hour.ts")
  const { HOUR } = await import("../../src/clock.ts")

  const commit = "a".repeat(40)
  const member = save("user", { id: "member-1", name: "Ada", email: "ada@example.invalid", role: "member", at: 1 })
  const ownProj = save("project", {
    id: "own-proj", name: "Own", url: "https://example.invalid/own", branch: "main", push: "ask", rule: "any",
    servers: [], models: { ...BALANCED, judge: FLASH_ANGEL }, members: [member.id],
  })
  const foreignProj = save("project", {
    id: "foreign-proj", name: "Foreign", url: "https://example.invalid/foreign", branch: "main", push: "ask", rule: "any",
    servers: [], models: { ...BALANCED, judge: FLASH_ANGEL },
  })
  const srv = save("server", {
    id: "worker-1", on: true, ssh: "worker-1",
    load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 12, totalGb: 16, diskGb: 80 },
  })
  const run = (thread: string, ended?: number) => ({
    server: srv.id, thread, model: FLASH_ANGEL, link: "http://t3.invalid/" + thread,
    started: Date.now() - 10_000, branch: `ichor/q7-judge-flash-${thread}`, ...(ended && { ended }),
  })
  const makeCheck = (id: string, thread: string, ended?: number): Check => ({
    id, kind: "risk", what: "saved data", wishes: [], areas: ["data"], files: ["src/store.ts"],
    weight: 60, state: ended ? "done" : "busy", tries: 0, run: run(thread, ended),
  })
  const makeReview = (checks: Check[], over?: boolean): Review => ({
    key: "k", commit, round: 1, mine: [1], first: 100, started: Date.now() - 10_000, files: 1, lines: 12, checks, ...(over && { over }),
  })
  const makeQuest = (id: string, project: string, more: Partial<Kept> = {}): Kept => save("quest", {
    id, n: 7, project, at: 1, title: "Review check", goal: "Keep saved data intact.",
    state: "judging", round: 1, commit, provedCommit: commit, ...more,
  } as Kept) as Kept

  await check("member server view excludes own workspace Seraphim from otherWork while counting foreign Seraphim", () => {
    const ownQ = makeQuest("q-own", ownProj.id, { review: makeReview([makeCheck("S1", "seraph-own")]) })
    const foreignQ = makeQuest("q-foreign", foreignProj.id, { review: makeReview([makeCheck("S1", "seraph-foreign")]) })
    const ctx = seen({ id: member.id, name: member.name, email: member.email, role: "member", owner: false })
    const shown = memberView(ctx, "server", srv) as typeof srv | undefined
    assert.ok(shown, "member should see shared owned server")
    assert.equal(shown.other, 1, `expected only foreign Seraph in otherWork, got ${shown.other}`)
    // Clean up both so later checks start clean.
    save("quest", { ...ownQ, state: "stopped", review: makeReview([makeCheck("S1", "seraph-own", 1)], true) } as Kept)
    save("quest", { ...foreignQ, state: "stopped", review: makeReview([makeCheck("S1", "seraph-foreign", 1)], true) } as Kept)
  })

  await check("owner views strip legacy lanes and lanesOff fields alongside review", () => {
    const legacy = {
      ...makeQuest("q-legacy", ownProj.id, { state: "stopped", review: makeReview([makeCheck("S1", "seraph-leg", 1)], true) }),
      lanes: [{ wishes: [2], run: run("legacy-lane-secret"), key: "k", commit, round: 1, state: "busy" }],
      lanesOff: commit,
    } as unknown as Kept
    for (const view of [forOwner("quest", legacy), forOwnerApi("quest", legacy)]) {
      const text = JSON.stringify(view)
      assert.ok(!text.includes("legacy-lane-secret"), "legacy lane thread leaked")
      assert.ok(!text.includes('"lanes"') && !text.includes('"lanesOff"'), "legacy lane keys leaked")
      assert.ok(!text.includes('"review"'), "review leaked")
    }
  })

  await check("agentsOfQuest and agents sync include Seraphim when q.judge and q.agents are absent", () => {
    startAgents()
    try {
      const q = makeQuest("q-act", ownProj.id, { review: makeReview([makeCheck("S1", "seraph-act")]) })
      const list = agentsOfQuest(q, [])
      assert.ok(list.some(a => a.thread === "seraph-act" && a.role === "judge" && a.round === 1), `missing Seraph in agentsOfQuest: ${JSON.stringify(list)}`)
      const synced = get("quest", q.id) as Kept
      assert.ok(synced.agents?.some(a => a.thread === "seraph-act" && a.role === "judge"), `sync skipped Seraph without lead judge: ${JSON.stringify(synced.agents)}`)
      save("quest", { ...synced, state: "stopped", review: makeReview([makeCheck("S1", "seraph-act", 1)], true) } as Kept)
    } finally { stopAgents() }
  })

  await check("live Seraphim count as live agents and prevent prerequisite clock pause", () => {
    const active = makeQuest("q-live", ownProj.id, { judge: undefined, review: makeReview([makeCheck("S1", "seraph-live")]) })
    assert.equal(hasLiveAgent(active, []), true, "hasLiveAgent must include live Seraphim")
    assert.equal(idleForPrerequisite(active, []), false, "idleForPrerequisite must be false while a Seraph runs")
    const done = save("quest", { ...active, state: "stopped", review: makeReview([makeCheck("S1", "seraph-live", 1)], true) } as Kept) as Kept
    assert.equal(hasLiveAgent(done, []), false)
    assert.equal(idleForPrerequisite(done, []), true)
  })

  await check("reopenReview immediately ends active Seraphim and releases their server slots", () => {
    const q = makeQuest("q-refine", ownProj.id, { judge: run("lead-refine"), review: makeReview([makeCheck("S1", "seraph-refine")]) })
    assert.ok(running(srv.id).some(r => r.thread === "seraph-refine"))
    const next = reopenReview(q, "Also verify export formatting.")
    assert.equal(next.review?.over, true, "reopenReview must mark review over immediately")
    assert.ok(next.review?.checks.every(c => c.run?.ended), "reopenReview must end active Seraph runs")
    assert.ok(!running(srv.id).some(r => r.thread === "seraph-refine"), "Seraph slot remained occupied after reopenReview")
    save("quest", { ...next, state: "stopped" } as Kept)
  })

  await check("owner stop immediately ends active Seraphim", () => {
    const q = makeQuest("q-stop", ownProj.id, { judge: run("lead-stop"), review: makeReview([makeCheck("S1", "seraph-stop")]) })
    act(q, "stop")
    const after = get("quest", q.id) as Kept
    assert.equal(after.state, "stopped")
    assert.equal(after.review?.over, true, "stop must mark review over immediately")
    assert.ok(after.review?.checks.every(c => c.run?.ended), "stop must end active Seraph runs")
  })

  await check("adding words that reopen judging immediately ends active Seraphim", () => {
    const q = makeQuest("q-add", ownProj.id, { judge: run("lead-add"), review: makeReview([makeCheck("S1", "seraph-add")]) })
    add(q, "Also include a CSV header.")
    const after = get("quest", q.id) as Kept
    assert.equal(after.state, "working")
    assert.equal(after.review?.over, true, "add must mark review over immediately")
    assert.ok(after.review?.checks.every(c => c.run?.ended), "add must end active Seraph runs")
    assert.ok(!running(srv.id).some(r => r.thread === "seraph-add"), "Seraph slot remained occupied after add")
    save("quest", { ...after, state: "stopped" } as Kept)
  })

  await check("one-hour timeout immediately ends active Seraphim and frees their server slots", () => {
    const q = makeQuest("q-hour", ownProj.id, {
      judge: run("lead-hour"),
      review: makeReview([makeCheck("S1", "seraph-hour")]),
      clock: { from: Date.now() - (HOUR.all + HOUR.angel) },
    })
    assert.ok(running(srv.id).some(r => r.thread === "seraph-hour"))
    const cut = keepHour(ownProj, q)
    assert.equal(cut, true)
    const after = get("quest", q.id) as Kept
    assert.equal(after.review?.over, true, "keepHour must mark review over immediately")
    assert.ok(after.review?.checks.every(c => c.run?.ended), "keepHour must end active Seraph runs")
    assert.ok(!running(srv.id).some(r => r.thread === "seraph-hour"), "Seraph slot remained occupied after keepHour")
    save("quest", { ...after, state: "stopped" } as Kept)
  })
} finally {
  rmSync(home, { recursive: true, force: true })
}
if (failed) { console.log(`Failed: ${failed}`); process.exit(1) }
console.log("Seraphim lifecycle, privacy, accounting and immediate retirement checks passed.")
process.exit(0)
