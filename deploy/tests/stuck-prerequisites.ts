/** A saved recovery wait can outlive one of several required deliveries. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Quest, QuestHelp, Question } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-stuck-prerequisites-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { save, get, all, remove } = await import("../../src/store.ts")
  const { stuckTick } = await import("../../src/stuck.ts")
  const { say } = await import("../../src/status.ts")
  const { buildWhy } = await import("../../src/web/game/glance/quest-text.ts")
  const { getAnalysis } = await import("../../src/web/game/glance/analyze.ts")
  const { publicQuest } = await import("../../src/member.ts")
  const { resolveWaitDependency } = await import("../../src/wait-chain.ts")
  const { buildOnBlockers } = await import("../../src/engine/builds-on.ts")
  const now = Date.now(), at = now - 40_483_000
  const p = save("project", { id: "p", name: "Fixture", url: "", branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const quest = (n: number, extra: Partial<Kept>) => save("quest", {
    id: "q" + n, n, project: p.id, title: "Fixture", goal: "Finish the change", at, round: 1, state: "stuck", ...extra,
  } as Kept) as Kept
  const one = quest(102, { state: "delivered", ended: now - 5000 })
  const two = quest(111, { state: "judging" })
  quest(111, { id: "elsewhere", project: "other", state: "delivered", ended: now - 3000 })
  const after = [102, 111]
  const help: QuestHelp = { state: "waiting", after: one.n, afterId: one.id, reasons: [], n: 2, total: 2,
    then: { text: "Keep the earlier work." }, tried: [{ n: 2, do: "wait", text: "after quest 102", at: at + 7_220_000 }] }
  const saved: Partial<Kept> = { after, behind: after, began: at + 176_495, ready: at + 176_451,
    clock: { from: at + 3_600_418, again: 1 }, help, starts: 6,
    why: "Not done in time for the second time. Not done in time: 60 minutes. Comes after quests 102 and 111, which it builds on.",
    events: [{ what: "waits", cause: "quest", at: at + 1_681_792 }, { what: "step", step: "cut", at: at + 3_600_418 },
      { what: "waits", cause: "quest", at: at + 3_601_563 }, { what: "stuck", cause: "plans", at: at + 7_201_221 }] }
  const source = quest(112, saved)
  const task = (n: number, extra: Partial<KeptTask>) => save("task", { id: "t" + n, n, quest: source.id, title: "Task",
    brief: "Keep the change", after: [], role: "builder", tries: 1, state: "done", ...extra } as KeptTask)
  const kept = [task(1, { commit: "1".repeat(40) }), task(2, { commit: "2".repeat(40) })]
  const third = task(3, { state: "stuck", tries: 2, why: "Not done in time.", run: {
    thread: "third", branch: "ichor/q112-3-example", started: at + 642_529, ended: at + 766_856, server: "delta", link: "", model: "fixture",
  } })
  const read = (q: Quest = source) => get("quest", q.id) as Kept
  const reload = (q: Quest = source) => save("quest", JSON.parse(JSON.stringify(read(q)))) as Kept
  const card = (q: Quest) => buildWhy(q, getAnalysis(q, [], now), now, {})
  const sameTasks = () => assert.deepEqual(all("task"), [...kept, third])
  assert.deepEqual(buildOnBlockers(source).map(o => o.n), [111])
  stuckTick(reload())
  const cur = read()
  console.log("After Q102 delivered", JSON.stringify({ state: cur.state, behind: cur.behind, status: say(cur, []).now, card: card(cur) }))
  assert.deepEqual(cur.behind, [111], "Q102 already delivered")
  for (const q of [cur, publicQuest(cur)]) {
    assert.match(say(q, []).now, /quest 111\b/)
    assert.doesNotMatch(say(q, []).now, /102/)
    assert.equal(card(q), say(q, []).now)
  }
  assert.deepEqual(cur.help, help)
  assert.deepEqual(cur.events, source.events)
  assert.deepEqual(cur.clock, source.clock)
  assert.deepEqual(cur.after, after)
  assert.equal(resolveWaitDependency(cur, { byId: id => get("quest", id), all: () => all("quest") })?.id, one.id)
  for (let i = 0; i < 30; i++) stuckTick(cur)
  assert.equal(read(), cur, "unchanged ticks must not rewrite the quest")
  sameTasks()

  for (const [state, field] of [["asking", "behindOwner"], ["stuck", "behindStuck"], ["stopped", "behindStopped"]] as const) {
    save("quest", { ...two, state })
    stuckTick(reload())
    assert.equal(read().state, "stuck")
    assert.deepEqual(read()[field], [111])
    assert.match(say(read(), []).now, /111/)
    sameTasks()
  }
  console.log("Only Q111 remained. Owner, stuck and stopped holds survived a reload without changing the original recovery link.")

  save("quest", { ...two, state: "push?" })
  stuckTick(reload())
  assert.deepEqual(read().behindOwner, [111])
  const delivery = save("quest", { ...two, state: "delivered", ended: now })
  const question: Question = { id: "approval", n: 1, who: "leader", thread: "t", server: "s", at: now, kind: "asked",
    state: "open", about: "other", parts: [{ text: "Allow this change?", choices: [] }] }
  for (const hold of [
    { questions: [question] }, { questions: [{ ...question, state: "answered" as const, answer: "No", sent: false }] },
    { help: { ...help, mustAsk: true } }, { backWanted: true }, { state: "paused" as const },
    { help: { ...help, until: now + 60_000 } }, { help: { ...help, afterId: "elsewhere" } },
  ] as Partial<Kept>[]) {
    const blocked = quest(113, { ...saved, ...hold })
    stuckTick(blocked)
    assert.equal(read(blocked).state, blocked.state)
    assert.deepEqual(read(blocked).help, blocked.help)
    assert.deepEqual(read(blocked).questions, blocked.questions)
    if (blocked.state === "stuck" && blocked.help?.afterId === one.id) {
      assert.deepEqual(read(blocked).behind, [], "a pending decision or timer does not bring back delivered prerequisites")
      assert.doesNotMatch(say(read(blocked), []).now, /102|111/)
      assert.doesNotMatch(card(read(blocked)) ?? "", /102|111/)
    }
  }
  const legacy = quest(115, { ...saved, behind: undefined, help: { ...help, afterId: undefined, mustAsk: true } })
  stuckTick(legacy)
  assert.equal(read(legacy).state, "stuck")
  assert.deepEqual(read(legacy).behind, [])
  assert.doesNotMatch(say(read(legacy), []).now, /102|111/)
  const pushed = quest(116, { state: "stuck", pushed: now })
  const linked = quest(117, { ...saved, after: [116], help: { ...help, after: 116, afterId: pushed.id } })
  stuckTick(linked)
  assert.deepEqual(read(linked).behind, [116])
  assert.equal(read(linked).state, "stuck")
  const hidden = quest(114, { ...saved, after: [102, 999] })
  stuckTick(hidden)
  assert.equal(read(hidden).state, "stuck", "an unknown prerequisite is not a delivery")
  quest(111, { ...delivery, id: "duplicate" })
  stuckTick(reload())
  assert.equal(read().state, "stuck", "duplicate numbers cannot identify the delivery")
  remove("quest", "duplicate")
  sameTasks()
  console.log("Missing, ambiguous and foreign prerequisites, owner decisions, pause, unsent answers and future timers stayed protected.")

  stuckTick(reload())
  const resumed = read()
  assert.equal(resumed.state, "working")
  assert.equal(resumed.resuming, true)
  assert.equal(resumed.starts, 7)
  assert.equal(resumed.behind, undefined)
  assert.equal(resumed.behindStopped, undefined)
  assert.equal(resumed.behindOwner, undefined)
  assert.deepEqual(resumed.after, after)
  assert.equal(resumed.help?.total, help.total)
  assert.deepEqual(kept.map(t => get("task", t.id)), kept)
  const last = get("task", third.id) as KeptTask
  assert.equal(last.state, "waiting")
  assert.equal(last.parked?.thread, third.run!.thread)
  assert.equal(last.parked?.branch, third.run!.branch)
  assert.equal(last.parked?.from, "delta")
  assert.equal(last.parked?.verifyTerminal, true)
  assert.match(last.brief, /Keep the earlier work\./)
  const reloaded = reload()
  stuckTick(source)
  assert.equal(read(), reloaded)
  assert.equal(read().events?.filter(e => e.what === "resumed").length, 1)
  assert.equal(all("message").length, 0)
  console.log("Both delivered. One resumption preserved tasks 1 and 2. Task 3 still requires terminal verification on Delta.")
} finally { rmSync(home, { recursive: true, force: true }) }
