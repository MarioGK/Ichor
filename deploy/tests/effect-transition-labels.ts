import { deepStrictEqual as same, ok } from "node:assert/strict"
import type { Proof, Quest, QuestHelp, Question, Task } from "../../src/types.ts"
import { questMoments, taskMoments } from "../../src/web/effects/happened.ts"
import type { MomentDetail, MomentName } from "../../src/web/effects/types.ts"

const quest = (state: Quest["state"], more: Partial<Quest> = {}) => ({
  id: "q81", n: 81, title: "Repair the lamp", project: "city", at: 1, round: 1, events: [], state, ...more,
}) as Quest
const work = quest("working")
const changes = (old: Quest | undefined, q: Quest) => questMoments(old, q, [q], "Sable")

// Check the event on both revisions before loading the new playback helper.
same(changes(work, quest("judging")).map(d => d.stateLabel), ["Angel review"])
const { transitionLabel } = await import("../../src/web/effects/transition-label.ts")

function expect(list: MomentDetail[], label: string, scenes: MomentName[] = []) {
  same(list.filter(x => !x.captionOnly).map(x => x.name), scenes)
  same(list.map(transitionLabel).filter(Boolean), [label])
  const detail = list.find(x => x.stateLabel === label)!
  ok(detail && detail.questId === work.id && detail.questN === work.n && detail.questTitle === work.title)
  if (!scenes.length) ok(detail.captionOnly && detail.stateExplanation?.trim())
  ok(!JSON.stringify(list).includes("PRIVATE"))
  return detail
}

expect(questMoments(undefined, quest("posted"), [], "Sable", undefined, undefined, true), "Queued", ["posted"])
expect(changes(quest("posted"), quest("planning")), "Planning", ["taken"])
expect(changes(quest("planning"), quest("asking")), "Plan approval requested", ["asks"])
expect(changes(quest("asking"), work), "Working")
expect(changes(work, quest("judging")), "Angel review", ["judge"])
expect(changes(quest("judging"), quest("push?")), "Release approval requested", ["passed", "asks"])
expect(changes(quest("judging"), quest("pushing")), "Finishing", ["passed"])
expect(changes(quest("push?"), quest("pushing")), "Finishing")
expect(changes(quest("pushing"), quest("going")), "Going live")
expect(changes(quest("going"), quest("delivered", { ended: 12 })), "Delivered", ["delivered"])
expect(changes(work, quest("paused")), "Paused")
expect(changes(work, quest("stopped")), "Stopped")
expect(changes(work, quest("stopped", { joined: 23 })), "Joined")
expect(changes(quest("delivered"), quest("stopped", { undo: { state: "taken", at: 4 } })), "Taken back")
expect(changes(work, quest("stuck", { why: "Something broke and failed" })), "Stuck", ["stuck"])
same(changes(work, { ...work, why: "broken, waiting for a question" }), [])

const broken = quest("stuck", { broke: { at: 5, saw: ["PRIVATE"] }, why: "PRIVATE" })
expect(changes(quest("going"), broken), "Broken", ["stuck"])
expect(changes(quest("stuck"), broken), "Broken")
same(changes(broken, structuredClone(broken)), [])
const finding = { n: 1, text: "PRIVATE", open: true, weight: "must" as const, rounds: [1] }
expect(changes(quest("judging"), { ...work, findings: [finding] }), "Working", ["back", "wound"])
same(changes(work, { ...work, findings: [finding] }).map(transitionLabel), [undefined])

const ask: Question = {
  id: "first", n: 1, at: 3, who: "task", task: 2, thread: "PRIVATE", server: "PRIVATE",
  parts: [{ text: "PRIVATE", choices: [] }], about: "other", kind: "asked", state: "open",
}
const asked = { ...work, questions: [ask] }
const saved = expect(changes(work, asked), "Question requested")
same(changes(undefined, asked), [])
same(changes(asked, structuredClone(asked)), [])
const two = { ...work, questions: [ask, { ...ask, id: "second", n: 2 }] }
expect(changes(asked, two), "Question requested")
same(changes(two, asked), [])
const answered = quest("working", { questions: [{ ...ask, state: "answered" }] })
same(changes(work, answered), [])
expect(changes(asked, answered), "Working")
expect(changes(work, { ...asked, may: [] }), "Question requested")
expect(changes(work, { ...asked, state: "asking" }), "Plan approval requested", ["asks"])
expect(changes(work, { ...asked, state: "push?" }), "Release approval requested", ["asks"])
expect(changes(work, { ...work, questions: [{ ...ask, kind: "approval" }] }), "Permission needed")
expect(changes(work, { ...work, questions: [{ ...ask, kind: "unread" }] }), "Stuck")
// A member's projection can lack both questions and the private help prompt.
same(changes(work, { ...work, may: [], events: [{ at: 4, what: "asks", why: "PRIVATE" }] }), [])
asked.title = "Renamed"
ask.state = "closed"
same([transitionLabel(saved), saved.questTitle], ["Question requested", work.title])

const help: QuestHelp = { n: 1, state: "waiting", reasons: [], total: 0, until: 100 }
const waiting = quest("stuck", { help })
expect(changes(quest("stuck"), waiting), "Waiting")
expect(changes(waiting, quest("stuck", { help: { ...help, state: "looking" } })), "Looking")
expect(changes(waiting, quest("stuck", { help: { ...help, state: "asked", question: "PRIVATE" } })), "Question requested")
same(changes(quest("stuck"), quest("stuck", { may: [], help: { ...help, state: "asked" } })), [])
const blocked = quest("working", { behind: [12] })
expect(changes(work, blocked), "Waiting")
expect(changes(blocked, { ...blocked, anyway: true }), "Working")
expect(changes(work, { ...work, wait: { at: 3, key: "PRIVATE", n: 1, cause: "room" } }), "Waiting")
expect(changes(work, { ...work, wants: { tier: "party", model: "PRIVATE", models: [] } }), "Waiting")
const limit = quest("working", { events: [{ at: 2, what: "waits", cause: "limit" }] })
expect(changes(work, limit), "Waiting")
expect(changes(limit, { ...limit, events: [...limit.events!, { at: 3, what: "on" }] }), "Working")

const bad: Proof = { id: "check", state: "bad", what: { run: "PRIVATE" }, why: "PRIVATE" }
expect(changes(work, { ...work, proofs: [bad] }), "Broken")
same(changes(work, { ...work, proofs: [{ ...bad, state: "none" }] }), [])
const part = (state: Task["state"], n = 1): Task => ({
  id: "t" + n, quest: work.id, n, title: "Wire the lamp", brief: "PRIVATE", after: [], tries: 1, state,
})
const running = part("running"), done = part("done")
const task = (old: Task | undefined, t: Task) => taskMoments(old, t, work, [t])
same(task(undefined, running), [])
same(task(running, { ...running, why: "Broken" }), [])
expect(task(part("waiting"), running), "Working")
expect(task(running, part("waiting")), "Waiting")
expect(task(running, part("stuck")), "Stuck")
const failed = { ...running, proofs: [bad] }
expect(task(running, failed), "Broken")
same(task(failed, structuredClone(failed)), [])
expect(task(running, done), "Done", ["vein"])
expect(taskMoments(running, done, work, [done, part("done", 2)]), "Done", ["task"])
same(task(done, done), [])

same(transitionLabel({ name: "judge", stateLabel: "Waiting" }), "Waiting")
same(transitionLabel({ name: "asks", decision: "plan" }), "Plan approval requested")
same(transitionLabel({ name: "asks", decision: "release" }), "Release approval requested")
const samples: Partial<Record<MomentName, string>> = {
  posted: "Queued", taken: "Planning", judge: "Angel review", back: "Working", stuck: "Stuck",
  live: "Delivered", delivered: "Delivered", task: "Done", vein: "Done", asks: "Waiting", passed: "Passed",
}
for (const name of Object.keys(samples) as MomentName[]) same(transitionLabel({ name, sample: {} as HTMLElement }), samples[name])
for (const name of ["wound", "healed", "level", "streak"] as const) same(transitionLabel({ name }), undefined)
console.log("Quest and task destinations, filtered requests, snapshots and scene sequences passed.")
